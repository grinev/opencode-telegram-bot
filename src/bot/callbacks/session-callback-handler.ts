import type { Bot, Context } from "grammy";
import type { Session } from "@opencode-ai/sdk/v2";
import type { AppContainer } from "../../app/bootstrap/app-container.js";
import { opencodeClient } from "../../opencode/client.js";
import {
  getStoredAgent,
  resolveProjectAgent,
  selectAgent,
} from "../../app/services/agent-selection-service.js";
import { getStoredModel, selectModel } from "../../app/services/model-selection-service.js";
import type { ModelInfo } from "../../app/types/model.js";
import { setCurrentSession } from "../../app/services/session-service.js";
import {
  captureReplyBoundary,
  markSessionReplyRead,
  trackObservedReply,
} from "../../app/services/session-reply-read-service.js";
import { applySessionSettings } from "../../app/services/session-settings-service.js";
import type { SessionInfo } from "../../app/types/session.js";
import type { ProjectInfo } from "../../app/types/project.js";
import { getCurrentProject, getCurrentSession } from "../../app/stores/settings-store.js";
import { switchToProject } from "../../app/services/project-switch-service.js";
import { normalizePathKey } from "../../app/services/worktree-service.js";
import {
  hasProjectFolderFilter,
  isProjectFolderAllowed,
} from "../../app/services/project-folder-filter.js";
import { loadSessionPage, searchSessions } from "../../app/services/session-list-service.js";
import {
  isFilteredGlobalProjectGroup,
  isGlobalRootSession,
} from "../../app/services/global-project-sessions-service.js";
import { createProjectSwitchPresentation } from "../services/project-switch-presentation.js";
import { appendInlineMenuCancelButton, ensureActiveInlineMenu } from "../menus/inline-menu.js";
import { readInlineRowIndex } from "../menus/inline-row-revision.js";
import { isForegroundBusy } from "../../app/services/run-control-service.js";
import { replyBusyBlocked } from "../messages/busy-blocked-renderer.js";
import { logger } from "../../utils/logger.js";
import { safeBackgroundTask } from "../../utils/safe-background-task.js";
import { serverProjectFolderKey } from "../../utils/project-folder-paths.js";
import { config } from "../../config.js";
import { t } from "../../i18n/index.js";
import { formatSessionTitle } from "../../app/formatters/session-title-formatter.js";
import { alert, failure } from "./feedback.js";
import {
  getSearchState,
  isPublishingSearchPage,
  isSameSearch,
  refreshSearchPage,
  runSearchQuery,
  showSearchPrompt,
} from "./search-interaction.js";
import { attachToSession } from "../../app/services/attach-service.js";
import { renderAssistantFinalPartsSafe } from "../messages/assistant-rendering.js";
import {
  prepareAssistantDocuments,
  deliverAssistantDocuments,
} from "../messages/assistant-document-delivery.js";
import {
  AGENT_TEXT_LINK_PREVIEW_OPTIONS,
  sendBotText,
  sendRenderedBotPart,
} from "../messages/telegram-text.js";
import {
  buildSessionPickQuote,
  findEligibleReply,
  findLatestUserPrompt,
  findMessageById,
  findPendingUserPrompt,
  type SessionPickMessage,
} from "../../app/services/session-pick-reply.js";
import type { QuotedNotification } from "../../app/services/quoted-notification.js";
import {
  buildSessionSelectionMenuView,
  parseBackgroundSessionCallback,
  parseSessionIdCallback,
  parseSessionPageCallback,
  SESSION_CALLBACK_PREFIX,
  SESSION_SEARCH_QUERY_MAX_LENGTH,
  bindSessionDirectories,
  buildSessionSearchView,
} from "../menus/session-selection-menu.js";

export type SessionSelectDeps = Pick<
  AppContainer,
  | "attachManager"
  | "ensureEventSubscription"
  | "foregroundSessionState"
  | "interactionManager"
  | "keyboardManager"
  | "permissionManager"
  | "sessionMetricsManager"
  | "questionManager"
  | "resetInteractions"
  | "summaryAggregator"
> & {
  bot: Bot<Context>;
};

