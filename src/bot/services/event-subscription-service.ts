import { Bot, Context, InputFile } from "grammy";
import { config } from "../../config.js";
import { resetAgentContext } from "../../app/services/agent-context-service.js";
import { t } from "../../i18n/index.js";
import {
  summaryAggregator,
  type SubagentInfo,
  type ToolInfo,
} from "../../app/managers/summary-aggregation-manager.js";
import {
  formatCompactToolActivity,
  formatCompactToolInfo,
  formatToolInfo,
} from "../../app/formatters/summary-formatter.js";
import { renderSubagentCard } from "../../app/formatters/subagent-formatter.js";
import {
  RUNNING_ICON,
  TOOL_ELAPSED_THRESHOLD_MS,
  appendDuration,
  formatDuration,
  formatDurationOverHours,
} from "../../app/formatters/duration-formatter.js";
import { ToolMessageBatcher } from "../../app/formatters/tool-message-batcher.js";
import {
  getCompactOutputMode,
  getDeleteCompactProgressOnFinish,
  getResponseStreamingMode,
  getSendDiffFileAttachments,
  getShowAssistantRunFooter,
  getShowThinkingContent,
  type ResponseStreamingMode,
} from "../../app/stores/settings-store.js";
import { getCurrentSession } from "../../app/services/session-service.js";
import { ingestSessionInfoForCache } from "../../app/services/session-cache-service.js";
import { logger } from "../../utils/logger.js";
import { safeBackgroundTask } from "../../utils/safe-background-task.js";
import { pinnedMessageManager } from "../pinned/pinned-message-manager.js";
import { keyboardManager } from "../keyboards/keyboard-manager.js";
import { clearPromptResponseMode, startInboxPromptRun } from "../handlers/prompt.js";
import {
  reconcileBusyState,
  setPromptResponseModeClearerForReconciliation,
  setResponseStreamerForReconciliation,
} from "../../app/services/busy-reconciliation-service.js";
import { finalizeAssistantResponse } from "../streaming/finalize-assistant-response.js";
import { sendAssistantMarkdownImages } from "../messages/assistant-markdown-images.js";
import { useLiveUpdates } from "./telegram-compatibility.js";
import { countToolCall } from "../../app/formatters/compact-summary-formatter.js";
import { sendTtsResponseForSession } from "../handlers/tts-response-handler.js";
import { deliverThinkingMessage } from "../messages/thinking-message.js";
import { shouldSuppressUserAbortSessionError } from "../../app/managers/abort-suppression-manager.js";
import {
  completeDraftPart,
  editRenderedBotPart,
  getTelegramRenderedPartSignature,
  sendBotText,
  sendDraftBotPart,
  sendRenderedBotPart,
} from "../messages/telegram-text.js";
import { formatAssistantRunFooter } from "../../app/formatters/assistant-run-footer-formatter.js";
import { foregroundSessionState } from "../../app/managers/foreground-session-state-manager.js";
import { scheduledTaskRuntime } from "../../app/services/scheduled-task-runtime-service.js";
import { assistantRunState } from "../../app/managers/assistant-run-state-manager.js";
import { ResponseStreamer, type StreamingMessagePayload } from "../streaming/response-streamer.js";
import { ToolCallStreamer, type ToolStreamKey } from "../streaming/tool-call-streamer.js";
import { RunningToolTracker, type RunningToolTick } from "../streaming/running-tool-tracker.js";
import { CompactProgressStreamer } from "../streaming/compact-progress-streamer.js";
import {
  getSessionStreamThrottleMs,
  resetStreamThrottle,
} from "../streaming/stream-throttle.js";
import { attachManager } from "../../app/managers/attach-manager.js";
import {
  markAttachedSessionBusy,
  markAttachedSessionIdle,
} from "../../app/services/attach-service.js";
import { externalUserInputSuppressionManager } from "../../app/managers/external-input-suppression-manager.js";
import {
  prepareAssistantFinalStreamingPayload,
  prepareAssistantStreamingPayload,
  renderAssistantFinalPartsSafe,
} from "../messages/assistant-rendering.js";
import {
  prepareThinkingPayload,
  type ThinkingSection,
} from "../messages/thinking-rendering.js";
import { deliverExternalUserInputNotification } from "../messages/external-user-input-notification.js";
import { sendLongOutputAsFile, shouldSendLongOutputAsFile } from "../messages/send-output-file.js";
import { dispatchNextQueuedPrompt } from "../handlers/prompt-queue-dispatch.js";
import { telegramOutageNoticeService } from "../../app/services/telegram-outage-notice-service.js";
import { flushTelegramOutageNotices } from "../telegram-outage-notices.js";
import {
  backgroundSessionTracker,
  type BackgroundSessionNotification,
} from "../../app/managers/background-session-manager.js";
import { buildBackgroundSessionOpenKeyboard } from "../menus/session-selection-menu.js";
import { questionManager } from "../../app/managers/question-manager.js";
import { permissionManager } from "../../app/managers/permission-manager.js";
import { promptQueue } from "../../app/managers/prompt-queue-manager.js";
import { reconcileInboxPrompts, takeInboxPickup } from "../../app/services/prompt-inbox-service.js";
import {
  compactCurrentSession,
  shouldAutoCompact,
} from "../../app/services/session-compact-service.js";
import { showCurrentQuestion } from "../menus/question-menu.js";
import { showPermissionRequest, syncPermissionInteractionState } from "../menus/permission-menu.js";
import {
  clearAllInteractionState,
  interactionManager,
} from "../../app/managers/interaction-manager.js";
import { stopEventListening, subscribeToEvents } from "../../opencode/events.js";

const TELEGRAM_DOCUMENT_CAPTION_MAX_LENGTH = 1024;
const SESSION_RETRY_PREFIX = "🔁";
const SUBAGENT_STREAM_PREFIX = "🧩";
const TOOL_ELAPSED_TICK_INTERVAL_MS = 5000;
const TOOL_ELAPSED_MAX_TRACKING_HOURS = 24;
const TOOL_ELAPSED_MAX_TRACKING_MS = TOOL_ELAPSED_MAX_TRACKING_HOURS * 60 * 60 * 1000;

function isCompactProgressMode(): boolean {
  return getCompactOutputMode();
}

function getProviderRetryHint(message: string): string | null {
  const normalized = message.toLowerCase();
  if (
    normalized.includes("rate_limit") ||
    normalized.includes("rate limit") ||
    normalized.includes("429") ||
    normalized.includes("quota") ||
    normalized.includes("too many requests")
  ) {
    return t("bot.session_retry_hint_rate_limit");
  }
  if (
    normalized.includes("service_overloaded") ||
    normalized.includes("overloaded") ||
    normalized.includes("temporarily overloaded") ||
    normalized.includes("upstream request failed") ||
    normalized.includes("503")
  ) {
    return t("bot.session_retry_hint_overloaded");
  }
  return null;
}

type EventStreamItem = {
  type: string;
  properties: Record<string, unknown>;
};

export interface BotEventSubscriptionService {
  ensureEventSubscription(directory: string): Promise<void>;
  setTelegramContext(bot: Bot<Context> | null, chatId: number | null): void;
  clearRuntimeState(reason: string): void;
  cleanup(reason: string): void;
}

export function createEventSubscriptionService(): BotEventSubscriptionService {
  return new EventSubscriptionService();
}

class EventSubscriptionService implements BotEventSubscriptionService {
  private botInstance: Bot<Context> | null = null;
  private chatIdInstance: number | null = null;
  private nextDraftId = 1;
  private readonly thinkingSections = new Map<string, ThinkingSection[]>();
  private readonly sessionCompletionTasks = new Map<string, Promise<void>>();
  private readonly assistantEditResponseStreamer: ResponseStreamer;
  private readonly assistantDraftResponseStreamer: ResponseStreamer;
  private readonly thinkingResponseStreamer: ResponseStreamer;
  private readonly assistantResponseStreamModes = new Map<string, ResponseStreamingMode>();
  private readonly toolCallStreamer: ToolCallStreamer;
  private readonly toolMessageBatcher: ToolMessageBatcher;
  private readonly compactProgressStreamer: CompactProgressStreamer;
  private readonly runningToolTracker: RunningToolTracker;
  private readonly runningToolInfos = new Map<string, ToolInfo>();
  private readonly completedToolDurations = new Map<string, number>();
  private readonly compactActivityBySession = new Map<
    string,
    { callId: string; activity: string }
  >();
  private readonly subagentSnapshots = new Map<string, SubagentInfo[]>();

