import type { Context } from "grammy";
import {
  MAX_QUEUED_PROMPTS,
  MAX_QUEUED_MEDIA_BYTES,
  promptQueue,
  type QueuedPrompt,
  type QueuedPromptInput,
} from "../../app/managers/prompt-queue-manager.js";
import type { IncomingPrompt } from "../../app/types/prompt.js";
import { buildExternalUserInputNotification } from "../../app/services/external-user-input-service.js";
import {
  cancelInboxPrompt,
  reconcileInboxPrompts,
} from "../../app/services/prompt-inbox-service.js";
import { isForegroundBusy } from "../../app/services/run-control-service.js";
import { getCurrentSession } from "../../app/services/session-service.js";
import { getPromptQueueMode } from "../../app/stores/settings-store.js";
import { t } from "../../i18n/index.js";
import { opencodeServerVersion } from "../../opencode/client.js";
import { logger } from "../../utils/logger.js";
import { keyboardManager } from "../keyboards/keyboard-manager.js";
import { sendBotText } from "../messages/telegram-text.js";
import { isReplyKeyboardButtonText } from "../message-patterns.js";
import { assistantRunState } from "../../app/managers/assistant-run-state-manager.js";
import { admitPromptToInbox, processUserPrompt, startInboxPromptRun, type ProcessPromptDeps } from "./prompt.js";

// `ensureEventSubscription` is not a singleton: createBot() passes it into every
// router. The interaction guard is registered without deps, so the dispatcher
// receives them once at startup instead.
let promptDeps: ProcessPromptDeps | null = null;

// Live context of the last queued message, replayed when the queue drains.
// Same approach as message-merger.ts.
let queuedPromptContext: Context | null = null;

// Per-item dispatch origins: the shared queue serves every lane (owner,
// granted users), so each item replays the context and deps it was queued
// from instead of the last writer's. Falls back to the globals above for
// items queued before this map existed (in practice: never, the queue is
// in-memory only).
const queuedItemOrigins = new Map<string, { ctx: Context; deps: ProcessPromptDeps | null }>();

function pruneQueuedItemOrigins(): void {
  if (queuedItemOrigins.size === 0) {
    return;
  }
  const liveIds = new Set(promptQueue.list().map((item) => item.id));
  for (const id of queuedItemOrigins.keys()) {
    if (!liveIds.has(id)) {
      queuedItemOrigins.delete(id);
    }
  }
}

// Both drain sites fire unawaited, and processUserPrompt only marks the session
// busy after several network round-trips. Without this flag two overlapping
// drains could each pass the busy check and start a second run for the same
// session, losing the prompt the loser took off the queue.
let dispatchInFlight = false;

export function initializePromptQueueDispatch(deps: ProcessPromptDeps): void {
  promptDeps = deps;
}

function isPromptQueueEnabled(): boolean {
  return getPromptQueueMode() !== "off";
}

/** On OpenCode V2 busy-time prompts wait in the session inbox, not in the bot. */
function usesOpencodeInbox(): boolean {
  return opencodeServerVersion === "v2";
}

/** Whether the text is user prompt content rather than a command or a button press. */
function isQueueablePrompt(input: IncomingPrompt): boolean {
  const normalizedText = input.text.trim();
  const hasContent =
    Boolean(normalizedText) || input.fileParts.length > 0 || input.photos.length > 0;
  return (
    hasContent &&
    !normalizedText.startsWith("/") &&
    !isReplyKeyboardButtonText(input.text)
  );
}

/**
 * Whether the user should be told that this message could have been queued.
 * True only when the setting is off and the text would otherwise have been queued.
 */
export function shouldSuggestPromptQueue(input: IncomingPrompt): boolean {
  return !isPromptQueueEnabled() && isQueueablePrompt(input);
}

export function canQueueMediaPrompt(ctx: Context): boolean {
  const message = ctx.message;
  return Boolean(
    isPromptQueueEnabled() &&
      message &&
      (message.voice || message.audio || message.photo?.length || message.document || message.video || message.animation || message.video_note),
  );
}

/**
 * Queues a prepared prompt that arrived while the session was busy.
 * Returns false when queueing does not apply, so the caller keeps its old behaviour.
 */
