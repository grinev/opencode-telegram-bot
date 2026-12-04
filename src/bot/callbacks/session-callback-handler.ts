import type { Bot, Context } from "grammy";
import { opencodeClient } from "../../opencode/client.js";
import { resolveProjectAgent } from "../../app/services/agent-selection-service.js";
import { getStoredModel } from "../../app/services/model-selection-service.js";
import { setCurrentSession } from "../../app/services/session-service.js";
import { switchSessionCleanup } from "../services/session-switch-cleanup.js";
import { applySessionSettings } from "../../app/services/session-settings-service.js";
import type { SessionInfo } from "../../app/types/session.js";
import { clearSession, getCurrentProject, getCurrentSession } from "../../app/stores/settings-store.js";
import { clearAllInteractionState, interactionManager } from "../../app/managers/interaction-manager.js";
import { keyboardManager } from "../keyboards/keyboard-manager.js";
import { appendInlineMenuCancelButton, ensureActiveInlineMenu } from "../menus/inline-menu.js";
import { isForegroundBusy } from "../../app/services/run-control-service.js";
import { replyBusyBlocked } from "../messages/busy-blocked-renderer.js";
import { logger } from "../../utils/logger.js";
import { safeBackgroundTask } from "../../utils/safe-background-task.js";
import { config } from "../../config.js";
import { t } from "../../i18n/index.js";
import { formatSessionTitle } from "../../app/formatters/session-title-formatter.js";
import { alert, failure } from "./feedback.js";
import { attachToSession } from "../../app/services/attach-service.js";
import { switchToProject } from "../../app/services/project-switch-service.js";
import { createProjectSwitchPresentation } from "../services/project-switch-presentation.js";
import { renderAssistantFinalPartsSafe } from "../messages/assistant-rendering.js";
import { sendLongOutputAsFile, shouldSendLongOutputAsFile } from "../messages/send-output-file.js";
import { sendRenderedBotPart } from "../messages/telegram-text.js";
import { truncateTextSafe } from "../render/text-splitter.js";
import {
  buildSessionSelectionMenuView,
  parseBackgroundSessionCallback,
  parseSessionDeleteCallback,
  parseSessionIdCallback,
  parseSessionPageCallback,
  SESSION_CALLBACK_PREFIX,
  loadSessionPage,
} from "../menus/session-selection-menu.js";

// Armed single-session deletes: first tap arms, second tap within the TTL
// executes. Keyed by chat so one chat cannot confirm another's arming.
const armedSessionDeletes = new Map<string, number>();
const SESSION_DELETE_ARM_TTL_MS = 60_000;

/** Test helper: clears armed single-session deletes. */
export function __resetArmedSessionDeletesForTests(): void {
  armedSessionDeletes.clear();
}

function sweepArmedSessionDeletes(now: number): void {
  for (const [key, armedAt] of armedSessionDeletes) {
    if (now - armedAt > SESSION_DELETE_ARM_TTL_MS) {
      armedSessionDeletes.delete(key);
    }
  }
}

export interface SessionSelectDeps {
  bot: Bot<Context>;
  ensureEventSubscription: (directory: string) => Promise<void>;
}

interface SelectSessionByIdOptions {
  source: "menu" | "background_notification";
  deleteCallbackMessage: boolean;
  removeCallbackReplyMarkup: boolean;
  postSelectAction: "preview" | "latest_assistant_response" | "none";
}

type SessionPreviewItem = {
  role: "user" | "assistant";
  text: string;
  created: number;
};

const PREVIEW_MESSAGES_LIMIT = 6;
const LATEST_ASSISTANT_RESPONSE_MESSAGES_LIMIT = 20;
const PREVIEW_ITEM_MAX_LENGTH = 420;
const TELEGRAM_MESSAGE_LIMIT = 4096;

type SessionMessageLike = {
  info: {
    role?: string;
    summary?: boolean;
    time?: {
      created?: number;
    };
  };
  parts: Array<{ type: string; text?: string }>;
};

