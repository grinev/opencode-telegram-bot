import type {
  Event,
  FilePartInput,
  OpencodeClient,
  Session,
  SnapshotFileDiff,
  TextPartInput,
} from "@opencode-ai/sdk/v2";
import {
  OpenCode,
  type FormInfo,
  type OpenCodeClient,
  type SessionInboxItem,
  type SessionInfo,
} from "@opencode/client";
import { Service } from "@opencode/client/service";
import { randomUUID } from "node:crypto";
import type { BeforeTrackedDispatch, InboxReceipt } from "../client.js";
import type { V2CompactionState } from "../manual-compaction.js";
import { getOpencodeServerTargetRevision } from "../server-target.js";
import { createV2EventTranslator, type V1GlobalEvent } from "./events.js";
import {
  toFormAnswer,
  toV1Agent,
  toV1Commands,
  toV1FileDiff,
  toV1GlobalSession,
  toV1McpStatus,
  toV1Message,
  toV1Permission,
  toV1Project,
  toV1Providers,
  toV1Question,
  toV1Session,
  toV2PromptInput,
  type V1MessageWithParts,
} from "./mappers.js";
import { parseUsageLimits, type UsageLimits } from "./usage.js";

export type Result<T> = { data: T; error: undefined } | { data: undefined; error: unknown };

interface V2ClientOptions {
  baseUrl: string;
  headers?: Record<string, string>;
}

export type V2InboxDelivery = "steer" | "queue";

interface PromptParams {
  sessionID: string;
  agent?: string;
  model?: { providerID: string; modelID: string };
  variant?: string;
  system?: string;
  parts: Array<TextPartInput | FilePartInput>;
  /** Where the prompt waits while the session is busy; the default is `queue`. */
  delivery?: V2InboxDelivery;
  beforeDispatch?: BeforeTrackedDispatch;
}

/**
 * The V2-only operations of the adapter, on top of the V1 client surface. Feature code
 * reaches them only after checking that the configured server is V2.
 */
export interface V2ClientExtension {
  session: {
    /** Includes archived sessions when discovering directories outside the project list. */
    listIncludingArchived: (params: { limit: number }) => Promise<Result<Session[]>>;
    listProjectRoots: (params: {
      project: string;
      cursor?: string;
    }) => Promise<Result<{ sessions: Session[]; next: string | undefined }>>;
    /** Sends a prompt into the session inbox and returns the id it waits under. */
    promptAsync: (
      params: PromptParams & { directory?: string; delivery: V2InboxDelivery },
    ) => Promise<Result<{ inboxID: string }>>;
    command: (params: CommandParams) => Promise<Result<undefined>>;
    inbox: {
      /** Ids of the messages still waiting in the session inbox. */
      list: (params: { sessionID: string }) => Promise<Result<string[]>>;
      cancel: (params: { sessionID: string; inboxID: string }) => Promise<Result<true>>;
      receipts: (sessionId: string, inputIds: string[]) => Promise<Result<InboxReceipt[]>>;
    };
    /** The net session diff, or null if OpenCode rejects a range spanning a location change. */
    dashboardDiff: (sessionID: string) => Promise<Result<SnapshotFileDiff[] | null>>;
    /** A null ID means the recorded session has never changed locations. */
    latestLocationChange: (sessionID: string) => Promise<Result<string | null>>;
    manualCompaction: {
      start: (sessionID: string, id: string) => Promise<Result<string>>;
      inspect: (sessionID: string, id: string, signal?: AbortSignal) => Promise<Result<V2CompactionState>>;
      waitForIdle: (sessionID: string) => Promise<Result<true>>;
      withdraw: (sessionID: string, id: string, signal?: AbortSignal) => Promise<Result<true>>;
      interrupt: (sessionID: string) => Promise<Result<boolean>>;
    };
  };
  location: {
    /**
     * Rebuilds every loaded location from a fresh config; pending permissions and forms are
     * cancelled, running sessions continue. Resolves once the rebuilds settle.
     */
    reload: () => Promise<Result<true>>;
  };
  usage: {
    limits: (params?: { directory?: string }) => Promise<Result<UsageLimits | null>>;
  };
  file: {
    /**
     * Paths of the entries of a folder as the server's own filesystem lists it. No location
     * is loaded for the folder, so listing one that is gone registers nothing on the server.
     */
    list: (params: { path: string }) => Promise<Result<string[]>>;
    entries: (params: {
      path: string;
    }) => Promise<Result<Array<{ path: string; type: "file" | "directory" }>>>;
  };
  goal: {
    /** `opencode.goal` get. `data` is the goal object, or null when the session has none. */
    get: (params: { sessionID: string; directory?: string }) => Promise<Result<unknown>>;
    /** Runs the server command named goal. A missing plugin is `GoalUnsupportedError`. */
    command: (params: {
      sessionID: string;
      directory?: string;
      text: string;
      agent?: string;
      model?: { providerID: string; modelID: string };
      variant?: string;
      beforeDispatch?: BeforeTrackedDispatch;
    }) => Promise<Result<true>>;
  };
}

