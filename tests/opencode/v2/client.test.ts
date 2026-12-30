import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpencodeClient } from "@opencode-ai/sdk/v2";
import { isExpectedOpencodeUnavailableError } from "../../../src/utils/opencode-error.js";
import {
  __resetOpencodeServerTargetForTests,
  switchOpencodeServer,
} from "../../../src/opencode/server-target.js";
import { createTtsNotePart } from "../../../src/app/services/tts-note-service.js";

const fake = vi.hoisted(() => ({
  makeOptions: null as unknown,
  discover: vi.fn(),
  events: [] as unknown[],
  client: {
    server: { info: vi.fn() },
    session: {
      list: vi.fn(),
      get: vi.fn(),
      switchAgent: vi.fn(),
      switchModel: vi.fn(),
      prompt: vi.fn(),
      compact: vi.fn(),
      interrupt: vi.fn(),
      command: vi.fn(),
      wait: vi.fn(),
      active: vi.fn(),
      diff: vi.fn(),
      form: { reply: vi.fn(), cancel: vi.fn(), get: vi.fn() },
      inbox: { list: vi.fn(), cancel: vi.fn() },
      log: vi.fn(),
      message: { get: vi.fn() },
    },
    message: { list: vi.fn() },
    skill: { list: vi.fn() },
    form: { list: vi.fn() },
    permission: { request: { list: vi.fn() }, reply: vi.fn() },
    event: { subscribe: vi.fn() },
    location: { reload: vi.fn() },
    file: { list: vi.fn(), read: vi.fn() },
  },
}));

vi.mock("@opencode/client", () => ({
  OpenCode: {
    make: (options: unknown) => {
      fake.makeOptions = options;
      return fake.client;
    },
  },
}));

vi.mock("@opencode/client/service", () => ({
  Service: { discover: fake.discover },
}));

import {
  createV2OpencodeClient,
  findRegisteredV2Server,
  type V2ClientExtension,
} from "../../../src/opencode/v2/client.js";

const SESSION = {
  id: "ses-1",
  projectID: "project",
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 1, updated: 2 },
  title: "Session",
  agent: "build",
  model: { id: "m", providerID: "p" },
  location: { directory: "D:/repo" },
};

type TestTodo = { content: string; status: string; priority?: string; id?: string };

function todoItem(id: string, content: string): TestTodo {
  return { id, content, status: "pending", priority: "high" };
}

function todoToolPart(
  id: string,
  status: "streaming" | "running" | "completed" | "error",
  inputTodos: TestTodo[],
  resultTodos?: TestTodo[],
) {
  return {
    type: "tool",
    id,
    name: "todowrite",
    time:
      status === "streaming"
        ? { created: 1 }
        : status === "running"
          ? { created: 1, ran: 2 }
          : { created: 1, ran: 2, completed: 3 },
    state: {
      status,
      input: { todos: inputTodos },
      ...(resultTodos !== undefined ? { metadata: { todos: resultTodos } } : {}),
      ...(status === "completed" ? { content: [{ type: "text", text: "Updated todos" }] } : {}),
      ...(status === "error" ? { error: { message: "Todo write failed" } } : {}),
    },
  };
}

function assistantMessage(id: string, content: unknown[], completed = true) {
  return {
    id,
    type: "assistant",
    agent: "build",
    model: { id: "m", providerID: "p" },
    time: { created: 1, ...(completed ? { completed: 2 } : {}) },
    content,
  };
}

function createClient(): OpencodeClient {
  return createV2OpencodeClient({
    baseUrl: "http://127.0.0.1:49374",
    headers: { Authorization: "Basic abc" },
  });
}

function sessionListResponse(data: unknown[], cursor: { next?: string } = {}) {
  return {
    ok: true,
    status: 200,
    json: async () => ({ data, cursor }),
  } as unknown as Response;
}

function resetFakeClient(): void {
  const reset = (node: Record<string, unknown>) => {
    for (const value of Object.values(node)) {
      if (typeof value === "function" && "mockReset" in value) {
        (value as ReturnType<typeof vi.fn>).mockReset();
      } else if (value && typeof value === "object") {
        reset(value as Record<string, unknown>);
      }
    }
  };
  reset(fake.client as unknown as Record<string, unknown>);
  fake.client.session.get.mockResolvedValue(SESSION);
  fake.client.skill.list.mockResolvedValue({ data: [] });
}

