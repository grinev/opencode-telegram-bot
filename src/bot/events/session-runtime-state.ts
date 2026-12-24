import {
  outlivesParentTurn,
  type SubagentInfo,
  type ToolInfo,
} from "../../app/managers/summary-aggregation-manager.js";
import { TOOL_ELAPSED_THRESHOLD_MS } from "../../app/formatters/duration-formatter.js";
import { ToolMessageBatcher } from "../../app/formatters/tool-message-batcher.js";
import { logger } from "../../utils/logger.js";
import {
  getOutputMode,
  getResponseStreamingMode,
  type ResponseStreamingMode,
} from "../../app/stores/settings-store.js";
import * as settingsStore from "../../app/stores/settings-store.js";
import type { ThinkingSection } from "../messages/thinking-rendering.js";
import { ResponseStreamer, type StreamingMessagePayload } from "../streaming/response-streamer.js";
import { ToolCallStreamer } from "../streaming/tool-call-streamer.js";
import { TodoSnapshotManager } from "../streaming/todo-snapshot-manager.js";
import { RunningToolTracker, type RunningToolTick } from "../streaming/running-tool-tracker.js";
import { CompactProgressStreamer } from "../streaming/compact-progress-streamer.js";
import { MinimalProgress } from "../streaming/minimal-progress.js";
import { getSessionStreamThrottleMs } from "../streaming/stream-throttle.js";
import { setResponseStreamerForReconciliation } from "../../app/services/busy-reconciliation-service.js";
import {
  TelegramEventDelivery,
  type SessionTargetPolicy,
  type TelegramDestination,
} from "./telegram-event-delivery.js";

const TOOL_ELAPSED_TICK_INTERVAL_MS = 5000;
export const TOOL_ELAPSED_MAX_TRACKING_HOURS = 24;
const TOOL_ELAPSED_MAX_TRACKING_MS = TOOL_ELAPSED_MAX_TRACKING_HOURS * 60 * 60 * 1000;

type ReplyKeyboard = NonNullable<
  NonNullable<Parameters<TelegramDestination["api"]["sendMessage"]>[2]>["reply_markup"]
>;

export interface SessionRuntimeStateOptions {
  policy: SessionTargetPolicy;
  getReplyKeyboard: () => ReplyKeyboard | undefined;
  isMinimalWorkBlocked?: (sessionId: string) => boolean;
}

export interface UndeliveredAssistantDraft {
  messageId: string;
  text: string;
}

export interface CompactActivity {
  callId: string;
  activity: string;
}

/** What output that began after a reply's text waits for before it opens a new message. */
export type ReplyGate = () => Promise<void>;

interface RunningToolHooks {
  onTick: (tick: RunningToolTick) => void;
  onHeartbeat: (sessionId: string) => void;
}

function isRunningBackgroundSubagent(subagent: SubagentInfo): boolean {
  return Boolean(
    outlivesParentTurn(subagent) &&
    (subagent.status === "pending" || subagent.status === "running"),
  );
}

function sessionKey(sessionId: string, id: string): string {
  return `${sessionId}:${id}`;
}

function deleteSessionKeys(map: Map<string, unknown>, sessionId: string): void {
  const sessionPrefix = `${sessionId}:`;
  for (const key of Array.from(map.keys())) {
    if (key.startsWith(sessionPrefix)) {
      map.delete(key);
    }
  }
}

/**
 * Owns everything the bridge keeps while sessions run: the streamers, the
 * running-tool tracker and per-session bookkeeping. Every entry is keyed by
 * session, so one session can be cleared without touching another.
 */
export class SessionRuntimeState {
  readonly delivery = new TelegramEventDelivery();
  readonly minimalProgress = new MinimalProgress(this.delivery);
  readonly assistantEditStreamer: ResponseStreamer;
  readonly assistantDraftStreamer: ResponseStreamer;
  readonly thinkingStreamer: ResponseStreamer;
  readonly toolCallStreamer: ToolCallStreamer;
  readonly todoSnapshots: TodoSnapshotManager;
  readonly toolMessageBatcher: ToolMessageBatcher;
  readonly compactProgressStreamer: CompactProgressStreamer;
  readonly runningToolTracker: RunningToolTracker;