  constructor() {
    this.runningToolTracker = new RunningToolTracker({
      thresholdMs: TOOL_ELAPSED_THRESHOLD_MS,
      tickIntervalMs: TOOL_ELAPSED_TICK_INTERVAL_MS,
      maxTrackingMs: TOOL_ELAPSED_MAX_TRACKING_MS,
      onTick: (tick) => this.handleRunningToolTick(tick),
      onHeartbeat: (sessionId) => {
        void this.refreshSubagentCards(sessionId);
      },
    });

    this.toolMessageBatcher = new ToolMessageBatcher({
      sendText: async (sessionId, text) => {
        if (!this.botInstance || !this.chatIdInstance) {
          return;
        }

        const currentSession = getCurrentSession();
        if (!currentSession || currentSession.id !== sessionId) {
          return;
        }

        const keyboard = this.getCurrentReplyKeyboard();

        await this.botInstance.api.sendMessage(this.chatIdInstance, text, {
          disable_notification: true,
          ...(keyboard ? { reply_markup: keyboard } : {}),
        });
      },
      sendFile: async (sessionId, fileData) => {
        if (!this.botInstance || !this.chatIdInstance) {
          return;
        }

        const currentSession = getCurrentSession();
        if (!currentSession || currentSession.id !== sessionId) {
          return;
        }

        logger.debug(
          `[Bot] Sending code file: ${fileData.filename} (${fileData.buffer.length} bytes, session=${sessionId})`,
        );

        const keyboard = this.getCurrentReplyKeyboard();

        await this.botInstance.api.sendDocument(
          this.chatIdInstance,
          new InputFile(fileData.buffer, fileData.filename),
          {
            caption: fileData.caption,
            disable_notification: true,
            ...(keyboard ? { reply_markup: keyboard } : {}),
          },
        );
      },
    });

    this.assistantEditResponseStreamer = this.createResponseStreamer("edit");
    this.assistantDraftResponseStreamer = this.createResponseStreamer("draft");
    this.thinkingResponseStreamer = this.createResponseStreamer("edit");
    setResponseStreamerForReconciliation({
      hasActiveStream: (sessionId) => this.hasActiveAssistantResponseStream(sessionId),
    });
    setPromptResponseModeClearerForReconciliation(clearPromptResponseMode);

    this.compactProgressStreamer = new CompactProgressStreamer({
      throttleMs: getSessionStreamThrottleMs,
      sendText: async (sessionId, text) => {
        if (!this.botInstance || !this.chatIdInstance || this.chatIdInstance <= 0) {
          throw new Error("Bot context missing for compact progress send");
        }

        const currentSession = getCurrentSession();
        if (!currentSession || currentSession.id !== sessionId) {
          throw new Error(`Compact progress session mismatch for send: ${sessionId}`);
        }

        const sentMessage = await this.botInstance.api.sendMessage(this.chatIdInstance, text, {
          disable_notification: true,
        });

        return sentMessage.message_id;
      },
      editText: async (sessionId, messageId, text) => {
        if (!this.botInstance || !this.chatIdInstance || this.chatIdInstance <= 0) {
          throw new Error("Bot context missing for compact progress edit");
        }

        const currentSession = getCurrentSession();
        if (!currentSession || currentSession.id !== sessionId) {
          throw new Error(`Compact progress session mismatch for edit: ${sessionId}`);
        }

        try {
          await this.botInstance.api.editMessageText(this.chatIdInstance, messageId, text);
        } catch (error) {
          const errorMessage =
            error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
          if (errorMessage.includes("message is not modified")) {
            return;
          }

          throw error;
        }
      },
      deleteText: async (sessionId, messageId) => {
        if (!this.botInstance || !this.chatIdInstance || this.chatIdInstance <= 0) {
          throw new Error("Bot context missing for compact progress delete");
        }

        const currentSession = getCurrentSession();
        if (!currentSession || currentSession.id !== sessionId) {
          throw new Error(`Compact progress session mismatch for delete: ${sessionId}`);
        }

        await this.botInstance.api.deleteMessage(this.chatIdInstance, messageId).catch((error) => {
          const errorMessage =
            error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
          if (
            errorMessage.includes("message to delete not found") ||
            errorMessage.includes("message identifier is not specified")
          ) {
            return;
          }

          throw error;
        });
      },
    });

    this.toolCallStreamer = new ToolCallStreamer({
      throttleMs: getSessionStreamThrottleMs,
      sendText: async (sessionId, text) => {
        if (!this.botInstance || !this.chatIdInstance || this.chatIdInstance <= 0) {
          throw new Error("Bot context missing for tool stream send");
        }

        const currentSession = getCurrentSession();
        if (!currentSession || currentSession.id !== sessionId) {
          throw new Error(`Tool stream session mismatch for send: ${sessionId}`);
        }

        const sentMessage = await this.botInstance.api.sendMessage(this.chatIdInstance, text, {
          disable_notification: true,
        });

        return sentMessage.message_id;
      },
      editText: async (sessionId, messageId, text) => {
        if (!this.botInstance || !this.chatIdInstance || this.chatIdInstance <= 0) {
          throw new Error("Bot context missing for tool stream edit");
        }

        const currentSession = getCurrentSession();
        if (!currentSession || currentSession.id !== sessionId) {
          throw new Error(`Tool stream session mismatch for edit: ${sessionId}`);
        }

        try {
          await this.botInstance.api.editMessageText(this.chatIdInstance, messageId, text);
        } catch (error) {
          const errorMessage =
            error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
          if (errorMessage.includes("message is not modified")) {
            return;
          }

          throw error;
        }
      },
      deleteText: async (sessionId, messageId) => {
        if (!this.botInstance || !this.chatIdInstance || this.chatIdInstance <= 0) {
          throw new Error("Bot context missing for tool stream delete");
        }

        const currentSession = getCurrentSession();
        if (!currentSession || currentSession.id !== sessionId) {
          throw new Error(`Tool stream session mismatch for delete: ${sessionId}`);
        }

        await this.botInstance.api.deleteMessage(this.chatIdInstance, messageId).catch((error) => {
          const errorMessage =
            error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
          if (
            errorMessage.includes("message to delete not found") ||
            errorMessage.includes("message identifier is not specified")
          ) {
            return;
          }

          throw error;
        });
      },
    });
  }

  setTelegramContext(bot: Bot<Context> | null, chatId: number | null): void {
    this.botInstance = bot;
    this.chatIdInstance = chatId;
  }

  private getLiveToolPrefix(callId: string): string {
    return `${RUNNING_ICON}${callId}`;
  }

  /** Still being composed: OpenCode has not sent the call's arguments yet, so it is not shown. */
  private isComposingTool(toolInfo: ToolInfo): boolean {
    return "status" in toolInfo.state && toolInfo.state.status === "pending";
  }

  private handleRunningToolTick(tick: RunningToolTick): void {
    if (!useLiveUpdates()) return;
    const currentSession = getCurrentSession();
    if (!currentSession || currentSession.id !== tick.sessionId) {
      return;
    }

    const elapsed = tick.isFinal
      ? formatDurationOverHours(TOOL_ELAPSED_MAX_TRACKING_HOURS)
      : formatDuration(tick.elapsedMs);

    if (isCompactProgressMode()) {
      const cached = this.compactActivityBySession.get(tick.sessionId);
      if (!cached || cached.callId !== tick.callId) {
        return;
      }

      this.compactProgressStreamer.updateActivity(
        tick.sessionId,
        appendDuration(cached.activity, elapsed),
      );
      return;
    }

    const toolInfo = this.runningToolInfos.get(this.getToolCacheKey(tick.sessionId, tick.callId));
    if (!toolInfo || this.isComposingTool(toolInfo)) {
      return;
    }

    const message = formatToolInfo(toolInfo);
    if (!message) {
      return;
    }

    this.toolCallStreamer.replaceByPrefix(
      tick.sessionId,
      this.getLiveToolPrefix(tick.callId),
      `${RUNNING_ICON} ${appendDuration(message, elapsed)}`,
      this.getToolStreamKey(toolInfo.tool),
    );
  }

