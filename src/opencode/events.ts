import { opencodeClient, opencodeServerVersion } from "./client.js";
import { Event } from "@opencode-ai/sdk/v2";
import { logger } from "../utils/logger.js";
import { isRecord } from "../utils/type-guards.js";
import { isExpectedOpencodeUnavailableError } from "../utils/opencode-error.js";
import { onOpencodeServerTargetChange } from "./server-target.js";

/** A normalized event together with the directory it came from. */
export interface EventEnvelope {
  directory?: string;
  event: Event;
  backgroundOnly?: true;
}

export type EventCallback = (envelope: EventEnvelope) => void;
/**
 * What a reconnect tells about the server: `serverRestarted` is true when it is another
 * process than before, false when it is the same one, null when that cannot be told (V1,
 * or no answer).
 */
export interface ReconnectInfo {
  serverRestarted: boolean | null;
}
/** Runs once the stream delivers again after it dropped, since missed events are not replayed. */
export type ReconnectCallback = (info: ReconnectInfo) => void;
type EventStreamSource = "global" | "legacy";
type EventStreamSubscription = {
  source: EventStreamSource;
  stream: AsyncGenerator<unknown, unknown, unknown>;
};
type EventSubscriptionResult = {
  stream?: AsyncGenerator<unknown, unknown, unknown> | null;
};
type OptionalGlobalEventApi = {
  event?: (options?: { signal?: AbortSignal }) => Promise<EventSubscriptionResult>;
};
type OptionalGlobalEventClient = {
  global?: OptionalGlobalEventApi;
};

const RECONNECT_BASE_DELAY_MS = 1000;
const RECONNECT_MAX_DELAY_MS = 15000;
let sseIdleTimeoutMs = 30_000;
const FATAL_NO_STREAM_ERROR = "No stream returned from event subscription";
const SSE_IDLE_TIMEOUT_ERROR = "SSE stream idle timeout";

let eventCallback: EventCallback | null = null;
let reconnectCallback: ReconnectCallback | null = null;
let activeDirectory: string | undefined;
let activeSource: EventStreamSource | undefined;
let streamAbortController: AbortController | null = null;

type StreamReadResult =
  | { type: "next"; result: IteratorResult<unknown, unknown> }
  | { type: "error"; error: unknown }
  | { type: "aborted" }
  | { type: "timeout" };

function getReconnectDelayMs(attempt: number): number {
  const exponentialDelay = RECONNECT_BASE_DELAY_MS * Math.pow(2, Math.max(0, attempt - 1));
  return Math.min(exponentialDelay, RECONNECT_MAX_DELAY_MS);
}

function waitWithAbort(ms: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve(false);
      return;
    }

    const onAbort = () => {
      clearTimeout(timeout);
      signal.removeEventListener("abort", onAbort);
      resolve(false);
    };

    const timeout = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);

    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function createAttemptAbortController(parentSignal: AbortSignal): {
  controller: AbortController;
  cleanup: () => void;
} {
  const controller = new AbortController();

  if (parentSignal.aborted) {
    controller.abort();
    return { controller, cleanup: () => {} };
  }

  const onAbort = () => controller.abort();
  parentSignal.addEventListener("abort", onAbort, { once: true });

  return {
    controller,
    cleanup: () => parentSignal.removeEventListener("abort", onAbort),
  };
}

function readStreamWithIdleTimeout(
  stream: AsyncGenerator<unknown, unknown, unknown>,
  signal: AbortSignal,
): Promise<StreamReadResult> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: StreamReadResult) => {
      if (settled) {
        return;
      }

      settled = true;
      clearTimeout(timeout);
      signal.removeEventListener("abort", onAbort);
      resolve(result);
    };

    const onAbort = () => finish({ type: "aborted" });
    const timeout = setTimeout(() => finish({ type: "timeout" }), sseIdleTimeoutMs);

    if (signal.aborted) {
      finish({ type: "aborted" });
      return;
    }

    signal.addEventListener("abort", onAbort, { once: true });

    stream.next().then(
      (result) => finish({ type: "next", result }),
      (error) => finish({ type: "error", error }),
    );
  });
}