  private readonly policy: SessionTargetPolicy;
  private readonly isMinimalWorkBlocked: SessionRuntimeStateOptions["isMinimalWorkBlocked"];
  private runningToolHooks: RunningToolHooks | null = null;
  private readonly assistantStreamModes = new Map<string, ResponseStreamingMode>();
  // An early send can suppress a duplicate without proving that it reached Telegram.
  private readonly assistantLatestTexts = new Map<string, string>();
  private readonly assistantDeliveredTexts = new Map<string, string>();
  private readonly assistantConfirmedPrefixes = new Map<string, string>();
  private readonly assistantDocumentOccurrences = new Map<string, Map<string, number>>();
  private readonly replyDocumentGates = new Map<
    string,
    { done: Promise<void>; release: () => void }
  >();
  private readonly assistantCompletionsStarted = new Set<string>();
  // `edit` replies whose text has begun: output that starts after it goes below the reply.
  private readonly begunReplies = new Set<string>();
  // Per session: settling the output that came before the latest reply's text, and the
  // compact-mode wait before a reply's first partial reaches its stream.
  private readonly replyCuts = new Map<string, Promise<void>>();
  private readonly replyEnqueueDeferrals = new Map<string, Promise<void>>();
  // Compact mode: the reply whose card still has to close before the next activity, and
  // the replies whose card was already closed that way.
  private readonly compactCloseDue = new Map<string, string>();
  private readonly compactClosedReplies = new Set<string>();
  private readonly thinkingSections = new Map<string, ThinkingSection[]>();
  private readonly completionTasks = new Map<string, Promise<void>>();
  private readonly runningToolInfos = new Map<string, ToolInfo>();
  private readonly completedToolDurations = new Map<string, number>();
  private readonly compactActivityBySession = new Map<string, CompactActivity>();
  private readonly subagentSnapshots = new Map<string, SubagentInfo[]>();

  constructor({ policy, getReplyKeyboard, isMinimalWorkBlocked }: SessionRuntimeStateOptions) {
    this.policy = policy;
    this.isMinimalWorkBlocked = isMinimalWorkBlocked;

    this.runningToolTracker = new RunningToolTracker({
      thresholdMs: TOOL_ELAPSED_THRESHOLD_MS,
      tickIntervalMs: TOOL_ELAPSED_TICK_INTERVAL_MS,
      maxTrackingMs: TOOL_ELAPSED_MAX_TRACKING_MS,
      onTick: (tick) => this.runningToolHooks?.onTick(tick),
      onHeartbeat: (sessionId) => this.runningToolHooks?.onHeartbeat(sessionId),
    });

    this.toolMessageBatcher = new ToolMessageBatcher({
      takeTextGate: (sessionId) => this.takeReplyGate(sessionId),
      sendText: async (sessionId, text) => {
        const destination = this.getForegroundDestination(sessionId);
        if (!destination) {
          return;
        }

        const keyboard = getReplyKeyboard();
        await this.delivery.sendText(destination, text, {
          disable_notification: true,
          ...(keyboard ? { reply_markup: keyboard } : {}),
        });
      },
      sendFile: async (sessionId, fileData) => {
        const destination = this.getForegroundDestination(sessionId);
        if (!destination) {
          return;
        }

        const keyboard = getReplyKeyboard();
        await this.delivery.sendDocument(destination, fileData, {
          disable_notification: true,
          ...(keyboard ? { reply_markup: keyboard } : {}),
        });
      },
    });

    this.assistantEditStreamer = this.createEditResponseStreamer(true);
    this.assistantDraftStreamer = this.createDraftResponseStreamer();
    this.thinkingStreamer = this.createEditResponseStreamer();
    setResponseStreamerForReconciliation({
      hasActiveStream: (sessionId) => this.hasActiveAssistantResponse(sessionId),
    });

    this.compactProgressStreamer = new CompactProgressStreamer({
      throttleMs: getSessionStreamThrottleMs,
      sendText: (sessionId, text) =>
        this.delivery.sendText(
          this.requireForegroundDestination(sessionId, "Compact progress", "send"),
          text,
          {
            disable_notification: true,
          },
        ),
      editText: (sessionId, messageId, text) =>
        this.delivery.editText(
          this.requireForegroundDestination(sessionId, "Compact progress", "edit"),
          messageId,
          text,
        ),
      deleteText: (sessionId, messageId) =>
        this.delivery.deleteText(
          this.requireForegroundDestination(sessionId, "Compact progress", "delete"),
          messageId,
        ),
      // A parked card keeps its background operations; the next stretch no longer runs them.
      onPark: (sessionId, callIds) => {
        this.runningToolTracker.detach(callIds);
        const cached = this.compactActivityBySession.get(sessionId);
        if (cached && callIds.includes(cached.callId)) {
          this.compactActivityBySession.delete(sessionId);
        }
      },
    });

    this.toolCallStreamer = new ToolCallStreamer({
      throttleMs: getSessionStreamThrottleMs,
      takeGate: (sessionId) => this.takeReplyGate(sessionId),
      sendText: (sessionId, text) =>
        this.delivery.sendText(
          this.requireForegroundDestination(sessionId, "Tool stream", "send"),
          text,
          {
            disable_notification: true,
          },
        ),
      editText: (sessionId, messageId, text) =>
        this.delivery.editText(
          this.requireForegroundDestination(sessionId, "Tool stream", "edit"),
          messageId,
          text,
        ),
      deleteText: (sessionId, messageId) =>
        this.delivery.deleteText(
          this.requireForegroundDestination(sessionId, "Tool stream", "delete"),
          messageId,
        ),
    });

    this.todoSnapshots = new TodoSnapshotManager({
      sendText: (sessionId, text, shouldSend) =>
        this.toolCallStreamer.sendStandalone(sessionId, text, shouldSend),
      editText: (sessionId, messageId, text) =>
        this.toolCallStreamer.editStandalone(sessionId, messageId, text),
      // Asked when a snapshot needs it: the record outlives this runtime, but nothing reads it
      // until the first todo snapshot of the run.
      getStoredSnapshot: () => settingsStore.getLastTodoSnapshot(),
      storeSnapshot: (info) => settingsStore.setLastTodoSnapshot(info),
    });
  }