  /**
   * A completed call gets its final line from setOnTool, so the live line just
   * goes away. A failed one never reaches setOnTool, and a stream left without
   * entries keeps its last text on screen (syncState skips empty parts) - so its
   * line is rewritten without the running marker instead of being dropped.
   */
  private finalizeLiveToolLine(toolInfo: ToolInfo, failed: boolean, durationMs?: number): void {
    const livePrefix = this.getLiveToolPrefix(toolInfo.callId);
    const streamKey = this.getToolStreamKey(toolInfo.tool);
    const message = failed && durationMs !== undefined ? formatToolInfo(toolInfo) : "";

    if (!message || durationMs === undefined) {
      this.toolCallStreamer.removeByPrefix(toolInfo.sessionId, livePrefix, streamKey);
      return;
    }

    this.toolCallStreamer.replaceByPrefix(
      toolInfo.sessionId,
      livePrefix,
      appendDuration(message, formatDuration(durationMs)),
      streamKey,
    );
  }

  /**
   * Edge-triggered automatic compaction after a completed run crosses
   * AUTO_COMPACT_THRESHOLD_PERCENT. Skipped while an interaction is pending
   * or prompts are queued, so compaction never eats needed context mid-flow.
   */
  private async maybeAutoCompact(tokensUsed: number, tokensLimit: number): Promise<void> {
    const threshold = config.bot.autoCompactThresholdPercent;
    if (!(threshold >= 1 && threshold <= 100)) {
      return;
    }
    if (!this.botInstance || !this.chatIdInstance) {
      return;
    }
    const currentSession = getCurrentSession();
    if (!currentSession) {
      return;
    }
    if (!shouldAutoCompact(currentSession.id, tokensUsed, tokensLimit, threshold)) {
      return;
    }
    if (questionManager.isActive() || permissionManager.isActive()) {
      logger.info(`[Bot] Skipping auto-compact: interaction pending, session=${currentSession.id}`);
      return;
    }
    if (promptQueue.size() > 0) {
      logger.info(`[Bot] Skipping auto-compact: prompts queued, session=${currentSession.id}`);
      return;
    }
    logger.info(
      `[Bot] Auto-compacting at ${Math.round((tokensUsed / tokensLimit) * 100)}% context: session=${currentSession.id}`,
    );
    await compactCurrentSession(this.botInstance.api, this.chatIdInstance);
  }

  private async refreshSubagentCards(sessionId: string): Promise<void> {
    if (!useLiveUpdates() || isCompactProgressMode()) {
      return;
    }

    const subagents = this.subagentSnapshots.get(sessionId);
    if (!subagents) {
      return;
    }

    const currentSession = getCurrentSession();
    if (!currentSession || currentSession.id !== sessionId) {
      return;
    }

    try {
      const now = Date.now();
      const renderedCards = await Promise.all(
        subagents.map(async (subagent) => ({
          subagent,
          text: await renderSubagentCard(subagent, now),
        })),
      );
      for (const { subagent, text } of renderedCards) {
        if (!text) {
          continue;
        }

        this.toolCallStreamer.replaceByPrefix(
          sessionId,
          SUBAGENT_STREAM_PREFIX,
          text,
          this.getSubagentStreamKey(subagent.cardId),
        );
      }
    } catch (err) {
      logger.error("Failed to refresh subagent activity for Telegram:", err);
    }
  }

  private getToolCacheKey(sessionId: string, callId: string): string {
    return `${sessionId}:${callId}`;
  }

  private clearToolElapsedState(sessionId: string | null, reason: string): void {
    if (!sessionId) {
      this.runningToolTracker.clearAll(reason);
      this.runningToolInfos.clear();
      this.completedToolDurations.clear();
      this.compactActivityBySession.clear();
      this.subagentSnapshots.clear();
      return;
    }

    this.runningToolTracker.clearSession(sessionId, reason);
    this.runningToolTracker.setHeartbeatActive(sessionId, false);
    this.compactActivityBySession.delete(sessionId);
    this.subagentSnapshots.delete(sessionId);

    const sessionPrefix = `${sessionId}:`;
    for (const key of Array.from(this.runningToolInfos.keys())) {
      if (key.startsWith(sessionPrefix)) {
        this.runningToolInfos.delete(key);
      }
    }

    for (const key of Array.from(this.completedToolDurations.keys())) {
      if (key.startsWith(sessionPrefix)) {
        this.completedToolDurations.delete(key);
      }
    }
  }

  private appendToolDuration(message: string, sessionId: string, callId: string): string {
    const cacheKey = this.getToolCacheKey(sessionId, callId);
    const durationMs = this.completedToolDurations.get(cacheKey);
    if (durationMs === undefined) {
      return message;
    }

    this.completedToolDurations.delete(cacheKey);

    return appendDuration(message, formatDuration(durationMs));
  }

  clearRuntimeState = (reason: string): void => {
    backgroundSessionTracker.clear();
    this.nextDraftId = 1;
    this.clearAllResponseStreams(reason);
    this.toolCallStreamer.clearAll(reason);
    this.toolMessageBatcher.clearAll(reason);
    this.compactProgressStreamer.clearAll(reason);
    this.thinkingSections.clear();
    this.sessionCompletionTasks.clear();
    this.clearToolElapsedState(null, reason);
    assistantRunState.clearAll(reason);
  };

  cleanup(reason: string): void {
    stopEventListening();
    summaryAggregator.clear();
    this.clearRuntimeState(reason);
    this.setTelegramContext(null, null);
  }