/** The managers a project switch needs on top of the ones a session selection needs. */
export type BackgroundSessionOpenDeps = SessionSelectDeps &
  Pick<AppContainer, "goalManager" | "resetAggregator">;

type SessionSearchDeps = Pick<AppContainer, "interactionManager">;

export async function handleSessionSearchTextInput(
  ctx: Context,
  deps: SessionSearchDeps,
): Promise<boolean> {
  // A session title never comes near this length; the cap keeps the heading sendable.
  return runSearchQuery(
    ctx,
    deps,
    "session-search",
    ctx.message?.text?.slice(0, SESSION_SEARCH_QUERY_MAX_LENGTH),
    "sessions.fetch_error",
    (query, isCurrent) => loadSessionSearchView(query, 0, isCurrent),
  );
}

async function loadSessionSearchView(query: string, page: number, isCurrent: () => boolean) {
  const project = getCurrentProject();
  if (!project) throw new Error("Project no longer selected");
  const sessions = await searchSessions(project, query, isCurrent);
  const view = buildSessionSearchView(sessions, query, page, config.bot.sessionsListLimit);
  return {
    ...view,
    metadata: {
      ids: sessions.map((session) => session.id),
      sessionDirectories: bindSessionDirectories(sessions),
      rowRevision: view.rowRevision,
    },
  };
}

export async function handleSessionSearchCallback(
  ctx: Context,
  deps: BackgroundSessionOpenDeps,
): Promise<boolean> {
  const data = ctx.callbackQuery?.data;
  if (!data || (data !== "session:search" && !data.startsWith("session:search:"))) return false;
  if (isForegroundBusy(deps)) {
    await replyBusyBlocked(ctx);
    return true;
  }
  if (data === "session:search") {
    if (!(await ensureActiveInlineMenu(ctx, "session", deps))) return true;
    const initial = deps.interactionManager.getSnapshot();
    await ctx.answerCallbackQuery().catch(() => {});
    await ctx.deleteMessage().catch(() => {});
    const current = deps.interactionManager.getSnapshot();
    if (current?.kind !== "inline" || current.metadata.messageId !== initial?.metadata.messageId)
      return true;
    await showSearchPrompt(ctx, deps, "session-search");
    return true;
  }
  const state = getSearchState(deps, "session-search");
  if (
    !state ||
    state.stage !== "results" ||
    state.messageId !== ctx.callbackQuery?.message?.message_id
  ) {
    await ctx
      .answerCallbackQuery({ text: t("inline.inactive_callback"), show_alert: true })
      .catch(() => {});
    return true;
  }
  if (data === "session:search:again") {
    await ctx.answerCallbackQuery().catch(() => {});
    await ctx.deleteMessage().catch(() => {});
    if (!isSameSearch(deps, state)) return true;
    await showSearchPrompt(ctx, deps, "session-search");
    return true;
  }
  if (data.startsWith("session:search:page:")) {
    const raw = data.slice("session:search:page:".length);
    if (!/^\d+$/.test(raw) || typeof state.query !== "string") return true;
    const query = state.query;
    await refreshSearchPage(ctx, deps, state, "sessions.page_load_error_callback", (isCurrent) =>
      loadSessionSearchView(query, Number(raw), isCurrent),
    );
    return true;
  }
  if (data.startsWith("session:search:result:")) {
    if (isPublishingSearchPage(state)) {
      await ctx.answerCallbackQuery().catch(() => {});
      return true;
    }
    const index = readInlineRowIndex(data.slice("session:search:result:".length), state.rowRevision);
    const id = index !== undefined && Array.isArray(state.ids) ? state.ids[index] : undefined;
    if (typeof id !== "string") {
      await alert(ctx, "inline.inactive_callback");
      return true;
    }
    try {
      await selectSessionById(ctx, deps, id, {
        source: "menu",
        deleteCallbackMessage: true,
        removeCallbackReplyMarkup: false,
        postSelectAction: "preview",
        searchState: state,
      });
    } catch (error) {
      if (!isSameSearch(deps, state)) {
        await ctx.answerCallbackQuery().catch(() => {});
        return true;
      }
      deps.resetInteractions("session_select_error");
      logger.error("[Sessions] Error selecting session:", error);
      await failure(ctx, "sessions.select_error");
    }
    return true;
  }
  return true;
}