  setRunningToolHooks(hooks: RunningToolHooks): void {
    this.runningToolHooks = hooks;
  }

  noteMinimalWork(sessionId: string, activity?: { messageId?: string; callId?: string }): void {
    if (getOutputMode() !== "minimal") return;
    const destination = this.getForegroundDestination(sessionId);
    if (destination) {
      this.minimalProgress.activity(
        sessionId,
        destination,
        this.isMinimalWorkBlocked?.(sessionId) ?? false,
        activity,
      );
    }
  }

  trackMinimalReply(sessionId: string, messageId: string): void {
    if (getOutputMode() === "minimal" && this.policy.isForegroundSession(sessionId)) {
      this.minimalProgress.trackReply(sessionId, messageId);
    }
  }

  finishMinimalReply(sessionId: string, messageId: string): void {
    this.minimalProgress.completeReply(
      sessionId,
      messageId,
      getOutputMode() === "minimal" &&
        this.policy.isForegroundSession(sessionId) &&
        !this.isMinimalWorkBlocked?.(sessionId),
    );
  }

  // --- assistant response streams ---

  getAssistantStreamMode(sessionId: string, messageId: string): ResponseStreamingMode {
    return (
      this.assistantStreamModes.get(sessionKey(sessionId, messageId)) ?? getResponseStreamingMode()
    );
  }

  captureAssistantStreamMode(sessionId: string, messageId: string): void {
    const key = sessionKey(sessionId, messageId);
    if (!this.assistantStreamModes.has(key)) {
      this.assistantStreamModes.set(key, getResponseStreamingMode());
    }
  }

  forgetUnstreamedAssistantMode(sessionId: string, messageId: string): void {
    const key = sessionKey(sessionId, messageId);
    if (!this.assistantLatestTexts.has(key)) this.assistantStreamModes.delete(key);
  }

  discardPendingOffReply(sessionId: string, messageId: string): boolean {
    const key = sessionKey(sessionId, messageId);
    if (this.assistantStreamModes.get(key) !== "off") return false;
    this.assistantStreamModes.delete(key);
    return true;
  }

  markAssistantCompletionStarted(sessionId: string, messageId: string): void {
    this.assistantCompletionsStarted.add(sessionKey(sessionId, messageId));
  }

  isAssistantCompletionStarted(sessionId: string, messageId: string): boolean {
    return this.assistantCompletionsStarted.has(sessionKey(sessionId, messageId));
  }

  enqueueAssistantResponse(
    sessionId: string,
    messageId: string,
    payload: StreamingMessagePayload,
  ): void {
    this.captureAssistantStreamMode(sessionId, messageId);
    const mode = this.getAssistantStreamMode(sessionId, messageId);
    if (mode !== "off") this.getAssistantStreamer(mode).enqueue(sessionId, messageId, payload);
  }

  async completeAssistantResponse(
    sessionId: string,
    messageId: string,
    payload?: StreamingMessagePayload,
    options?: Parameters<ResponseStreamer["complete"]>[3],
    mode = this.getAssistantStreamMode(sessionId, messageId),
  ) {
    const result =
      mode === "off"
        ? { streamed: false, delivered: false, telegramMessageIds: [] }
        : await this.getAssistantStreamer(mode).complete(sessionId, messageId, payload, options);
    this.deleteAssistantResponseRecords(sessionId, messageId);
    return result;
  }

  /**
   * Turns a draft into real messages before the message itself completes.
   * The stream mode and the text records are kept: the rest of the message
   * streams in the mode it started in and completion skips what went out.
   */
  async completeAssistantDraftEarly(
    sessionId: string,
    messageId: string,
    payload?: StreamingMessagePayload,
    options?: Parameters<ResponseStreamer["complete"]>[3],
  ) {
    this.captureAssistantStreamMode(sessionId, messageId);
    const mode = this.getAssistantStreamMode(sessionId, messageId);
    if (mode === "off") return { streamed: false, delivered: false, telegramMessageIds: [] };
    return this.getAssistantStreamer(mode).complete(sessionId, messageId, payload, options);
  }