  ensureEventSubscription = async (directory: string): Promise<void> => {
    if (!directory) {
      logger.error("No directory found for event subscription");
      return;
    }

    summaryAggregator.setTypingIndicatorEnabled(true);
    backgroundSessionTracker.setDirectory(directory);
    backgroundSessionTracker.setOnNotification(this.deliverBackgroundSessionNotification);

    if (!config.bot.trackBackgroundSessions) {
      backgroundSessionTracker.clear();
    }

    summaryAggregator.setOnCleared(() => {
      this.toolMessageBatcher.clearAll("summary_aggregator_clear");
      this.toolCallStreamer.clearAll("summary_aggregator_clear");
      this.clearAllResponseStreams("summary_aggregator_clear");
      this.compactProgressStreamer.clearAll("summary_aggregator_clear");
      this.thinkingSections.clear();
      this.clearToolElapsedState(null, "summary_aggregator_clear");
    });

    summaryAggregator.setOnPartial((sessionId, messageId, messageText) => {
      if (!useLiveUpdates()) return;
      if (!this.botInstance || !this.chatIdInstance) {
        return;
      }

      const currentSession = getCurrentSession();
      if (!currentSession || currentSession.id !== sessionId) {
        return;
      }

      if (isCompactProgressMode() && !this.runningToolTracker.newestCallId(sessionId)) {
        this.compactProgressStreamer.updateResponding(sessionId);
      }

      const preparedStreamPayload = this.prepareStreamingPayload(messageText);
      if (!preparedStreamPayload) {
        return;
      }

      preparedStreamPayload.sendOptions = { disable_notification: true };
      preparedStreamPayload.editOptions = undefined;

      this.enqueueAssistantResponse(sessionId, messageId, preparedStreamPayload);
    });

    summaryAggregator.setOnComplete((sessionId, messageId, messageText, completionInfo) => {
      void this.enqueueSessionCompletionTask(sessionId, async () => {
        if (!this.botInstance || !this.chatIdInstance) {
          logger.error("Bot or chat ID not available for sending message");
          clearPromptResponseMode(sessionId);
          this.clearAssistantResponseStream(sessionId, messageId, "bot_context_missing");
          this.clearThinkingStream(sessionId, messageId, "bot_context_missing");
          this.toolCallStreamer.clearSession(sessionId, "bot_context_missing");
          this.compactProgressStreamer.clearSession(sessionId, "bot_context_missing");
          this.clearToolElapsedState(sessionId, "bot_context_missing");
          assistantRunState.clearRun(sessionId, "bot_context_missing");
          foregroundSessionState.markIdle(sessionId);
          return;
        }

        const currentSession = getCurrentSession();
        if (currentSession?.id !== sessionId) {
          clearPromptResponseMode(sessionId);
          this.clearAssistantResponseStream(sessionId, messageId, "session_mismatch");
          this.clearThinkingStream(sessionId, messageId, "session_mismatch");
          this.toolCallStreamer.clearSession(sessionId, "session_mismatch");
          this.compactProgressStreamer.clearSession(sessionId, "session_mismatch");
          this.clearToolElapsedState(sessionId, "session_mismatch");
          assistantRunState.clearRun(sessionId, "session_mismatch");
          foregroundSessionState.markIdle(sessionId);
          await scheduledTaskRuntime.flushDeferredDeliveries();
          return;
        }

        const botApi = this.botInstance.api;
        const chatId = this.chatIdInstance;

        try {
          assistantRunState.markResponseCompleted(sessionId, {
            agent: completionInfo.agent,
            providerID: completionInfo.providerID,
            modelID: completionInfo.modelID,
          });

          await this.completeThinkingStream(sessionId, messageId);

          const assistantResponseMode = this.getAssistantResponseStreamMode(sessionId, messageId);

          await finalizeAssistantResponse({
            sessionId,
            messageId,
            messageText,
            responseStreamer: {
              complete: (completeSessionId, completeMessageId, payload, options) =>
                this.completeAssistantResponse(
                  completeSessionId,
                  completeMessageId,
                  payload,
                  options,
                ),
            },
            flushPendingServiceMessages: () => {
              this.clearToolElapsedState(sessionId, "assistant_message_completed");

              return Promise.all([
                this.toolMessageBatcher.flushSession(sessionId, "assistant_message_completed"),
                this.toolCallStreamer.breakSession(sessionId, "assistant_message_completed"),
              ]).then(() => undefined);
            },
            prepareStreamingPayload: this.prepareFinalStreamingPayload,
            renderFinalParts: (text) => renderAssistantFinalPartsSafe(text),
            getReplyKeyboard: this.getCurrentReplyKeyboard,
            notifyFirstFinalPart:
              assistantResponseMode === "draft" && !getShowAssistantRunFooter(),
            sendRenderedPart: async (part, options) => {
              await sendRenderedBotPart({
                api: botApi,
                chatId,
                part,
                options: options as Parameters<typeof sendBotText>[0]["options"],
              });
            },
          });

          if (shouldSendLongOutputAsFile(messageText)) {
            await sendLongOutputAsFile({ api: botApi, chatId, text: messageText });
          }

          await sendAssistantMarkdownImages(
            botApi, chatId, currentSession.directory, messageText,
            () => getCurrentSession()?.id === sessionId,
          );

          await sendTtsResponseForSession({
            api: botApi,
            sessionId,
            chatId,
            text: messageText,
          });
        } catch (err) {
          clearPromptResponseMode(sessionId);
          this.clearAssistantResponseStream(sessionId, messageId, "assistant_finalize_failed");
          this.clearThinkingStream(sessionId, messageId, "assistant_finalize_failed");
          this.toolCallStreamer.clearSession(sessionId, "assistant_finalize_failed");
          this.compactProgressStreamer.clearSession(sessionId, "assistant_finalize_failed");
          this.clearToolElapsedState(sessionId, "assistant_finalize_failed");
          assistantRunState.clearRun(sessionId, "assistant_finalize_failed");
          logger.error("Failed to send message to Telegram:", err);
          logger.error(`[Bot] Dropped the assistant response for session ${sessionId}`);
          foregroundSessionState.markIdle(sessionId);
          telegramOutageNoticeService.markAssistantReplyUndelivered();
          await flushTelegramOutageNotices({ api: botApi, chatId });
        } finally {
          await scheduledTaskRuntime.flushDeferredDeliveries();
        }
      });
    });

    summaryAggregator.setOnExternalUserInput(async (sessionId, messageId, messageText) => {
      const picked = config.opencode.serverVersion === "v2" ? takeInboxPickup(messageId) : null;
      void this.enqueueSessionCompletionTask(sessionId, async () => {
        if (!this.botInstance || !this.chatIdInstance) {
          return;
        }

        try {
          if (picked) {
            externalUserInputSuppressionManager.consume(sessionId, messageText);
            const session = getCurrentSession();
            if (session?.id !== sessionId) return;

            if (picked.inbox?.delivery === "queue" && assistantRunState.hasRun(sessionId)) {
              clearPromptResponseMode(sessionId);
              const completedRun = assistantRunState.finishRun(sessionId, "inbox_queue_pickup");
              await Promise.all([
                this.toolMessageBatcher.flushSession(sessionId, "inbox_queue_pickup"),
                this.toolCallStreamer.breakSession(sessionId, "inbox_queue_pickup"),
                this.finalizeCompactProgress(sessionId),
              ]);
              await this.sendCompletedRunFooter(completedRun);
            }

            if (getCurrentSession()?.id !== sessionId) return;
            if (!assistantRunState.hasRun(sessionId)) {
              await startInboxPromptRun(session, picked.responseMode);
            }
          }
          await deliverExternalUserInputNotification({
            api: this.botInstance.api,
            chatId: this.chatIdInstance,
            currentSessionId: getCurrentSession()?.id ?? null,
            sessionId,
            text: picked?.displayText ?? messageText,
            consumeSuppressedInput: (incomingSessionId, incomingText) =>
              !picked && externalUserInputSuppressionManager.consume(incomingSessionId, incomingText),
          });
        } catch (err) {
          logger.error("[Bot] Failed to deliver external user input to Telegram:", err);
        }
      });
    });

    summaryAggregator.setOnRootToolUpdate((toolInfo) => {
      if (!useLiveUpdates()) return;
      const currentSession = getCurrentSession();
      if (!currentSession || currentSession.id !== toolInfo.sessionId) {
        return;
      }

      const status = "status" in toolInfo.state ? toolInfo.state.status : undefined;
      const compactMode = isCompactProgressMode();
      // In full mode the subagent card already reports what the child agent is
      // doing, so a live line for the task tool itself would duplicate it.
      const tracksElapsed = compactMode || toolInfo.tool !== "task";

      // A failed call is just as finished as a successful one: leaving it tracked
      // would keep its timer ticking for a tool that already stopped running.
      const isTerminal = status === "completed" || status === "error";

      if (isTerminal) {
        if (tracksElapsed) {
          // Released here rather than in setOnTool: that callback returns early
          // in compact mode, which would leave the entry tracked forever.
          const durationMs = this.runningToolTracker.release(toolInfo.callId);

          if (!compactMode) {
            this.finalizeLiveToolLine(toolInfo, status === "error", durationMs);
          }

          // Only a completed call reaches setOnTool, so only it has a final line
          // to carry the duration.
          if (durationMs !== undefined && !compactMode && status === "completed") {
            this.completedToolDurations.set(
              this.getToolCacheKey(toolInfo.sessionId, toolInfo.callId),
              durationMs,
            );
          }
        }

        this.runningToolInfos.delete(this.getToolCacheKey(toolInfo.sessionId, toolInfo.callId));
      } else if (tracksElapsed) {
        this.runningToolTracker.track(toolInfo.sessionId, toolInfo.callId);
        this.runningToolInfos.set(
          this.getToolCacheKey(toolInfo.sessionId, toolInfo.callId),
          toolInfo,
        );
      }

      if (!compactMode) {
        return;
      }

      if (isTerminal) {
        const fallback = this.pickCompactFallback(toolInfo.sessionId);
        if (fallback) {
          this.syncCompactToolActivity(toolInfo.sessionId, fallback.callId, fallback.activity);
        } else if (!this.runningToolTracker.newestCallId(toolInfo.sessionId)) {
          const activity = this.getCompactToolActivity(toolInfo);
          if (activity) {
            this.compactActivityBySession.set(toolInfo.sessionId, {
              callId: toolInfo.callId,
              activity,
            });
            this.compactProgressStreamer.updateActivity(toolInfo.sessionId, activity);
          }
        }
      } else if (this.runningToolTracker.newestCallId(toolInfo.sessionId) === toolInfo.callId) {
        const activity = this.getCompactToolActivity(toolInfo);
        if (activity) {
          this.syncCompactToolActivity(toolInfo.sessionId, toolInfo.callId, activity);
        }
      }

      if (status === "completed") {
        this.compactProgressStreamer.addToolCall(toolInfo.sessionId, toolInfo.callId, countToolCall(toolInfo));
      }
    });

    summaryAggregator.setOnTool(async (toolInfo) => {
      if (!useLiveUpdates()) return;
      if (!this.botInstance || !this.chatIdInstance) {
        logger.error("Bot or chat ID not available for sending tool notification");
        return;
      }

      const currentSession = getCurrentSession();
      if (!currentSession || currentSession.id !== toolInfo.sessionId) {
        return;
      }

      if (isCompactProgressMode()) {
        return;
      }

      const shouldSendToolFileAttachment =
        toolInfo.hasFileAttachment &&
        getSendDiffFileAttachments() &&
        (toolInfo.tool === "write" || toolInfo.tool === "edit" || toolInfo.tool === "apply_patch");

      if (shouldSendToolFileAttachment || toolInfo.tool === "task") {
        return;
      }

      try {
        const message = formatToolInfo(toolInfo);
        if (message) {
          this.toolCallStreamer.append(
            toolInfo.sessionId,
            this.appendToolDuration(message, toolInfo.sessionId, toolInfo.callId),
            this.getToolStreamKey(toolInfo.tool),
          );
        }
      } catch (err) {
        logger.error("Failed to send tool notification to Telegram:", err);
      }
    });

    summaryAggregator.setOnSubagent(async (sessionId, subagents) => {
      if (!useLiveUpdates()) return;
      if (!this.botInstance || !this.chatIdInstance) {
        return;
      }

      if (isCompactProgressMode()) {
        return;
      }

      const currentSession = getCurrentSession();
      if (!currentSession || currentSession.id !== sessionId) {
        return;
      }

      this.subagentSnapshots.set(sessionId, subagents);
      this.runningToolTracker.setHeartbeatActive(
        sessionId,
        subagents.some(
          (subagent) => subagent.status === "pending" || subagent.status === "running",
        ),
      );

      try {
        const now = Date.now();
        const renderedCards = await Promise.all(
          subagents.map(async (subagent) => ({
            subagent,
            text: await renderSubagentCard(subagent, now),
          })),
        );
        for (const { subagent, text } of renderedCards) {
          if (!text) {
            continue;
          }

          this.toolCallStreamer.replaceByPrefix(
            sessionId,
            SUBAGENT_STREAM_PREFIX,
            text,
            this.getSubagentStreamKey(subagent.cardId),
          );
        }
      } catch (err) {
        logger.error("Failed to render subagent activity for Telegram:", err);
      }
    });

    summaryAggregator.setOnToolFile(async (fileInfo) => {
      if (!this.botInstance || !this.chatIdInstance) {
        logger.error("Bot or chat ID not available for sending file");
        return;
      }

      const currentSession = getCurrentSession();
      if (!currentSession || currentSession.id !== fileInfo.sessionId) {
        return;
      }

      if (isCompactProgressMode()) {
        return;
      }

      if (!getSendDiffFileAttachments()) {
        return;
      }

      try {
        // Breaking the stream drops the live-timer entries with it, so stop
        // ticking rather than re-creating them in a fresh message.
        this.clearToolElapsedState(fileInfo.sessionId, "tool_file_boundary");
        await this.toolCallStreamer.breakSession(fileInfo.sessionId, "tool_file_boundary");

        const toolMessage = formatToolInfo(fileInfo);
        const caption = this.prepareDocumentCaption(toolMessage || fileInfo.fileData.caption);

        this.toolMessageBatcher.enqueueFile(fileInfo.sessionId, {
          ...fileInfo.fileData,
          caption,
        });
      } catch (err) {
        logger.error("Failed to send file to Telegram:", err);
      }
    });

    summaryAggregator.setOnQuestion(async (questions, requestID, sessionId) => {
      if (!this.botInstance || !this.chatIdInstance) {
        logger.error("Bot or chat ID not available for showing questions");
        return;
      }

      const currentSession = getCurrentSession();
      if (!currentSession || currentSession.id !== sessionId) {
        return;
      }

      if (useLiveUpdates() && isCompactProgressMode()) {
        this.compactProgressStreamer.updateActivity(sessionId, t("progress.compact.waiting_question"));
      }

      await Promise.all([
        this.toolMessageBatcher.flushSession(currentSession.id, "question_asked"),
        this.toolCallStreamer.flushSession(currentSession.id, "question_asked"),
      ]);

      if (questionManager.isActive()) {
        logger.warn("[Bot] Replacing active poll with a new one");

        const previousMessageIds = questionManager.getMessageIds();
        for (const messageId of previousMessageIds) {
          await this.botInstance.api.deleteMessage(this.chatIdInstance, messageId).catch(() => {});
        }

        clearAllInteractionState("question_replaced_by_new_poll");
      }

      logger.info(`[Bot] Received ${questions.length} questions from agent, requestID=${requestID}`);
      questionManager.startQuestions(questions, requestID);
      await showCurrentQuestion(this.botInstance.api, this.chatIdInstance);
    });

    summaryAggregator.setOnQuestionError(async () => {
      logger.info("[Bot] Question tool failed, clearing active poll and deleting messages");

      const messageIds = questionManager.getMessageIds();
      for (const messageId of messageIds) {
        if (this.chatIdInstance) {
          await this.botInstance?.api.deleteMessage(this.chatIdInstance, messageId).catch((err) => {
            logger.error(`[Bot] Failed to delete question message ${messageId}:`, err);
          });
        }
      }

      clearAllInteractionState("question_error");
    });

    summaryAggregator.setOnPermission(async (request) => {
      const generation = permissionManager.getGeneration();

      if (!this.botInstance || !this.chatIdInstance) {
        logger.error("Bot or chat ID not available for showing permission request");
        return;
      }

      const currentSession = getCurrentSession();
      const isCurrent = currentSession?.id === request.sessionID;
      const isSubagent = summaryAggregator.isSubagentSession(request.sessionID);
      if (!currentSession || (!isCurrent && !isSubagent)) {
        return;
      }

      if (useLiveUpdates() && isCompactProgressMode()) {
        this.compactProgressStreamer.updateActivity(currentSession.id, t("progress.compact.waiting_permission"));
      }

      await Promise.all([
        this.toolMessageBatcher.flushSession(request.sessionID, "permission_asked"),
        this.toolCallStreamer.flushSession(request.sessionID, "permission_asked"),
      ]);

      logger.info(
        `[Bot] Received permission request from agent: type=${request.permission}, requestID=${request.id}, subagent=${isSubagent}`,
      );
      await showPermissionRequest(this.botInstance.api, this.chatIdInstance, request, generation);
    });

    summaryAggregator.setOnPermissionReplied(async (_sessionId, requestID) => {
      const messageIds = permissionManager.resolveRequest(requestID);
      const interaction = interactionManager.getSnapshot();
      if (!permissionManager.isActive() || !interaction || interaction.kind === "permission") {
        syncPermissionInteractionState({ resolvedRequestID: requestID });
      }

      if (this.botInstance && this.chatIdInstance) {
        const api = this.botInstance.api;
        const chatId = this.chatIdInstance;
        await Promise.all(
          messageIds.map((messageId) =>
            api.deleteMessage(chatId, messageId).catch((err) => {
              logger.warn(`[Bot] Failed to delete resolved permission message ${messageId}:`, err);
            }),
          ),
        );
      }

      if (messageIds.length > 0) {
        logger.info(
          `[Bot] Cleared resolved permission prompt: requestID=${requestID}, messages=${messageIds.length}`,
        );
      }
    });

    summaryAggregator.setOnThinking(async (update) => {
      if (!useLiveUpdates()) return;
      if (!this.botInstance || !this.chatIdInstance) {
        return;
      }

      const currentSession = getCurrentSession();
      if (!currentSession || currentSession.id !== update.sessionId) {
        return;
      }

      logger.debug("[Bot] Agent thinking update", {
        sessionId: update.sessionId,
        messageId: update.messageId,
        sectionCount: update.sections.length,
        isFirstUpdate: update.isFirstUpdate,
      });

      if (isCompactProgressMode()) {
        if (!this.runningToolTracker.newestCallId(update.sessionId)) {
          this.compactProgressStreamer.updateThinking(update.sessionId);
        }

        if (update.isFirstUpdate && pinnedMessageManager.isInitialized()) {
          await pinnedMessageManager.refresh();
        }
        return;
      }

      if (update.isFirstUpdate) {
        this.clearToolElapsedState(update.sessionId, "thinking_started");
        void this.toolCallStreamer.breakSession(update.sessionId, "thinking_started").catch((error) => {
          logger.error("[Bot] Failed to break tool stream before thinking message", error);
        });
      }

      if (getShowThinkingContent()) {
        const payload = prepareThinkingPayload(update.sections);
        if (payload) {
          payload.sendOptions = { disable_notification: true };
          payload.editOptions = undefined;

          this.thinkingSections.set(
            this.getThinkingPayloadKey(update.sessionId, update.messageId),
            update.sections,
          );
          this.thinkingResponseStreamer.enqueue(
            update.sessionId,
            this.getThinkingStreamId(update.messageId),
            payload,
          );
        }
      } else if (update.isFirstUpdate) {
        deliverThinkingMessage(update.sessionId, this.toolMessageBatcher);
      }

      if (update.isFirstUpdate && pinnedMessageManager.isInitialized()) {
        await pinnedMessageManager.refresh();
      }
    });

    summaryAggregator.setOnThinkingFinished((sessionId, messageId) => {
      if (!this.botInstance || !this.chatIdInstance) {
        return;
      }

      const currentSession = getCurrentSession();
      if (!currentSession || currentSession.id !== sessionId) {
        return;
      }

      logger.debug("[Bot] Agent thinking finished", { sessionId, messageId });
      void this.completeThinkingStream(sessionId, messageId).catch((error) => {
        logger.error("[Bot] Failed to finalize thinking stream early", error);
      });
    });

    summaryAggregator.setOnTokens(async (tokens, isCompleted) => {
      if (!pinnedMessageManager.isInitialized()) {
        return;
      }

      try {
        logger.debug(
          `[Bot] Received tokens: input=${tokens.input}, output=${tokens.output}, completed=${isCompleted}`,
        );

        const contextSize = tokens.input + tokens.cacheRead;
        const contextLimit = pinnedMessageManager.getContextLimit();

        if (!isCompleted && contextSize === 0) {
          logger.debug("[Bot] Skipping zero-token intermediate update");
          return;
        }

        if (contextLimit > 0) {
          keyboardManager.updateContext(contextSize, contextLimit);
        }
        pinnedMessageManager.updateTokensSilent(tokens);

        if (isCompleted) {
          await pinnedMessageManager.onMessageComplete(tokens);
          await this.maybeAutoCompact(tokens.input + tokens.cacheRead, contextLimit);
        }
      } catch (err) {
        logger.error("[Bot] Error updating pinned message with tokens:", err);
      }
    });

    summaryAggregator.setOnCost(async (cost) => {
      if (!pinnedMessageManager.isInitialized()) {
        return;
      }

      try {
        logger.debug(`[Bot] Cost update: $${cost.toFixed(2)}`);
        await pinnedMessageManager.onCostUpdate(cost);
      } catch (err) {
        logger.error("[Bot] Error updating cost:", err);
      }
    });

    summaryAggregator.setOnSessionCompacted(async (sessionId, directory) => {
      resetAgentContext(sessionId);
      if (!pinnedMessageManager.isInitialized()) {
        return;
      }

      try {
        logger.info(`[Bot] Session compacted, reloading context: ${sessionId}`);
        await pinnedMessageManager.onSessionCompacted(sessionId, directory);
      } catch (err) {
        logger.error("[Bot] Error reloading context after compaction:", err);
      }
    });

    summaryAggregator.setOnSessionIdle(async (sessionId) => {
      resetStreamThrottle(sessionId);
      await markAttachedSessionIdle(sessionId);
      // Dropped immediately when this session is no longer current: the early
      // returns below would otherwise leave a compact-progress timer armed.
      // A still-current session keeps the card until after in-flight completion
      // work, then finalizes it (delete or finished summary).
      this.clearToolElapsedState(sessionId, "session_idle");
      const currentSessionAtIdle = getCurrentSession();
      const canFinalizeCompactProgress =
        Boolean(this.botInstance && this.chatIdInstance) && currentSessionAtIdle?.id === sessionId;
      if (!canFinalizeCompactProgress) {
        this.compactProgressStreamer.clearSession(sessionId, "session_idle");
      }
      await this.sessionCompletionTasks.get(sessionId)?.catch(() => undefined);

      const completedRun = assistantRunState.isResponseCompleted(sessionId)
        ? assistantRunState.finishRun(sessionId, "session_idle")
        : null;
      clearPromptResponseMode(sessionId);

      if (!this.botInstance || !this.chatIdInstance) {
        this.compactProgressStreamer.clearSession(sessionId, "session_idle");
        foregroundSessionState.markIdle(sessionId);
        return;
      }

      const currentSession = getCurrentSession();
      if (!currentSession || currentSession.id !== sessionId) {
        this.compactProgressStreamer.clearSession(sessionId, "session_idle");
        foregroundSessionState.markIdle(sessionId);
        await scheduledTaskRuntime.flushDeferredDeliveries();
        return;
      }

      try {
        await Promise.all([
          this.toolMessageBatcher.flushSession(sessionId, "session_idle"),
          this.toolCallStreamer.breakSession(sessionId, "session_idle"),
        ]);

        await this.finalizeCompactProgress(sessionId);

        await this.sendCompletedRunFooter(completedRun);
      } catch (err) {
        logger.error("[Bot] Failed to send session idle footer:", err);
      } finally {
        foregroundSessionState.markIdle(sessionId);
        await scheduledTaskRuntime.flushDeferredDeliveries();
        void dispatchNextQueuedPrompt();
      }
    });

    summaryAggregator.setOnSessionError(async (sessionId, message) => {
      await markAttachedSessionIdle(sessionId);
      this.clearToolElapsedState(sessionId, "session_error");

      if (!this.botInstance || !this.chatIdInstance) {
        clearPromptResponseMode(sessionId);
        this.compactProgressStreamer.clearSession(sessionId, "session_error_no_bot_context");
        assistantRunState.clearRun(sessionId, "session_error_no_bot_context");
        foregroundSessionState.markIdle(sessionId);
        return;
      }

      const currentSession = getCurrentSession();
      if (!currentSession || currentSession.id !== sessionId) {
        clearPromptResponseMode(sessionId);
          this.clearAssistantResponseSession(sessionId, "session_error_not_current");
        this.toolCallStreamer.clearSession(sessionId, "session_error_not_current");
        this.compactProgressStreamer.clearSession(sessionId, "session_error_not_current");
        assistantRunState.clearRun(sessionId, "session_error_not_current");
        foregroundSessionState.markIdle(sessionId);
        await scheduledTaskRuntime.flushDeferredDeliveries();
        return;
      }

      this.clearAssistantResponseSession(sessionId, "session_error");
      this.compactProgressStreamer.clearSession(sessionId, "session_error");
      clearPromptResponseMode(sessionId);
      assistantRunState.clearRun(sessionId, "session_error");
      await Promise.all([
        this.toolMessageBatcher.flushSession(sessionId, "session_error"),
        this.toolCallStreamer.breakSession(sessionId, "session_error"),
      ]);

      const normalizedMessage = message.trim() || t("common.unknown_error");
      if (shouldSuppressUserAbortSessionError(sessionId, normalizedMessage)) {
        logger.debug(`[Bot] Suppressed user-initiated abort error: session=${sessionId}`);
        // Same streamer hygiene as a reported error: otherwise the progress
        // and tool messages freeze mid-run with no further updates coming.
        this.clearAssistantResponseSession(sessionId, "user_abort");
        this.compactProgressStreamer.clearSession(sessionId, "user_abort");
        await Promise.all([
          this.toolMessageBatcher.flushSession(sessionId, "user_abort"),
          this.toolCallStreamer.breakSession(sessionId, "user_abort"),
        ]);
        foregroundSessionState.markIdle(sessionId);
        await scheduledTaskRuntime.flushDeferredDeliveries();
        return;
      }

      const truncatedMessage =
        normalizedMessage.length > 3500
          ? `${normalizedMessage.slice(0, 3497)}...`
          : normalizedMessage;

      await this.botInstance.api
        .sendMessage(this.chatIdInstance, t("bot.session_error", { message: truncatedMessage }))
        .catch((err) => {
          logger.error("[Bot] Failed to send session.error message:", err);
        });

      foregroundSessionState.markIdle(sessionId);
      await scheduledTaskRuntime.flushDeferredDeliveries();
      void dispatchNextQueuedPrompt();
    });

    summaryAggregator.setOnSessionRetry(async ({ sessionId, message }) => {
      if (!useLiveUpdates()) return;
      if (!this.botInstance || !this.chatIdInstance) {
        return;
      }

      const currentSession = getCurrentSession();
      if (!currentSession || currentSession.id !== sessionId) {
        return;
      }

      if (isCompactProgressMode()) {
        this.compactProgressStreamer.updateActivity(sessionId, t("progress.compact.retrying"));
        return;
      }

      const normalizedMessage = message.trim() || t("common.unknown_error");
      const truncatedMessage =
        normalizedMessage.length > 3500
          ? `${normalizedMessage.slice(0, 3497)}...`
          : normalizedMessage;

      const hint = getProviderRetryHint(normalizedMessage);
      const retryMessage = hint
        ? `${t("bot.session_retry", { message: truncatedMessage })}\n\n${hint}`
        : t("bot.session_retry", { message: truncatedMessage });
      this.toolCallStreamer.replaceByPrefix(sessionId, SESSION_RETRY_PREFIX, retryMessage);
    });

    summaryAggregator.setOnSessionDiff(async (sessionId, diffs) => {
      if (useLiveUpdates() && isCompactProgressMode()) {
        for (const diff of diffs) {
          this.compactProgressStreamer.addFileChange(sessionId, diff.file);
        }
      }

      if (!pinnedMessageManager.isInitialized()) {
        return;
      }

      try {
        await pinnedMessageManager.onSessionDiff(diffs);
      } catch (err) {
        logger.error("[Bot] Error updating session diff:", err);
      }
    });

    summaryAggregator.setOnFileChange((change) => {
      if (useLiveUpdates() && isCompactProgressMode()) {
        const currentSession = getCurrentSession();
        if (currentSession) {
          this.compactProgressStreamer.addFileChange(currentSession.id, change.file);
        }
      }

      if (!pinnedMessageManager.isInitialized()) {
        return;
      }
      pinnedMessageManager.addFileChange(change);
    });

    pinnedMessageManager.setOnKeyboardUpdate(async (tokensUsed, tokensLimit) => {
      try {
        logger.debug(`[Bot] Updating keyboard with context: ${tokensUsed}/${tokensLimit}`);
        keyboardManager.updateContext(tokensUsed, tokensLimit);
      } catch (err) {
        logger.error("[Bot] Error updating keyboard context:", err);
      }
    });

    logger.info(`[Bot] Subscribing to OpenCode events for project: ${directory}`);
    let reconcilingInbox = false;
    subscribeToEvents(directory, (event) => {
      if ((event as EventStreamItem).type === "server.heartbeat") {
        void reconcileBusyState(directory);
        const session = getCurrentSession();
        if (!reconcilingInbox && session?.directory === directory &&
            promptQueue.list().some((item) => item.inbox?.sessionId === session.id)) {
          reconcilingInbox = true;
          void reconcileInboxPrompts(session.id).finally(() => { reconcilingInbox = false; });
        }
      }

      const attached = attachManager.getSnapshot();
      const eventSessionId = this.getEventSessionId(event as EventStreamItem);
      if (
        attached &&
        eventSessionId === attached.sessionId &&
        this.shouldMarkAttachedBusyFromEvent(event as EventStreamItem)
      ) {
        void markAttachedSessionBusy(attached.sessionId);
      }

      if (event.type === "session.created" || event.type === "session.updated") {
        const info = (
          event.properties as { info?: { directory?: string; time?: { updated?: number } } }
        ).info;

        if (info?.directory) {
          safeBackgroundTask({
            taskName: `session.cache.${event.type}`,
            task: () => ingestSessionInfoForCache(info),
          });
        }
      }

      if (config.bot.trackBackgroundSessions) {
        backgroundSessionTracker.processEvent(event, getCurrentSession()?.id ?? null);
      }

      summaryAggregator.processEvent(event);
    }).catch((err) => {
      logger.error("Failed to subscribe to events:", err);
    });
  };