interface SelectSessionByIdOptions {
  source: "menu" | "background_notification";
  deleteCallbackMessage: boolean;
  removeCallbackReplyMarkup: boolean;
  postSelectAction: "preview" | "latest_assistant_response" | "none";
  searchState?: Record<string, unknown>;
  resolvedSession?: Session;
}

const LATEST_ASSISTANT_RESPONSE_MESSAGES_LIMIT = 20;
const SESSION_PICK_PAGE_SIZE = 20;
const SESSION_PICK_SEND_GAP_MS = 1000;

async function removeCallbackReplyMarkup(ctx: Context): Promise<void> {
  try {
    await ctx.editMessageReplyMarkup();
  } catch (err) {
    logger.debug("[Sessions] Failed to remove background session button:", err);
  }
}

export async function selectSessionById(
  ctx: Context,
  deps: BackgroundSessionOpenDeps,
  sessionId: string,
  options: SelectSessionByIdOptions,
): Promise<void> {
  let currentProject = getCurrentProject();

  if (!currentProject) {
    deps.resetInteractions("session_select_project_missing");
    await alert(ctx, "sessions.select_project_first");
    return;
  }

  const fromGroup = !options.resolvedSession && isFilteredGlobalProjectGroup(currentProject);
  let lookupDirectory = currentProject.worktree;
  if (fromGroup) {
    const metadata = options.searchState ?? deps.interactionManager.getSnapshot()?.metadata;
    const dirs = metadata?.sessionDirectories;
    const directory: unknown = dirs instanceof Map ? dirs.get(sessionId) : undefined;
    if (typeof directory !== "string") {
      await alert(ctx, "inline.inactive_callback");
      return;
    }
    lookupDirectory = directory;
  }
  const { data: session, error } = options.resolvedSession
    ? { data: options.resolvedSession, error: undefined }
    : await opencodeClient.session.get({ sessionID: sessionId, directory: lookupDirectory });

  if (options.searchState && !isSameSearch(deps, options.searchState)) {
    await ctx.answerCallbackQuery().catch(() => {});
    return;
  }

  if (error || !session) {
    throw error || new Error("Failed to get session details");
  }
  if (!isProjectFolderAllowed(session.directory)) {
    await alert(ctx, "projects.folder_filtered");
    return;
  }
  if (fromGroup && (session.id !== sessionId || !isGlobalRootSession(session))) {
    await alert(ctx, "inline.inactive_callback");
    return;
  }
  if (
    options.source === "background_notification" &&
    (session.id !== sessionId ||
      !session.directory?.trim() ||
      !isSameNoticeFolder(session.directory, currentProject.worktree))
  ) {
    throw new Error(`Session ${sessionId} no longer belongs to ${currentProject.worktree}`);
  }

  if (
    options.source === "menu" &&
    hasProjectFolderFilter() &&
    session.directory !== currentProject.worktree
  ) {
    currentProject = projectOfSession(session);
    await switchToProject(ctx, currentProject, "session_folder_switched", {
      ...deps,
      presentation: createProjectSwitchPresentation(deps),
    });
  }

  logger.info(
    `[Bot] Session selected: id=${session.id}, title="${session.title}", project=${currentProject.worktree}, source=${options.source}`,
  );

  const sessionInfo: SessionInfo = {
    id: session.id,
    title: session.title,
    directory: currentProject.worktree,
  };
  const previousSession = getCurrentSession();
  setCurrentSession(sessionInfo);
  // Pull before attaching so context uses the selected session's model.
  const modelChanged = await applySessionSettings(session);
  deps.resetInteractions("session_switched");

  await ctx.answerCallbackQuery();

  let loadingMessageId: number | null = null;
  if (ctx.chat) {
    try {
      const loadingMessage = await ctx.api.sendMessage(ctx.chat.id, t("sessions.loading_context"), {
        disable_notification: true,
      });
      loadingMessageId = loadingMessage.message_id;
    } catch (err) {
      logger.error("[Sessions] Failed to send loading message:", err);
    }
  }

  const deliverPick = options.postSelectAction === "preview" && Boolean(ctx.chat);
  const deliverNoticeReply = options.postSelectAction === "latest_assistant_response" && Boolean(ctx.chat);
  const pickMessages = deliverPick
    ? await loadSessionPickMessages(session.id, currentProject.worktree, true)
    : null;
  const pickBoundary = deliverNoticeReply ? undefined : (
    (pickMessages && findEligibleReply(pickMessages, true)?.completed) ??
    await captureReplyBoundary(sessionInfo)
  );
  const busyBeforeAttach = deliverNoticeReply ? null : await readSessionBusy(session.id, currentProject.worktree);
  const pickGeneration = deliverPick || deliverNoticeReply ? deps.summaryAggregator.holdOutbound() : null;

  try {
    try {
      await attachToSession({
        ...deps,
        chatId: ctx.chat!.id,
        session: sessionInfo,
      });
    } catch (err) {
      if (loadingMessageId && ctx.chat) {
        try {
          await ctx.api.deleteMessage(ctx.chat.id, loadingMessageId);
        } catch (deleteError) {
          logger.debug(
            "[Sessions] Failed to delete loading message after follow error:",
            deleteError,
          );
        }
      }
      logger.error("[Sessions] Error following selected session:", err);
      if (ctx.chat && options.source === "menu") {
        await deps.keyboardManager.sendKeyboardUpdate(ctx.chat.id);
      }
      throw err;
    }
    // A notice must catch completions up to attachment, not just up to the older click.
    // Use this same captured reply as the boundary and the replay while live output is held.
    // SSE can deliver the completion before OpenCode's busy status response gets back.
    const heldReplyCursor = deliverNoticeReply ? deps.summaryAggregator.getHeldReplyCompletionCursor() : 0;
    const observedBusy = deliverNoticeReply
      ? await readSessionBusy(session.id, currentProject.worktree)
      : busyBeforeAttach;
    let noticeReply = deliverNoticeReply ? await loadLatestAssistantResponse(session.id, session.directory) : null;
    let noticeIdleReplay = observedBusy === false;
    if (observedBusy === true) {
      const boundary = deliverNoticeReply
        ? noticeReply?.completedBoundary ?? await captureReplyBoundary(sessionInfo)
        : pickBoundary;
      await trackObservedReply(session.id, boundary);
      if (deliverNoticeReply && await readSessionBusy(session.id, currentProject.worktree) === false) {
        // Idle alone says nothing about which reply the first snapshot contains, and
        // another run can start after a held completion even while status is in flight.
        const latest = await loadLatestAssistantResponse(session.id, session.directory);
        const newerReply = latest?.shownAt != null && latest.shownAt > (boundary ?? 0);
        if (newerReply) {
          noticeReply = latest;
        }
        if (noticeReply?.shownAt != null) {
          const laterWork = (latest?.latestWorkAt ?? 0) > noticeReply.shownAt;
          const exactCompletion = noticeReply.messageId !== undefined &&
            deps.summaryAggregator.completedHeldReplyAfter(noticeReply.messageId, heldReplyCursor);
          const uninterrupted = !deps.summaryAggregator.hasHeldTurnBoundaryAfter(heldReplyCursor);
          noticeIdleReplay = latest !== null && !laterWork &&
            (exactCompletion || (newerReply && uninterrupted));
          if (newerReply && !noticeIdleReplay) {
            // Still replay what is available; it cannot clear the observation of later work.
            await trackObservedReply(session.id, noticeReply.shownAt);
          }
        }
      }
    }

    if (previousSession?.id === session.id && modelChanged) {
      await deps.sessionMetricsManager.refreshContextLimit();
    }

    if (ctx.chat) {
      const chatId = ctx.chat.id;
      const currentAgent = await resolveProjectAgent();

      deps.keyboardManager.updateAgent(currentAgent);
      deps.keyboardManager.updateModel(getStoredModel());

      const contextInfo = deps.keyboardManager.getContextInfo();
      if (contextInfo) {
        deps.keyboardManager.updateContext(contextInfo.tokensUsed, contextInfo.tokensLimit);
      }

      if (loadingMessageId) {
        try {
          await ctx.api.deleteMessage(chatId, loadingMessageId);
        } catch (err) {
          logger.debug("[Sessions] Failed to delete loading message:", err);
        }
      }

      const keyboard = deps.keyboardManager.getKeyboard();
      try {
        await ctx.api.sendMessage(
          chatId,
          t("sessions.selected", { title: formatSessionTitle(session.title) }),
          keyboard ? { reply_markup: keyboard } : {},
        );
      } catch (err) {
        logger.error("[Sessions] Failed to send selection message:", err);
      }

      if (deliverPick) {
        await sendSessionPickTranscript(
          ctx.api,
          chatId,
          session.id,
          session.directory,
          pickMessages,
          observedBusy !== false,
        );
      }

      if (noticeReply) {
        try {
          const shown = await sendLatestAssistantResponse(ctx.api, chatId, session.id, session.directory, noticeReply, noticeIdleReplay);
          if (shown && noticeReply.messageId) {
            deps.summaryAggregator.markAssistantReplyReplayed(session.id, noticeReply.messageId);
          }
        } catch (error) {
          logger.error("[Sessions] Failed to replay the notice reply:", error);
        }
      }
    }
  } finally {
    if (pickGeneration !== null) {
      releaseSessionPickHold(deps.summaryAggregator, pickGeneration);
    }
  }

  if (options.removeCallbackReplyMarkup) {
    await removeCallbackReplyMarkup(ctx);
  }

  if (options.deleteCallbackMessage) {
    await ctx.deleteMessage();
  }
}

