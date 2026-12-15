import type { Bot, Context } from "grammy";
import type { AppContainer } from "../../app/bootstrap/app-container.js";
import { config } from "../../config.js";
import type { InteractionState } from "../../app/types/interaction.js";
import { opencodeClient, opencodeServerVersion } from "../../opencode/client.js";
import { getCurrentSession, setCurrentSession } from "../../app/services/session-service.js";
import { applySessionSettings } from "../../app/services/session-settings-service.js";
import { getStoredAgent } from "../../app/services/agent-selection-service.js";
import { getStoredModel } from "../../app/services/model-selection-service.js";
import type { SessionInfo } from "../../app/types/session.js";
import { attachToSession } from "../../app/services/attach-service.js";
import { ingestSessionInfoForCache } from "../../app/services/session-cache-service.js";
import {
  hasProjectFolderFilter,
  isProjectFolderAllowed,
} from "../../app/services/project-folder-filter.js";
import { loadLatestAssistantResponse } from "../../app/services/message-history-service.js";
import type { UserMessageItem } from "../../app/services/message-history-service.js";
import { isForegroundBusy } from "../../app/services/run-control-service.js";
import { t } from "../../i18n/index.js";
import { logger } from "../../utils/logger.js";
import { alert, cancelMenu, failure } from "./feedback.js";
import { safeBackgroundTask } from "../../utils/safe-background-task.js";
import { renderAssistantFinalPartsSafe } from "../messages/assistant-rendering.js";
import {
  prepareAssistantDocuments,
  deliverAssistantDocuments,
} from "../messages/assistant-document-delivery.js";
import { replyBusyBlocked } from "../messages/busy-blocked-renderer.js";
import { AGENT_TEXT_LINK_PREVIEW_OPTIONS, sendRenderedBotPart } from "../messages/telegram-text.js";
import {
  buildMessageDetailKeyboard,
  buildMessagesListKeyboard,
  calculateMessagesPaginationRange,
  formatMessageDetailText,
  formatMessagesSelectText,
  MESSAGES_CALLBACK_BACK,
  MESSAGES_CALLBACK_CANCEL,
  MESSAGES_CALLBACK_FORK,
  MESSAGES_CALLBACK_PREFIX,
  MESSAGES_CALLBACK_REVERT,
  parseMessagePageCallback,
  parseMessageSelectCallback,
  TELEGRAM_MESSAGE_LIMIT,
  truncateMessageHistoryText,
} from "../menus/message-history-menu.js";

export type MessagesCallbackDeps = Pick<
  AppContainer,
  | "attachManager"
  | "ensureEventSubscription"
  | "foregroundSessionState"
  | "interactionManager"
  | "keyboardManager"
  | "permissionManager"
  | "questionManager"
  | "resetInteractions"
  | "summaryAggregator"
> & {
  bot: Bot<Context>;
};

interface MessagesListMetadata {
  flow: "messages";
  stage: "list";
  messageId: number;
  projectDirectory: string;
  sessionId: string;
  messages: UserMessageItem[];
  page: number;
}

interface MessagesDetailMetadata {
  flow: "messages";
  stage: "detail";
  messageId: number;
  projectDirectory: string;
  sessionId: string;
  messages: UserMessageItem[];
  page: number;
  selectedIndex: number;
}

type MessagesMetadata = MessagesListMetadata | MessagesDetailMetadata;

function getCallbackMessageId(ctx: Context): number | null {
  const message = ctx.callbackQuery?.message;
  if (!message || !("message_id" in message)) {
    return null;
  }

  const messageId = (message as { message_id?: number }).message_id;
  return typeof messageId === "number" ? messageId : null;
}

function parseMessages(value: unknown): UserMessageItem[] | null {
  if (!Array.isArray(value)) {
    return null;
  }

  const messages: UserMessageItem[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") {
      return null;
    }

    const id = (item as { id?: unknown }).id;
    const text = (item as { text?: unknown }).text;
    const created = (item as { created?: unknown }).created;

    if (typeof id !== "string" || typeof text !== "string" || typeof created !== "number") {
      return null;
    }

    messages.push({ id, text, created });
  }

  return messages;
}