async function removeCallbackReplyMarkup(ctx: Context): Promise<void> {
  try {
    await ctx.editMessageReplyMarkup();
  } catch (err) {
    logger.debug("[Sessions] Failed to remove background session button:", err);
  }
}

async function selectSessionById(
  ctx: Context,
  deps: SessionSelectDeps,
  sessionId: string,
  options: SelectSessionByIdOptions,
): Promise<void> {
  // A buffered merge chunk belongs to the previous session: drop it instead
  // of flushing, which would race this switch and land in the new session.
  switchSessionCleanup(ctx.chat?.id ?? null, "session_selected");
  const currentProject = getCurrentProject();

  if (!currentProject) {
    clearAllInteractionState("session_select_project_missing");
    await alert(ctx, "sessions.select_project_first");
    return;
  }

  const { data: session, error } = await opencodeClient.session.get({
    sessionID: sessionId,
    directory: currentProject.worktree,
  });

  if (error || !session) {
    throw error || new Error("Failed to get session details");
  }

  logger.info(
    `[Bot] Session selected: id=${session.id}, title="${session.title}", project=${currentProject.worktree}, source=${options.source}`,
  );

  const sessionInfo: SessionInfo = {
    id: session.id,
    title: session.title,
    directory: currentProject.worktree,
  };
  setCurrentSession(sessionInfo);
  // Pull before attaching: the pinned message is rendered inside attachToSession
  // and reads the stored model, so its Model line comes out already pulled.
  applySessionSettings(session);
  clearAllInteractionState("session_switched");

  await ctx.answerCallbackQuery();

  let loadingMessageId: number | null = null;
  if (ctx.chat) {
    try {
      const loadingMessage = await ctx.api.sendMessage(ctx.chat.id, t("sessions.loading_context"));
      loadingMessageId = loadingMessage.message_id;
    } catch (err) {
      logger.error("[Sessions] Failed to send loading message:", err);
    }
  }

  try {
    await attachToSession({
      bot: deps.bot,
      chatId: ctx.chat!.id,
      session: sessionInfo,
      ensureEventSubscription: deps.ensureEventSubscription,
    });
  } catch (err) {
    if (loadingMessageId) {
      try {
        await ctx.api.deleteMessage(ctx.chat!.id, loadingMessageId);
      } catch (deleteError) {
        logger.debug("[Sessions] Failed to delete loading message after follow error:", deleteError);
      }
    }
    logger.error("[Sessions] Error following selected session:", err);
    throw err;
  }

  if (ctx.chat) {
    const chatId = ctx.chat.id;
    const currentAgent = await resolveProjectAgent();

    keyboardManager.updateAgent(currentAgent);
    keyboardManager.updateModel(getStoredModel());

    const contextInfo = keyboardManager.getContextInfo();
    if (contextInfo) {
      keyboardManager.updateContext(contextInfo.tokensUsed, contextInfo.tokensLimit);
    }

    if (loadingMessageId) {
      try {
        await ctx.api.deleteMessage(chatId, loadingMessageId);
      } catch (err) {
        logger.debug("[Sessions] Failed to delete loading message:", err);
      }
    }

    const keyboard = keyboardManager.getKeyboard();
    try {
      await ctx.api.sendMessage(
        chatId,
        t("sessions.selected", { title: formatSessionTitle(session.title) }),
        keyboard ? { reply_markup: keyboard } : {},
      );
    } catch (err) {
      logger.error("[Sessions] Failed to send selection message:", err);
    }

    if (options.postSelectAction === "preview") {
      safeBackgroundTask({
        taskName: "sessions.sendPreview",
        task: () =>
          sendSessionPreview(
            ctx.api,
            chatId,
            null,
            session.title,
            session.id,
            currentProject.worktree,
          ),
      });
    }

    if (options.postSelectAction === "latest_assistant_response") {
      safeBackgroundTask({
        taskName: "sessions.sendLatestAssistantResponse",
        task: () => sendLatestAssistantResponse(ctx.api, chatId, session.id, currentProject.worktree),
      });
    }
  }

  if (options.removeCallbackReplyMarkup) {
    await removeCallbackReplyMarkup(ctx);
  }

  if (options.deleteCallbackMessage) {
    await ctx.deleteMessage();
  }
}