function rejectBlockedBackgroundOpen(ctx: Context, deps: SessionSelectDeps): Promise<unknown> | undefined {
  if (isForegroundBusy(deps)) return replyBusyBlocked(ctx);
  const activeInteraction = deps.interactionManager.getSnapshot();
  if (activeInteraction && activeInteraction.kind !== "inline") {
    return ctx.answerCallbackQuery({ text: t("interaction.blocked.finish_current") }).catch(() => {});
  }
  return undefined;
}

const BACKGROUND_PROJECT_SWITCH_REASON = "background_session_project_switched";
const BACKGROUND_OPEN_ROLLBACK_REASON = "background_session_open_rollback";

function isSameNoticeFolder(left: string, right: string): boolean {
  const key = hasProjectFolderFilter() ? serverProjectFolderKey : normalizePathKey;
  return key(left) === key(right);
}

/** What the selection looked like before a notification moved it to another project. */
interface BackgroundOpenRollback {
  project: ProjectInfo | undefined;
  session: SessionInfo | undefined;
  agent: string;
  model: ModelInfo;
}

async function readNotifiedSession(sessionId: string) {
  const { data, error } = await opencodeClient.session.get({ sessionID: sessionId });
  if (error || data?.id !== sessionId || !data.directory?.trim()) {
    throw error || new Error(`No location returned for session ${sessionId}`);
  }
  return data;
}

