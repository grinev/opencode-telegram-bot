import type { Event } from "@opencode-ai/sdk/v2";
import { config } from "../../config.js";
import type { AppContainer } from "../bootstrap/app-container.js";
import type { EventEnvelope } from "../../opencode/events.js";
import type { InboxReceipt } from "../../opencode/client.js";
import { getOpencodeServerTargetRevision } from "../../opencode/server-target.js";
import { safeBackgroundTask } from "../../utils/safe-background-task.js";
import { logger } from "../../utils/logger.js";
import { markAttachedSessionBusy } from "./attach-service.js";
import { reconcileBusyState } from "./busy-reconciliation-service.js";
import { ingestSessionInfoForCache } from "./session-cache-service.js";
import { getCurrentProject } from "../stores/settings-store.js";
import { projectPathKey } from "./project-path-exclusions.js";
import { updateSelectedSessionTitle } from "./session-service.js";
import { recordReplyInboxReceipt } from "./session-reply-read-service.js";
import type { SessionInfo } from "../types/session.js";

export type EventRouterDeps = Pick<
  AppContainer,
  | "assistantRunState"
  | "attachManager"
  | "backgroundSessionTracker"
  | "foregroundSessionState"
  | "goalService"
  | "scheduledTaskRuntime"
  | "summaryAggregator"
> & Partial<Pick<AppContainer, "manualCompaction" | "captureMinimalProgressEnd">>;

export interface EventRouterOptions {
  deps: EventRouterDeps;
  isForegroundSession: (sessionId: string) => boolean;
  isCurrent?: () => boolean;
  onLiveToolActivity?: (sessionId: string, callId: string) => void;
  onSelectedTitleChanged?: (previous: SessionInfo, title: string) => void;
}

/** The session an event belongs to, read from the event itself. */
function getEventSessionId(event: Event): string | null {
  const properties = event.properties as {
    sessionID?: string;
    info?: { sessionID?: string };
    part?: { sessionID?: string };
  };

  return properties.sessionID || properties.info?.sessionID || properties.part?.sessionID || null;
}

function shouldMarkAttachedBusyFromEvent(event: Event): boolean {
  switch (event.type) {
    case "session.status":
      return (event.properties as { status?: { type?: string } }).status?.type === "busy";
    case "message.updated": {
      const info = (event.properties as { info?: { role?: string; time?: { completed?: number } } })
        .info;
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

/**
 * Routes the global stream. Session identity comes from the event, not the selected worktree.
 */
export function createEventRouter({
  deps,
  isForegroundSession,
  isCurrent = () => true,
  onLiveToolActivity,
  onSelectedTitleChanged,
}: EventRouterOptions): (envelope: EventEnvelope) => void {
  const backgroundTails = new Map<string, Promise<void>>();

  return ({ event, directory, backgroundOnly }) => {
    // The SDK event union does not list the heartbeat the server sends.
    if ((event as { type: string }).type === "server.heartbeat") {
      const directories = new Set(
        deps.foregroundSessionState.getBusySessions().map((session) => session.directory),
      );
      const attached = deps.attachManager.getSnapshot();
      if (attached) directories.add(attached.directory);
      for (const target of directories) void reconcileBusyState(target, deps);
      deps.manualCompaction?.reconcile(true);
    }

    const sessionId = getEventSessionId(event);
    if ((event.type as string) === "prompt_inbox.receipt") {
      if (sessionId) {
        const { receipt } = event.properties as unknown as { receipt: InboxReceipt };
        recordReplyInboxReceipt(sessionId, receipt);
      }
      return;
    }
    if ((event.type as string) === "tool.live_activity") {
      const { callID } = event.properties as { callID?: string };
      if (sessionId && callID && isForegroundSession(sessionId)) {
        onLiveToolActivity?.(sessionId, callID);
      }
      return;
    }
    deps.manualCompaction?.onEvent(event, sessionId);
    if ((event.type as string) === "manual_compaction.changed") return;
    const attached = deps.attachManager.getSnapshot();
    if (attached && sessionId === attached.sessionId && shouldMarkAttachedBusyFromEvent(event)) {
      void markAttachedSessionBusy(attached.sessionId, deps);
    }

    if (event.type === "session.created" || event.type === "session.updated") {
      const info = event.properties.info;

      if (event.type === "session.updated" && info?.id && typeof info.title === "string") {
        const previous = updateSelectedSessionTitle(info.id, info.title);
        if (previous) onSelectedTitleChanged?.(previous, info.title);
      }

      const selectedDirectory = getCurrentProject()?.worktree;
      if (
        selectedDirectory &&
        info?.directory &&
        projectPathKey(info.directory) === projectPathKey(selectedDirectory)
      ) {
        safeBackgroundTask({
          taskName: `session.cache.${event.type}`,
          task: () => ingestSessionInfoForCache(info),
        });
      }
    }

    if ((event as { type: string }).type === "goal.changed") {
      const properties = event.properties as { sessionID?: string; goal?: unknown };
      if (properties.sessionID) {
        void deps.goalService.applyChanged(properties.sessionID, properties.goal ?? null);
      }
      return;
    }

    if (config.bot.trackBackgroundSessions) {
      const revision = getOpencodeServerTargetRevision();
      const foregroundSessionId = sessionId && isForegroundSession(sessionId) ? sessionId : null;
      const ignored = deps.manualCompaction?.isLegacyCompactionSummary(event) ?? false;
      const forward = (skip: boolean) => {
        if (!skip && isCurrent() && revision === getOpencodeServerTargetRevision()) {
          deps.backgroundSessionTracker.processEvent(event, foregroundSessionId, directory);
        }
      };
      const previous = sessionId ? backgroundTails.get(sessionId) : undefined;
      if (sessionId && (previous || typeof ignored !== "boolean")) {
        const tail = (previous ?? Promise.resolve())
          .then(() => ignored)
          .then(forward)
          .catch((error: unknown) => {
            logger.warn(`[Events] Could not route background event for ${sessionId}`, error);
          })
          .finally(() => {
            if (backgroundTails.get(sessionId) === tail) backgroundTails.delete(sessionId);
          });
        backgroundTails.set(sessionId, tail);
      } else if (typeof ignored === "boolean") {
        forward(ignored);
      }
    }

    if (!backgroundOnly) deps.summaryAggregator.processEvent(event);
  };
}
