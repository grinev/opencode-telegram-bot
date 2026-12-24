import type { ModelInfo } from "./model.js";
import type { ProjectInfo } from "./project.js";
import type { SessionDirectoryCacheInfo, SessionInfo } from "./session.js";
import type { ScheduledTask } from "./scheduled-task.js";

export type ResponseStreamingMode = "edit" | "draft" | "off";

export type OutputMode = "full" | "compact" | "minimal";

export type PromptQueueMode = "off" | "queue" | "steer";

export interface ScheduledTaskSessionIgnoreInfo {
  sessionId: string;
  createdAt: string;
  retainedForReplyBell?: boolean | undefined;
}

export interface ReplyPickup {
  at: number;
  sequence: number;
}

export interface ReplySubscription {
  /** Null means there was no eligible reply when this work began. */
  after: number | null;
  /** Only this dispatch may roll back the provisional subscription on rejection. */
  dispatchId?: string | undefined;
}

/** Where one session's displayed replies stand, by the completion time of its latest reply. */
export interface SessionReplyReadPosition {
  /** The completion time of the latest reply shown to the chat. */
  readAt?: number | undefined;
  /** The completion time of the latest reply known to be unread, kept while a check fails. */
  unreadAt?: number | undefined;
  subscriptions?: ReplySubscription[] | undefined;
  /** Submitted V2 inputs, waiting or picked up with their pre-pickup history not yet checked. */
  inbox?: Record<string, ReplyPickup | null> | undefined;
}

/** The unread-reply marks of the `/recent` list, kept across restarts. */
export interface SessionReplyReadState {
  /** Legacy upgrade timestamp, retained for compatibility with existing settings files. */
  baselineAt: number;
  sessions: Record<string, SessionReplyReadPosition>;
}

/** Where the last full todo snapshot sits in the chat, and what it counted. */
export interface TodoSnapshotInfo {
  chatId: number;
  messageId: number;
  done: number;
  total: number;
}

export interface Settings {
  currentProject?: ProjectInfo | undefined;
  currentSession?: SessionInfo | undefined;
  currentAgent?: string | undefined;
  currentModel?: ModelInfo | undefined;
  ttsMode?: "off" | "all" | "auto" | undefined;
  outputMode?: OutputMode | undefined;
  compactOutputMode?: boolean | undefined;
  deleteCompactProgressOnFinish?: boolean | undefined;
  showThinkingContent?: boolean | undefined;
  showAssistantRunFooter?: boolean | undefined;
  showBackgroundSessionNotifications?: boolean | undefined;
  showConnectionNotices?: boolean | undefined;
  responseStreamingMode?: ResponseStreamingMode | undefined;
  sendDiffFileAttachments?: boolean | undefined;
  promptQueueEnabled?: boolean | undefined;
  promptQueueMode?: PromptQueueMode | undefined;
  sessionDirectoryCache?: SessionDirectoryCacheInfo | undefined;
  scheduledTasks?: ScheduledTask[] | undefined;
  scheduledTaskSessionIgnores?: ScheduledTaskSessionIgnoreInfo[] | undefined;
  sessionReplyReadState?: SessionReplyReadState | undefined;
  lastTodoSnapshot?: TodoSnapshotInfo | undefined;
}