  private getAssistantResponseStreamKey(sessionId: string, messageId: string): string {
    return `${sessionId}:${messageId}`;
  }

  private getAssistantResponseStreamer(mode: ResponseStreamingMode): ResponseStreamer {
    return mode === "draft"
      ? this.assistantDraftResponseStreamer
      : this.assistantEditResponseStreamer;
  }

  private getAssistantResponseStreamMode(sessionId: string, messageId: string): ResponseStreamingMode {
    return (
      this.assistantResponseStreamModes.get(this.getAssistantResponseStreamKey(sessionId, messageId)) ??
      getResponseStreamingMode()
    );
  }

  private enqueueAssistantResponse(
    sessionId: string,
    messageId: string,
    payload: StreamingMessagePayload,
  ): void {
    const key = this.getAssistantResponseStreamKey(sessionId, messageId);
    const mode = this.getAssistantResponseStreamMode(sessionId, messageId);
    this.assistantResponseStreamModes.set(key, mode);
    this.getAssistantResponseStreamer(mode).enqueue(sessionId, messageId, payload);
  }

  private async completeAssistantResponse(
    sessionId: string,
    messageId: string,
    payload?: StreamingMessagePayload,
    options?: Parameters<ResponseStreamer["complete"]>[3],
  ) {
    const key = this.getAssistantResponseStreamKey(sessionId, messageId);
    const mode = this.getAssistantResponseStreamMode(sessionId, messageId);
    if (!useLiveUpdates() && !this.assistantResponseStreamModes.has(key)) {
      return { streamed: false, telegramMessageIds: [] };
    }
    const result = await this.getAssistantResponseStreamer(mode).complete(
      sessionId,
      messageId,
      payload,
      options,
    );
    this.assistantResponseStreamModes.delete(key);
    return result;
  }

