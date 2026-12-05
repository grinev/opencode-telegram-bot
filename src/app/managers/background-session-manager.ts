import type { Event, Message, Session } from "@opencode-ai/sdk/v2";
import { isScheduledTaskSessionIgnored } from "../services/scheduled-task-session-ignore-service.js";
import { getCurrentSession } from "../stores/settings-store.js";
import { logger } from "../../utils/logger.js";
import { getOpencodeServerTargetRevision } from "../../opencode/server-target.js";

export type BackgroundSessionNotificationKind =
  "assistant_response" | "question_asked" | "permission_asked" | "context_compacted";

export interface BackgroundSessionNotification {
  kind: BackgroundSessionNotificationKind;
  sessionId: string;
  sessionTitle?: string | undefined;
  sessionDirectory?: string | undefined;
  /** Route a lookup or preserve the legacy label; not evidence of the session's own folder. */
  directoryHint?: string | undefined;
  requestId?: string | undefined;
  messageId?: string | undefined;
  completedAt?: number;
  wasForeground?: boolean;
}

type NotificationCallback = (
  notification: BackgroundSessionNotification,
  isCurrent: () => boolean,
) => void | Promise<void>;

interface PendingAssistantResponse {
  messageId: string;
  directoryHint: string | undefined;
  completedAt: number;
  wasForeground: boolean;
}

const SEEN_NOTICE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_SEEN_NOTICE_IDS = 10_000;

class BackgroundSessionTracker {
  private generation = 0;
  private onNotification: NotificationCallback | null = null;
  private readonly sessionTitles = new Map<string, string>();
  private readonly sessionDirectories = new Map<string, string>();
  private readonly childSessionIds = new Set<string>();
  private readonly pendingAssistantResponsesBySessionId = new Map<string, PendingAssistantResponse>();
  private readonly seenNoticeIds = new Map<string, number>();

  setOnNotification(callback: NotificationCallback): void {
    this.onNotification = callback;
  }

  clear(): void {
    this.generation++;
    this.sessionTitles.clear();
    this.sessionDirectories.clear();
    this.childSessionIds.clear();
    this.pendingAssistantResponsesBySessionId.clear();
    this.seenNoticeIds.clear();
  }

  processEvent(event: Event, currentSessionId: string | null, directoryHint?: string): void {
    switch (event.type) {
      case "session.created":
      case "session.updated":
        this.handleSessionInfo(event.properties);
        break;
      case "message.updated":
        this.handleMessageUpdated(event.properties, currentSessionId, directoryHint);
        break;
      case "session.idle":
        this.handleSessionIdle(event.properties, currentSessionId, directoryHint);
        break;
      case "question.asked":
        this.handleRequestEvent("question_asked", event.properties, currentSessionId, directoryHint);
        break;
      case "permission.asked":
        this.handleRequestEvent("permission_asked", event.properties, currentSessionId, directoryHint);
        break;
      default:
        break;
    }
  }

  private handleSessionInfo(properties: { info: Session }): void {
    const info = properties.info;
    if (!info?.id) {
      return;
    }

    const title = info.title?.trim();
    if (title) {
      this.sessionTitles.set(info.id, title);
    }

    const directory = info.directory;
    if (directory?.trim()) {
      this.sessionDirectories.set(info.id, directory);
    }

    if (info.parentID) {
      this.childSessionIds.add(info.id);
    }
  }

  private handleMessageUpdated(
    properties: { info: Message },
    currentSessionId: string | null,
    directoryHint: string | undefined,
  ): void {
    const info = properties.info;
    const sessionId = info?.sessionID;
    const messageId = info?.id;
    if (!sessionId || !messageId || info?.role !== "assistant" || !info.time?.completed) {
      return;
    }

    if (this.shouldIgnoreSession(sessionId)) {
      return;
    }

    // A reply waiting for idle can outlive the deduplication window.
    const pending = this.pendingAssistantResponsesBySessionId.get(sessionId);
    if (
      pending?.messageId === messageId ||
      (pending && info.time.completed < pending.completedAt) ||
      this.wasRecentlySeen("assistant_response", messageId)
    ) {
      return;
    }

    this.pendingAssistantResponsesBySessionId.set(sessionId, {
      messageId,
      directoryHint,
      completedAt: info.time.completed,
      wasForeground: sessionId === currentSessionId,
    });
  }

