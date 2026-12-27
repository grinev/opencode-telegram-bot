import { Bot, Context, HttpError } from "grammy";
import { config } from "../config.js";
import { getCurrentProject, setSelectionChangeListener } from "../app/stores/settings-store.js";
import type { AppContainer } from "../app/bootstrap/app-container.js";
import {
  configureAttachPresentation,
  restoreAttachedCurrentSession,
} from "../app/services/attach-service.js";
import { refreshModelViewsAfterLateCatalogSettle } from "./services/model-views.js";
import { logger } from "../utils/logger.js";
import { safeBackgroundTask } from "../utils/safe-background-task.js";
import { withTelegramRateLimitRetry } from "../utils/telegram-rate-limit-retry.js";
import { redactTelegramBotToken, redactTelegramError } from "../utils/telegram-token-redaction.js";
import { telegramOutageNoticeService } from "../app/services/telegram-outage-notice-service.js";
import { flushTelegramOutageNotices, isUnretriedTelegramSend } from "./telegram-outage-notices.js";
import { LocalCommandRegistry } from "../app/services/local-command-registry.js";
import { registerCallbackRouter } from "./callbacks/callback-router.js";
import {
  dispatchNextQueuedPrompt,
  initializePromptQueueDispatch,
} from "./handlers/prompt-queue-dispatch.js";
import { initializePromptHandover } from "./handlers/prompt-handover.js";
import { normalizeRichMessage } from "./handlers/rich-message-handler.js";
import { authMiddleware } from "./middleware/auth.js";
import { interactionGuardMiddleware } from "./middleware/interaction-guard.js";
import { staleUpdateMiddleware } from "./middleware/stale-update.js";
import {
  ensureCommandsInitialized,
  registerCommandRouter,
} from "./routers/command-router.js";
import { registerMessageRouter } from "./routers/message-router.js";
import { MediaGroupAttachmentHandler } from "./handlers/media-group-handler.js";
import { createAttachPresentation } from "./services/attach-presentation.js";
import { createTelegramBotOptions } from "./telegram-client-options.js";
import { retireDashboardCard } from "./dashboard/dashboard-card.js";
import { getDashboardSelection } from "./keyboards/dashboard-button.js";
import {
  readOpenCodeConnection,
  updateOpenCodeConnectionNotice,
} from "./services/opencode-connection-notice.js";

const TRANSIENT_RETRY_SAFE_TELEGRAM_METHODS = new Set([
  "editMessageReplyMarkup",
  "editMessageText",
  "sendChatAction",
  "sendMessageDraft",
  "sendRichMessageDraft",
]);

const STARTUP_MANAGED_TELEGRAM_METHODS = new Set(["deleteWebhook", "getMe", "getWebhookInfo"]);

const CHAT_DELIVERY_TELEGRAM_METHODS = new Set([
  "sendMessage",
  "sendRichMessage",
  "editMessageText",
  "sendDocument",
  "sendAudio",
  "sendVoice",
  "sendPhoto",
]);

interface TelegramApiErrorResponse {
  ok: false;
  error_code: number;
  description: string;
  parameters?: object;
}

class TelegramApiResponseError extends Error {
  constructor(readonly response: TelegramApiErrorResponse) {
    super(response.description ?? "Telegram API request failed");
    Object.assign(this, response);
  }
}

export function shouldRetryTelegramServerError(method: string): boolean {
  return TRANSIENT_RETRY_SAFE_TELEGRAM_METHODS.has(method);
}

/**
 * Text the bot composes itself goes out without a link preview. Paths that
 * carry the agent's text pass AGENT_TEXT_LINK_PREVIEW_OPTIONS to keep it.
 */
export function withBotLinkPreviewDefault<P>(method: string, payload: P): P {
  if (method !== "sendMessage" && method !== "editMessageText") {
    return payload;
  }

  if (
    typeof payload !== "object" ||
    payload === null ||
    typeof Reflect.get(payload, "text") !== "string" ||
    Reflect.get(payload, "link_preview_options") !== undefined
  ) {
    return payload;
  }

  return { ...payload, link_preview_options: { is_disabled: true } };
}

