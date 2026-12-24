import { createOpencodeClient } from "@opencode-ai/sdk/v2";
import { config, type OpencodeServerVersion } from "../config.js";
import { getActiveOpencodeServer, type OpencodeServerTarget } from "./server-target.js";
import {
  createV2OpencodeClient,
  findRegisteredV2Server,
  type RegisteredV2Server,
  type V2ClientExtension,
} from "./v2/client.js";

const PROBE_TIMEOUT_MS = 5000;

const getAuth = (server: OpencodeServerTarget) => {
  if (!server.password) {
    return undefined;
  }
  const credentials = `${server.username ?? ""}:${server.password}`;
  return `Basic ${Buffer.from(credentials).toString("base64")}`;
};

const authHeaders = (
  server: OpencodeServerTarget = getActiveOpencodeServer(),
): Record<string, string> | undefined => {
  const auth = getAuth(server);
  return auth ? { Authorization: auth } : undefined;
};

/** The API version the bot was configured for; there is no detection or switching. */
export const opencodeServerVersion: OpencodeServerVersion =
  config.opencode.serverVersion === "v2" ? "v2" : "v1";

function createClient() {
  if (opencodeServerVersion === "v2") {
    // Read on every request, so the client follows a switch to another server.
    return createV2OpencodeClient({
      get baseUrl() {
        return getActiveOpencodeServer().url;
      },
      get headers() {
        return authHeaders() ?? {};
      },
    });
  }
  return createOpencodeClient({
    baseUrl: config.opencode.apiUrl,
    headers: authHeaders(),
  });
}

export const opencodeClient = createClient();

/** The V2-only operations of the same client; use only when `opencodeServerVersion` is "v2". */
export const opencodeV2Client = opencodeClient as unknown as V2ClientExtension;

export type InboxReceipt =
  | { kind: "delivered"; inputId: string; at: number; sequence: number }
  | { kind: "cancelled"; inputId: string };

/** Run just before dispatch. A caller-supplied V2 inbox ID can be verified after a lost ack. */
export type BeforeTrackedDispatch = (inputId?: string) => Promise<(() => void) | void>;

export function submitTrackedV2Prompt(
  params: Parameters<V2ClientExtension["session"]["promptAsync"]>[0],
  beforeDispatch: BeforeTrackedDispatch,
) {
  return opencodeV2Client.session.promptAsync({ ...params, beforeDispatch });
}

export async function submitTrackedCommand(
  params: Parameters<typeof opencodeClient.session.command>[0] & { command: string },
  beforeDispatch: BeforeTrackedDispatch,
) {
  if (opencodeServerVersion === "v2") {
    return opencodeV2Client.session.command({ ...params, beforeDispatch });
  }
  const begin = await beforeDispatch();
  begin?.();
  return opencodeClient.session.command(params);
}

/** An absent receipt is unresolved, not evidence that an input was cancelled. */
export function readInboxReceipts(sessionId: string, inputIds: string[]) {
  return opencodeServerVersion === "v2"
    ? opencodeV2Client.session.inbox.receipts(sessionId, inputIds)
    : Promise.resolve({ data: [], error: undefined });
}

export type OpencodeServerProbe =
  | { kind: "found"; version: OpencodeServerVersion; serverVersion: string; pid?: number }
  | { kind: "unauthorized" }
  | { kind: "none" };

const PROBE_ROUTES: Record<OpencodeServerVersion, string> = {
  v1: "global/health",
  v2: "api/info",
};

function readServerProbe(version: OpencodeServerVersion, body: unknown): OpencodeServerProbe {
  if (typeof body !== "object" || body === null) {
    return { kind: "none" };
  }
  const record = body as Record<string, unknown>;
  if (typeof record.version !== "string") {
    return { kind: "none" };
  }
  if (version === "v1") {
    return record.healthy === true
      ? { kind: "found", version, serverVersion: record.version }
      : { kind: "none" };
  }
  return typeof record.pid === "number"
    ? { kind: "found", version, serverVersion: record.version, pid: record.pid }
    : { kind: "none" };
}

/**
 * Asks a server (by default the active one) whether it answers the given API version, with
 * that server's credentials.
 */
export async function probeOpencodeServer(
  version: OpencodeServerVersion,
  server: OpencodeServerTarget = getActiveOpencodeServer(),
): Promise<OpencodeServerProbe> {
  const baseUrl = server.url.endsWith("/") ? server.url : `${server.url}/`;
  try {
    const headers = authHeaders(server);
    const response = await fetch(new URL(PROBE_ROUTES[version], baseUrl), {
      ...(headers ? { headers } : {}),
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (response.status === 401) {
      return { kind: "unauthorized" };
    }
    const contentType = response.headers.get("content-type") ?? "";
    if (!response.ok || !contentType.includes("json")) {
      return { kind: "none" };
    }
    return readServerProbe(version, await response.json());
  } catch {
    return { kind: "none" };
  }
}

/** The registered OpenCode V2 background server and its credentials, or null when none answers. */
export async function findRegisteredOpencodeServer(): Promise<RegisteredV2Server | null> {
  return findRegisteredV2Server();
}