/** The project a session belongs to, recorded the way the recent-sessions menu records it. */
function projectOfSession(session: { projectID: string; directory: string }): ProjectInfo {
  return { id: session.projectID, worktree: session.directory, name: session.directory };
}

/**
 * Restore persisted selection before fallible keyboard and attachment refreshes.
 */
async function restoreSelectionAfterFailedOpen(
  ctx: Context,
  deps: BackgroundSessionOpenDeps,
  previous: BackgroundOpenRollback,
): Promise<void> {
  try {
    selectAgent(previous.agent);
    selectModel(previous.model);
    const restoreProject = switchToProject(ctx, previous.project, BACKGROUND_OPEN_ROLLBACK_REASON, {
      ...deps,
      presentation: createProjectSwitchPresentation(deps),
    });
    if (previous.session) setCurrentSession(previous.session);
    await restoreProject.catch((error) => {
      logger.warn("[Sessions] Failed to refresh the restored project:", error);
    });
    if (previous.session && ctx.chat) {
      await attachToSession({ ...deps, chatId: ctx.chat.id, session: previous.session });
    }
  } catch (error) {
    logger.error(
      "[Sessions] Failed to restore the selection after a failed background open:",
      error,
    );
  } finally {
    deps.keyboardManager.updateAgent(previous.agent);
    deps.keyboardManager.updateModel(previous.model);
    if (ctx.chat) await deps.keyboardManager.sendKeyboardUpdate(ctx.chat.id).catch(() => {});
  }
}