interface CommandParams {
  sessionID: string;
  command: string;
  arguments?: string;
  agent?: string;
  model?: string;
  variant?: string;
  beforeDispatch?: BeforeTrackedDispatch;
}

const HEARTBEAT_INTERVAL_MS = 10_000;
const MESSAGE_PAGE_SIZE = 200;
const MAX_MESSAGE_PAGES = 50;
const TODO_MESSAGE_PAGE_SIZE = 50;
const SESSION_PAGE_SIZE = 100;
const COMPLETION_POLL_INTERVAL_MS = 250;
const COMPLETION_POLL_ATTEMPTS = 40;
const SERVER_IDENTITY_TIMEOUT_MS = 2_000;
const USAGE_TIMEOUT_MS = 20_000;

type SessionTodoItem = { content: string; status: string; priority: string; id: string };

function isSessionTodoItem(
  value: unknown,
): value is { content: string; status: string; priority?: unknown; id?: unknown } {
  if (typeof value !== "object" || value === null) {
    return false;
  }

  const todo = value as Record<string, unknown>;
  return typeof todo.content === "string" && typeof todo.status === "string";
}

function toSessionTodoItems(value: unknown): SessionTodoItem[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    return [];
  }

  return value.filter(isSessionTodoItem).map((todo) => ({
    content: todo.content,
    status: todo.status,
    priority: typeof todo.priority === "string" ? todo.priority : "",
    id: typeof todo.id === "string" ? todo.id : "",
  }));
}

function readTodoItemsFromMessage(message: V1MessageWithParts): SessionTodoItem[] | undefined {
  for (let index = message.parts.length - 1; index >= 0; index--) {
    const part = message.parts[index];
    if (!part || part.type !== "tool" || part.tool !== "todowrite") {
      continue;
    }

    const state = part.state;
    const finished = state.status === "completed" || state.status === "error";
    const input = "input" in state ? state.input : undefined;
    const metadata = "metadata" in state ? state.metadata : undefined;
    const source = finished ? metadata?.todos : (input?.todos ?? metadata?.todos);
    const todos = toSessionTodoItems(source);
    if (todos !== undefined) {
      return todos;
    }
  }

  return undefined;
}

function isNotFound(error: Error): boolean {
  // Declared answers are named after their tag (SessionNotFoundError, ...); an undeclared
  // 404 arrives as a ClientError carrying the status.
  if (error.name.endsWith("NotFoundError")) {
    return true;
  }
  const { reason, cause } = error as Error & { reason?: unknown; cause?: unknown };
  return (
    error.name === "ClientError" &&
    reason === "UnexpectedStatus" &&
    (cause as { status?: unknown } | undefined)?.status === 404
  );
}

/** Reports V2 "not found" answers in the V1 error shape the bot already recognises. */
function toV1Error(error: unknown): unknown {
  if (error instanceof Error && isNotFound(error)) {
    return { name: "NotFoundError", data: { message: error.message } };
  }
  return error;
}

function asGoalError(error: unknown, source: "rpc" | "command"): unknown {
  if (isUnsupportedGoalError(error, source)) {
    const message = error instanceof Error ? error.message : "";
    return { name: "GoalUnsupportedError", message };
  }
  return toV1Error(error);
}

function isUnsupportedGoalError(error: unknown, source: "rpc" | "command"): boolean {
  const name = error instanceof Error ? error.name : "";
  const tag =
    typeof error === "object" && error !== null && "_tag" in error && typeof error._tag === "string"
      ? error._tag
      : "";
  const type =
    typeof error === "object" && error !== null && "type" in error && typeof error.type === "string"
      ? error.type
      : "";
  if (
    name === "CommandNotFoundError" ||
    tag === "CommandNotFoundError" ||
    name.endsWith("CommandNotFoundError")
  ) {
    return true;
  }
  if (type === "rpc.method_not_found" || type === "rpc.unavailable") {
    return true;
  }
  if (source !== "rpc" || !(error instanceof Error) || error.name !== "ClientError") {
    return false;
  }
  const details = error as Error & { reason?: unknown; cause?: { status?: unknown } };
  return details.reason === "UnexpectedStatus" && details.cause?.status === 404;
}

async function run<T>(operation: () => Promise<T>): Promise<Result<T>> {
  try {
    return { data: await operation(), error: undefined };
  } catch (error) {
    return { data: undefined, error: toV1Error(error) };
  }
}

function location(directory: string | undefined) {
  return directory ? { location: { directory } } : {};
}