  recordAssistantText(sessionId: string, messageId: string, text: string): void {
    this.assistantLatestTexts.set(sessionKey(sessionId, messageId), text);
  }

  /** Suppresses a duplicate early send; this is not proof of Telegram delivery. */
  markAssistantTextDelivered(
    sessionId: string,
    messageId: string,
    text: string | undefined,
  ): string | undefined {
    const key = sessionKey(sessionId, messageId);
    const previousText = this.assistantDeliveredTexts.get(key);
    if (text === undefined) {
      this.assistantDeliveredTexts.delete(key);
    } else {
      this.assistantDeliveredTexts.set(key, text);
    }
    return previousText;
  }

  confirmAssistantTextPrefix(sessionId: string, messageId: string, text: string): void {
    this.assistantConfirmedPrefixes.set(sessionKey(sessionId, messageId), text);
  }

  wasSkippedAssistantTextShown(
    sessionId: string,
    messageId: string,
    text: string,
    remainingText: string,
  ): boolean {
    const skipped = text.slice(0, text.length - remainingText.length).trimEnd();
    return (this.assistantConfirmedPrefixes.get(sessionKey(sessionId, messageId)) ?? "").startsWith(skipped);
  }

  /** Select each occurrence once across early delivery and final completion. */
  takeAssistantDocuments<T extends { path: string; name: string }>(
    sessionId: string,
    messageId: string,
    documents: T[],
  ): T[] {
    const key = sessionKey(sessionId, messageId);
    const previous = this.assistantDocumentOccurrences.get(key) ?? new Map<string, number>();
    const counts = new Map<string, number>();
    const pending = documents.filter((document) => {
      const occurrence = JSON.stringify([document.path, document.name]);
      const count = (counts.get(occurrence) ?? 0) + 1;
      counts.set(occurrence, count);
      return count > (previous.get(occurrence) ?? 0);
    });
    for (const [occurrence, count] of counts)
      previous.set(occurrence, Math.max(count, previous.get(occurrence) ?? 0));
    this.assistantDocumentOccurrences.set(key, previous);
    return pending;
  }

  clearAssistantDocuments(sessionId: string, messageId: string): void {
    this.assistantDocumentOccurrences.delete(sessionKey(sessionId, messageId));
  }

  holdReplyDocuments(sessionId: string, messageId: string): void {
    const key = sessionKey(sessionId, messageId);
    if (this.replyDocumentGates.has(key)) return;
    let release = () => {};
    const done = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.replyDocumentGates.set(key, { done, release });
  }

  releaseReplyDocuments(sessionId: string, messageId: string): void {
    const key = sessionKey(sessionId, messageId);
    this.replyDocumentGates.get(key)?.release();
    this.replyDocumentGates.delete(key);
  }

  async waitForReplyDocuments(sessionId: string, exceptMessageId?: string): Promise<void> {
    const pending: Promise<void>[] = [];
    for (const [key, gate] of this.replyDocumentGates) {
      if (exceptMessageId && key === sessionKey(sessionId, exceptMessageId)) break;
      if (key.startsWith(`${sessionId}:`)) pending.push(gate.done);
    }
    await Promise.all(pending);
  }

  /** Draft-mode replies of a session with text that has not been sent yet. */
  getUndeliveredAssistantDrafts(sessionId: string): UndeliveredAssistantDraft[] {
    const sessionPrefix = `${sessionId}:`;
    const drafts: UndeliveredAssistantDraft[] = [];
    for (const [key, text] of this.assistantLatestTexts) {
      if (!key.startsWith(sessionPrefix)) {
        continue;
      }

      const messageId = key.slice(sessionPrefix.length);
      const mode = this.getAssistantStreamMode(sessionId, messageId);
      if (mode === "off" || (mode !== "draft" && !this.replyDocumentGates.has(key))) {
        continue;
      }

      if (!this.stripDeliveredAssistantText(sessionId, messageId, text).trim()) {
        continue;
      }

      drafts.push({ messageId, text });
    }

    return drafts;
  }

  /** The part of a reply's full text that is not suppressed by an early send attempt. */
  stripDeliveredAssistantText(sessionId: string, messageId: string, text: string): string {
    const deliveredText = this.assistantDeliveredTexts.get(sessionKey(sessionId, messageId));
    if (!deliveredText) {
      return text;
    }

    if (!text.startsWith(deliveredText)) {
      logger.warn(
        `[Bot] Reply text no longer extends the part sent early, sending it whole: session=${sessionId}, message=${messageId}`,
      );
      return text;
    }

    const remainder = text.slice(deliveredText.length);
    return remainder.trim() ? remainder : "";
  }