function shouldBlockBackgroundSessionOpen(): boolean {
  const activeInteraction = interactionManager.getSnapshot();
  return activeInteraction !== null && activeInteraction.kind !== "inline";
}

export async function handleRecentSelect(ctx: Context, deps: SessionSelectDeps): Promise<boolean> {
  const data = ctx.callbackQuery?.data;
  if (!data?.startsWith("recent:")) return false;
  if (isForegroundBusy()) {
    await replyBusyBlocked(ctx);
    return true;
  }
  if (!ctx.chat || !(await ensureActiveInlineMenu(ctx, "recent"))) return true;
  const index = /^recent:(\d+)$/.exec(data)?.[1];
  const sessions = interactionManager.getSnapshot()?.metadata.sessions;
  const selected: unknown = Array.isArray(sessions) && index !== undefined ? sessions[Number(index)] : null;
  if (!selected || typeof selected !== "object" || !("id" in selected) ||
      !("directory" in selected) || typeof selected.id !== "string" || typeof selected.directory !== "string") {
    await alert(ctx, "inline.inactive_callback");
    return true;
  }

  const { id: sessionID, directory } = selected;
  const { data: session, error } = await opencodeClient.session.get({ sessionID, directory });
  if (error || !session || session.directory !== directory || session.parentID) {
    await alert(ctx, "inline.inactive_callback");
    return true;
  }

  if (getCurrentProject()?.worktree !== directory) {
    switchSessionCleanup(ctx.chat.id, "recent_project_switched");
    await switchToProject(ctx, { id: session.projectID, name: directory, worktree: directory }, "recent_project_switched", {
      presentation: createProjectSwitchPresentation(),
    });
  }
  await selectSessionById(ctx, deps, sessionID, {
    source: "menu",
    deleteCallbackMessage: true,
    removeCallbackReplyMarkup: false,
    postSelectAction: "latest_assistant_response",
  });
  return true;
}

export async function handleBackgroundSessionOpen(
  ctx: Context,
  deps: SessionSelectDeps,
): Promise<boolean> {
  const data = ctx.callbackQuery?.data;
  if (!data) {
    return false;
  }

  const payload = parseBackgroundSessionCallback(data);
  if (!payload) {
    return false;
  }

  if (isForegroundBusy()) {
    await replyBusyBlocked(ctx);
    return true;
  }

  if (shouldBlockBackgroundSessionOpen()) {
    await ctx.answerCallbackQuery({ text: t("interaction.blocked.finish_current") }).catch(() => {});
    return true;
  }

  try {
    await selectSessionById(ctx, deps, payload.sessionId, {
      source: "background_notification",
      deleteCallbackMessage: false,
      removeCallbackReplyMarkup: true,
      postSelectAction: payload.kind === "assistant_response" ? "latest_assistant_response" : "none",
    });
  } catch (error) {
    logger.error("[Sessions] Error selecting background session:", error);
    await ctx.answerCallbackQuery({ text: t("sessions.select_error"), show_alert: true }).catch(
      () => {},
    );
  }

  return true;
}