  private handleSessionIdle(
    properties: { sessionID: string },
    currentSessionId: string | null,
    directoryHint: string | undefined,
  ): void {
    const sessionId = properties.sessionID;
    const pendingResponse = this.pendingAssistantResponsesBySessionId.get(sessionId);
    if (!pendingResponse) {
      return;
    }

    this.pendingAssistantResponsesBySessionId.delete(sessionId);
    if (sessionId === currentSessionId || this.shouldIgnoreSession(sessionId)) return;

    logger.info(
      `[BackgroundSessionTracker] Assistant replied in a background session: session=${sessionId}, followed=${getCurrentSession()?.id ?? "none"}`,
    );
    this.emitNotification({
      kind: "assistant_response",
      sessionId,
      sessionTitle: this.sessionTitles.get(sessionId),
      sessionDirectory: this.sessionDirectories.get(sessionId),
      directoryHint: directoryHint ?? pendingResponse.directoryHint,
      messageId: pendingResponse.messageId,
      completedAt: pendingResponse.completedAt,
      wasForeground: pendingResponse.wasForeground,
    });
  }

  private handleRequestEvent(
    kind: Extract<BackgroundSessionNotificationKind, "question_asked" | "permission_asked">,
    properties: { id: string; sessionID: string },
    currentSessionId: string | null,
    directoryHint: string | undefined,
  ): void {
    const { id, sessionID: sessionId } = properties;
    if (!id || !sessionId) {
      return;
    }

    if (sessionId === currentSessionId || this.shouldIgnoreSession(sessionId)) {
      return;
    }

    if (this.wasRecentlySeen(kind, id)) {
      return;
    }

    this.emitNotification({
      kind,
      sessionId,
      sessionTitle: this.sessionTitles.get(sessionId),
      sessionDirectory: this.sessionDirectories.get(sessionId),
      directoryHint,
      requestId: id,
    });
  }

  private wasRecentlySeen(kind: BackgroundSessionNotificationKind, id: string): boolean {
    const now = performance.now();
    const cutoff = now - SEEN_NOTICE_TTL_MS;
    for (const [key, seenAt] of this.seenNoticeIds) {
      if (seenAt > cutoff) break;
      this.seenNoticeIds.delete(key);
    }

    const key = `${kind}:${id}`;
    if (this.seenNoticeIds.has(key)) return true;

    this.seenNoticeIds.set(key, now);
    if (this.seenNoticeIds.size > MAX_SEEN_NOTICE_IDS) {
      const oldest = this.seenNoticeIds.keys().next().value;
      if (oldest !== undefined) this.seenNoticeIds.delete(oldest);
    }
    return false;
  }

  private shouldIgnoreSession(sessionId: string): boolean {
    return (
      this.childSessionIds.has(sessionId) ||
      isScheduledTaskSessionIgnored(sessionId)
    );
  }

  private emitNotification(notification: BackgroundSessionNotification): void {
    if (!this.onNotification) {
      return;
    }

    const callback = this.onNotification;
    const generation = this.generation;
    const revision = getOpencodeServerTargetRevision();
    const isCurrent = () =>
      generation === this.generation && revision === getOpencodeServerTargetRevision();
    setImmediate(() => {
      if (!isCurrent()) return;
      Promise.resolve(callback(notification, isCurrent)).catch((error) => {
        logger.error("[BackgroundSessionTracker] Failed to deliver notification:", error);
      });
    });
  }
}

export { BackgroundSessionTracker };