export async function handleBackgroundSessionOpen(
  ctx: Context,
  deps: BackgroundSessionOpenDeps,
): Promise<boolean> {
  const data = ctx.callbackQuery?.data;
  if (!data) {
    return false;
  }

  const payload = parseBackgroundSessionCallback(data);
  if (!payload) {
    return false;
  }

  const initialBlock = rejectBlockedBackgroundOpen(ctx, deps);
  if (initialBlock) {
    await initialBlock;
    return true;
  }

  // An old notification outlives the project it was sent from: its session, not the selected
  // project, decides where the prompt runs, so the selection is moved to that project first.
  let rollback: BackgroundOpenRollback | null = null;

  try {
    const notified = await readNotifiedSession(payload.sessionId);
    const lookupBlock = rejectBlockedBackgroundOpen(ctx, deps);
    if (lookupBlock) {
      await lookupBlock;
      return true;
    }
    if (!isProjectFolderAllowed(notified.directory)) {
      await alert(ctx, "projects.folder_filtered");
      return true;
    }
    const previousProject = getCurrentProject();
    rollback = {
      project: previousProject,
      session: getCurrentSession(),
      agent: getStoredAgent(),
      model: { ...getStoredModel() },
    };
    if (
      !previousProject ||
      !isSameNoticeFolder(notified.directory, previousProject.worktree)
    ) {
      await switchToProject(ctx, projectOfSession(notified), BACKGROUND_PROJECT_SWITCH_REASON, {
        ...deps,
        presentation: createProjectSwitchPresentation(deps),
      });
      const switchBlock = rejectBlockedBackgroundOpen(ctx, deps);
      if (switchBlock) {
        await switchBlock;
        await restoreSelectionAfterFailedOpen(ctx, deps, rollback);
        return true;
      }
    }

    await selectSessionById(ctx, deps, payload.sessionId, {
      source: "background_notification",
      resolvedSession: notified,
      deleteCallbackMessage: false,
      removeCallbackReplyMarkup: true,
      postSelectAction:
        payload.kind === "assistant_response" ? "latest_assistant_response" : "none",
    });
  } catch (error) {
    logger.error("[Sessions] Error selecting background session:", error);
    if (rollback) {
      await restoreSelectionAfterFailedOpen(ctx, deps, rollback);
    }
    await ctx
      .answerCallbackQuery({ text: t("sessions.select_error"), show_alert: true })
      .catch(() => {});
  }

  return true;
}

