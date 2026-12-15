import type { Event } from "@opencode-ai/sdk/v2";
import type { RecentSession, RecentStatus } from "../services/recent-sessions-service.js";

export interface SessionStatusCounts {
  running: number;
  idle: number;
  question: number;
  permission: number;
  unread: number;
}

function createEmptyCounts(): SessionStatusCounts {
  return { running: 0, idle: 0, question: 0, permission: 0, unread: 0 };
}

function countStatuses(statuses: Iterable<RecentStatus>): SessionStatusCounts {
  const counts = createEmptyCounts();
  for (const status of statuses) {
    counts[status] += 1;
  }
  return counts;
}

function getEventSessionId(event: Event): string | null {
  const properties = event.properties as {
    sessionID?: string;
    info?: { sessionID?: string };
    part?: { sessionID?: string };
  };

  return properties.sessionID || properties.info?.sessionID || properties.part?.sessionID || null;
}

/** The status a session moves to when the event arrives; null leaves the snapshot alone. */
function nextStatus(event: Event, current: RecentStatus | undefined): RecentStatus | null {
  switch (event.type) {
    case "session.status": {
      const type = (event.properties as { status?: { type?: string } }).status?.type;
      if (type === "busy" || type === "retry") return "running";
      if (type === "idle") return current === "unread" ? "unread" : "idle";
      return null;
    }
    case "session.idle":
      return current === "unread" ? "unread" : "idle";
    case "permission.asked":
      return "permission";
    case "permission.replied":
      return "running";
    case "question.asked":
      return "question";
    case "question.replied":
    case "question.rejected":
      return "running";
    default:
      return null;
  }
}

/**
 * Counts the statuses of the sessions the Recent menu knows about.
 *
 * The snapshot is replaced when the menu loads and updated incrementally from
 * the event stream, so the reply keyboard can show status counts without
 * polling every project.
 */
export class SessionCountsManager {
  private statuses: Map<string, RecentStatus> | null = null;
  private counts: SessionStatusCounts | null = null;

  recordRows(rows: RecentSession[]): SessionStatusCounts {
    this.statuses = new Map(rows.map(({ session, status }) => [session.id, status]));
    this.counts = countStatuses(this.statuses.values());
    return { ...this.counts };
  }

  getCounts(): SessionStatusCounts | null {
    return this.counts ? { ...this.counts } : null;
  }

  /** True when a visible count changed; callers use it to refresh the keyboard. */
  applyEvent(event: Event): boolean {
    if (!this.statuses) {
      return false;
    }

    const sessionId = getEventSessionId(event);
    if (!sessionId) {
      return false;
    }

    const current = this.statuses.get(sessionId);
    // Only sessions in the Recent snapshot are counted. Child/subagent events
    // must not inflate the root-session counts.
    if (!current) {
      return false;
    }

    const next = nextStatus(event, current);
    if (!next || next === current) {
      return false;
    }

    this.statuses.set(sessionId, next);
    this.counts = countStatuses(this.statuses.values());
    return true;
  }

  reset(): void {
    this.statuses = null;
    this.counts = null;
  }
}