  clearAssistantResponse(sessionId: string, messageId: string, reason: string): void {
    this.releaseReplyDocuments(sessionId, messageId);
    this.clearAssistantDocuments(sessionId, messageId);
    this.deleteAssistantResponseRecords(sessionId, messageId);
    this.assistantEditStreamer.clearMessage(sessionId, messageId, reason);
    this.assistantDraftStreamer.clearMessage(sessionId, messageId, reason);
  }

  clearAssistantResponseSession(sessionId: string, reason: string): void {
    for (const key of this.replyDocumentGates.keys())
      if (key.startsWith(`${sessionId}:`))
        this.releaseReplyDocuments(sessionId, key.slice(sessionId.length + 1));
    deleteSessionKeys(this.assistantStreamModes, sessionId);
    deleteSessionKeys(this.assistantLatestTexts, sessionId);
    deleteSessionKeys(this.assistantDeliveredTexts, sessionId);
    deleteSessionKeys(this.assistantConfirmedPrefixes, sessionId);
    deleteSessionKeys(this.assistantDocumentOccurrences, sessionId);
    for (const keys of [
      this.assistantCompletionsStarted,
      this.begunReplies,
      this.compactClosedReplies,
    ]) {
      for (const key of Array.from(keys)) {
        if (key.startsWith(`${sessionId}:`)) {
          keys.delete(key);
        }
      }
    }
    this.replyCuts.delete(sessionId);
    this.replyEnqueueDeferrals.delete(sessionId);
    this.compactCloseDue.delete(sessionId);
    this.assistantEditStreamer.clearSession(sessionId, reason);
    this.assistantDraftStreamer.clearSession(sessionId, reason);
  }

  hasActiveAssistantResponse(sessionId: string): boolean {
    return (
      this.assistantEditStreamer.hasActiveStream(sessionId) ||
      this.assistantDraftStreamer.hasActiveStream(sessionId) ||
      this.hasOffAssistantResponse(sessionId)
    );
  }

  hasOffAssistantResponse(sessionId: string): boolean {
    const prefix = `${sessionId}:`;
    for (const [key, mode] of this.assistantStreamModes) {
      if (mode === "off" && key.startsWith(prefix)) return true;
    }
    return false;
  }

  // --- order of a reply and what follows it ---

  isReplyBegun(sessionId: string, messageId: string): boolean {
    return this.begunReplies.has(sessionKey(sessionId, messageId));
  }

  markReplyBegun(sessionId: string, messageId: string): void {
    this.begunReplies.add(sessionKey(sessionId, messageId));
  }

  /**
   * Settles the output that came before a reply's text where it is: queued tool
   * messages finish, and the tool stream breaks so later tools open a new message.
   */
  startReplyCut(sessionId: string): void {
    const previousCut = this.replyCuts.get(sessionId);
    const cut = Promise.all([
      previousCut,
      this.toolMessageBatcher.flushSession(sessionId, "assistant_reply_started"),
      this.toolCallStreamer.breakSession(sessionId, "assistant_reply_started"),
    ])
      .then(() => undefined)
      .catch((error) => {
        logger.error(`[Bot] Failed to settle output before a reply: session=${sessionId}`, error);
      });
    this.replyCuts.set(sessionId, cut);
    void cut.finally(() => {
      if (this.replyCuts.get(sessionId) === cut) {
        this.replyCuts.delete(sessionId);
      }
    });
  }

  setReplyEnqueueDeferral(sessionId: string, deferral: Promise<void>): void {
    this.replyEnqueueDeferrals.set(sessionId, deferral);
    void deferral.finally(() => {
      if (this.replyEnqueueDeferrals.get(sessionId) === deferral) {
        this.replyEnqueueDeferrals.delete(sessionId);
      }
    });
  }

  /**
   * Taken when output enters its queue: letting it out sends the replies begun by
   * then that are not on screen yet, after the output that came before them.
   */
  takeReplyGate(sessionId: string, includeDocuments = true): ReplyGate | undefined {
    const sessionPrefix = `${sessionId}:`;
    const messageIds = Array.from(this.begunReplies)
      .filter((key) => key.startsWith(sessionPrefix))
      .map((key) => key.slice(sessionPrefix.length));
    if (messageIds.length === 0) {
      return undefined;
    }

    const deferral = this.replyEnqueueDeferrals.get(sessionId);
    const cut = this.replyCuts.get(sessionId);
    const documentGates = includeDocuments
      ? [...this.replyDocumentGates]
          .filter(([key]) => key.startsWith(`${sessionId}:`))
          .map(([, gate]) => gate.done)
      : [];
    return async () => {
      await deferral?.catch(() => undefined);
      await cut;
      await Promise.all(documentGates);
      for (const messageId of messageIds) {
        await this.assistantEditStreamer.flushPending(sessionId, messageId);
      }
    };
  }