export async function tryEnqueuePrompt(ctx: Context, input: QueuedPromptInput): Promise<boolean> {
  if (!isPromptQueueEnabled() || !ctx.chat || !isQueueablePrompt(input)) {
    return false;
  }

  if (usesOpencodeInbox()) {
    if (!promptDeps) {
      return false;
    }
    await sendPromptToInbox(ctx, input, promptDeps);
    return true;
  }

  queuedPromptContext = ctx;
  if (promptQueue.isFull()) {
    logger.info(`[PromptQueue] Rejected prompt: queue is full (max=${MAX_QUEUED_PROMPTS})`);
    await replyWithKeyboard(ctx, t("queue.full", { max: String(MAX_QUEUED_PROMPTS) }));
    return true;
  }

  if (!promptQueue.canAcceptMedia(input.mediaBytes ?? 0)) {
    await replyWithKeyboard(ctx, t("queue.media_limit", { maxSizeMb: formatQueuedMediaLimit() }));
    return true;
  }

  const queued = promptQueue.add(input);
  if (!queued) {
    return false;
  }
  queuedItemOrigins.set(queued.id, { ctx, deps: promptDeps });
  pruneQueuedItemOrigins();

  logger.info(
    `[PromptQueue] Prompt queued while session is busy: size=${promptQueue.size()}/${MAX_QUEUED_PROMPTS}`,
  );
  await replyWithKeyboard(
    ctx,
    t("queue.added", { count: String(promptQueue.size()), max: String(MAX_QUEUED_PROMPTS) }),
  );
  return true;
}

/**
 * Sends a busy-time prompt into the OpenCode V2 session inbox and mirrors it as a queue
 * item. The reservation keeps the cap honest while the prompt is on its way and tells
 * whether the queue was cleared in the meantime.
 */
async function sendPromptToInbox(
  ctx: Context,
  input: QueuedPromptInput,
  deps: ProcessPromptDeps,
): Promise<void> {
  const delivery = getPromptQueueMode() === "steer" ? "steer" : "queue";
  const reservationId = promptQueue.reserve();
  if (!reservationId) {
    logger.info(`[PromptQueue] Rejected inbox prompt: queue is full (max=${MAX_QUEUED_PROMPTS})`);
    await replyWithKeyboard(ctx, t("queue.full", { max: String(MAX_QUEUED_PROMPTS) }));
    return;
  }

  const admitted = await admitPromptToInbox(ctx, input, deps, delivery);
  if (!admitted) {
    promptQueue.releaseReservation(reservationId);
    return;
  }

  const inbox = { sessionId: admitted.sessionId, inboxId: admitted.inboxId, delivery } as const;

  // OpenCode may deliver the prompt before the send returns (the turn had just ended):
  // the pickup has already been shown, so there is no button, only the run to open.
  if (promptQueue.wasInboxIdDelivered(admitted.inboxId)) {
    if (!promptQueue.releaseReservation(reservationId)) {
      return;
    }
    if (!assistantRunState.hasRun(admitted.sessionId)) {
      const session = getCurrentSession();
      if (session?.id === admitted.sessionId) {
        await startInboxPromptRun(session, input.responseMode);
      }
    }
    await replyInboxAdmission(ctx, delivery);
    return;
  }

  const item = promptQueue.confirmReservation(reservationId, {
    displayText: input.displayText ?? input.text,
    inbox,
    ...(input.responseMode ? { responseMode: input.responseMode } : {}),
  });
  if (!item) {
    // Cleared by /abort or a session change while the prompt was on its way.
    await cancelInboxPrompt(inbox, "withdrawn_during_admission");
    return;
  }

  queuedItemOrigins.set(item.id, { ctx, deps: promptDeps });
  pruneQueuedItemOrigins();

  logger.info(
    `[PromptQueue] Prompt sent to the session inbox: delivery=${delivery}, size=${promptQueue.size()}/${MAX_QUEUED_PROMPTS}`,
  );
  await replyInboxAdmission(ctx, delivery);
}

async function replyInboxAdmission(ctx: Context, delivery: "steer" | "queue"): Promise<void> {
  const params = { count: String(promptQueue.size()), max: String(MAX_QUEUED_PROMPTS) };
  await replyWithKeyboard(
    ctx,
    delivery === "steer" ? t("queue.steer_added", params) : t("queue.added", params),
  );
}

export async function tryEnqueuePromptIfBusy(
  ctx: Context,
  input: QueuedPromptInput,
): Promise<boolean> {
  return isForegroundBusy() && tryEnqueuePrompt(ctx, input);
}

/**
 * Rejects a busy queued-media candidate before handlers download or encode it.
 * Media sizes are raw Telegram file_size values, not expanded data-URI bytes.
 */