function isEventStreamIdleTimeoutError(error: unknown): boolean {
  return error instanceof Error && error.message === SSE_IDLE_TIMEOUT_ERROR;
}

function isEventLike(value: unknown): value is Event {
  return isRecord(value) && typeof value.type === "string" && isRecord(value.properties);
}

function normalizeGlobalEvent(rawEvent: unknown): EventEnvelope | null {
  if (isEventLike(rawEvent)) {
    return { event: rawEvent };
  }

  if (!isRecord(rawEvent) || !("payload" in rawEvent)) {
    logger.debug("[Events] Ignoring global event with unknown shape");
    return null;
  }

  if (!isEventLike(rawEvent.payload)) {
    logger.debug("[Events] Ignoring global event with unknown payload shape");
    return null;
  }

  const directory = rawEvent.directory;
  return {
    ...(typeof directory === "string" && directory && directory !== "global" ? { directory } : {}),
    event: rawEvent.payload,
    ...(rawEvent.backgroundOnly === true ? { backgroundOnly: true } : {}),
  };
}

function normalizeEvent(
  rawEvent: unknown,
  source: EventStreamSource,
  directory: string | undefined,
): EventEnvelope | null {
  if (source === "global") {
    return normalizeGlobalEvent(rawEvent);
  }

  if (!isEventLike(rawEvent)) {
    logger.debug("[Events] Ignoring legacy event with unknown shape");
    return null;
  }

  return { ...(directory ? { directory } : {}), event: rawEvent };
}

/** The V2 adapter marks the connect event with whether the server restarted. */
function getReconnectInfo(event: Event): ReconnectInfo {
  if (event.type !== "server.connected") {
    return { serverRestarted: null };
  }
  const restarted = (event.properties as { restarted?: unknown }).restarted;
  return { serverRestarted: typeof restarted === "boolean" ? restarted : null };
}

async function subscribeToGlobalEventStream(signal: AbortSignal): Promise<EventStreamSubscription> {
  const globalEvents = (opencodeClient as OptionalGlobalEventClient).global;
  if (!globalEvents?.event) {
    throw new Error("Global event subscription is not available");
  }

  const result = await globalEvents.event({ signal });
  if (!result.stream) {
    throw new Error("No stream returned from global event subscription");
  }

  return { source: "global", stream: result.stream };
}

async function subscribeToLegacyEventStream(
  directory: string,
  signal: AbortSignal,
): Promise<EventStreamSubscription> {
  const result = await opencodeClient.event.subscribe({ directory }, { signal });

  if (!result.stream) {
    throw new Error(FATAL_NO_STREAM_ERROR);
  }

  return { source: "legacy", stream: result.stream };
}

export async function subscribeToEvents(
  directory: string | undefined,
  callback: EventCallback,
  onReconnect?: ReconnectCallback,
): Promise<void> {
  if (streamAbortController && (activeSource !== "legacy" || activeDirectory === directory)) {
    activeDirectory = directory;
    eventCallback = callback;
    reconnectCallback = onReconnect ?? null;
    return;
  }

  if (streamAbortController) stopEventListening();
  return listen(directory, callback, onReconnect);
}