  async letOutReplies(sessionId: string, includeDocuments = true): Promise<void> {
    await this.takeReplyGate(sessionId, includeDocuments)?.();
  }

  /**
   * A document opens its boundary only once no cut it has not waited for is running,
   * so it never joins a boundary a cut is waiting on.
   */
  async letOutRepliesBeforeDocument(sessionId: string): Promise<void> {
    let cut: Promise<void> | undefined;
    do {
      cut = this.replyCuts.get(sessionId);
      await this.letOutReplies(sessionId);
    } while (this.replyCuts.get(sessionId) !== cut);
  }

  markCompactCloseDue(sessionId: string, messageId: string): void {
    this.compactCloseDue.set(sessionId, messageId);
  }

  /** Takes the reply whose card closes now, remembering it was closed that way. */
  takeCompactCloseDue(sessionId: string): string | undefined {
    const messageId = this.compactCloseDue.get(sessionId);
    if (messageId === undefined) {
      return undefined;
    }

    this.compactCloseDue.delete(sessionId);
    this.compactClosedReplies.add(sessionKey(sessionId, messageId));
    return messageId;
  }

  /** At a reply's completion: whether its card already closed, dropping its marks. */
  takeCompactClosedForReply(sessionId: string, messageId: string): boolean {
    if (this.compactCloseDue.get(sessionId) === messageId) {
      this.compactCloseDue.delete(sessionId);
    }
    return this.compactClosedReplies.delete(sessionKey(sessionId, messageId));
  }

  // --- thinking ---

  setThinkingSections(sessionId: string, messageId: string, sections: ThinkingSection[]): void {
    this.thinkingSections.set(sessionKey(sessionId, messageId), sections);
  }

  getThinkingSections(sessionId: string, messageId: string): ThinkingSection[] | undefined {
    return this.thinkingSections.get(sessionKey(sessionId, messageId));
  }

  deleteThinkingSections(sessionId: string, messageId: string): void {
    this.thinkingSections.delete(sessionKey(sessionId, messageId));
  }

  clearThinking(sessionId: string, messageId: string, reason: string): void {
    this.thinkingStreamer.clearMessage(sessionId, getThinkingStreamId(messageId), reason);
    this.thinkingSections.delete(sessionKey(sessionId, messageId));
  }

  // --- completion ordering ---

  enqueueCompletionTask(sessionId: string, task: () => Promise<void>): Promise<void> {
    const previousTask = this.completionTasks.get(sessionId) ?? Promise.resolve();
    const nextTask = previousTask
      .catch(() => undefined)
      .then(task)
      .finally(() => {
        if (this.completionTasks.get(sessionId) === nextTask) {
          this.completionTasks.delete(sessionId);
        }
      });

    this.completionTasks.set(sessionId, nextTask);
    return nextTask;
  }

  getCompletionTask(sessionId: string): Promise<void> | undefined {
    return this.completionTasks.get(sessionId);
  }

  // --- tool tracking ---

  getRunningToolInfo(sessionId: string, callId: string): ToolInfo | undefined {
    return this.runningToolInfos.get(sessionKey(sessionId, callId));
  }

  getRunningToolInfos(sessionId: string): ToolInfo[] {
    return Array.from(this.runningToolInfos.values()).filter(
      (info) => info.sessionId === sessionId,
    );
  }

  setRunningToolInfo(toolInfo: ToolInfo): void {
    this.runningToolInfos.set(sessionKey(toolInfo.sessionId, toolInfo.callId), toolInfo);
  }

  deleteRunningToolInfo(sessionId: string, callId: string): void {
    this.runningToolInfos.delete(sessionKey(sessionId, callId));
  }

  setCompletedToolDuration(sessionId: string, callId: string, durationMs: number): void {
    this.completedToolDurations.set(sessionKey(sessionId, callId), durationMs);
  }

  takeCompletedToolDuration(sessionId: string, callId: string): number | undefined {
    const key = sessionKey(sessionId, callId);
    const durationMs = this.completedToolDurations.get(key);
    this.completedToolDurations.delete(key);
    return durationMs;
  }

  getCompactActivity(sessionId: string): CompactActivity | undefined {
    return this.compactActivityBySession.get(sessionId);
  }

  setCompactActivity(sessionId: string, activity: CompactActivity): void {
    this.compactActivityBySession.set(sessionId, activity);
  }

  getSubagentSnapshot(sessionId: string): SubagentInfo[] | undefined {
    return this.subagentSnapshots.get(sessionId);
  }