export async function rejectQueuedMediaBeforePreparation(
  ctx: Context,
  mediaBytes: number | undefined,
): Promise<boolean> {
  if (!isForegroundBusy() || !isPromptQueueEnabled() || !ctx.chat) {
    return false;
  }
  if (promptQueue.isFull()) {
    await replyWithKeyboard(ctx, t("queue.full", { max: String(MAX_QUEUED_PROMPTS) }));
    return true;
  }
  // Nothing is held by the bot on V2, so the queued media cap does not apply there.
  if (usesOpencodeInbox()) {
    return false;
  }
  if (
    typeof mediaBytes !== "number" ||
    !Number.isSafeInteger(mediaBytes) ||
    mediaBytes < 0 ||
    !promptQueue.canAcceptMedia(mediaBytes)
  ) {
    await replyWithKeyboard(ctx, t("queue.media_limit", { maxSizeMb: formatQueuedMediaLimit() }));
    return true;
  }
  return false;
}

function formatQueuedMediaLimit(): string {
  return String(MAX_QUEUED_MEDIA_BYTES / (1024 * 1024));
}

/**
 * Sends the next queued prompt once the session is idle again, echoing it in the
 * same "external user input" format used for prompts sent from another device.
 */
export async function dispatchNextQueuedPrompt(): Promise<void> {
  // On V2 OpenCode delivers waiting prompts itself; the idle point only drops mirror
  // items whose pickup or cancel the bot missed.
  if (usesOpencodeInbox()) {
    const session = getCurrentSession();
    if (session) {
      await reconcileInboxPrompts(session.id);
    }
    return;
  }

  pruneQueuedItemOrigins();
  const head = promptQueue.list()[0];
  const origin = head ? queuedItemOrigins.get(head.id) : undefined;
  const dispatchCtx = origin?.ctx ?? queuedPromptContext;
  const dispatchDeps = origin?.deps ?? promptDeps;
  if (
    dispatchInFlight ||
    !head ||
    !dispatchDeps ||
    !dispatchCtx ||
    isForegroundBusy()
  ) {
    return;
  }

  dispatchInFlight = true;

  try {
    const item = promptQueue.takeNext();
    if (!item) {
      return;
    }
    queuedItemOrigins.delete(item.id);

    const ctx = dispatchCtx;
    const deps = dispatchDeps;

    const notification = buildExternalUserInputNotification(item.displayText);
    if (notification && ctx.chat) {
      try {
        const keyboard = keyboardManager.getKeyboard();
        await sendBotText({
          api: ctx.api,
          chatId: ctx.chat.id,
          text: notification.text,
          rawFallbackText: notification.rawFallbackText,
          format: "markdown_v2",
          options: keyboard ? { reply_markup: keyboard } : {},
        });
      } catch (err) {
        logger.error("[PromptQueue] Failed to echo queued prompt:", err);
      }
    }

    logger.info(
      `[PromptQueue] Dispatching queued prompt: id=${item.id}, left=${promptQueue.size()}`,
    );

    try {
      const dispatched = await processUserPrompt(ctx, item, deps, {
        ...(item.responseMode ? { responseMode: item.responseMode } : {}),
      });
      if (!dispatched) {
        logger.warn(`[PromptQueue] Queued prompt was not dispatched: id=${item.id}`);
        await requeueOrDrop(ctx, item, deps);
      }
    } catch (err) {
      logger.error(`[PromptQueue] Failed to dispatch queued prompt: id=${item.id}`, err);
      await requeueOrDrop(ctx, item, deps);
    }
  } finally {
    dispatchInFlight = false;
  }
}

/**
 * Returns a failed item to the front of the queue. When the attempt budget is
 * exhausted the item is dropped with a user-visible notice instead of being
 * retried (and re-echoed) forever.
 */
async function requeueOrDrop(ctx: Context, item: QueuedPrompt, deps: ProcessPromptDeps): Promise<void> {
  if (promptQueue.requeueFront(item)) {
    queuedItemOrigins.set(item.id, { ctx, deps });
    return;
  }

  queuedItemOrigins.delete(item.id);
  logger.error(`[PromptQueue] Dropping queued prompt after repeated failures: id=${item.id}`);
  await replyWithKeyboard(ctx, t("error.generic"));
}

async function replyWithKeyboard(ctx: Context, text: string): Promise<void> {
  const keyboard = keyboardManager.getKeyboard();
  await ctx.reply(text, keyboard ? { reply_markup: keyboard } : {}).catch((err) => {
    logger.error("[PromptQueue] Failed to send queue reply:", err);
  });
}

/** Test helper: clears the stored context and dependencies. */
export function __resetPromptQueueDispatchForTests(): void {
  promptDeps = null;
  queuedPromptContext = null;
  queuedItemOrigins.clear();
  dispatchInFlight = false;
}