function parseMessagesMetadata(state: InteractionState | null): MessagesMetadata | null {
  if (!state || state.kind !== "custom") {
    return null;
  }

  const flow = state.metadata.flow;
  const stage = state.metadata.stage;
  const messageId = state.metadata.messageId;
  const projectDirectory = state.metadata.projectDirectory;
  const sessionId = state.metadata.sessionId;
  const messages = parseMessages(state.metadata.messages);
  const page =
    typeof state.metadata.page === "number" && Number.isInteger(state.metadata.page)
      ? Math.max(0, state.metadata.page)
      : 0;

  if (
    flow !== "messages" ||
    typeof messageId !== "number" ||
    typeof projectDirectory !== "string" ||
    typeof sessionId !== "string" ||
    !messages
  ) {
    return null;
  }

  if (stage === "list") {
    return {
      flow,
      stage,
      messageId,
      projectDirectory,
      sessionId,
      messages,
      page,
    };
  }

  if (stage === "detail") {
    const selectedIndex = state.metadata.selectedIndex;
    if (
      typeof selectedIndex !== "number" ||
      !Number.isInteger(selectedIndex) ||
      selectedIndex < 0
    ) {
      return null;
    }

    return {
      flow,
      stage,
      messageId,
      projectDirectory,
      sessionId,
      messages,
      page,
      selectedIndex,
    };
  }

  return null;
}

function clearMessagesInteraction(deps: MessagesCallbackDeps, reason: string): void {
  const metadata = parseMessagesMetadata(deps.interactionManager.getSnapshot());
  if (metadata) {
    deps.interactionManager.clear(reason);
  }
}

async function sendLatestAssistantResponse(
  api: Context["api"],
  chatId: number,
  sessionId: string,
  directory: string,
): Promise<void> {
  const response = await loadLatestAssistantResponse(sessionId, directory);
  if (!response) {
    return;
  }

  const prepared = await prepareAssistantDocuments(
    response.text,
    directory,
    () => getCurrentSession()?.id === sessionId,
  );
  const parts = renderAssistantFinalPartsSafe(
    prepared.text,
    directory,
    () => getCurrentSession()?.id === sessionId,
    prepared.markdown,
  );
  for (const part of parts) {
    await sendRenderedBotPart({
      api,
      chatId,
      part,
      options: AGENT_TEXT_LINK_PREVIEW_OPTIONS,
    });
  }
  if (response.completed) await deliverAssistantDocuments(prepared, api, chatId, { disable_notification: true });
}