function isTelegramApiErrorResponse(response: unknown): response is TelegramApiErrorResponse {
  return (
    typeof response === "object" &&
    response !== null &&
    Reflect.get(response, "ok") === false &&
    typeof Reflect.get(response, "error_code") === "number" &&
    typeof Reflect.get(response, "description") === "string"
  );
}

export function createBot(
  container: AppContainer,
  localCommandRegistry = LocalCommandRegistry.empty(),
): Bot<Context> {
  container.resetInteractions("bot_startup");
  container.attachManager.clear("bot_startup");
  container.resetRuntimeStreams("bot_startup");

  const botOptions = createTelegramBotOptions(config.telegram);
  const bot = new Bot(config.telegram.token, botOptions);

  // Install inside the retry transformer, including for polling and per-update APIs.
  const telegramToken = config.telegram.token;
  bot.api.config.use(async (prev, method, payload, signal) => {
    try {
      const response = await prev(method, payload, signal);
      // grammY includes descriptions even when a proxy sends a nonnumeric error code.
      if (response && !response.ok && typeof response.description === "string") {
        const description = redactTelegramBotToken(response.description, telegramToken);
        if (description !== response.description) {
          return { ...response, description };
        }
      }
      return response;
    } catch (error) {
      if (error instanceof HttpError) {
        const stack = error.stack;
        if (stack) {
          error.stack = redactTelegramBotToken(stack, telegramToken);
        }
        error.message = redactTelegramBotToken(error.message, telegramToken);
        Object.assign(error, { error: redactTelegramError(error.error, telegramToken) });
      }
      throw error;
    }
  });

  container.keyboardManager.beginStartup();
  configureAttachPresentation(createAttachPresentation(container));
  setSelectionChangeListener(() => {
    retireDashboardCard(bot.api, container.dashboardCardManager);
    container.sessionMetricsManager.clear();
    if (container.keyboardManager.isInitialized()) container.keyboardManager.clearContext();
  });

  container.setTelegramContext(bot, config.telegram.allowedUserId);

  initializePromptQueueDispatch({ ...container, bot });
  initializePromptHandover({ ...container, bot }, dispatchNextQueuedPrompt);

  container.setReadyRestoreHandler(async (reason) => {
    const chatId = config.telegram.allowedUserId;
    if (reason.startsWith("opencode_start_") || container.opencodeReadyLifecycle.startingManually) {
      await updateOpenCodeConnectionNotice(chatId, container, true);
    } else {
      safeBackgroundTask({
        taskName: "bot.opencodeConnectionReady",
        task: () => updateOpenCodeConnectionNotice(chatId, container),
      });
    }
    const restored = await restoreAttachedCurrentSession({
      ...container,
      bot,
      chatId,
      forceFullRestore: true,
    });
    refreshModelViewsAfterLateCatalogSettle(container, reason);

    if (restored) {
      logger.info(`[Bot] Restored followed session after OpenCode ready: reason=${reason}`);
      return;
    }

    if (config.bot.trackBackgroundSessions) {
      await container.ensureEventSubscription(getCurrentProject()?.worktree);
    }
  });

  container.startHeartbeat();

  let lastGetUpdatesTime = Date.now();
  bot.api.config.use(async (prev, method, payload, signal) => {
    if (method === "getUpdates") {
      const now = Date.now();
      const timeSinceLast = now - lastGetUpdatesTime;
      logger.debug(`[Bot API] getUpdates called (${timeSinceLast}ms since last)`);
      lastGetUpdatesTime = now;
      const response = await prev(method, payload, signal);
      if (!isTelegramApiErrorResponse(response)) {
        void container.keyboardManager.flushConnectionNotices(config.telegram.allowedUserId);
      }
      return response;
    }

    if (STARTUP_MANAGED_TELEGRAM_METHODS.has(method)) {
      return prev(method, payload, signal);
    }

    if (method === "sendMessage") {
      logger.debug(`[Bot API] sendMessage to chat ${(payload as { chat_id?: number }).chat_id}`);
    }

    const sentPayload = withBotLinkPreviewDefault(method, payload);

    try {
      const runCall = async () => {
        const response = await prev(method, sentPayload, signal);
        if (isTelegramApiErrorResponse(response)) {
          throw new TelegramApiResponseError(response);
        }
        return response;
      };
      const response = isUnretriedTelegramSend()
        ? await runCall()
        : await withTelegramRateLimitRetry(runCall, {
            maxRetries: 5,
            retryTransientServerErrors: shouldRetryTelegramServerError(method),
            onRetry: ({ attempt, retryAfterMs, error }) => {
              logger.warn(
                `[Bot API] Retryable Telegram error on ${method}, retrying in ${retryAfterMs}ms (attempt=${attempt})`,
                error,
              );
            },
          });

      if (CHAT_DELIVERY_TELEGRAM_METHODS.has(method)) {
        const chatId = (payload as { chat_id?: number }).chat_id;
        if (typeof chatId === "number") {
          telegramOutageNoticeService.noteChatSendSucceeded();
          await flushTelegramOutageNotices({ api: bot.api, chatId });
        }
      }

      return response;
    } catch (error) {
      if (error instanceof TelegramApiResponseError) {
        return error.response;
      }
      throw error;
    }
  });

  bot.use((ctx, next) => {
    const hasCallbackQuery = !!ctx.callbackQuery;
    const hasMessage = !!ctx.message;
    const callbackData = ctx.callbackQuery?.data || "N/A";
    logger.debug(
      `[DEBUG] Incoming update: hasCallbackQuery=${hasCallbackQuery}, hasMessage=${hasMessage}, callbackData=${callbackData}`,
    );
    return next();
  });

  bot.use(authMiddleware);
  bot.use(staleUpdateMiddleware);
  bot.on("message:rich_message", normalizeRichMessage);
  bot.use((ctx, next) => ensureCommandsInitialized(ctx, next, localCommandRegistry));
  const mediaGroups = new MediaGroupAttachmentHandler({ ...container, bot });
  const guardDeps = {
    ...container,
    localCommandRegistry,
    rejectCompactionAlbum: (ctx: Context) => mediaGroups.rejectDuringCompaction(ctx),
  };
  bot.use((ctx, next) => interactionGuardMiddleware(ctx, next, guardDeps));

  registerCommandRouter(bot, { container, localCommandRegistry });
  registerCallbackRouter(bot, { container });
  registerMessageRouter(bot, { container, mediaGroups });

  safeBackgroundTask({
    taskName: "bot.clearGlobalCommands",
    task: async () => {
      try {
        await Promise.all([
          bot.api.setMyCommands([], { scope: { type: "default" } }),
          bot.api.setMyCommands([], { scope: { type: "all_private_chats" } }),
        ]);
        return { success: true as const };
      } catch (error) {
        return { success: false as const, error };
      }
    },
    onSuccess: (result) => {
      if (result.success) {
        logger.debug("[Bot] Cleared global commands (default and all_private_chats scopes)");
        return;
      }

      logger.warn("[Bot] Could not clear global commands:", result.error);
    },
  });

  bot.catch((err) => {
    logger.error("[Bot] Unhandled error in bot:", err);
    container.resetInteractions("bot_unhandled_error");
    if (err.ctx) {
      logger.error(
        "[Bot] Error context - update type:",
        err.ctx.update ? Object.keys(err.ctx.update) : "unknown",
      );
    }
  });

  return bot;
}

export function restoreFollowedSessionOnPollingStart(
  bot: Bot<Context>,
  container: AppContainer,
): void {
  const chatId = config.telegram.allowedUserId;
  const { attachManager, keyboardManager } = container;
  keyboardManager.initialize(bot.api, chatId);
  safeBackgroundTask({
    taskName: "bot.restoreAfterPollingStart",
    task: async () => {
      if (config.bot.trackBackgroundSessions) {
        await container.ensureEventSubscription(getCurrentProject()?.worktree);
      }
      let status = await readOpenCodeConnection(container);
      if (status.connection && getDashboardSelection().session) {
        await restoreAttachedCurrentSession({ ...container, bot, chatId, forceFullRestore: true });
        status = await readOpenCodeConnection(container);
      }
      await keyboardManager.sendStartupUpdate(chatId, status, (session) =>
        attachManager.isAttachedSession(session.id, session.directory),
      );
    },
  });
}