export async function handleSessionSelect(ctx: Context, deps: SessionSelectDeps): Promise<boolean> {
  const callbackQuery = ctx.callbackQuery;
  if (!callbackQuery?.data || !callbackQuery.data.startsWith(SESSION_CALLBACK_PREFIX)) {
    return false;
  }

  if (isForegroundBusy()) {
    await replyBusyBlocked(ctx);
    return true;
  }

  const page = parseSessionPageCallback(callbackQuery.data);
  const sessionId = parseSessionIdCallback(callbackQuery.data);
  const deleteSessionId = parseSessionDeleteCallback(callbackQuery.data);

  const isActiveMenu = await ensureActiveInlineMenu(ctx, "session");
  if (!isActiveMenu) {
    return true;
  }

  if (deleteSessionId) {
    await handleSessionDelete(ctx, deleteSessionId);
    return true;
  }

  try {
    const currentProject = getCurrentProject();

    if (!currentProject) {
      clearAllInteractionState("session_select_project_missing");
      await alert(ctx, "sessions.select_project_first");
      return true;
    }

    if (page !== null) {
      try {
        const pageSize = config.bot.sessionsListLimit;
        const search = interactionManager.getSnapshot()?.metadata.search;
        const pageData = await loadSessionPage(currentProject.worktree, page, pageSize, typeof search === "string" ? search : "");
        if (pageData.sessions.length === 0) {
          await ctx.answerCallbackQuery({ text: t("sessions.page_empty_callback") });
          return true;
        }

        const { text, keyboard } = buildSessionSelectionMenuView(pageData, pageSize);
        appendInlineMenuCancelButton(keyboard, "session");
        await ctx.answerCallbackQuery();
        await ctx.editMessageText(text, {
          reply_markup: keyboard,
        });
      } catch (error) {
        logger.error("[Sessions] Error loading sessions page:", error);
        await ctx.answerCallbackQuery({ text: t("sessions.page_load_error_callback") });
      }

      return true;
    }

    if (!sessionId) {
      await ctx.answerCallbackQuery({ text: t("callback.processing_error") });
      return true;
    }

    await selectSessionById(ctx, deps, sessionId, {
      source: "menu",
      deleteCallbackMessage: true,
      removeCallbackReplyMarkup: false,
      postSelectAction: "preview",
    });
  } catch (error) {
    clearAllInteractionState("session_select_error");
    logger.error("[Sessions] Error selecting session:", error);
    await failure(ctx, "sessions.select_error");
  }

  return true;
}

/**
 * Two-tap single session delete from the /sessions menu: the first tap arms
 * the delete, the second tap within a minute executes it.
 */
async function handleSessionDelete(ctx: Context, sessionId: string): Promise<void> {
  const chatId = ctx.chat?.id;
  if (typeof chatId !== "number") {
    await ctx.answerCallbackQuery({ text: t("callback.processing_error") });
    return;
  }

  const now = Date.now();
  sweepArmedSessionDeletes(now);
  const armKey = `${chatId}:${sessionId}`;
  if (!armedSessionDeletes.has(armKey)) {
    armedSessionDeletes.set(armKey, now);
    await alert(ctx, "sessions.delete_confirm");
    return;
  }
  armedSessionDeletes.delete(armKey);

  try {
    const currentProject = getCurrentProject();
    if (!currentProject) {
      await alert(ctx, "sessions.select_project_first");
      return;
    }

    const { error } = await opencodeClient.session.delete({
      sessionID: sessionId,
      directory: currentProject.worktree,
    });
    if (error) {
      logger.warn(`[Sessions] Failed to delete session: id=${sessionId}`, error);
      await failure(ctx, "callback.processing_error");
      return;
    }

    if (getCurrentSession()?.id === sessionId) {
      clearSession();
    }

    logger.info(`[Sessions] Deleted session from menu: id=${sessionId}`);
    await ctx.answerCallbackQuery({ text: t("sessions.deleted_callback") });
    await ctx.deleteMessage().catch(() => {});
  } catch (error) {
    logger.error("[Sessions] Error deleting session:", error);
    await failure(ctx, "callback.processing_error");
  }
}

function extractTextParts(
  parts: Array<{ type: string; text?: string }>,
  options: { trim?: boolean } = {},
): string | null {
  const textParts = parts
    .filter((part) => part.type === "text" && typeof part.text === "string")
    .map((part) => part.text as string);

  if (textParts.length === 0) {
    return null;
  }

  const text = textParts.join("");
  const normalizedText = options.trim === false ? text : text.trim();
  return normalizedText.trim().length > 0 ? normalizedText : null;
}

function truncateText(text: string, maxLength: number): string {
  if (text.length <= maxLength) {
    return text;
  }

  const clipped = truncateTextSafe(text, Math.max(0, maxLength - 3)).trimEnd();
  return `${clipped}...`;
}