  setSubagentSnapshot(sessionId: string, subagents: SubagentInfo[]): void {
    this.subagentSnapshots.set(sessionId, subagents);
  }

  /**
   * Stops tool timers and drops tool bookkeeping for one session. A turn boundary of the
   * foreground session passes `keepBackground`: background operations outlive the turn.
   */
  clearToolTracking(sessionId: string, reason: string, keepBackground = false): void {
    const keptCallIds = new Set(
      keepBackground ? this.runningToolTracker.backgroundCallIds(sessionId) : [],
    );
    this.runningToolTracker.clearSession(sessionId, reason, keepBackground);
    this.compactActivityBySession.delete(sessionId);
    const keptSubagents = keepBackground
      ? (this.subagentSnapshots.get(sessionId) ?? []).filter(isRunningBackgroundSubagent)
      : [];
    this.setKeptSubagents(sessionId, keptSubagents);
    for (const key of Array.from(this.runningToolInfos.keys())) {
      const callId = key.slice(sessionId.length + 1);
      if (key.startsWith(`${sessionId}:`) && !keptCallIds.has(callId)) {
        this.runningToolInfos.delete(key);
      }
    }
    deleteSessionKeys(this.completedToolDurations, sessionId);
  }

  /**
   * Stops following background operations of one session, or of all: their lines and
   * cards stay as they are and a later completion no longer changes them.
   */
  stopBackgroundOperations(reason: string, sessionId?: string): void {
    this.stopBackgroundCommands(reason, sessionId);
    this.stopBackgroundSubagents(sessionId);
  }

  /** The command half of `stopBackgroundOperations`: subagent cards keep being followed. */
  stopBackgroundCommands(reason: string, sessionId?: string): void {
    const callIds = this.runningToolTracker.backgroundCallIds(sessionId);
    for (const callId of callIds) {
      this.runningToolTracker.release(callId);
    }
    for (const [key, info] of Array.from(this.runningToolInfos)) {
      if (callIds.includes(info.callId)) {
        this.runningToolInfos.delete(key);
      }
    }

    this.toolCallStreamer.freezePinnedEntries(sessionId, false);
    this.compactProgressStreamer.dropBackgroundOperations(sessionId);

    if (callIds.length > 0) {
      logger.debug(
        `[Bot] Stopped background operations: session=${sessionId ?? "all"}, count=${callIds.length}, reason=${reason}`,
      );
    }
  }

  /** Background command calls of a session still followed; subagents count by their cards. */
  countBackgroundCommands(sessionId: string): number {
    return this.runningToolTracker
      .backgroundCallIds(sessionId)
      .filter((callId) => this.getRunningToolInfo(sessionId, callId)?.tool !== "task").length;
  }

  /** The subagent-card half of `stopBackgroundOperations`. */
  private stopBackgroundSubagents(sessionId?: string): void {
    this.toolCallStreamer.freezePinnedEntries(sessionId, true);
    for (const [snapshotSessionId, subagents] of Array.from(this.subagentSnapshots)) {
      if (sessionId === undefined || snapshotSessionId === sessionId) {
        this.setKeptSubagents(
          snapshotSessionId,
          subagents.filter((subagent) => !outlivesParentTurn(subagent)),
        );
      }
    }
  }

  private setKeptSubagents(sessionId: string, subagents: SubagentInfo[]): void {
    if (subagents.length === 0) {
      this.subagentSnapshots.delete(sessionId);
      this.runningToolTracker.setHeartbeatActive(sessionId, false);
      return;
    }

    this.subagentSnapshots.set(sessionId, subagents);
    this.runningToolTracker.setHeartbeatActive(
      sessionId,
      subagents.some((subagent) => subagent.status === "pending" || subagent.status === "running"),
    );
  }

  // --- clearing ---

  /** Drops everything one session holds; other sessions keep running. */
  clearSession(sessionId: string, reason: string): void {
    this.minimalProgress.clear(sessionId);
    this.todoSnapshots.cancelPending(sessionId);
    this.clearAssistantResponseSession(sessionId, reason);
    this.thinkingStreamer.clearSession(sessionId, reason);
    deleteSessionKeys(this.thinkingSections, sessionId);
    this.toolCallStreamer.clearSession(sessionId, reason);
    this.toolMessageBatcher.clearSession(sessionId, reason);
    this.compactProgressStreamer.clearSession(sessionId, reason);
    this.completionTasks.delete(sessionId);
    this.clearToolTracking(sessionId, reason);
  }