export async function handleSessionSelect(
  ctx: Context,
  deps: BackgroundSessionOpenDeps,
): Promise<boolean> {
  const callbackQuery = ctx.callbackQuery;
  if (!callbackQuery?.data || !callbackQuery.data.startsWith(SESSION_CALLBACK_PREFIX)) {
    return false;
  }

  if (isForegroundBusy(deps)) {
    await replyBusyBlocked(ctx);
    return true;
  }

  const page = parseSessionPageCallback(callbackQuery.data);
  const sessionId = parseSessionIdCallback(callbackQuery.data);

  const isActiveMenu = await ensureActiveInlineMenu(ctx, "session", deps);
  if (!isActiveMenu) {
    return true;
  }

  try {
    const currentProject = getCurrentProject();

    if (!currentProject) {
      deps.resetInteractions("session_select_project_missing");
      await alert(ctx, "sessions.select_project_first");
      return true;
    }

    if (page !== null) {
      try {
        const pageSize = config.bot.sessionsListLimit;
        const pageData = await loadSessionPage(currentProject, page, pageSize);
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
        const active = deps.interactionManager.getSnapshot();
        if (
          active?.kind === "inline" && active.metadata.messageId === callbackQuery.message?.message_id
        ) {
          deps.interactionManager.transition({
            metadata: { ...active.metadata, sessionDirectories: bindSessionDirectories(pageData.sessions) },
          });
        }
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
    deps.resetInteractions("session_select_error");
    logger.error("[Sessions] Error selecting session:", error);
    await failure(ctx, "sessions.select_error");
  }

  return true;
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

function sessionPickSendGapMs(): number {
  return process.env.VITEST ? 0 : SESSION_PICK_SEND_GAP_MS;
}

function waitForSessionPickSend(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, sessionPickSendGapMs()));
}

/**
 * Releases the outbound hold in the background: the deferred live-stream updates are
 * replayed at a send gap, and awaiting that here would block grammY's sequential update
 * loop for as long as the picked session keeps streaming.
 */
function releaseSessionPickHold(
  aggregator: SessionSelectDeps["summaryAggregator"],
  generation: number,
): void {
  safeBackgroundTask({
    taskName: "sessions.releasePickOutbound",
    task: async () => {
      try {
        if (aggregator.hasDeferredOutbound()) {
          await waitForSessionPickSend();
        }
      } finally {
        await aggregator.drainOutbound(sessionPickSendGapMs(), generation);
      }
    },
  });
}

async function readSessionBusy(sessionId: string, directory: string): Promise<boolean | null> {
  try {
    const { data, error } = await opencodeClient.session.status({ directory });
    if (error || !data) {
      logger.warn("[Sessions] Failed to read session status for pick:", error);
      return null;
    }
    const status = data[sessionId]?.type;
    return status === "busy" || status === "retry";
  } catch (err) {
    logger.warn("[Sessions] Failed to read session status for pick:", err);
    return null;
  }
}

async function loadSessionPickMessages(
  sessionId: string,
  directory: string,
  busy: boolean,
): Promise<SessionPickMessage[] | null> {
  const loaded: SessionPickMessage[] = [];
  const seen = new Set<string>();
  let before: string | undefined;

  try {
    for (;;) {
      const { data, error } = await opencodeClient.session.messages({
        sessionID: sessionId,
        directory,
        limit: SESSION_PICK_PAGE_SIZE,
        ...(before ? { before } : {}),
      });

      if (error || !data) {
        logger.warn("[Sessions] Failed to fetch session messages for pick:", error);
        // Keep the pages already loaded: a failing cursor must not turn a readable
        // transcript into "No recent messages".
        return loaded.length > 0 ? loaded : null;
      }

      const pageMessages = data as SessionPickMessage[];
      if (pageMessages.length === 0) {
        return loaded;
      }

      let added = 0;
      for (const message of pageMessages) {
        const id = message.info.id;
        if (id && seen.has(id)) {
          continue;
        }
        if (id) {
          seen.add(id);
        }
        loaded.push(message);
        added += 1;
      }

      if (added === 0 || findEligibleReply(loaded, busy)) {
        return loaded;
      }
      if (pageMessages.length < SESSION_PICK_PAGE_SIZE) {
        return loaded;
      }

      const oldest = pageMessages.reduce((current, message) => {
        const created = message.info.time?.created ?? 0;
        const currentCreated = current.info.time?.created ?? 0;
        return created < currentCreated ? message : current;
      });
      if (!oldest.info.id || oldest.info.id === before) {
        return loaded;
      }
      before = oldest.info.id;
    }
  } catch (err) {
    logger.error("[Sessions] Error loading session messages for pick:", err);
    return loaded.length > 0 ? loaded : null;
  }
}

async function loadParentMessage(
  sessionId: string,
  messageId: string,
  directory: string,
): Promise<SessionPickMessage | null> {
  try {
    const { data, error } = await opencodeClient.session.message({
      sessionID: sessionId,
      messageID: messageId,
      directory,
    });
    if (error || !data) {
      logger.warn("[Sessions] Failed to load the user message for the shown reply:", error);
      return null;
    }
    return data as SessionPickMessage;
  } catch (err) {
    logger.warn("[Sessions] Failed to load the user message for the shown reply:", err);
    return null;
  }
}

async function sendPickQuote(
  api: Context["api"],
  chatId: number,
  quote: QuotedNotification,
): Promise<void> {
  await waitForSessionPickSend();
  try {
    await sendBotText({
      api,
      chatId,
      text: quote.text,
      rawFallbackText: quote.rawFallbackText,
      format: "markdown_v2",
    });
  } catch (err) {
    logger.error("[Sessions] Failed to send the session pick quote:", err);
  }
}

async function sendSessionPickTranscript(
  api: Context["api"],
  chatId: number,
  sessionId: string,
  directory: string,
  messages: SessionPickMessage[] | null,
  busy: boolean,
): Promise<void> {
  const reply = messages ? findEligibleReply(messages, busy) : null;
  let quoteSource: SessionPickMessage | null = null;

  if (messages && reply?.parentId) {
    quoteSource = findMessageById(messages, reply.parentId);
    if (!quoteSource) {
      quoteSource = await loadParentMessage(sessionId, reply.parentId, directory);
    }
  } else if (messages && !reply) {
    quoteSource = findLatestUserPrompt(messages);
  }

  const quote = quoteSource ? buildSessionPickQuote(quoteSource) : null;
  if (quote) {
    await sendPickQuote(api, chatId, quote);
  } else if (!reply) {
    await waitForSessionPickSend();
    try {
      await api.sendMessage(chatId, t("sessions.preview.empty"));
    } catch (err) {
      logger.error("[Sessions] Failed to send the empty session notice:", err);
    }
  }

  if (!reply) {
    return;
  }

  const prepared = await prepareAssistantDocuments(
    reply.text,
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
    await waitForSessionPickSend();
    await sendRenderedBotPart({ api, chatId, part, options: AGENT_TEXT_LINK_PREVIEW_OPTIONS });
  }
  if (reply.completed !== undefined)
    await deliverAssistantDocuments(prepared, api, chatId, { disable_notification: true });

  // The reply is in the chat now: its session stops carrying the unread mark. A send that threw
  // above leaves the mark where it was, and so does a reply that has not finished yet.
  if (reply.completed !== undefined && parts.length > 0) {
    markSessionReplyRead(sessionId, reply.completed, !busy);
  }

  // A message sent after the shown reply started is still waiting for its own reply: show it
  // too, so the picked session does not look like the message never went through.
  const pendingPrompt = messages ? findPendingUserPrompt(messages, reply.created) : null;
  const pendingQuote = pendingPrompt ? buildSessionPickQuote(pendingPrompt) : null;
  if (pendingQuote) {
    await sendPickQuote(api, chatId, pendingQuote);
  }
}

type NoticeReply = {
  text: string;
  messageId?: string | undefined;
  shownAt: number | null;
  completedBoundary?: number | undefined;
  latestWorkAt: number;
};

async function loadLatestAssistantResponse(
  sessionId: string,
  directory: string,
): Promise<NoticeReply | null> {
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

    const latestResponse = (messages as SessionPickMessage[]).reduce<{
      text: string;
      created: number;
      messageId?: string | undefined;
      completedAt?: number | undefined;
      errored: boolean;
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
        return {
          text,
          created,
          messageId: message.info.id,
          completedAt: message.info.time?.completed,
          errored: Boolean(message.info.error),
        };
      }

      return latest;
    }, null);

    if (!latestResponse) {
      return null;
    }

    // Only a finished, successful reply is the reply a mark is about. One that failed or is still
    // streaming is shown as it is, and clears nothing.
    return {
      text: latestResponse.text,
      messageId: latestResponse.messageId,
      shownAt: latestResponse.errored ? null : (latestResponse.completedAt ?? null),
      // The replay and observation must use the same history snapshot.
      completedBoundary: findEligibleReply(messages as SessionPickMessage[], true)?.completed,
      latestWorkAt: (messages as SessionPickMessage[]).reduce((latest, { info }) =>
        info.role === "user" || (info.role === "assistant" && !info.summary)
          ? Math.max(latest, info.time?.created ?? 0)
          : latest, 0),
    };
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
  response: NoticeReply,
  idle: boolean,
): Promise<boolean> {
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
  if (response.shownAt !== null)
    await deliverAssistantDocuments(prepared, api, chatId, { disable_notification: true });

  // The notification showed the reply itself, so the session stops carrying its mark; a failed
  // send threw above and leaves the mark standing.
  if (response.shownAt !== null && parts.length > 0) {
    markSessionReplyRead(sessionId, response.shownAt, idle);
    return true;
  }
  return false;
}