export async function handleMessagesCallback(
  ctx: Context,
  deps: MessagesCallbackDeps,
): Promise<boolean> {
  const data = ctx.callbackQuery?.data;
  if (!data || !data.startsWith(MESSAGES_CALLBACK_PREFIX)) {
    return false;
  }

  if (isForegroundBusy(deps)) {
    await replyBusyBlocked(ctx);
    return true;
  }

  const metadata = parseMessagesMetadata(deps.interactionManager.getSnapshot());
  const callbackMessageId = getCallbackMessageId(ctx);

  if (!metadata || callbackMessageId === null || metadata.messageId !== callbackMessageId) {
    await ctx.answerCallbackQuery({ text: t("messages.inactive_callback"), show_alert: true });
    return true;
  }

  try {
    if (data === MESSAGES_CALLBACK_REVERT) {
      if (metadata.stage !== "detail") {
        await ctx.answerCallbackQuery({ text: t("messages.inactive_callback"), show_alert: true });
        return true;
      }

      const selectedMessage = metadata.messages[metadata.selectedIndex];
      if (!selectedMessage) {
        await ctx.answerCallbackQuery({ text: t("messages.fetch_error"), show_alert: true });
        return true;
      }

      await ctx.answerCallbackQuery();

      try {
        await opencodeClient.session.revert({
          sessionID: metadata.sessionId,
          directory: metadata.projectDirectory,
          messageID: selectedMessage.id,
        });

        const successText = t("messages.revert_success", { text: selectedMessage.text });
        await ctx.editMessageText(truncateMessageHistoryText(successText, TELEGRAM_MESSAGE_LIMIT));
        clearMessagesInteraction(deps, "messages_revert_success");
      } catch (error) {
        logger.error("[Messages] Error reverting message:", error);
        await ctx.editMessageText(t("messages.revert_error"));
        clearMessagesInteraction(deps, "messages_revert_error");
      }

      return true;
    }

    if (data === MESSAGES_CALLBACK_FORK) {
      if (metadata.stage !== "detail") {
        await ctx.answerCallbackQuery({ text: t("messages.inactive_callback"), show_alert: true });
        return true;
      }

      const selectedMessage = metadata.messages[metadata.selectedIndex];
      if (!selectedMessage) {
        await ctx.answerCallbackQuery({ text: t("messages.fetch_error"), show_alert: true });
        return true;
      }

      if (!isProjectFolderAllowed(metadata.projectDirectory)) {
        await alert(ctx, "projects.folder_filtered");
        return true;
      }
      const confirmSourceFolder = hasProjectFolderFilter() && opencodeServerVersion === "v2";
      if (confirmSourceFolder) {
        // V2 forks at the source session's location, regardless of the menu's directory.
        try {
          const { data: source, error } = await opencodeClient.session.get({
            sessionID: metadata.sessionId,
          });
          if (error || source?.id !== metadata.sessionId) {
            throw error || new Error("No source session returned by OpenCode");
          }
          if (!isProjectFolderAllowed(source.directory)) {
            await alert(ctx, "projects.folder_filtered");
            return true;
          }
        } catch (error) {
          logger.error(`[Messages] Could not confirm folder for fork of ${metadata.sessionId}:`, error);
          await failure(ctx, "messages.fork_error");
          return true;
        }
      }

      if (!confirmSourceFolder) await ctx.answerCallbackQuery();

      try {
        // Submit without waiting on Telegram after confirming the V2 source location.
        const request = opencodeClient.session.fork({
          sessionID: metadata.sessionId,
          messageID: selectedMessage.id,
          directory: metadata.projectDirectory,
        });
        const [{ data: forkedSession, error: forkError }] = await Promise.all([
          request,
          confirmSourceFolder ? ctx.answerCallbackQuery().catch(() => {}) : undefined,
        ]);

        if (forkError || !forkedSession) {
          throw forkError || new Error("No session data received from fork");
        }

        logger.info(
          `[Messages] Forked session: id=${forkedSession.id}, title="${forkedSession.title}", from message=${selectedMessage.id}`,
        );

        const sessionInfo: SessionInfo = {
          id: forkedSession.id,
          title: forkedSession.title,
          directory: metadata.projectDirectory,
        };

        setCurrentSession(sessionInfo);
        // Pull before attaching so the context limit uses the forked session's model.
        await applySessionSettings(forkedSession);
        deps.keyboardManager.updateAgent(getStoredAgent());
        deps.keyboardManager.updateModel(getStoredModel());
        deps.resetInteractions("session_forked");
        await ingestSessionInfoForCache(forkedSession);

        await attachToSession({
          ...deps,
          chatId: ctx.chat!.id,
          session: sessionInfo,
        });

        const successText = t("messages.fork_success", { text: selectedMessage.text });
        await ctx.editMessageText(truncateMessageHistoryText(successText, TELEGRAM_MESSAGE_LIMIT));
        clearMessagesInteraction(deps, "messages_fork_success");
        await deps.keyboardManager.sendKeyboardUpdate(ctx.chat!.id);

        safeBackgroundTask({
          taskName: "messages.sendLatestAssistantResponse",
          task: () =>
            sendLatestAssistantResponse(
              ctx.api,
              ctx.chat!.id,
              forkedSession.id,
              metadata.projectDirectory,
            ),
        });
      } catch (error) {
        logger.error("[Messages] Error forking session:", error);
        await ctx.editMessageText(t("messages.fork_error"));
        clearMessagesInteraction(deps, "messages_fork_error");
      }

      return true;
    }

    if (data === MESSAGES_CALLBACK_BACK) {
      if (metadata.stage !== "detail") {
        await ctx.answerCallbackQuery({ text: t("messages.inactive_callback"), show_alert: true });
        return true;
      }

      const pageSize = config.bot.messagesListLimit;
      const { page: normalizedPage } = calculateMessagesPaginationRange(
        metadata.messages.length,
        metadata.page,
        pageSize,
      );
      await ctx.answerCallbackQuery();
      await ctx.editMessageText(formatMessagesSelectText(normalizedPage), {
        reply_markup: buildMessagesListKeyboard(metadata.messages, normalizedPage, pageSize),
      });

      deps.interactionManager.transition({
        expectedInput: "callback",
        metadata: {
          flow: "messages",
          stage: "list",
          messageId: metadata.messageId,
          projectDirectory: metadata.projectDirectory,
          sessionId: metadata.sessionId,
          messages: metadata.messages,
          page: normalizedPage,
        },
      });

      return true;
    }

    if (data === MESSAGES_CALLBACK_CANCEL) {
      clearMessagesInteraction(deps, "messages_cancelled");
      await cancelMenu(ctx);
      return true;
    }

    const page = parseMessagePageCallback(data);
    if (page !== null) {
      if (metadata.stage !== "list") {
        await ctx.answerCallbackQuery({ text: t("callback.processing_error") });
        return true;
      }

      const pageSize = config.bot.messagesListLimit;
      const { page: normalizedPage, totalPages } = calculateMessagesPaginationRange(
        metadata.messages.length,
        page,
        pageSize,
      );

      if (page >= totalPages || page < 0) {
        await ctx.answerCallbackQuery({ text: t("messages.page_empty_callback") });
        return true;
      }

      await ctx.answerCallbackQuery();
      await ctx.editMessageText(formatMessagesSelectText(normalizedPage), {
        reply_markup: buildMessagesListKeyboard(metadata.messages, normalizedPage, pageSize),
      });

      deps.interactionManager.transition({
        expectedInput: "callback",
        metadata: {
          flow: "messages",
          stage: "list",
          messageId: metadata.messageId,
          projectDirectory: metadata.projectDirectory,
          sessionId: metadata.sessionId,
          messages: metadata.messages,
          page: normalizedPage,
        },
      });

      return true;
    }

    const messageIndex = parseMessageSelectCallback(data);
    if (messageIndex === null || metadata.stage !== "list") {
      await ctx.answerCallbackQuery({ text: t("callback.processing_error") });
      return true;
    }

    const selectedMessage = metadata.messages[messageIndex];
    if (!selectedMessage) {
      await ctx.answerCallbackQuery({ text: t("messages.inactive_callback"), show_alert: true });
      return true;
    }

    await ctx.answerCallbackQuery();
    await ctx.editMessageText(formatMessageDetailText(selectedMessage), {
      reply_markup: buildMessageDetailKeyboard(),
    });

    deps.interactionManager.transition({
      expectedInput: "callback",
      metadata: {
        flow: "messages",
        stage: "detail",
        messageId: metadata.messageId,
        projectDirectory: metadata.projectDirectory,
        sessionId: metadata.sessionId,
        messages: metadata.messages,
        page: metadata.page,
        selectedIndex: messageIndex,
      },
    });

    return true;
  } catch (error) {
    logger.error("[Messages] Error handling messages callback:", error);
    clearMessagesInteraction(deps, "messages_callback_error");
    await ctx.answerCallbackQuery({ text: t("callback.processing_error") }).catch(() => {});
    return true;
  }
}