  /** Drops all output of all sessions; queued completion work is kept. */
  clearAllOutput(reason: string, previousSessionId?: string | null): void {
    if (previousSessionId !== null) this.minimalProgress.clear(previousSessionId);
    this.todoSnapshots.cancelPending();
    this.toolMessageBatcher.clearAll(reason);
    this.toolCallStreamer.clearAll(reason);
    // A deferred session-switch clear must not erase modes captured for the new session.
    if (previousSessionId === undefined) this.assistantStreamModes.clear();
    else if (previousSessionId !== null) deleteSessionKeys(this.assistantStreamModes, previousSessionId);
    this.assistantLatestTexts.clear();
    this.assistantDeliveredTexts.clear();
    this.assistantConfirmedPrefixes.clear();
    this.assistantDocumentOccurrences.clear();
    for (const gate of this.replyDocumentGates.values()) gate.release();
    this.replyDocumentGates.clear();
    this.begunReplies.clear();
    this.replyCuts.clear();
    this.replyEnqueueDeferrals.clear();
    this.compactCloseDue.clear();
    this.compactClosedReplies.clear();
    this.assistantEditStreamer.clearAll(reason);
    this.assistantDraftStreamer.clearAll(reason);
    this.thinkingStreamer.clearAll(reason);
    this.compactProgressStreamer.clearAll(reason);
    this.thinkingSections.clear();
    this.runningToolTracker.clearAll(reason);
    this.runningToolInfos.clear();
    this.completedToolDurations.clear();
    this.compactActivityBySession.clear();
    this.subagentSnapshots.clear();
  }

  /** Full reset: all output, queued completion work and draft numbering. */
  reset(reason: string): void {
    this.delivery.resetDraftIds();
    this.clearAllOutput(reason);
    this.completionTasks.clear();
  }

  private deleteAssistantResponseRecords(sessionId: string, messageId: string): void {
    const key = sessionKey(sessionId, messageId);
    this.assistantStreamModes.delete(key);
    this.assistantLatestTexts.delete(key);
    this.assistantDeliveredTexts.delete(key);
    this.assistantConfirmedPrefixes.delete(key);
    this.begunReplies.delete(key);
  }

  private getAssistantStreamer(mode: Exclude<ResponseStreamingMode, "off">): ResponseStreamer {
    return mode === "draft" ? this.assistantDraftStreamer : this.assistantEditStreamer;
  }

  private getForegroundDestination(sessionId: string): TelegramDestination | null {
    const destination = this.policy.getDestination(sessionId);
    if (!destination || !this.policy.isForegroundSession(sessionId)) {
      return null;
    }

    return destination;
  }

  private requireDestination(sessionId: string, operation: string): TelegramDestination {
    const destination = this.policy.getDestination(sessionId);
    if (!destination || destination.chatId <= 0) {
      throw new Error(`Bot context missing for ${operation}`);
    }

    return destination;
  }

  private requireForegroundDestination(
    sessionId: string,
    stream: string,
    action: string,
  ): TelegramDestination {
    const destination = this.requireDestination(sessionId, `${stream.toLowerCase()} ${action}`);
    if (!this.policy.isForegroundSession(sessionId)) {
      throw new Error(`${stream} session mismatch for ${action}: ${sessionId}`);
    }

    return destination;
  }

  private createEditResponseStreamer(assistant = false): ResponseStreamer {
    return new ResponseStreamer({
      throttleMs: getSessionStreamThrottleMs,
      ...(assistant
        ? {
            beforeSend: (sessionId, messageId) =>
              this.minimalProgress.beforeReply(sessionId, messageId),
          }
        : {}),
      sendPart: (part, options, sessionId) =>
        this.delivery.sendRenderedPart(
          this.requireDestination(sessionId, "streamed send"),
          part,
          options,
          false,
        ),
      editPart: (messageId, part, options, sessionId) =>
        this.delivery.editRenderedPart(
          this.requireDestination(sessionId, "streamed edit"),
          messageId,
          part,
          options,
        ),
      deleteText: (messageId, sessionId) =>
        this.delivery.deleteText(this.requireDestination(sessionId, "streamed delete"), messageId),
    });
  }

  private createDraftResponseStreamer(): ResponseStreamer {
    return new ResponseStreamer({
      throttleMs: getSessionStreamThrottleMs,
      beforeSend: (sessionId, messageId) => this.minimalProgress.beforeReply(sessionId, messageId),
      sendPart: (part, _options, sessionId) =>
        this.delivery.sendDraftPart(this.requireDestination(sessionId, "draft send"), part),
      editPart: (messageId, part, _options, sessionId) =>
        this.delivery.editDraftPart(
          this.requireDestination(sessionId, "draft edit"),
          messageId,
          part,
        ),
      deleteText: async () => {},
      completePart: (part, options, sessionId) =>
        this.delivery.completeDraftPart(
          this.requireDestination(sessionId, "draft complete"),
          part,
          options,
        ),
    });
  }
}

export function getThinkingStreamId(messageId: string): string {
  return `thinking:${messageId}`;
}