async function loadSessionPreview(
  sessionId: string,
  directory: string,
): Promise<SessionPreviewItem[]> {
  try {
    const { data: messages, error } = await opencodeClient.session.messages({
      sessionID: sessionId,
      directory,
      limit: PREVIEW_MESSAGES_LIMIT,
    });

    if (error || !messages) {
      logger.warn("[Sessions] Failed to fetch session messages:", error);
      return [];
    }

    const items = messages
      .map(({ info, parts }) => {
        const role = info.role as "user" | "assistant" | undefined;
        if (role !== "user" && role !== "assistant") {
          return null;
        }

        if (role === "assistant" && (info as { summary?: boolean }).summary) {
          return null;
        }

        const text = extractTextParts(parts as Array<{ type: string; text?: string }>);
        if (!text) {
          return null;
        }

        const created = info.time?.created ?? 0;
        return {
          role,
          text: truncateText(text, PREVIEW_ITEM_MAX_LENGTH),
          created,
        } as SessionPreviewItem;
      })
      .filter((item): item is SessionPreviewItem => Boolean(item));

    return items.sort((a, b) => a.created - b.created);
  } catch (err) {
    logger.error("[Sessions] Error loading session preview:", err);
    return [];
  }
}

function formatSessionPreview(_sessionTitle: string, items: SessionPreviewItem[]): string {
  const lines: string[] = [];

  if (items.length === 0) {
    lines.push(t("sessions.preview.empty"));
    return lines.join("\n");
  }

  lines.push(t("sessions.preview.title"));

  items.forEach((item, index) => {
    const label = item.role === "user" ? t("sessions.preview.you") : t("sessions.preview.agent");
    lines.push(`${label} ${item.text}`);
    if (index < items.length - 1) {
      lines.push("");
    }
  });

  const rawMessage = lines.join("\n");
  return truncateText(rawMessage, TELEGRAM_MESSAGE_LIMIT);
}

async function sendSessionPreview(
  api: Context["api"],
  chatId: number,
  messageId: number | null,
  sessionTitle: string,
  sessionId: string,
  directory: string,
): Promise<void> {
  const previewItems = await loadSessionPreview(sessionId, directory);
  const finalText = formatSessionPreview(sessionTitle, previewItems);

  if (messageId) {
    try {
      await api.editMessageText(chatId, messageId, finalText);
      return;
    } catch (err) {
      logger.warn("[Sessions] Failed to edit preview message, sending new one:", err);
    }
  }

  try {
    await api.sendMessage(chatId, finalText);
  } catch (err) {
    logger.error("[Sessions] Failed to send session preview message:", err);
  }
}

async function loadLatestAssistantResponse(
  sessionId: string,
  directory: string,
): Promise<string | null> {
  try {
    const { data: messages, error } = await opencodeClient.session.messages({
      sessionID: sessionId,
      directory,
      limit: LATEST_ASSISTANT_RESPONSE_MESSAGES_LIMIT,
    });

    if (error || !messages) {
      logger.warn("[Sessions] Failed to fetch latest assistant response:", error);
      return null;
    }

    const latestResponse = (messages as SessionMessageLike[]).reduce<{
      text: string;
      created: number;
    } | null>((latest, message) => {
      if (message.info.role !== "assistant" || message.info.summary) {
        return latest;
      }

      const text = extractTextParts(message.parts, { trim: false });
      if (!text) {
        return latest;
      }

      const created = message.info.time?.created ?? 0;
      if (!latest || created >= latest.created) {
        return { text, created };
      }

      return latest;
    }, null);

    return latestResponse?.text ?? null;
  } catch (err) {
    logger.error("[Sessions] Error loading latest assistant response:", err);
    return null;
  }
}

async function sendLatestAssistantResponse(
  api: Context["api"],
  chatId: number,
  sessionId: string,
  directory: string,
): Promise<void> {
  const responseText = await loadLatestAssistantResponse(sessionId, directory);
  if (!responseText) {
    return;
  }

  const parts = renderAssistantFinalPartsSafe(responseText);
  for (const part of parts) {
    await sendRenderedBotPart({
      api,
      chatId,
      part,
    });
  }

  if (shouldSendLongOutputAsFile(responseText)) {
    await sendLongOutputAsFile({ api, chatId, text: responseText });
  }
}