async function listen(
  directory: string | undefined,
  callback: EventCallback,
  onReconnect?: ReconnectCallback,
  targetChanged = false,
): Promise<void> {
  const controller = new AbortController();
  activeDirectory = directory;
  eventCallback = callback;
  reconnectCallback = onReconnect ?? null;
  streamAbortController = controller;
  const unsubscribeTarget = onOpencodeServerTargetChange(() => {
    if (controller.signal.aborted || !eventCallback) return;
    const nextCallback = eventCallback;
    const nextReconnect = reconnectCallback ?? undefined;
    const nextDirectory = activeDirectory;
    stopEventListening();
    void listen(nextDirectory, nextCallback, nextReconnect, true).catch((error) => {
      logger.error("[Events] Could not subscribe to the replacement server:", error);
    });
  });
  controller.signal.addEventListener("abort", unsubscribeTarget, { once: true });

  try {
    let reconnectAttempt = 0;
    let useLegacyEventsOnce = false;
    let streamDropped = targetChanged;
    let consecutiveTimeouts = 0;

    while (!controller.signal.aborted) {
      let attemptAbort: ReturnType<typeof createAttemptAbortController> | null = null;
      try {
        let subscription: EventStreamSubscription;
        attemptAbort = createAttemptAbortController(controller.signal);
        if (useLegacyEventsOnce && activeDirectory) {
          useLegacyEventsOnce = false;
          activeSource = "legacy";
          subscription = await subscribeToLegacyEventStream(activeDirectory, attemptAbort.controller.signal);
        } else {
          activeSource = "global";
          try {
            subscription = await subscribeToGlobalEventStream(attemptAbort.controller.signal);
            logger.debug("Using global OpenCode event stream");
          } catch (error) {
            if (
              controller.signal.aborted ||
              opencodeServerVersion === "v2" ||
              !activeDirectory ||
              isExpectedOpencodeUnavailableError(error)
            ) {
              throw error;
            }

            logger.warn(
              `Global event stream unavailable, falling back to project event stream for ${activeDirectory}`,
              error,
            );
            activeSource = "legacy";
            subscription = await subscribeToLegacyEventStream(activeDirectory, attemptAbort.controller.signal);
          }
        }

        reconnectAttempt = 0;
        consecutiveTimeouts = 0;
        const { stream } = subscription;
        let usefulEventCount = 0;
        let connectedSeen = false;

        try {
          while (!controller.signal.aborted) {
            const readResult = await readStreamWithIdleTimeout(
              stream,
              attemptAbort.controller.signal,
            );

            if (readResult.type === "aborted") {
              logger.debug(`Event listener stopped or changed directory, breaking loop`);
              break;
            }

            if (readResult.type === "timeout") {
              attemptAbort.controller.abort();
              const closeStream = stream.return?.(undefined);
              void closeStream?.catch(() => undefined);
              throw new Error(SSE_IDLE_TIMEOUT_ERROR);
            }

            if (readResult.type === "error") {
              throw readResult.error;
            }

            if (readResult.result.done) {
              break;
            }

            const event = readResult.result.value;

            // CRITICAL: Explicitly yield to the event loop BEFORE processing the event
            // This allows grammY to handle getUpdates between SSE events
            await new Promise<void>((resolve) => setImmediate(resolve));

            if (controller.signal.aborted) break;

            const normalizedEvent = normalizeEvent(event, subscription.source, activeDirectory);
            if (!normalizedEvent) {
              continue;
            }

            const eventType: string = normalizedEvent.event.type;
            if (eventType === "server.connected" && connectedSeen) {
              // The SDK's SSE client reconnected on its own: the loop never saw the drop.
              logger.info(`OpenCode ${subscription.source} event stream reconnected by the client`);
              streamDropped = true;
            } else if (eventType === "server.connected") {
              connectedSeen = true;
            } else if (eventType !== "server.heartbeat") {
              usefulEventCount++;
            }

            if (streamDropped) {
              streamDropped = false;
              const reconnectSnapshot = reconnectCallback;
              const reconnectInfo = targetChanged
                ? { serverRestarted: true }
                : getReconnectInfo(normalizedEvent.event);
              targetChanged = false;
              if (reconnectSnapshot) {
                setImmediate(() => {
                  if (controller.signal.aborted) {
                    return;
                  }

                  try {
                    reconnectSnapshot(reconnectInfo);
                  } catch (error) {
                    logger.error("[Events] Reconnect callback failed:", error);
                  }
                });
              }
            }

            if (eventCallback) {
              // Use setImmediate to avoid blocking the event loop
              // and let grammY process incoming Telegram updates
              const callbackSnapshot = eventCallback;
              setImmediate(() => {
                if (controller.signal.aborted) {
                  return;
                }

                try {
                  callbackSnapshot(normalizedEvent);
                } catch (error) {
                  logger.error("[Events] Callback failed:", error);
                }
              });
            }
          }
        } finally {
          attemptAbort.cleanup();
        }

        if (controller.signal.aborted) break;

        if (
          subscription.source === "global" &&
          usefulEventCount === 0 &&
          activeDirectory &&
          opencodeServerVersion !== "v2"
        ) {
          useLegacyEventsOnce = true;
          logger.warn(
            `Global event stream ended without events, falling back to project event stream for ${activeDirectory}`,
          );
          continue;
        }

        reconnectAttempt++;
        consecutiveTimeouts = 0;
        streamDropped = true;
        const reconnectDelay = getReconnectDelayMs(reconnectAttempt);
        logger.warn(
          `Event stream ended for ${directory}, reconnecting in ${reconnectDelay}ms (attempt=${reconnectAttempt})`,
        );

        const shouldContinue = await waitWithAbort(reconnectDelay, controller.signal);
        if (!shouldContinue) {
          break;
        }
      } catch (error) {
        attemptAbort?.cleanup();
        if (controller.signal.aborted) {
          logger.info("Event listener aborted");
          return;
        }

        if (error instanceof Error && error.message === FATAL_NO_STREAM_ERROR) {
          logger.error("Event stream fatal error:", error);
          throw error;
        }

        reconnectAttempt++;
        consecutiveTimeouts++;
        streamDropped = true;
        const reconnectDelay = getReconnectDelayMs(reconnectAttempt);
        if (isEventStreamIdleTimeoutError(error)) {
          const timeoutWarning =
            consecutiveTimeouts >= 5
              ? ` (${consecutiveTimeouts} consecutive timeouts — OpenCode server may be unreachable)`
              : "";
          logger.warn(
            `Event stream idle timeout for ${directory}, reconnecting in ${reconnectDelay}ms (attempt=${reconnectAttempt})${timeoutWarning}`,
          );
        } else if (isExpectedOpencodeUnavailableError(error)) {
          logger.warn(
            `Event stream unavailable for ${directory}, reconnecting in ${reconnectDelay}ms (attempt=${reconnectAttempt})`,
          );
        } else {
          logger.error(
            `Event stream error for ${directory}, reconnecting in ${reconnectDelay}ms (attempt=${reconnectAttempt})`,
            error,
          );
        }

        const shouldContinue = await waitWithAbort(reconnectDelay, controller.signal);
        if (!shouldContinue) {
          break;
        }
      }
    }
  } catch (error) {
    if (controller.signal.aborted) {
      logger.info("Event listener aborted");
      return;
    }

    if (isExpectedOpencodeUnavailableError(error)) {
      logger.warn("Event stream unavailable; listener stopped");
    } else {
      logger.error("Event stream error:", error);
    }
    throw error;
  } finally {
    unsubscribeTarget();
    if (streamAbortController === controller) {
      streamAbortController = null;
      eventCallback = null;
      reconnectCallback = null;
      activeDirectory = undefined;
      activeSource = undefined;
    }
  }
}

export function stopEventListening(): void {
  streamAbortController?.abort();
  streamAbortController = null;
  eventCallback = null;
  reconnectCallback = null;
  activeDirectory = undefined;
  activeSource = undefined;
  logger.info("Event listener stopped");
}

export function __setSseIdleTimeoutForTests(timeoutMs: number): void {
  sseIdleTimeoutMs = timeoutMs;
}