function parseModelRef(model: string | undefined): { providerID: string; id: string } | undefined {
  if (!model) {
    return undefined;
  }
  const separator = model.indexOf("/");
  if (separator <= 0) {
    return undefined;
  }
  return { providerID: model.slice(0, separator), id: model.slice(separator + 1) };
}

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

type SessionListPage = { data: SessionInfo[]; cursor?: { next?: string } };

/**
 * Lists sessions with the archive filter the bundled SDK types do not expose yet. The
 * server supports `archived`, but the client schema drops the field, so the request is
 * sent directly and follows the same base URL and auth headers as the SDK.
 */
async function fetchUnarchivedSessionList(
  options: V2ClientOptions,
  query: Record<string, string | number | boolean | null | undefined>,
): Promise<SessionListPage> {
  const baseUrl = new URL(options.baseUrl);
  if (!baseUrl.pathname.endsWith("/")) baseUrl.pathname += "/";
  const url = new URL("api/session", baseUrl);
  // The cursor already carries the first page's filters.
  if (query.cursor === undefined) url.searchParams.set("archived", "false");
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) url.searchParams.set(key, String(value));
  }
  const response = await globalThis.fetch(url, { headers: options.headers ?? {} });
  if (!response.ok) {
    throw new Error(`OpenCode session list failed with status ${response.status}`);
  }
  return (await response.json()) as SessionListPage;
}

/**
 * The OpenCode V2 server behind the client surface the bot already speaks: the methods the
 * bot calls, with V1 request and result shapes, and the V2 event stream translated into V1
 * events. Only that surface is implemented, plus the typed V2-only operations in
 * `V2ClientExtension`; everything else is absent.
 */