  private clearAssistantResponseStream(sessionId: string, messageId: string, reason: string): void {
    this.assistantResponseStreamModes.delete(
      this.getAssistantResponseStreamKey(sessionId, messageId),
    );
    this.assistantEditResponseStreamer.clearMessage(sessionId, messageId, reason);
    this.assistantDraftResponseStreamer.clearMessage(sessionId, messageId, reason);
  }

  private clearAssistantResponseSession(sessionId: string, reason: string): void {
    for (const key of this.assistantResponseStreamModes.keys()) {
      if (key.startsWith(`${sessionId}:`)) {
        this.assistantResponseStreamModes.delete(key);
      }
    }

    this.assistantEditResponseStreamer.clearSession(sessionId, reason);
    this.assistantDraftResponseStreamer.clearSession(sessionId, reason);
  }

  private clearAllResponseStreams(reason: string): void {
    this.assistantResponseStreamModes.clear();
    this.assistantEditResponseStreamer.clearAll(reason);
    this.assistantDraftResponseStreamer.clearAll(reason);
    this.thinkingResponseStreamer.clearAll(reason);
  }

  private hasActiveAssistantResponseStream(sessionId: string): boolean {
    return (
      this.assistantEditResponseStreamer.hasActiveStream(sessionId) ||
      this.assistantDraftResponseStreamer.hasActiveStream(sessionId)
    );
  }

