import { config } from "../config.js";
import { logger } from "../utils/logger.js";

/** An OpenCode server address with the basic-auth credentials it expects, if any. */
export interface OpencodeServerTarget {
  url: string;
  username?: string;
  password?: string;
}

// The server the bot talks to when it is not the configured one; lives until the bot restarts.
let switchedServer: OpencodeServerTarget | null = null;
let targetRevision = 0;
const targetChangeListeners = new Set<() => void>();

export function getConfiguredOpencodeServer(): OpencodeServerTarget {
  return {
    url: config.opencode.apiUrl,
    username: config.opencode.username,
    password: config.opencode.password,
  };
}

/** The server every OpenCode request goes to. */
export function getActiveOpencodeServer(): OpencodeServerTarget {
  return switchedServer ?? getConfiguredOpencodeServer();
}

export function isOnConfiguredOpencodeServer(): boolean {
  return switchedServer === null;
}

export function getOpencodeServerTargetRevision(): number {
  return targetRevision;
}

export function onOpencodeServerTargetChange(listener: () => void): () => void {
  targetChangeListeners.add(listener);
  return () => targetChangeListeners.delete(listener);
}

/** A server address for the log, without any credentials written into it. */
export function describeOpencodeServerUrl(serverUrl: string): string {
  try {
    const url = new URL(serverUrl);
    return `${url.protocol}//${url.host}${url.pathname === "/" ? "" : url.pathname}`;
  } catch {
    return "the configured OPENCODE_API_URL";
  }
}

/** Points every later OpenCode request at the given server, or at the configured one for null. */
export function switchOpencodeServer(server: OpencodeServerTarget | null): void {
  const previous = getActiveOpencodeServer();
  switchedServer = server && server.url !== config.opencode.apiUrl ? server : null;
  const next = getActiveOpencodeServer();
  if (
    next.url !== previous.url ||
    next.username !== previous.username ||
    next.password !== previous.password
  ) {
    targetRevision++;
    logger.info(
      `[OpenCode] Switched the OpenCode server from ${describeOpencodeServerUrl(previous.url)} to ${describeOpencodeServerUrl(next.url)}`,
    );
    for (const listener of [...targetChangeListeners]) listener();
  }
}

export function __resetOpencodeServerTargetForTests(): void {
  switchedServer = null;
  targetRevision++;
  targetChangeListeners.clear();
}