export function createV2OpencodeClient(options: V2ClientOptions): OpencodeClient {
  // Handed over as is: the SDK reads the address and headers on every request and stream
  // connect, so an options object with getters follows a server switch.
  const client: OpenCodeClient = OpenCode.make(options);

  const createEventState = (revision: number) => ({
    revision,
    forms: new Map<string, FormInfo>(),
    permissionSessions: new Map<string, string>(),
    // Inbox pickups can arrive after a same-server reconnect.
    inboxItems: new Map<string, SessionInboxItem>(),
    lastServerPid: null as number | null,
  });
  let eventState = createEventState(getOpencodeServerTargetRevision());
  const getEventState = () => {
    const revision = getOpencodeServerTargetRevision();
    if (eventState.revision !== revision) eventState = createEventState(revision);
    return eventState;
  };

  /** Whether the server restarted since the previous connection; undefined when unknown. */
  async function readServerRestart(
    state: ReturnType<typeof createEventState>,
    signal?: AbortSignal,
  ): Promise<boolean | undefined> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const info = await Promise.race([
        client.server.info(),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), SERVER_IDENTITY_TIMEOUT_MS);
        }),
      ]);
      if (signal?.aborted) return undefined;
      if (!info) {
        // The server behind this connection is unknown: the next answer cannot be compared.
        state.lastServerPid = null;
        return undefined;
      }
      const previousPid = state.lastServerPid;
      state.lastServerPid = info.pid;
      if (previousPid === null) return undefined;
      if (previousPid === info.pid) return false;
      state.forms.clear();
      state.permissionSessions.clear();
      state.inboxItems.clear();
      return true;
    } catch {
      if (!signal?.aborted) state.lastServerPid = null;
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  async function applySelection(
    sessionID: string,
    agent: string | undefined,
    model: { providerID: string; id: string } | undefined,
    variant: string | undefined,
  ): Promise<void> {
    if (!agent && !model) {
      return;
    }
    const session = await client.session.get({ sessionID });
    if (agent && session.agent !== agent) {
      await client.session.switchAgent({ sessionID, agent });
    }
    if (
      model &&
      (session.model?.id !== model.id ||
        session.model.providerID !== model.providerID ||
        (variant !== undefined && session.model.variant !== variant))
    ) {
      await client.session.switchModel({
        sessionID,
        model: { ...model, ...(variant ? { variant } : {}) },
      });
    }
  }

  async function admitPrompt(params: PromptParams) {
    await applySelection(
      params.sessionID,
      params.agent,
      params.model ? { providerID: params.model.providerID, id: params.model.modelID } : undefined,
      params.variant,
    );
    const { text, files, metadata } = toV2PromptInput(params.parts);
    const id = params.beforeDispatch ? `msg_${randomUUID()}` : undefined;
    const begin = await params.beforeDispatch?.(id);
    begin?.();
    return client.session.prompt({
      sessionID: params.sessionID,
      ...(id !== undefined ? { id } : {}),
      text: params.system ? `${params.system}\n\n${text}` : text,
      ...(files.length > 0 ? { files } : {}),
      ...(metadata ? { metadata } : {}),
      delivery: params.delivery ?? "queue",
    });
  }

  async function listMessages(sessionID: string, limit?: number) {
    if (limit !== undefined) {
      // Other entry kinds (idle markers, model switches) share the page, so over-fetch.
      const page = await client.message.list({
        sessionID,
        limit: Math.min(limit * 3, MESSAGE_PAGE_SIZE),
        order: "desc",
      });
      return [...page.data].reverse();
    }
    const all = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_MESSAGE_PAGES; page++) {
      // A cursor carries its own order; the server refuses both together.
      const result = await client.message.list({
        sessionID,
        limit: MESSAGE_PAGE_SIZE,
        ...(cursor ? { cursor } : { order: "asc" }),
      });
      all.push(...result.data);
      const next = result.cursor.next;
      if (!next || result.data.length === 0) {
        break;
      }
      cursor = next;
    }
    return all;
  }

  async function readDashboardDiff(sessionID: string): Promise<SnapshotFileDiff[] | null> {
    const { data: [first] } = await client.message.list({
      sessionID, type: "user", order: "asc", limit: 1,
    });
    if (!first) return [];
    const { data: [last] } = await client.message.list({
      sessionID, type: "user", order: "desc", limit: 1,
    });
    if (!last) return [];
    if (first.type !== "user" || last.type !== "user") {
      throw new Error("OpenCode returned a non-user message for the dashboard diff range");
    }
    try {
      const diff = await client.session.diff({ sessionID, from: first.id, to: last.id, context: 0 });
      return diff.map(toV1FileDiff);
    } catch (error) {
      if (
        error instanceof Error &&
        error.name === "InvalidRequestError" &&
        "field" in error &&
        error.field === "to" &&
        error.message === "Turn range spans a location change"
      ) {
        return null;
      }
      throw error;
    }
  }

  async function sessionMessages(sessionID: string, limit?: number): Promise<V1MessageWithParts[]> {
    const [session, messages] = await Promise.all([
      client.session.get({ sessionID }),
      listMessages(sessionID, limit),
    ]);
    const mapped = messages
      .map((message) => toV1Message(message, sessionID, session.location.directory))
      .filter((message): message is V1MessageWithParts => message !== null);
    return limit !== undefined ? mapped.slice(-limit) : mapped;
  }

  async function lastAssistantMessage(sessionID: string): Promise<V1MessageWithParts> {
    for (let attempt = 0; attempt < COMPLETION_POLL_ATTEMPTS; attempt++) {
      const messages = await sessionMessages(sessionID, 10);
      const last = [...messages].reverse().find((message) => message.info.role === "assistant");
      if (last && last.info.role === "assistant" && last.info.time.completed) {
        return last;
      }
      await delay(COMPLETION_POLL_INTERVAL_MS);
    }
    throw new Error(`No completed assistant reply in session ${sessionID}`);
  }

  async function runCommand(params: CommandParams): Promise<void> {
    await applySelection(
      params.sessionID,
      params.agent,
      parseModelRef(params.model),
      params.variant,
    );
    const skills = await client.skill.list();
    const text = params.arguments ?? "";
    if (skills.data.some((skill) => skill.id === params.command)) {
      const id = params.beforeDispatch ? `msg_${randomUUID()}` : undefined;
      const begin = await params.beforeDispatch?.(id);
      begin?.();
      await client.session.prompt({
        sessionID: params.sessionID,
        ...(id !== undefined ? { id } : {}),
        text: text || `/${params.command}`,
        skills: [{ id: params.command }],
        delivery: "queue",
      });
      return;
    }
    const begin = await params.beforeDispatch?.();
    begin?.();
    await client.session.command({
      sessionID: params.sessionID,
      name: params.command,
      text,
      delivery: "queue",
    });
  }

  async function findForm(
    forms: Map<string, FormInfo>,
    requestID: string,
    sessionID?: string,
  ): Promise<FormInfo> {
    const cached = forms.get(requestID);
    if (cached) {
      return cached;
    }
    if (!sessionID) {
      throw new Error(`Unknown question request: ${requestID}`);
    }
    const form = await client.session.form.get({ sessionID, formID: requestID });
    forms.set(form.id, form);
    return form;
  }

  function translatedStream(signal?: AbortSignal): AsyncGenerator<V1GlobalEvent> {
    const state = getEventState();
    const translate = createV2EventTranslator({
      onForm: (form) => state.forms.set(form.id, form),
      inbox: state.inboxItems,
    });
    const queue: V1GlobalEvent[] = [];
    let wake: (() => void) | null = null;
    let finished = false;
    let failure: unknown;
    let lastDelivered = Date.now();

    const notify = () => {
      const resolve = wake;
      wake = null;
      resolve?.();
    };

    // Keepalive frames carry no event; they become heartbeats so an idle but healthy
    // stream does not look dead to the idle-timeout guard.
    const onActivity = () => {
      if (Date.now() - lastDelivered >= HEARTBEAT_INTERVAL_MS) {
        lastDelivered = Date.now();
        const heartbeat = {
          id: `heartbeat:${lastDelivered}`,
          type: "server.heartbeat",
          properties: {},
        };
        queue.push({ payload: heartbeat as unknown as Event });
        notify();
      }
    };

    void (async () => {
      try {
        for await (const event of client.event.subscribe({
          ...(signal ? { signal } : {}),
          onActivity,
        })) {
          if (signal?.aborted || state !== getEventState()) break;
          // Read before the connect is handed on, so it is known ahead of the events after it.
          const restarted =
            event.type === "server.connected" ? await readServerRestart(state, signal) : undefined;
          if (signal?.aborted || state !== getEventState()) break;
          for (const translated of translate(event, restarted)) {
            if (translated.payload.type === "permission.asked") {
              state.permissionSessions.set(
                translated.payload.properties.id,
                translated.payload.properties.sessionID,
              );
            }
            queue.push(translated);
          }
          notify();
        }
      } catch (error) {
        failure = error;
      } finally {
        finished = true;
        notify();
      }
    })();

    return (async function* () {
      while (true) {
        const next = queue.shift();
        if (next) {
          lastDelivered = Date.now();
          yield next;
          continue;
        }
        if (failure !== undefined) {
          throw failure;
        }
        if (finished) {
          return;
        }
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    })();
  }

  const adapter = {
    global: {
      health: () =>
        run(async () => {
          const info = await client.server.info();
          return { healthy: true as const, version: info.version };
        }),
      event: async (eventOptions?: { signal?: AbortSignal }) => ({
        stream: translatedStream(eventOptions?.signal),
      }),
    },
    event: {
      subscribe: async (_params?: unknown, eventOptions?: { signal?: AbortSignal }) => ({
        stream: (async function* () {
          for await (const envelope of translatedStream(eventOptions?.signal)) {
            yield envelope.payload;
          }
        })(),
      }),
    },
    project: {
      list: () => run(async () => (await client.project.list()).map(toV1Project)),
    },
    location: {
      reload: () =>
        run(async () => {
          await client.location.reload();
          return true as const;
        }),
    },
    usage: {
      limits: ({ directory }: { directory?: string } = {}) =>
        run(async () => {
          const url = new URL(options.baseUrl);
          url.pathname = `${url.pathname.replace(/\/+$/, "")}/api/experimental/usage/limits`;
          url.search = "";
          url.hash = "";
          if (directory) url.searchParams.set("location[directory]", directory);

          const response = await fetch(url, {
            headers: { ...options.headers, "Cache-Control": "no-cache, no-store" },
            signal: AbortSignal.timeout(USAGE_TIMEOUT_MS),
          });
          if (!response.ok) throw new Error(`OpenCode usage limits returned HTTP ${response.status}`);
          return parseUsageLimits(await response.json());
        }),
    },
    file: {
      read: (params: { path: string; directory?: string }) =>
        run(async () => ({
          type: "binary" as const,
          encoding: "base64" as const,
          content: Buffer.from(
            await client.file.read({ path: params.path, ...location(params.directory) }),
          ).toString("base64"),
        })),
      list: (params: { path: string }) =>
        run(async () =>
          (await client.file.list({ path: params.path })).data.map((entry) => entry.path),
        ),
      entries: (params: { path: string }) =>
        run(async () =>
          (await client.file.list({ path: params.path })).data.map((entry) => ({
            path: entry.path,
            type: entry.type,
          })),
        ),
    },
    experimental: {
      session: {
        list: (params: { roots?: boolean; limit?: number }) =>
          run(async () => {
            const result = await fetchUnarchivedSessionList(options, {
              order: "desc",
              ...(params.limit ? { limit: params.limit } : {}),
              ...(params.roots ? { parentID: null } : {}),
            });
            return result.data.map(toV1GlobalSession);
          }),
      },
    },
    session: {
      listIncludingArchived: ({ limit }: { limit: number }) =>
        run(async () => {
          const result = await client.session.list({ order: "desc", limit });
          return result.data.map(toV1Session);
        }),
      listProjectRoots: (params: { project: string; cursor?: string }) =>
        run(async () => {
          const result = await fetchUnarchivedSessionList(options, {
            limit: SESSION_PAGE_SIZE,
            ...(params.cursor
              ? { cursor: params.cursor }
              : { project: params.project, order: "desc", parentID: null }),
          });
          return { sessions: result.data.map(toV1Session), next: result.cursor?.next };
        }),
      list: (params: { directory?: string; limit?: number; roots?: boolean }) =>
        run(async () => {
          if (params.limit) {
            const result = await fetchUnarchivedSessionList(options, {
              order: "desc",
              ...(params.directory ? { directory: params.directory } : {}),
              ...(params.limit ? { limit: params.limit } : {}),
              ...(params.roots ? { parentID: null } : {}),
            });
            return result.data.map(toV1Session);
          }

          // No limit means the caller wants the whole list, not just its first page.
          // A cursor carries its own order; the server refuses both together.
          const all = [];
          const seen = new Set<string>();
          let cursor: string | undefined;
          for (;;) {
            const result = await fetchUnarchivedSessionList(options, {
              limit: SESSION_PAGE_SIZE,
              ...(cursor
                ? { cursor }
                : {
                    order: "desc",
                    ...(params.directory ? { directory: params.directory } : {}),
                    ...(params.roots ? { parentID: null } : {}),
                  }),
            });
            all.push(...result.data);
            const next = result.cursor?.next;
            // A cursor already followed would repeat a page forever, directly or in a cycle.
            if (!next || seen.has(next) || result.data.length === 0) {
              break;
            }
            seen.add(next);
            cursor = next;
          }
          return all.map(toV1Session);
        }),
      get: (params: { sessionID: string }) =>
        run(async () => toV1Session(await client.session.get({ sessionID: params.sessionID }))),
      create: (params: { directory: string; title?: string }) =>
        run(async () =>
          toV1Session(
            await client.session.create({
              location: { directory: params.directory },
              ...(params.title ? { title: params.title } : {}),
            }),
          ),
        ),
      update: (params: { sessionID: string; title?: string }) =>
        run(async () => {
          await client.session.update({
            sessionID: params.sessionID,
            ...(params.title !== undefined ? { title: params.title } : {}),
          });
          return toV1Session(await client.session.get({ sessionID: params.sessionID }));
        }),
      delete: (params: { sessionID: string }) =>
        run(async () => {
          await client.session.remove({ sessionID: params.sessionID });
          return true;
        }),
      status: () =>
        run(async () => {
          const active = await client.session.active();
          return Object.fromEntries(
            Object.keys(active).map((id) => [id, { type: "busy" as const }]),
          );
        }),
      messages: (params: { sessionID: string; limit?: number }) =>
        run(() => sessionMessages(params.sessionID, params.limit)),
      todo: (
        params: { sessionID: string; directory?: string },
        options?: { signal?: AbortSignal },
      ) =>
        run(async () => {
          const signal = options?.signal;
          const seenCursors = new Set<string>();
          let cursor: string | undefined;
          for (;;) {
            signal?.throwIfAborted();
            const request: Parameters<OpenCodeClient["message"]["list"]>[0] = {
              sessionID: params.sessionID,
              type: "assistant",
              limit: TODO_MESSAGE_PAGE_SIZE,
              ...location(params.directory),
              ...(cursor ? { cursor } : { order: "desc" }),
            };
            const page = signal
              ? await client.message.list(request, { signal })
              : await client.message.list(request);
            for (const message of page.data) {
              const mapped = toV1Message(message, params.sessionID, params.directory ?? "");
              if (!mapped) {
                continue;
              }
              const todos = readTodoItemsFromMessage(mapped);
              if (todos !== undefined) {
                return todos;
              }
            }

            const next = page.cursor?.next;
            if (!next) {
              return [];
            }
            if (seenCursors.has(next)) {
              throw new Error("OpenCode returned a repeated cursor while reading session todos");
            }
            seenCursors.add(next);
            cursor = next;
          }
        }),
      message: (params: { sessionID: string; messageID: string }) =>
        run(async () => {
          const [session, message] = await Promise.all([
            client.session.get({ sessionID: params.sessionID }),
            client.session.message.get({
              sessionID: params.sessionID,
              messageID: params.messageID,
            }),
          ]);
          const mapped = toV1Message(message, params.sessionID, session.location.directory);
          if (!mapped) {
            throw Object.assign(new Error(`Message not found: ${params.messageID}`), {
              name: "MessageNotFoundError",
            });
          }
          return mapped;
        }),
      promptAsync: (params: PromptParams) =>
        run(async () => {
          const admitted = await admitPrompt(params);
          return params.delivery ? { inboxID: admitted.id } : undefined;
        }),
      inbox: {
        list: (params: { sessionID: string }) =>
          run(async () =>
            (await client.session.inbox.list({ sessionID: params.sessionID })).map(
              (item) => item.id,
            ),
          ),
        cancel: (params: { sessionID: string; inboxID: string }) =>
          run(async () => {
            await client.session.inbox.cancel({
              sessionID: params.sessionID,
              inboxID: params.inboxID,
            });
            return true as const;
          }),
        receipts: (sessionId: string, inputIds: string[]) =>
          run(async () => {
            const remaining = new Set(inputIds);
            const receipts: InboxReceipt[] = [];
            if (remaining.size === 0) return receipts;
            const options = { signal: AbortSignal.timeout(3_000) };
            for await (const event of client.session.log({ sessionID: sessionId, follow: false }, options)) {
              if (event.type === "log.synced") break;
              if (event.type !== "session.inbox.delivered" && event.type !== "session.inbox.cancelled") continue;
              const inputId = event.data.inboxID;
              if (!remaining.delete(inputId)) continue;
              receipts.push(event.type === "session.inbox.delivered"
                ? { kind: "delivered", inputId, at: event.created, sequence: event.durable.seq }
                : { kind: "cancelled", inputId });
              if (remaining.size === 0) break;
            }
            return receipts;
          }),
      },
      manualCompaction: {
        start: (sessionID: string, id: string) =>
          run(async () => (await client.session.compact(
            { sessionID, id, delivery: "queue" },
            { signal: AbortSignal.timeout(5_000) },
          )).id),
        inspect: (sessionID: string, id: string, signal = AbortSignal.timeout(5_000)) =>
          run(async (): Promise<V2CompactionState> => {
            const options = { signal };
            const pending = await client.session.inbox.list({ sessionID }, options);
            if (pending.some((item) => item.id === id && item.type === "compaction")) return "pending";
            try {
              const message = await client.session.message.get({ sessionID, messageID: id }, options);
              if (message.type !== "compaction" || message.reason !== "manual") return "missing";
              if (message.status === "completed") return "success";
              if (message.status === "running") return "running";
              return message.error.type === "aborted" || message.error.type === "compaction.interrupted"
                ? "interrupted"
                : "failure";
            } catch (error) {
              if (!(error instanceof Error && isNotFound(error))) throw error;
              // The promotion may have removed the inbox item before the durable message
              // is readable. A live execution is not proof of absence.
              const active = await client.session.active(options);
              return Object.hasOwn(active, sessionID) ? "unverified" : "missing";
            }
          }),
        withdraw: (sessionID: string, id: string, signal = AbortSignal.timeout(5_000)) =>
          run(async () => {
            await client.session.inbox.cancel({ sessionID, inboxID: id }, { signal });
            return true as const;
          }),
        waitForIdle: (sessionID: string) =>
          run(async () => {
            await client.session.wait({ sessionID }, { signal: AbortSignal.timeout(1_500) });
            return true as const;
          }),
        interrupt: (sessionID: string) =>
          run(async () => (await client.session.interrupt(
            { sessionID },
            { signal: AbortSignal.timeout(5_000) },
          )).interrupted),
      },
      prompt: (params: PromptParams) =>
        run(async () => {
          await admitPrompt(params);
          await client.session.wait({ sessionID: params.sessionID });
          return lastAssistantMessage(params.sessionID);
        }),
      command: (params: CommandParams) =>
        run(async () => {
          await runCommand(params);
          return undefined;
        }),
      abort: (params: { sessionID: string }) =>
        run(async () => {
          await client.session.interrupt({ sessionID: params.sessionID });
          return true;
        }),
      summarize: (params: { sessionID: string }) =>
        run(async () => {
          await client.session.compact({ sessionID: params.sessionID, delivery: "queue" });
          return true;
        }),
      diff: (params: { sessionID: string }) =>
        run(async () =>
          (await client.session.diff({ sessionID: params.sessionID })).map(toV1FileDiff),
        ),
      dashboardDiff: (sessionID: string) => run(() => readDashboardDiff(sessionID)),
      latestLocationChange: (sessionID: string) =>
        run(async () => {
          const { data: [change] } = await client.message.list({
            sessionID, type: "location-switched", order: "desc", limit: 1,
          });
          if (change && change.type !== "location-switched") {
            throw new Error("OpenCode returned a non-location message for the dashboard checkpoint");
          }
          return change?.id ?? null;
        }),
      fork: (params: { sessionID: string; messageID?: string }) =>
        run(async () =>
          toV1Session(
            await client.session.fork({
              sessionID: params.sessionID,
              ...(params.messageID ? { before: params.messageID } : {}),
            }),
          ),
        ),
      revert: (params: { sessionID: string; messageID: string }) =>
        run(async () => {
          await client.session.revert.stage({
            sessionID: params.sessionID,
            messageID: params.messageID,
          });
          return toV1Session(await client.session.get({ sessionID: params.sessionID }));
        }),
    },
    config: {
      providers: () =>
        run(async () => {
          const [models, providers, defaultModel] = await Promise.all([
            client.model.list(),
            client.provider.list(),
            client.model.default(),
          ]);
          return {
            providers: toV1Providers(providers.data, models.data),
            default: defaultModel.data
              ? { [defaultModel.data.providerID]: defaultModel.data.id }
              : {},
          };
        }),
    },
    app: {
      agents: (params?: { directory?: string }) =>
        run(async () => (await client.agent.list(location(params?.directory))).data.map(toV1Agent)),
    },
    command: {
      list: (params?: { directory?: string }) =>
        run(async () => {
          const [commands, skills] = await Promise.all([
            client.command.list(location(params?.directory)),
            client.skill.list(location(params?.directory)),
          ]);
          return toV1Commands(commands.data, skills.data);
        }),
    },
    mcp: {
      status: (params?: { directory?: string }) =>
        run(async () => toV1McpStatus((await client.mcp.list(location(params?.directory))).data)),
      connect: (params: { name: string; directory?: string }) =>
        run(async () => {
          await client.mcp.connect({ server: params.name, ...location(params.directory) });
          return true;
        }),
      disconnect: (params: { name: string; directory?: string }) =>
        run(async () => {
          await client.mcp.disconnect({ server: params.name, ...location(params.directory) });
          return true;
        }),
    },
    question: {
      list: (params?: { directory?: string }) =>
        run(async () => {
          const { forms } = getEventState();
          const result = await client.form.list(location(params?.directory));
          return result.data.map((form) => {
            forms.set(form.id, form);
            return toV1Question(form);
          });
        }),
      reply: (params: { requestID: string; answers?: string[][]; sessionID?: string }) =>
        run(async () => {
          const state = getEventState();
          const form = await findForm(state.forms, params.requestID, params.sessionID);
          if (state !== getEventState()) throw new Error("OpenCode server changed");
          await client.session.form.reply({
            sessionID: form.sessionID,
            formID: form.id,
            answer: toFormAnswer(form, params.answers ?? []),
          });
          state.forms.delete(form.id);
          return true;
        }),
      reject: (params: { requestID: string; sessionID?: string }) =>
        run(async () => {
          const state = getEventState();
          const form = await findForm(state.forms, params.requestID, params.sessionID);
          if (state !== getEventState()) throw new Error("OpenCode server changed");
          await client.session.form.cancel({ sessionID: form.sessionID, formID: form.id });
          state.forms.delete(form.id);
          return true;
        }),
    },
    goal: {
      get: async (params: { sessionID: string; directory?: string }) => {
        try {
          const result = await client.rpc.call({
            rpcID: "opencode.goal",
            method: "get",
            input: { sessionID: params.sessionID },
            ...(params.directory ? { location: { directory: params.directory } } : {}),
          });
          return { data: result.output ?? null, error: undefined };
        } catch (error) {
          return { data: undefined, error: asGoalError(error, "rpc") };
        }
      },
      command: async (params: {
        sessionID: string;
        text: string;
        agent?: string;
        model?: { providerID: string; modelID: string };
        variant?: string;
        beforeDispatch?: BeforeTrackedDispatch;
      }) => {
        try {
          await applySelection(
            params.sessionID,
            params.agent,
            params.model
              ? { providerID: params.model.providerID, id: params.model.modelID }
              : undefined,
            params.variant,
          );
        } catch (error) {
          return { data: undefined, error: { name: "GoalSelectionError", cause: error } };
        }
        try {
          const begin = await params.beforeDispatch?.();
          begin?.();
          await client.session.command({
            sessionID: params.sessionID,
            name: "goal",
            text: params.text,
            delivery: "queue",
          });
          return { data: true as const, error: undefined };
        } catch (error) {
          return { data: undefined, error: asGoalError(error, "command") };
        }
      },
    },
    permission: {
      list: (params?: { directory?: string }) =>
        run(async () => {
          const { permissionSessions } = getEventState();
          const result = await client.permission.request.list(location(params?.directory));
          return result.data.map((request) => {
            permissionSessions.set(request.id, request.sessionID);
            return toV1Permission(request);
          });
        }),
      reply: (params: {
        requestID: string;
        reply?: "once" | "always" | "reject";
        message?: string;
        sessionID?: string;
      }) =>
        run(async () => {
          const { permissionSessions } = getEventState();
          const sessionID = params.sessionID ?? permissionSessions.get(params.requestID);
          if (!sessionID) {
            throw new Error(`Unknown permission request: ${params.requestID}`);
          }
          await client.permission.reply({
            sessionID,
            requestID: params.requestID,
            decision: params.reply ?? "once",
            ...(params.message ? { message: params.message } : {}),
          });
          permissionSessions.delete(params.requestID);
          return true;
        }),
    },
  };

  // The adapter implements exactly the part of the V1 client surface the bot calls.
  return adapter as unknown as OpencodeClient;
}

export interface RegisteredV2Server {
  url: string;
  username?: string;
  password?: string;
}

/**
 * The V2 background server registered for this user, with the credentials it expects, or
 * null when no registered server answers. There is one per user: a new registered server
 * replaces it.
 */
export async function findRegisteredV2Server(): Promise<RegisteredV2Server | null> {
  try {
    const endpoint = await Service.discover();
    if (!endpoint) {
      return null;
    }
    return endpoint.auth
      ? { url: endpoint.url, username: endpoint.auth.username, password: endpoint.auth.password }
      : { url: endpoint.url };
  } catch {
    return null;
  }
}