  private createResponseStreamer(mode: ResponseStreamingMode): ResponseStreamer {
    if (mode === "draft") {
      return new ResponseStreamer({
        throttleMs: getSessionStreamThrottleMs,
        sendPart: async (part) => {
          if (!this.botInstance || !this.chatIdInstance || this.chatIdInstance <= 0) {
            throw new Error("Bot context missing for draft send");
          }

          const draftId = this.getNextDraftId();
          const result = await sendDraftBotPart({
            api: this.botInstance.api,
            chatId: this.chatIdInstance,
            draftId,
            part,
          });
          return { messageId: draftId, deliveredSignature: result.deliveredSignature };
        },
        editPart: async (messageId, part) => {
          if (!this.botInstance || !this.chatIdInstance || this.chatIdInstance <= 0) {
            throw new Error("Bot context missing for draft edit");
          }

          return sendDraftBotPart({
            api: this.botInstance.api,
            chatId: this.chatIdInstance,
            draftId: messageId,
            part,
          });
        },
        deleteText: async () => {},
        completePart: async (part, options) => {
          if (!this.botInstance || !this.chatIdInstance || this.chatIdInstance <= 0) {
            throw new Error("Bot context missing for draft complete");
          }

          return completeDraftPart({
            api: this.botInstance.api,
            chatId: this.chatIdInstance,
            part,
            options,
          });
        },
      });
    }

    return new ResponseStreamer({
      throttleMs: getSessionStreamThrottleMs,
      sendPart: async (part, options) => {
        if (!this.botInstance || !this.chatIdInstance || this.chatIdInstance <= 0) {
          throw new Error("Bot context missing for streamed send");
        }

        return sendRenderedBotPart({
          api: this.botInstance.api,
          chatId: this.chatIdInstance,
          part,
          options,
          allowPlainFallback: false,
        });
      },
      editPart: async (messageId, part, options) => {
        if (!this.botInstance || !this.chatIdInstance || this.chatIdInstance <= 0) {
          throw new Error("Bot context missing for streamed edit");
        }

        try {
          return await editRenderedBotPart({
            api: this.botInstance.api,
            chatId: this.chatIdInstance,
            messageId,
            part,
            options,
            allowPlainFallback: false,
          });
        } catch (error) {
          const errorMessage =
            error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
          if (errorMessage.includes("message is not modified")) {
            return {
              deliveredSignature: getTelegramRenderedPartSignature(part),
            };
          }

          throw error;
        }
      },
      deleteText: async (messageId) => {
        if (!this.botInstance || !this.chatIdInstance || this.chatIdInstance <= 0) {
          throw new Error("Bot context missing for streamed delete");
        }

        await this.botInstance.api.deleteMessage(this.chatIdInstance, messageId).catch((error) => {
          const errorMessage =
            error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
          if (
            errorMessage.includes("message to delete not found") ||
            errorMessage.includes("message identifier is not specified")
          ) {
            return;
          }

          throw error;
        });
      },
    });
  }