describe("opencode/v2/client", () => {
  it("preserves typed entries for documents without changing existing path-only listings", async () => {
    const entries = [
      { path: "/p/a.txt", type: "file" },
      { path: "/p/src", type: "directory" },
    ];
    fake.client.file.list.mockResolvedValue({ data: entries });
    const client = createClient() as unknown as V2ClientExtension;
    expect((await client.file.entries({ path: "/p" })).data).toEqual(entries);
    expect((await client.file.list({ path: "/p" })).data).toEqual(["/p/a.txt", "/p/src"]);
    expect(fake.client.file.list).toHaveBeenCalledWith({ path: "/p" });
  });
  it("adapts remote V2 image bytes to the V1 binary file contract", async () => {
    fake.client.file.read.mockResolvedValueOnce(new Uint8Array([0, 1, 255]));
    const result = await createClient().file.read({ directory: "/remote/project", path: "a.png" });
    expect(result.data).toEqual({ type: "binary", encoding: "base64", content: "AAH/" });
    expect(fake.client.file.read).toHaveBeenCalledWith({
      path: "a.png",
      location: { directory: "/remote/project" },
    });
  });
  beforeEach(() => {
    resetFakeClient();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("connects with the configured URL and credentials", () => {
    createClient();

    expect(fake.makeOptions).toEqual({
      baseUrl: "http://127.0.0.1:49374",
      headers: { Authorization: "Basic abc" },
    });
  });

  it("uses the reserved prompt ID on the actual V2 request", async () => {
    const client = createClient() as unknown as V2ClientExtension;
    const beforeDispatch = vi.fn(async () => {
      expect(fake.client.session.prompt).not.toHaveBeenCalled();
    });
    fake.client.session.prompt.mockImplementation(async ({ id }: { id: string }) => ({ id }));

    const result = await client.session.promptAsync({
      sessionID: "ses-1", parts: [{ type: "text", text: "hello" }], delivery: "steer", beforeDispatch,
    });

    expect(fake.client.session.prompt).toHaveBeenCalledWith(
      expect.objectContaining({ id: result.data?.inboxID, delivery: "steer" }),
    );
    expect(beforeDispatch).toHaveBeenCalledWith(result.data?.inboxID);
    expect(result.data?.inboxID).toMatch(/^msg_/);
  });

  it("sends a TTS note as prompt text with durable metadata", async () => {
    const client = createClient() as unknown as V2ClientExtension;
    const note = "[Note: Your reply will be converted to speech.]";
    const notePart = createTtsNotePart(note);
    expect(notePart).not.toBeNull();
    fake.client.session.prompt.mockResolvedValue({ id: "msg-note" });

    await client.session.promptAsync({
      sessionID: "ses-1",
      parts: [{ type: "text", text: "hello" }, notePart!],
      delivery: "queue",
    });

    expect(fake.client.session.prompt).toHaveBeenCalledWith(
      expect.objectContaining({
        text: `hello\n${note}`,
        metadata: {
          "opencode-telegram-bot": { kind: "tts-note", version: 1, text: note },
        },
      }),
    );
  });

  it("reads only matching durable pickup and withdrawal evidence", async () => {
    const client = createClient() as unknown as V2ClientExtension;
    fake.client.session.log.mockImplementation(async function* () {
      yield { type: "session.inbox.delivered", data: { inboxID: "other" } };
      yield { type: "session.inbox.cancelled", data: { inboxID: "withdrawn" } };
      yield { type: "session.inbox.delivered", data: { inboxID: "taken" }, created: 1000, durable: { seq: 7 } };
      yield { type: "log.synced" };
    });

    expect((await client.session.inbox.receipts("ses-1", ["withdrawn", "taken", "unknown"])).data)
      .toEqual([
        { kind: "cancelled", inputId: "withdrawn" },
        { kind: "delivered", inputId: "taken", at: 1000, sequence: 7 },
      ]);
    expect(fake.client.session.log).toHaveBeenCalledWith(
      { sessionID: "ses-1", follow: false }, { signal: expect.any(AbortSignal) },
    );
  });

  it("does not reserve command tracking before preparation and gives skills their own inbox ID", async () => {
    const client = createClient() as unknown as V2ClientExtension;
    const beforeDispatch = vi.fn();
    const params = { sessionID: "ses-1", command: "inspect", beforeDispatch };
    fake.client.skill.list.mockRejectedValueOnce(new Error("not available"));
    expect((await client.session.command(params)).error).toBeInstanceOf(Error);
    expect(beforeDispatch).not.toHaveBeenCalled();

    await client.session.command(params);
    expect(beforeDispatch).toHaveBeenNthCalledWith(1);
    expect(fake.client.session.command).toHaveBeenCalledTimes(1);

    fake.client.skill.list.mockResolvedValueOnce({ data: [{ id: "inspect" }] });
    await client.session.command(params);
    expect(beforeDispatch).toHaveBeenNthCalledWith(2, expect.stringMatching(/^msg_/));
    expect(fake.client.session.prompt).toHaveBeenCalledWith(
      expect.objectContaining({ id: beforeDispatch.mock.calls[1]?.[0], skills: [{ id: "inspect" }] }),
    );
  });

  it("returns the V2 inbox identity and reads a real compaction result through that id", async () => {
    const compact = (createClient() as unknown as V2ClientExtension).session.manualCompaction;
    fake.client.session.compact.mockResolvedValue({ id: "msg_returned" });
    await expect(compact.start("ses-1", "msg_requested")).resolves.toMatchObject({ data: "msg_returned" });
    expect(fake.client.session.compact).toHaveBeenCalledWith(
      { sessionID: "ses-1", id: "msg_requested", delivery: "queue" },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    fake.client.session.inbox.list.mockResolvedValue([{ id: "msg_returned", type: "compaction" }]);
    await expect(compact.inspect("ses-1", "msg_returned")).resolves.toMatchObject({ data: "pending" });
    expect(fake.client.session.message.get).not.toHaveBeenCalled();
    fake.client.session.inbox.list.mockResolvedValue([]);
    fake.client.session.message.get.mockResolvedValue({
      type: "compaction", status: "failed", reason: "manual", error: { type: "aborted" },
    });
    await expect(compact.inspect("ses-1", "msg_returned")).resolves.toMatchObject({ data: "interrupted" });
    expect(fake.client.session.message.get).toHaveBeenCalledWith(
      { sessionID: "ses-1", messageID: "msg_returned" },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it("does not treat an unreadable promoted V2 message as absent while the session is active", async () => {
    const compact = (createClient() as unknown as V2ClientExtension).session.manualCompaction;
    fake.client.session.inbox.list.mockResolvedValue([]);
    fake.client.session.message.get.mockRejectedValue(
      Object.assign(new Error("not found"), { name: "MessageNotFoundError" }),
    );
    fake.client.session.active.mockResolvedValueOnce({ "ses-1": {} }).mockResolvedValue({});

    await expect(compact.inspect("ses-1", "msg_compaction")).resolves.toMatchObject({ data: "unverified" });
    await expect(compact.inspect("ses-1", "msg_compaction")).resolves.toMatchObject({ data: "missing" });
  });

  it("hands its options to the SDK as is, so getters on them are read per request", () => {
    let baseUrl = "http://127.0.0.1:49374";
    const options = {
      get baseUrl() {
        return baseUrl;
      },
    };
    createV2OpencodeClient(options);

    baseUrl = "http://127.0.0.1:28894";

    expect(fake.makeOptions).toBe(options);
    expect((fake.makeOptions as { baseUrl: string }).baseUrl).toBe("http://127.0.0.1:28894");
  });

  describe("findRegisteredV2Server", () => {
    it("returns the registered server with its registry credentials", async () => {
      fake.discover.mockResolvedValue({
        url: "http://127.0.0.1:28894",
        auth: { type: "basic", username: "opencode", password: "secret" },
      });

      await expect(findRegisteredV2Server()).resolves.toEqual({
        url: "http://127.0.0.1:28894",
        username: "opencode",
        password: "secret",
      });
    });

    it("returns a registered server without authentication with no credentials", async () => {
      fake.discover.mockResolvedValue({ url: "http://127.0.0.1:28894" });

      await expect(findRegisteredV2Server()).resolves.toEqual({ url: "http://127.0.0.1:28894" });
    });

    it("returns null when no registered server answers or the lookup fails", async () => {
      fake.discover.mockResolvedValueOnce(undefined);
      await expect(findRegisteredV2Server()).resolves.toBeNull();

      fake.discover.mockRejectedValueOnce(new Error("no registry"));
      await expect(findRegisteredV2Server()).resolves.toBeNull();
    });
  });

  it("reports health with the server version", async () => {
    fake.client.server.info.mockResolvedValue({ version: "2.0.16", pid: 1, urls: [], paths: {} });

    const result = await createClient().global.health();

    expect(result).toEqual({ data: { healthy: true, version: "2.0.16" }, error: undefined });
  });

  it("returns a missing session as the V1 not-found error", async () => {
    // The shape the real client throws for a declared 404: an Error named after the body's tag.
    fake.client.session.get.mockRejectedValue(
      Object.assign(new Error("Session not found: ses-x"), {
        _tag: "SessionNotFoundError",
        name: "SessionNotFoundError",
      }),
    );

    const result = await createClient().session.get({ sessionID: "ses-x" });

    expect(result.error).toEqual({
      name: "NotFoundError",
      data: { message: "Session not found: ses-x" },
    });
  });

  it("returns an undeclared 404 as the V1 not-found error", async () => {
    fake.client.session.get.mockRejectedValue(
      Object.assign(new Error("UnexpectedStatus: 404"), {
        name: "ClientError",
        reason: "UnexpectedStatus",
        cause: { status: 404 },
      }),
    );

    const result = await createClient().session.get({ sessionID: "ses-x" });

    expect(result.error).toMatchObject({ name: "NotFoundError" });
  });

  it("leaves other unexpected statuses as they are", async () => {
    const error = Object.assign(new Error("UnexpectedStatus: 500"), {
      name: "ClientError",
      reason: "UnexpectedStatus",
      cause: { status: 500 },
    });
    fake.client.session.get.mockRejectedValue(error);

    const result = await createClient().session.get({ sessionID: "ses-x" });

    expect(result.error).toBe(error);
  });

  it("keeps a transport failure recognisable as an unavailable server", async () => {
    fake.client.server.info.mockRejectedValue(
      Object.assign(new Error("Transport: fetch failed"), { name: "ClientError" }),
    );

    const result = await createClient().global.health();

    expect(isExpectedOpencodeUnavailableError(result.error)).toBe(true);
  });

  it("returns session diff entries under the file name V1 uses", async () => {
    fake.client.session.diff.mockResolvedValue([
      { file: "src/a.ts", patch: "@@", additions: 2, deletions: 1, status: "modified" },
    ]);

    const result = await createClient().session.diff({ sessionID: "ses-1" });

    expect(fake.client.session.diff).toHaveBeenCalledExactlyOnceWith({ sessionID: "ses-1" });
    expect(result.data).toEqual([
      { file: "src/a.ts", patch: "@@", additions: 2, deletions: 1, status: "modified" },
    ]);
  });

  it("reads the full dashboard range using only the first and latest delivered user messages", async () => {
    const client = createClient() as unknown as V2ClientExtension;
    const file = { file: "src/a.ts", patch: "@@", additions: 2, deletions: 1, status: "modified" };
    fake.client.message.list
      .mockResolvedValueOnce({ data: [{ id: "msg-first", type: "user" }] })
      .mockResolvedValueOnce({ data: [{ id: "msg-steered", type: "user" }] });
    fake.client.session.diff.mockResolvedValue([file]);

    expect((await client.session.dashboardDiff("ses-1")).data).toEqual([file]);
    expect(fake.client.message.list.mock.calls).toEqual([
      [{ sessionID: "ses-1", type: "user", order: "asc", limit: 1 }],
      [{ sessionID: "ses-1", type: "user", order: "desc", limit: 1 }],
    ]);
    expect(fake.client.session.diff).toHaveBeenCalledExactlyOnceWith({
      sessionID: "ses-1", from: "msg-first", to: "msg-steered", context: 0,
    });
  });

  it("returns an empty dashboard diff when the session has no user turns", async () => {
    const client = createClient() as unknown as V2ClientExtension;
    fake.client.message.list.mockResolvedValue({ data: [] });

    expect((await client.session.dashboardDiff("ses-1")).data).toEqual([]);
    expect(fake.client.session.diff).not.toHaveBeenCalled();
  });

  it("uses the same bound twice for one user turn and preserves an empty response", async () => {
    const client = createClient() as unknown as V2ClientExtension;
    fake.client.message.list.mockResolvedValue({ data: [{ id: "msg-only", type: "user" }] });
    fake.client.session.diff.mockResolvedValue([]);

    expect((await client.session.dashboardDiff("ses-1")).data).toEqual([]);
    expect(fake.client.session.diff).toHaveBeenCalledExactlyOnceWith({
      sessionID: "ses-1", from: "msg-only", to: "msg-only", context: 0,
    });
  });

  it("distinguishes the cross-location rejection from other validation errors", async () => {
    const client = createClient() as unknown as V2ClientExtension;
    fake.client.message.list.mockResolvedValue({ data: [{ id: "msg-user", type: "user" }] });
    const invalidRange = Object.assign(new Error("A different validation error"), {
      name: "InvalidRequestError", field: "to",
    });
    fake.client.session.diff
      .mockRejectedValueOnce(Object.assign(new Error("Turn range spans a location change"), {
        name: "InvalidRequestError", field: "to",
      }))
      .mockRejectedValueOnce(invalidRange);

    expect(await client.session.dashboardDiff("ses-1")).toEqual({ data: null, error: undefined });
    expect((await client.session.dashboardDiff("ses-1")).error).toBe(invalidRange);
  });

  it("leaves a failed history lookup as an ordinary error", async () => {
    const client = createClient() as unknown as V2ClientExtension;
    const offline = new Error("offline");
    fake.client.message.list.mockRejectedValue(offline);

    expect((await client.session.dashboardDiff("ses-1")).error).toBe(offline);
    expect(fake.client.session.diff).not.toHaveBeenCalled();
  });

  it("reads a durable location-change checkpoint without loading the transcript", async () => {
    const client = createClient() as unknown as V2ClientExtension;
    fake.client.message.list
      .mockResolvedValueOnce({ data: [{ id: "msg-move", type: "location-switched" }] })
      .mockResolvedValueOnce({ data: [] });

    expect((await client.session.latestLocationChange("ses-1")).data).toBe("msg-move");
    expect(fake.client.message.list).toHaveBeenCalledExactlyOnceWith({
      sessionID: "ses-1", type: "location-switched", order: "desc", limit: 1,
    });
    expect((await client.session.latestLocationChange("ses-1")).data).toBeNull();
  });

  it("switches the session model before admitting a prompt with queue delivery", async () => {
    fake.client.session.prompt.mockResolvedValue({ id: "msg-user" });

    const result = await createClient().session.promptAsync({
      sessionID: "ses-1",
      agent: "build",
      model: { providerID: "p2", modelID: "m2" },
      variant: "high",
      parts: [
        { type: "text", text: "Look" },
        { type: "file", mime: "image/png", filename: "a.png", url: "data:image/png;base64,AAA" },
      ],
    });

    expect(result.error).toBeUndefined();
    expect(fake.client.session.switchAgent).not.toHaveBeenCalled();
    expect(fake.client.session.switchModel).toHaveBeenCalledWith({
      sessionID: "ses-1",
      model: { providerID: "p2", id: "m2", variant: "high" },
    });
    expect(fake.client.session.prompt).toHaveBeenCalledWith({
      sessionID: "ses-1",
      text: "Look",
      files: [{ uri: "data:image/png;base64,AAA", name: "a.png" }],
      delivery: "queue",
    });
  });

  it.each(["Fix tests", "resume"])(
    "commits the selected agent/model/variant before goal %s without changing command input",
    async (text) => {
      const client = createClient() as unknown as V2ClientExtension;
      const result = await client.goal.command({
        sessionID: "ses-1",
        text,
        agent: "plan",
        model: { providerID: "selected", modelID: "chosen" },
        variant: "high",
      });
      expect(result).toEqual({ data: true, error: undefined });
      expect(fake.client.session.switchAgent).toHaveBeenCalledExactlyOnceWith({
        sessionID: "ses-1",
        agent: "plan",
      });
      expect(fake.client.session.switchModel).toHaveBeenCalledExactlyOnceWith({
        sessionID: "ses-1",
        model: { providerID: "selected", id: "chosen", variant: "high" },
      });
      expect(fake.client.session.command).toHaveBeenCalledExactlyOnceWith({
        sessionID: "ses-1",
        name: "goal",
        text,
        delivery: "queue",
      });
      expect(fake.client.session.switchAgent.mock.invocationCallOrder[0]!).toBeLessThan(
        fake.client.session.switchModel.mock.invocationCallOrder[0]!,
      );
      expect(fake.client.session.switchModel.mock.invocationCallOrder[0]!).toBeLessThan(
        fake.client.session.command.mock.invocationCallOrder[0]!,
      );
      expect(fake.client.session.prompt).not.toHaveBeenCalled();
    },
  );

  it.each([undefined, "default"])(
    "uses ordinary selection semantics for goal variant %s",
    async (variant) => {
      const client = createClient() as unknown as V2ClientExtension;
      await client.goal.command({
        sessionID: "ses-1",
        text: "Fix tests",
        model: { providerID: "p2", modelID: "m2" },
        ...(variant ? { variant } : {}),
      });
      expect(fake.client.session.switchModel).toHaveBeenCalledExactlyOnceWith({
        sessionID: "ses-1",
        model: { providerID: "p2", id: "m2", ...(variant ? { variant } : {}) },
      });
    },
  );

  it.each(["pause", "clear"])("does not switch selection for goal %s", async (text) => {
    const client = createClient() as unknown as V2ClientExtension;
    await client.goal.command({ sessionID: "ses-1", text });
    expect(fake.client.session.get).not.toHaveBeenCalled();
    expect(fake.client.session.switchModel).not.toHaveBeenCalled();
    expect(fake.client.session.switchAgent).not.toHaveBeenCalled();
    expect(fake.client.session.command).toHaveBeenCalledExactlyOnceWith({
      sessionID: "ses-1",
      name: "goal",
      text,
      delivery: "queue",
    });
  });

  it.each(["switchAgent", "switchModel"] as const)(
    "does not dispatch goal or call it unsupported after %s fails",
    async (method) => {
      const client = createClient() as unknown as V2ClientExtension;
      const error = Object.assign(new Error("UnexpectedStatus: 500"), { name: "ClientError" });
      fake.client.session[method].mockRejectedValue(error);
      const result = await client.goal.command({
        sessionID: "ses-1",
        text: "Fix tests",
        agent: "plan",
        model: { providerID: "p2", modelID: "m2" },
      });
      expect(result.error).toEqual({ name: "GoalSelectionError", cause: error });
      expect(fake.client.session.command).not.toHaveBeenCalled();
    },
  );

  it("still reports an actual absent goal command as unsupported", async () => {
    fake.client.session.command.mockRejectedValue(
      Object.assign(new Error("Command not found: goal"), { name: "CommandNotFoundError" }),
    );
    const client = createClient() as unknown as V2ClientExtension;
    const result = await client.goal.command({ sessionID: "ses-1", text: "resume" });
    expect(result.error).toMatchObject({ name: "GoalUnsupportedError" });
  });

  it("sends a prompt with the requested delivery and returns the inbox id it waits under", async () => {
    fake.client.session.prompt.mockResolvedValue({ id: "msg-inbox-1" });
    const client = createClient() as unknown as V2ClientExtension;

    const result = await client.session.promptAsync({
      sessionID: "ses-1",
      parts: [{ type: "text", text: "Also check the tests" }],
      delivery: "steer",
    });

    expect(result).toEqual({ data: { inboxID: "msg-inbox-1" }, error: undefined });
    expect(fake.client.session.prompt).toHaveBeenCalledWith({
      sessionID: "ses-1",
      text: "Also check the tests",
      delivery: "steer",
    });
  });

  it("lists the ids still waiting in the session inbox", async () => {
    fake.client.session.inbox.list.mockResolvedValue([
      { id: "msg-a", type: "user", delivery: "steer" },
      { id: "msg-b", type: "user", delivery: "queue" },
    ]);
    const client = createClient() as unknown as V2ClientExtension;

    const result = await client.session.inbox.list({ sessionID: "ses-1" });

    expect(result.data).toEqual(["msg-a", "msg-b"]);
    expect(fake.client.session.inbox.list).toHaveBeenCalledWith({ sessionID: "ses-1" });
  });

  it("cancels a waiting inbox message", async () => {
    fake.client.session.inbox.cancel.mockResolvedValue(undefined);
    const client = createClient() as unknown as V2ClientExtension;

    const result = await client.session.inbox.cancel({ sessionID: "ses-1", inboxID: "msg-a" });

    expect(result).toEqual({ data: true, error: undefined });
    expect(fake.client.session.inbox.cancel).toHaveBeenCalledWith({
      sessionID: "ses-1",
      inboxID: "msg-a",
    });
  });

  it("reloads the server configuration", async () => {
    fake.client.location.reload.mockResolvedValue(undefined);
    const client = createClient() as unknown as V2ClientExtension;

    const result = await client.location.reload();

    expect(result).toEqual({ data: true, error: undefined });
    expect(fake.client.location.reload).toHaveBeenCalledOnce();
  });

  it("lists a folder through the server without loading a location for it", async () => {
    fake.client.file.list.mockResolvedValue({
      location: { directory: "D:/repo" },
      data: [
        { path: "..\\app\\", type: "directory" },
        { path: "README.md", type: "file" },
      ],
    });
    const client = createClient() as unknown as V2ClientExtension;

    const result = await client.file.list({ path: "D:\\Projects" });

    expect(result).toEqual({ data: ["..\\app\\", "README.md"], error: undefined });
    expect(fake.client.file.list).toHaveBeenCalledWith({ path: "D:\\Projects" });
  });

  it("passes a failed folder listing through with its status", async () => {
    const error = Object.assign(new Error("500"), {
      name: "ClientError",
      reason: "UnexpectedStatus",
      cause: { status: 500 },
    });
    fake.client.file.list.mockRejectedValue(error);
    const client = createClient() as unknown as V2ClientExtension;

    const result = await client.file.list({ path: "D:\\Gone" });

    expect(result).toEqual({ data: undefined, error });
  });

  it("reports a rejected reload as the call's error", async () => {
    const error = new Error("Invalid config");
    fake.client.location.reload.mockRejectedValue(error);
    const client = createClient() as unknown as V2ClientExtension;

    const result = await client.location.reload();

    expect(result).toEqual({ data: undefined, error });
  });

  it("reports a refused admission as the call's error", async () => {
    fake.client.session.command.mockRejectedValue(
      Object.assign(new Error("Command not found: nope"), { name: "CommandNotFoundError" }),
    );

    const result = await createClient().session.command({
      sessionID: "ses-1",
      command: "nope",
      arguments: "",
    });

    expect(result.error).toBeDefined();
  });

  it("waits for the run and returns the model reply to a blocking prompt", async () => {
    fake.client.session.prompt.mockResolvedValue({ id: "msg-user" });
    fake.client.session.wait.mockResolvedValue(undefined);
    fake.client.message.list.mockResolvedValue({
      data: [
        { id: "msg-idle", type: "idle", time: { created: 4 } },
        {
          id: "msg-a",
          type: "assistant",
          agent: "build",
          model: { id: "m", providerID: "p" },
          time: { created: 2, completed: 3 },
          content: [{ type: "text", text: '{"kind":"once"}' }],
        },
        { id: "msg-user", type: "user", text: "parse", time: { created: 1 } },
      ],
      cursor: {},
    });

    const result = await createClient().session.prompt({
      sessionID: "ses-1",
      system: "You are a parser.",
      parts: [{ type: "text", text: "every day" }],
    });

    expect(fake.client.session.prompt).toHaveBeenCalledWith(
      expect.objectContaining({ text: "You are a parser.\n\nevery day" }),
    );
    expect(fake.client.session.wait).toHaveBeenCalledWith({ sessionID: "ses-1" });
    expect(result.data?.info.id).toBe("msg-a");
    expect(result.data?.parts).toEqual([
      expect.objectContaining({ type: "text", text: '{"kind":"once"}' }),
    ]);
  });

  it("reads every page of the session list when no limit is asked for", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request, _init?: RequestInit) => {
      const url = new URL(String(input));
      return url.searchParams.has("cursor")
        ? sessionListResponse([{ ...SESSION, id: "ses-2" }])
        : sessionListResponse([SESSION], { next: "cursor-1" });
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await createClient().session.list({ directory: "D:/repo", roots: true });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const firstUrl = new URL(String(fetchMock.mock.calls[0]![0]));
    expect(firstUrl.pathname).toBe("/api/session");
    expect(Object.fromEntries(firstUrl.searchParams)).toEqual({
      limit: "100",
      order: "desc",
      archived: "false",
      directory: "D:/repo",
      parentID: "null",
    });
    expect(fetchMock.mock.calls[0]![1]).toEqual({ headers: { Authorization: "Basic abc" } });
    const secondUrl = new URL(String(fetchMock.mock.calls[1]![0]));
    expect(Object.fromEntries(secondUrl.searchParams)).toEqual({
      limit: "100",
      cursor: "cursor-1",
    });
    expect(result.data?.map((session) => session.id)).toEqual(["ses-1", "ses-2"]);
  });

  it("loads unarchived global roots by project and then by opaque cursor", async () => {
    const globalSession = { ...SESSION, projectID: "global" };
    const fetchMock = vi.fn(async (input: URL) =>
      input.searchParams.has("cursor")
        ? sessionListResponse([{ ...globalSession, id: "ses-2" }])
        : sessionListResponse([globalSession], { next: "global-page" }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const client = createClient() as unknown as V2ClientExtension;

    const first = await client.session.listProjectRoots({ project: "global" });
    const second = await client.session.listProjectRoots({ project: "global", cursor: "global-page" });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(Object.fromEntries(fetchMock.mock.calls[0]![0].searchParams)).toEqual({
      limit: "100",
      project: "global",
      order: "desc",
      parentID: "null",
      archived: "false",
    });
    expect(Object.fromEntries(fetchMock.mock.calls[1]![0].searchParams)).toEqual({
      limit: "100",
      cursor: "global-page",
    });
    expect(first.data).toMatchObject({
      next: "global-page",
      sessions: [{ id: "ses-1", projectID: "global" }],
    });
    expect(second.data).toMatchObject({
      next: undefined,
      sessions: [{ id: "ses-2", projectID: "global" }],
    });
  });

  it("still lists archived sessions when discovering project directories", async () => {
    const archived = { ...SESSION, time: { ...SESSION.time, archived: 3 } };
    fake.client.session.list.mockResolvedValue({ data: [archived], cursor: {} });
    const client = createClient() as unknown as V2ClientExtension;

    const result = await client.session.listIncludingArchived({ limit: 1000 });

    expect(fake.client.session.list).toHaveBeenCalledExactlyOnceWith({ order: "desc", limit: 1000 });
    expect(result.data).toMatchObject([
      { id: archived.id, directory: "D:/repo", time: { archived: 3 } },
    ]);
  });

  it("keeps reading session pages until the server runs out of them", async () => {
    const pageCount = 60;
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input));
      const cursor = url.searchParams.get("cursor");
      const page = cursor ? Number(cursor.split("-")[1]) : 0;
      return sessionListResponse(
        [{ ...SESSION, id: `ses-${page}` }],
        page + 1 < pageCount ? { next: `page-${page + 1}` } : {},
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await createClient().session.list({ directory: "D:/repo", roots: true });

    expect(fetchMock).toHaveBeenCalledTimes(pageCount);
    expect(result.data).toHaveLength(pageCount);
  });

  it("stops reading session pages when the server repeats a cursor", async () => {
    const fetchMock = vi.fn(async (_input: string | URL | Request) =>
      sessionListResponse([SESSION], { next: "cursor-1" }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await createClient().session.list({ directory: "D:/repo", roots: true });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result.data).toHaveLength(2);
  });

  it("stops reading session pages when cursors cycle instead of repeating directly", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input));
      const cursor = url.searchParams.get("cursor");
      return sessionListResponse([SESSION], { next: cursor === "a" ? "b" : "a" });
    });
    vi.stubGlobal("fetch", fetchMock);

    await createClient().session.list({ directory: "D:/repo", roots: true });

    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("keeps the session list to one request when a limit is asked for", async () => {
    const fetchMock = vi.fn(async (_input: string | URL | Request) =>
      sessionListResponse([SESSION], { next: "cursor-1" }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await createClient().session.list({
      directory: "D:/repo",
      limit: 11,
      roots: true,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const url = new URL(String(fetchMock.mock.calls[0]![0]));
    expect(Object.fromEntries(url.searchParams)).toEqual({
      order: "desc",
      archived: "false",
      directory: "D:/repo",
      limit: "11",
      parentID: "null",
    });
    expect(result.data).toHaveLength(1);
  });

  it("excludes archived sessions from the recent/global session list", async () => {
    const fetchMock = vi.fn(async (_input: string | URL | Request) =>
      sessionListResponse([SESSION]),
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await createClient().experimental.session.list({
      roots: true,
      limit: 5,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const url = new URL(String(fetchMock.mock.calls[0]![0]));
    expect(Object.fromEntries(url.searchParams)).toEqual({
      order: "desc",
      archived: "false",
      limit: "5",
      parentID: "null",
    });
    expect(result.data).toHaveLength(1);
  });

  it.each(["/opencode", "/opencode/"])("keeps the session list URL prefix %s", async (prefix) => {
    const fetchMock = vi.fn(async (url: URL) =>
      url.pathname === "/opencode/api/session"
        ? sessionListResponse([SESSION])
        : new Response(null, { status: 404 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const client = createV2OpencodeClient({ baseUrl: `https://proxy.example${prefix}` });

    const result = await client.session.list({ limit: 1 });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.data).toMatchObject([{ id: SESSION.id }]);
  });

  it("caps the message request at the server's maximum page size", async () => {
    fake.client.message.list.mockResolvedValue({ data: [], cursor: {} });
    const client = createClient();

    await client.session.messages({ sessionID: "ses-1", limit: 100 });
    expect(fake.client.message.list).toHaveBeenLastCalledWith({
      sessionID: "ses-1",
      limit: 200,
      order: "desc",
    });

    await client.session.messages({ sessionID: "ses-1", limit: 20 });
    expect(fake.client.message.list).toHaveBeenLastCalledWith({
      sessionID: "ses-1",
      limit: 60,
      order: "desc",
    });
  });

  it("returns the result todos of the newest completed todowrite call", async () => {
    const inputTodos = [todoItem("input", "Before write")];
    const resultTodos = [todoItem("result", "After write")];
    fake.client.message.list.mockResolvedValue({
      data: [
        assistantMessage("msg-1", [todoToolPart("call-1", "completed", inputTodos, resultTodos)]),
      ],
      cursor: {},
    });

    const result = await createClient().session.todo({ sessionID: "ses-1", directory: "D:/repo" });

    expect(result).toEqual({ data: resultTodos, error: undefined });
    expect(fake.client.message.list).toHaveBeenCalledExactlyOnceWith({
      sessionID: "ses-1",
      type: "assistant",
      order: "desc",
      limit: 50,
      location: { directory: "D:/repo" },
    });
  });

  it("passes the todo request signal to V2 message listing", async () => {
    const signal = new AbortController().signal;
    fake.client.message.list.mockResolvedValue({ data: [], cursor: {} });

    await createClient().session.todo({ sessionID: "ses-1" }, { signal });

    expect(fake.client.message.list).toHaveBeenCalledWith(
      {
        sessionID: "ses-1",
        type: "assistant",
        order: "desc",
        limit: 50,
      },
      { signal },
    );
  });

  it("returns input todos while the newest todowrite call is running", async () => {
    const inputTodos = [todoItem("input", "Current list")];
    const staleMetadataTodos = [todoItem("metadata", "Stale result")];
    fake.client.message.list.mockResolvedValue({
      data: [
        assistantMessage("msg-1", [
          todoToolPart("call-1", "running", inputTodos, staleMetadataTodos),
        ]),
      ],
      cursor: {},
    });

    const result = await createClient().session.todo({ sessionID: "ses-1" });

    expect(result.data).toEqual(inputTodos);
  });

  it("returns result metadata from a failed todowrite call", async () => {
    const resultTodos = [todoItem("result", "Retained after failure")];
    fake.client.message.list.mockResolvedValue({
      data: [assistantMessage("msg-1", [todoToolPart("call-1", "error", [], resultTodos)])],
      cursor: {},
    });

    const result = await createClient().session.todo({ sessionID: "ses-1" });

    expect(result.data).toEqual(resultTodos);
  });

  it("keeps V2 todo items that only include content and status", async () => {
    fake.client.message.list.mockResolvedValue({
      data: [
        assistantMessage("msg-1", [
          todoToolPart("call-1", "completed", [], [
            { content: "Todo without V1-only fields", status: "in_progress" },
          ]),
        ]),
      ],
      cursor: {},
    });

    const result = await createClient().session.todo({ sessionID: "ses-1" });

    expect(result.data).toEqual([
      {
        content: "Todo without V1-only fields",
        status: "in_progress",
        priority: "",
        id: "",
      },
    ]);
  });

  it("falls back to an earlier list when the newest todowrite is still streaming", async () => {
    const earlierTodos = [todoItem("earlier", "Previous list")];
    fake.client.message.list.mockResolvedValue({
      data: [
        assistantMessage("msg-new", [todoToolPart("call-new", "streaming", [])], false),
        assistantMessage("msg-old", [todoToolPart("call-old", "completed", [], earlierTodos)]),
      ],
      cursor: {},
    });

    const result = await createClient().session.todo({ sessionID: "ses-1" });

    expect(result.data).toEqual(earlierTodos);
  });

  it("falls back to an earlier todowrite part in the same message when the newest is streaming", async () => {
    const earlierTodos = [todoItem("earlier", "Previous list")];
    fake.client.message.list.mockResolvedValue({
      data: [
        assistantMessage("msg-1", [
          todoToolPart("call-earlier", "completed", [], earlierTodos),
          todoToolPart("call-new", "streaming", []),
        ]),
      ],
      cursor: {},
    });

    const result = await createClient().session.todo({ sessionID: "ses-1" });

    expect(result.data).toEqual(earlierTodos);
  });

  it("falls back to an earlier list when the newest errored todowrite has no result list", async () => {
    const earlierTodos = [todoItem("earlier", "Previous list")];
    fake.client.message.list.mockResolvedValue({
      data: [
        assistantMessage("msg-new", [todoToolPart("call-new", "error", [])]),
        assistantMessage("msg-old", [todoToolPart("call-old", "completed", [], earlierTodos)]),
      ],
      cursor: {},
    });

    const result = await createClient().session.todo({ sessionID: "ses-1" });

    expect(result.data).toEqual(earlierTodos);
  });

  it("keeps an explicit empty todo list instead of falling back to an older list", async () => {
    const olderTodos = [todoItem("older", "Older list")];
    fake.client.message.list.mockResolvedValue({
      data: [
        assistantMessage("msg-new", [todoToolPart("call-new", "running", [])], false),
        assistantMessage("msg-old", [todoToolPart("call-old", "completed", [], olderTodos)]),
      ],
      cursor: {},
    });

    const result = await createClient().session.todo({ sessionID: "ses-1" });

    expect(result.data).toEqual([]);
  });

  it("prefers the todowrite call in the newest assistant message", async () => {
    const newestTodos = [todoItem("new", "Newest list")];
    const olderTodos = [todoItem("old", "Older list")];
    fake.client.message.list.mockResolvedValue({
      data: [
        assistantMessage("msg-new", [todoToolPart("call-new", "completed", [], newestTodos)]),
        assistantMessage("msg-old", [todoToolPart("call-old", "completed", [], olderTodos)]),
      ],
      cursor: {},
    });

    const result = await createClient().session.todo({ sessionID: "ses-1" });

    expect(result.data).toEqual(newestTodos);
  });

  it("finds the latest todo list behind 200 newer assistant messages", async () => {
    const todos = [todoItem("old", "Still open")];
    for (let page = 1; page <= 4; page++) {
      fake.client.message.list.mockResolvedValueOnce({
        data: Array.from({ length: 50 }, (_, index) => assistantMessage(`msg-${page}-${index}`, [])),
        cursor: { next: `cursor-${page}` },
      });
    }
    fake.client.message.list.mockResolvedValueOnce({
      data: [assistantMessage("msg-old", [todoToolPart("call-old", "completed", [], todos)])],
      cursor: { next: "cursor-5" },
    });

    const result = await createClient().session.todo({ sessionID: "ses-1" });

    expect(result.data).toEqual(todos);
    expect(fake.client.message.list).toHaveBeenCalledTimes(5);
    expect(fake.client.message.list).toHaveBeenNthCalledWith(1, {
      sessionID: "ses-1",
      type: "assistant",
      order: "desc",
      limit: 50,
    });
    expect(fake.client.message.list).toHaveBeenNthCalledWith(5, {
      sessionID: "ses-1",
      type: "assistant",
      cursor: "cursor-4",
      limit: 50,
    });
  });

  it("stops looking for todos when the signal is aborted between pages", async () => {
    const controller = new AbortController();
    fake.client.message.list.mockImplementationOnce(async () => {
      controller.abort();
      return { data: [], cursor: { next: "cursor-1" } };
    });

    const result = await createClient().session.todo(
      { sessionID: "ses-1" },
      { signal: controller.signal },
    );

    expect(result.data).toBeUndefined();
    expect(result.error).toMatchObject({ name: "AbortError" });
    expect(fake.client.message.list).toHaveBeenCalledTimes(1);
  });

  it("reports an incomplete read when OpenCode repeats a todo history cursor", async () => {
    fake.client.message.list.mockResolvedValue({ data: [], cursor: { next: "cursor-1" } });

    const result = await createClient().session.todo({ sessionID: "ses-1" });

    expect(result.data).toBeUndefined();
    expect(result.error).toMatchObject({ message: expect.stringContaining("repeated cursor") });
    expect(fake.client.message.list).toHaveBeenCalledTimes(2);
  });

  it("runs a skill through a prompt and other commands through the command endpoint", async () => {
    fake.client.skill.list.mockResolvedValue({ data: [{ id: "review", name: "Review" }] });
    const client = createClient();

    await client.session.command({ sessionID: "ses-1", command: "review", arguments: "branch" });
    await client.session.command({ sessionID: "ses-1", command: "init", arguments: "" });

    expect(fake.client.session.prompt).toHaveBeenCalledWith({
      sessionID: "ses-1",
      text: "branch",
      skills: [{ id: "review" }],
      delivery: "queue",
    });
    expect(fake.client.session.command).toHaveBeenCalledWith({
      sessionID: "ses-1",
      name: "init",
      text: "",
      delivery: "queue",
    });
  });

  it("lists pending forms by directory and answers them per session", async () => {
    fake.client.form.list.mockResolvedValue({
      data: [
        {
          id: "form-1",
          sessionID: "ses-1",
          title: "Go?",
          fields: [{ key: "go", type: "boolean", title: "Go?" }],
        },
      ],
    });
    const client = createClient();

    const listed = await client.question.list({ directory: "D:/repo" });
    await client.question.reply({ requestID: "form-1", answers: [["true"]] });

    expect(fake.client.form.list).toHaveBeenCalledWith({ location: { directory: "D:/repo" } });
    expect(listed.data?.[0]).toMatchObject({ id: "form-1", sessionID: "ses-1" });
    expect(fake.client.session.form.reply).toHaveBeenCalledWith({
      sessionID: "ses-1",
      formID: "form-1",
      answer: { go: true },
    });
  });

  it("answers a listed permission in its own session", async () => {
    fake.client.permission.request.list.mockResolvedValue({
      data: [{ id: "perm-1", sessionID: "ses-2", action: "edit", resources: ["a.ts"] }],
    });
    const client = createClient();

    await client.permission.list({ directory: "D:/repo" });
    const result = await client.permission.reply({ requestID: "perm-1", reply: "reject" });

    expect(result.error).toBeUndefined();
    expect(fake.client.permission.reply).toHaveBeenCalledWith({
      sessionID: "ses-2",
      requestID: "perm-1",
      decision: "reject",
    });
  });

  it("maps active sessions into the V1 busy status map", async () => {
    fake.client.session.active.mockResolvedValue({ "ses-1": { type: "running" } });

    const result = await createClient().session.status({ directory: "D:/repo" });

    expect(result.data).toEqual({ "ses-1": { type: "busy" } });
  });

  it("serves the translated stream on both event entry points", async () => {
    fake.client.event.subscribe.mockImplementation(() =>
      (async function* () {
        yield { id: "evt-1", type: "server.connected", data: {} };
        yield {
          id: "evt-2",
          type: "session.execution.started",
          data: { sessionID: "ses-1" },
          location: { directory: "D:/repo" },
        };
      })(),
    );
    const client = createClient() as unknown as {
      global: {
        event: () => Promise<{
          stream: AsyncIterable<{ directory?: string; payload: { type: string } }>;
        }>;
      };
      event: { subscribe: () => Promise<{ stream: AsyncIterable<{ type: string }> }> };
    };

    const globalEvents = [];
    for await (const envelope of (await client.global.event()).stream) {
      globalEvents.push(envelope);
    }
    const projectEvents = [];
    for await (const item of (await client.event.subscribe()).stream) {
      projectEvents.push(item.type);
    }

    expect(globalEvents.map((envelope) => envelope.payload.type)).toEqual([
      "server.connected",
      "session.status",
    ]);
    expect(globalEvents[1]?.directory).toBe("D:/repo");
    expect(projectEvents).toEqual(["server.connected", "session.status"]);
  });

  it.each(["same server", "replacement server"])(
    "keeps a waiting prompt on reconnect only for the same server: %s",
    async (target) => {
      const located = { location: { directory: "D:/repo" } };
      fake.client.event.subscribe
        .mockImplementationOnce(() =>
          (async function* () {
            yield { id: "evt-1", type: "server.connected", data: {} };
            yield {
              id: "evt-2",
              type: "session.inbox.enqueued",
              data: {
                sessionID: "ses-1",
                inboxID: "msg-user",
                item: { type: "user", payload: { text: "hello" }, delivery: "steer" },
              },
              ...located,
            };
          })(),
        )
        .mockImplementationOnce(() =>
          (async function* () {
            yield { id: "evt-3", type: "server.connected", data: {} };
            yield {
              id: "evt-4",
              created: 2000,
              durable: { aggregateID: "ses-1", seq: 6, version: 1 },
              type: "session.inbox.delivered",
              data: { sessionID: "ses-1", inboxID: "msg-user" },
              ...located,
            };
          })(),
        );
      const client = createClient() as unknown as {
        global: {
          event: () => Promise<{ stream: AsyncIterable<{ payload: { type: string } }> }>;
        };
      };
      const read = async () => {
        const events = [];
        for await (const envelope of (await client.global.event()).stream) {
          events.push(envelope.payload);
        }
        return events;
      };

      await read();
      if (target === "replacement server") {
        switchOpencodeServer({ url: "http://127.0.0.1:65432" });
        try {
          expect((await read()).map((item) => item.type)).toEqual(["server.connected", "prompt_inbox.receipt"]);
        } finally {
          __resetOpencodeServerTargetForTests();
        }
        return;
      }

      const afterReconnect = await read();
      expect(afterReconnect.map((item) => item.type)).toEqual([
        "server.connected",
        "prompt_inbox.receipt",
        "message.updated",
        "message.part.updated",
      ]);
      expect(afterReconnect[2]).toMatchObject({
        properties: { info: { id: "msg-user", role: "user" } },
      });
    },
  );

  describe("server restart mark", () => {
    type ConnectClient = {
      global: {
        event: () => Promise<{
          stream: AsyncIterable<{ payload: { type: string; properties: object } }>;
        }>;
      };
    };

    async function connect(client: ConnectClient): Promise<object | undefined> {
      for await (const envelope of (await client.global.event()).stream) {
        if (envelope.payload.type === "server.connected") {
          return envelope.payload.properties;
        }
      }
      return undefined;
    }

    beforeEach(() => {
      fake.client.event.subscribe.mockImplementation(() =>
        (async function* () {
          yield { id: "evt-1", type: "server.connected", data: {} };
        })(),
      );
    });

    it("leaves the first connection unmarked, then marks the same and another server", async () => {
      const client = createClient() as unknown as ConnectClient;
      fake.client.server.info.mockResolvedValue({ version: "2.0.18", pid: 100 });

      expect(await connect(client)).toEqual({});
      expect(await connect(client)).toEqual({ restarted: false });

      fake.client.server.info.mockResolvedValue({ version: "2.0.18", pid: 200 });
      expect(await connect(client)).toEqual({ restarted: true });
    });

    it("leaves the connection unmarked when the server does not tell who it is", async () => {
      const client = createClient() as unknown as ConnectClient;
      fake.client.server.info.mockResolvedValue({ version: "2.0.18", pid: 100 });
      await connect(client);

      fake.client.server.info.mockRejectedValue(new Error("down"));

      expect(await connect(client)).toEqual({});
    });

    it("compares nothing against a server it could not identify", async () => {
      const client = createClient() as unknown as ConnectClient;
      fake.client.server.info.mockResolvedValue({ version: "2.0.18", pid: 100 });
      await connect(client);
      fake.client.server.info.mockRejectedValueOnce(new Error("down"));
      await connect(client);

      fake.client.server.info.mockResolvedValue({ version: "2.0.18", pid: 200 });

      expect(await connect(client)).toEqual({});
      expect(await connect(client)).toEqual({ restarted: false });
    });
  });
});