  private getCurrentReplyKeyboard = () => {
    if (!keyboardManager.isInitialized()) {
      return undefined;
    }

    return keyboardManager.getKeyboard();
  };

  private prepareDocumentCaption(caption: string): string {
    const normalizedCaption = caption.trim();
    if (!normalizedCaption) {
      return "";
    }

    if (normalizedCaption.length <= TELEGRAM_DOCUMENT_CAPTION_MAX_LENGTH) {
      return normalizedCaption;
    }

    return `${normalizedCaption.slice(0, TELEGRAM_DOCUMENT_CAPTION_MAX_LENGTH - 3)}...`;
  }

  private prepareStreamingPayload(messageText: string): StreamingMessagePayload | null {
    return prepareAssistantStreamingPayload(messageText);
  }

  private prepareFinalStreamingPayload(messageText: string): StreamingMessagePayload | null {
    return prepareAssistantFinalStreamingPayload(messageText);
  }

  private getThinkingStreamId(messageId: string): string {
    return `thinking:${messageId}`;
  }

  private getThinkingPayloadKey(sessionId: string, messageId: string): string {
    return `${sessionId}:${messageId}`;
  }

  private clearThinkingStream(sessionId: string, messageId: string, reason: string): void {
    this.thinkingResponseStreamer.clearMessage(sessionId, this.getThinkingStreamId(messageId), reason);
    this.thinkingSections.delete(this.getThinkingPayloadKey(sessionId, messageId));
  }

  private async completeThinkingStream(sessionId: string, messageId: string): Promise<void> {
    const key = this.getThinkingPayloadKey(sessionId, messageId);
    const sections = this.thinkingSections.get(key);
    // Re-render from the sections: the streamed payload keeps its trailing
    // block literal because it was still being written.
    const finalPayload = sections
      ? (prepareThinkingPayload(sections, { final: true }) ?? undefined)
      : undefined;
    if (finalPayload) {
      finalPayload.sendOptions = { disable_notification: true };
    }
    const result = await this.thinkingResponseStreamer.complete(
      sessionId,
      this.getThinkingStreamId(messageId),
      finalPayload,
    );
    this.thinkingSections.delete(key);

    if (result.streamed || !finalPayload) {
      return;
    }

    if (!this.botInstance || !this.chatIdInstance) {
      return;
    }

    for (const part of finalPayload.parts) {
      await sendRenderedBotPart({
        api: this.botInstance.api,
        chatId: this.chatIdInstance,
        part,
        options: finalPayload.sendOptions as Parameters<typeof sendBotText>[0]["options"],
      });
    }
  }

  private enqueueSessionCompletionTask(sessionId: string, task: () => Promise<void>): Promise<void> {
    const previousTask = this.sessionCompletionTasks.get(sessionId) ?? Promise.resolve();
    const nextTask = previousTask
      .catch(() => undefined)
      .then(task)
      .finally(() => {
        if (this.sessionCompletionTasks.get(sessionId) === nextTask) {
          this.sessionCompletionTasks.delete(sessionId);
        }
      });

    this.sessionCompletionTasks.set(sessionId, nextTask);
    return nextTask;
  }

  private finalizeCompactProgress(sessionId: string): Promise<void> {
    return this.compactProgressStreamer.finalize(sessionId, getDeleteCompactProgressOnFinish());
  }

  private async sendCompletedRunFooter(run: ReturnType<typeof assistantRunState.finishRun>): Promise<void> {
    if (!this.botInstance || !this.chatIdInstance || !getShowAssistantRunFooter() || !run?.hasCompletedResponse) return;
    const agent = run.actualAgent || run.configuredAgent;
    const providerID = run.actualProviderID || run.configuredProviderID;
    const modelID = run.actualModelID || run.configuredModelID;
    if (!agent || !providerID || !modelID) return;
    const keyboard = this.getCurrentReplyKeyboard();
    await this.botInstance.api.sendMessage(
      this.chatIdInstance,
      formatAssistantRunFooter({ agent, providerID, modelID, elapsedMs: Date.now() - run.startedAt }),
      keyboard ? { reply_markup: keyboard } : {},
    );
  }

  private getNextDraftId(): number {
    const id = this.nextDraftId;
    this.nextDraftId += 1;
    return id;
  }

  private getToolStreamKey(tool: string): ToolStreamKey {
    if (tool === "todowrite") {
      return "todo";
    }

    return "default";
  }

  private getSubagentStreamKey(cardId: string): ToolStreamKey {
    return `subagent:${cardId}`;
  }

  private getCompactToolActivity(toolInfo: ToolInfo): string {
    if (toolInfo.tool === "task") {
      return t("progress.compact.task");
    }

    return formatCompactToolActivity(toolInfo, 128) ?? formatCompactToolInfo(toolInfo, 128, toolInfo.tool);
  }

  private pickCompactFallback(
    sessionId: string,
  ): { callId: string; activity: string } | null {
    for (const callId of this.runningToolTracker.trackedCallIds(sessionId)) {
      const info = this.runningToolInfos.get(this.getToolCacheKey(sessionId, callId));
      const activity = info && !this.isComposingTool(info) ? this.getCompactToolActivity(info) : null;
      if (activity) {
        return { callId, activity };
      }
    }

    return null;
  }

  private syncCompactToolActivity(sessionId: string, callId: string, activity: string): void {
    this.compactActivityBySession.set(sessionId, { callId, activity });

    const tick = this.runningToolTracker.displayTick(callId);
    const text = tick
      ? appendDuration(
          activity,
          tick.isFinal
            ? formatDurationOverHours(TOOL_ELAPSED_MAX_TRACKING_HOURS)
            : formatDuration(tick.elapsedMs),
        )
      : activity;

    this.compactProgressStreamer.updateActivity(sessionId, text);
  }

  private formatShortSessionId(sessionId: string): string {
    return sessionId.length <= 8 ? sessionId : sessionId.slice(0, 8);
  }

  private getBackgroundSessionLabel(notification: BackgroundSessionNotification): string {
    const title = notification.sessionTitle?.trim();
    if (title) {
      return title;
    }

    return t("background.session_fallback", {
      id: this.formatShortSessionId(notification.sessionId),
    });
  }

  private formatBackgroundSessionNotification(notification: BackgroundSessionNotification): string {
    const session = this.getBackgroundSessionLabel(notification);

    switch (notification.kind) {
      case "assistant_response":
        return t("background.assistant_response", { session });
      case "question_asked":
        return t("background.question_asked", { session });
      case "permission_asked":
        return t("background.permission_asked", { session });
    }
  }

  private deliverBackgroundSessionNotification = async (
    notification: BackgroundSessionNotification,
  ): Promise<void> => {
    if (!this.botInstance || !this.chatIdInstance) {
      return;
    }

    await this.botInstance.api.sendMessage(
      this.chatIdInstance,
      this.formatBackgroundSessionNotification(notification),
      {
        reply_markup: buildBackgroundSessionOpenKeyboard(notification.sessionId, notification.kind),
      },
    );
  };

  private getEventSessionId(event: EventStreamItem): string | null {
    const properties = event.properties as {
      sessionID?: string;
      info?: { sessionID?: string };
      part?: { sessionID?: string };
    };

    return properties.sessionID || properties.info?.sessionID || properties.part?.sessionID || null;
  }

  private shouldMarkAttachedBusyFromEvent(event: EventStreamItem): boolean {
    switch (event.type) {
      case "session.status":
        return (event.properties as { status?: { type?: string } }).status?.type === "busy";
      case "message.updated": {
        const info = (
          event.properties as { info?: { role?: string; time?: { completed?: number } } }
        ).info;
        return info?.role === "assistant" && !info.time?.completed;
      }
      case "message.part.updated":
      case "message.part.delta":
      case "question.asked":
      case "permission.asked":
        return true;
      default:
        return false;
    }
  }
}
