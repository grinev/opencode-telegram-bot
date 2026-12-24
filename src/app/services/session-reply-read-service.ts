import { randomUUID } from "node:crypto";
import {
  opencodeClient,
  type BeforeTrackedDispatch,
  type InboxReceipt,
} from "../../opencode/client.js";
import {
  getCurrentSession,
  getSessionReplyReadState,
  setSessionReplyReadState,
} from "../stores/settings-store.js";
import type { ReplyPickup, SessionReplyReadPosition } from "../types/settings.js";
import { logger } from "../../utils/logger.js";
import { findEligibleReply, type SessionPickMessage } from "./session-pick-reply.js";
import { isScheduledTaskSessionExcludedFromReplyBell } from "./scheduled-task-session-ignore-service.js";

/** How much of a session's tail one request reads, and how far below it the search goes. */
const REPLY_LOOKUP_PAGE_SIZE = 20;
const REPLY_LOOKUP_MAX_PAGES = 5;

type ReplySession = { id: string; directory: string };
type ReplyBoundary = number | null;

// On restart a saved dispatch may already have reached OpenCode. Only this process
// knows which of its saved reservations have not crossed the transport boundary.
const preparingDispatches = new Set<string>();

export function __resetReplyDispatchesForTests(): void {
  preparingDispatches.clear();
}

function isNewReply(position: SessionReplyReadPosition | undefined, at: number): boolean {
  return (
    at > (position?.readAt ?? 0) &&
    position?.subscriptions?.some(
      ({ after, dispatchId }) =>
        at > (after ?? 0) && (!dispatchId || !preparingDispatches.has(dispatchId)),
    ) === true
  );
}

function addSubscription(position: SessionReplyReadPosition, after: ReplyBoundary): boolean {
  if (
    position.subscriptions?.some((entry) => entry.dispatchId === undefined && entry.after === after)
  ) {
    return false;
  }
  (position.subscriptions ??= []).push({ after });
  return true;
}

function dropCoveredUnread(position: SessionReplyReadPosition): boolean {
  if (position.unreadAt === undefined || isNewReply(position, position.unreadAt)) return false;
  delete position.unreadAt;
  return true;
}

/** Clone and update the latest state synchronously: no snapshot survives an await here. */
function updatePosition(
  sessionId: string,
  update: (position: SessionReplyReadPosition) => boolean,
  confirmed = false,
): Promise<void> {
  const state = getSessionReplyReadState();
  if (!state) return Promise.resolve();
  const position = state.sessions[sessionId] ?? {};
  if (!update(position)) return Promise.resolve();
  if (Object.keys(position).length) state.sessions[sessionId] = position;
  else delete state.sessions[sessionId];
  return confirmed ? setSessionReplyReadState(state, true) : setSessionReplyReadState(state);
}

/** The id to continue below, and whether the server answered with a page it had already sent. */
function pageCursor(messages: SessionPickMessage[], before: string | undefined): string | null {
  let oldest: { id: string | undefined; created: number } | null = null;
  for (const message of messages) {
    const created = message.info.time?.created ?? 0;
    if (!oldest || created < oldest.created) {
      oldest = { id: message.info.id, created };
    }
  }
  if (!oldest?.id || oldest.id === before) {
    return null;
  }
  return oldest.id;
}

/**
 * When the session's latest completed text reply finished, or null when none could be read.
 * A reply still streaming does not count: it is not a reply yet, and must not hide the completed
 * one below it. The search walks back a few pages because a reply can sit under a long tail of
 * user messages and tool output. Pages prove nothing on their own — a V2 server filters the
 * entries it returns, so an empty or short page can still have history behind it — and anything
 * they cannot settle falls through to the whole history, which such a server can still hand over.
 */
async function loadLatestCompletedReplyAt(
  { id: sessionId, directory }: ReplySession,
  beforePickup?: number,
): Promise<ReplyBoundary> {
  const pick = (messages: SessionPickMessage[]) =>
    findEligibleReply(
      beforePickup === undefined
        ? messages
        : messages.filter(({ info }) => (info.time?.completed ?? Infinity) <= beforePickup),
      true,
    )?.completed;
  let before: string | undefined;

  for (let page = 0; page < REPLY_LOOKUP_MAX_PAGES; page++) {
    const { data, error } = await opencodeClient.session.messages({
      sessionID: sessionId,
      directory,
      limit: REPLY_LOOKUP_PAGE_SIZE,
      ...(before ? { before } : {}),
    });
    if (error || !data) {
      throw error || new Error("No messages received from OpenCode");
    }

    const messages = data as SessionPickMessage[];
    const completed = pick(messages);
    const cursor = pageCursor(messages, before);
    // A prior message might have finished after the oldest one on this page started.
    // For ordinary lookups keep the existing paging rule; for a pickup cut check
    // the whole history if the page doesn't reach the cut or lacks a prior reply.
    if (
      completed !== undefined &&
      (beforePickup === undefined ||
        messages.some(
          ({ info }) => info.time?.created !== undefined && info.time.created < beforePickup,
        ))
    ) {
      return completed;
    }
    if (cursor === null) {
      break;
    }
    before = cursor;
  }

  const { data, error } = await opencodeClient.session.messages({
    sessionID: sessionId,
    directory,
  });
  if (error || !data) {
    throw error || new Error("No messages received from OpenCode");
  }
  return pick(data as SessionPickMessage[]) ?? null;
}

export async function captureReplyBoundary(
  session: ReplySession,
): Promise<ReplyBoundary | undefined> {
  if (!getSessionReplyReadState() || isScheduledTaskSessionExcludedFromReplyBell(session.id)) {
    return undefined;
  }
  try {
    return await loadLatestCompletedReplyAt(session);
  } catch (error) {
    logger.warn(`[ReplyRead] Could not establish reply boundary for ${session.id}:`, error);
    return undefined;
  }
}

export async function trackObservedReply(
  sessionId: string,
  boundary: ReplyBoundary | undefined,
): Promise<void> {
  if (boundary === undefined || isScheduledTaskSessionExcludedFromReplyBell(sessionId)) return;
  await updatePosition(sessionId, (position) => {
    if (position.readAt !== undefined && position.readAt > (boundary ?? 0)) return false;
    return addSubscription(position, boundary);
  });
}

export async function reserveReplyDispatch(
  sessionId: string,
  boundary: ReplyBoundary | undefined,
): Promise<{ begin: () => void; settle: (rejected: boolean) => void } | undefined> {
  if (boundary === undefined || isScheduledTaskSessionExcludedFromReplyBell(sessionId)) return;
  const dispatchId = randomUUID();
  preparingDispatches.add(dispatchId);
  const begin = () => {
    preparingDispatches.delete(dispatchId);
  };
  const settle = (rejected: boolean) => {
    begin();
    void updatePosition(sessionId, (position) => {
      const entries = position.subscriptions;
      const index = entries?.findIndex((entry) => entry.dispatchId === dispatchId) ?? -1;
      if (!entries || index === -1) return false;
      const [entry] = entries.splice(index, 1);
      if (!rejected && entry) addSubscription(position, entry.after);
      if (entries.length === 0) delete position.subscriptions;
      dropCoveredUnread(position);
      return true;
    });
  };
  try {
    await updatePosition(
      sessionId,
      (position) => {
        const after =
          (position.readAt ?? 0) > (boundary ?? 0) ? (position.readAt ?? boundary) : boundary;
        (position.subscriptions ??= []).push({ after, dispatchId });
        return true;
      },
      true,
    );
  } catch (error) {
    settle(true);
    throw error;
  }
  return { begin, settle };
}

export function getReplyInbox(sessionId: string): Record<string, ReplyPickup | null> {
  if (isScheduledTaskSessionExcludedFromReplyBell(sessionId)) return {};
  return getSessionReplyReadState()?.sessions[sessionId]?.inbox ?? {};
}

export async function reserveReplyInbox(sessionId: string, inputId: string): Promise<void> {
  if (isScheduledTaskSessionExcludedFromReplyBell(sessionId)) return;
  try {
    await updatePosition(
      sessionId,
      (position) => {
        position.inbox = { ...position.inbox, [inputId]: null };
        return true;
      },
      true,
    );
  } catch (error) {
    rejectReplyInbox(sessionId, inputId);
    throw error;
  }
}

function forgetInboxInput(position: SessionReplyReadPosition, inputId: string): void {
  delete position.inbox?.[inputId];
  if (position.inbox && Object.keys(position.inbox).length === 0) delete position.inbox;
}

/** Rejection or withdrawal cannot discard positive evidence of an earlier pickup. */
export function rejectReplyInbox(sessionId: string, inputId: string): void {
  void updatePosition(sessionId, (position) => {
    if (position.inbox?.[inputId] !== null) return false;
    forgetInboxInput(position, inputId);
    return true;
  });
}

export function recordReplyInboxReceipt(sessionId: string, receipt: InboxReceipt): void {
  if (receipt.kind === "cancelled") {
    rejectReplyInbox(sessionId, receipt.inputId);
    return;
  }
  void updatePosition(sessionId, (position) => {
    if (position.inbox?.[receipt.inputId] !== null) return false;
    if ((position.readAt ?? 0) > receipt.at) forgetInboxInput(position, receipt.inputId);
    else position.inbox[receipt.inputId] = { at: receipt.at, sequence: receipt.sequence };
    return true;
  });
}

function isDefinitiveDispatchRejection(error: unknown, status?: number): boolean {
  if ([400, 401, 403, 404, 422].includes(status ?? 0)) return true;
  if (typeof error !== "object" || error === null) return false;
  const failure = error as { name?: string; cause?: { status?: number }; reason?: string };
  return (
    [
      "InvalidRequestError",
      "BadRequestError",
      "UnauthorizedError",
      "ForbiddenError",
      "NotFoundError",
      "SessionNotFoundError",
      "GoalUnsupportedError",
    ].includes(failure.name ?? "") ||
    (failure.reason === "UnexpectedStatus" &&
      [400, 401, 403, 404, 422].includes(failure.cause?.status ?? 0))
  );
}

export class TrackedDispatchWithdrawn extends Error {}

/** Reserve the Telegram action at the transport boundary, not during preparation. */
export async function dispatchTrackedReply<
  T extends { error?: unknown; response?: { status: number } },
>(session: ReplySession, send: (beforeDispatch: BeforeTrackedDispatch) => Promise<T>): Promise<T> {
  let settle: ((rejected: boolean) => void) | undefined;
  try {
    const result = await send(async (inputId) => {
      if (inputId !== undefined) {
        await reserveReplyInbox(session.id, inputId);
        settle = (rejected) => {
          if (rejected) rejectReplyInbox(session.id, inputId);
        };
      } else {
        const boundary = await captureReplyBoundary(session);
        const reservation = await reserveReplyDispatch(session.id, boundary);
        settle = reservation?.settle;
        return reservation?.begin;
      }
    });
    settle?.(isDefinitiveDispatchRejection(result.error, result.response?.status));
    return result;
  } catch (error) {
    settle?.(error instanceof TrackedDispatchWithdrawn || isDefinitiveDispatchRejection(error));
    throw error;
  }
}

async function resolveReplyPickups(session: ReplySession): Promise<void> {
  const pickups = Object.entries(getReplyInbox(session.id))
    .filter((entry): entry is [string, ReplyPickup] => entry[1] !== null)
    .sort(([, a], [, b]) => a.sequence - b.sequence);
  for (const [inputId, pickup] of pickups) {
    let boundary: ReplyBoundary;
    try {
      boundary = await loadLatestCompletedReplyAt(session, pickup.at);
    } catch (error) {
      logger.warn(`[ReplyRead] Could not check pickup history for ${session.id}:`, error);
      return;
    }
    await updatePosition(session.id, (position) => {
      if (position.inbox?.[inputId]?.sequence !== pickup.sequence) return false;
      forgetInboxInput(position, inputId);
      if ((position.readAt ?? 0) <= (boundary ?? 0)) addSubscription(position, boundary);
      return true;
    });
  }
}

/**
 * Records that the chat has shown a session's replies up to `shownAt` — the completion time of the
 * reply that reached it. The position never moves backwards: a newer reply shown earlier stays the
 * newer one.
 */
export function markSessionReplyRead(sessionId: string, shownAt: number, idleReplay = false): void {
  void updatePosition(sessionId, (position) => {
    let changed = position.readAt === undefined || position.readAt < shownAt;
    if (changed) position.readAt = shownAt;
    for (const [id, pickup] of Object.entries(position.inbox ?? {})) {
      if (pickup && shownAt > pickup.at) {
        forgetInboxInput(position, id);
        changed = true;
      }
    }
    if (position.subscriptions) {
      const remaining = position.subscriptions.filter((subscription) => {
        const { after, dispatchId } = subscription;
        const coversOlderWork = shownAt > (after ?? 0);
        if (dispatchId && preparingDispatches.has(dispatchId)) {
          if (coversOlderWork) {
            subscription.after = shownAt;
            changed = true;
          }
          return true;
        }
        const endsIdleTracking =
          idleReplay &&
          dispatchId === undefined &&
          position.inbox === undefined &&
          shownAt === after;
        return !coversOlderWork && !endsIdleTracking;
      });
      if (remaining.length !== position.subscriptions.length) {
        if (remaining.length) position.subscriptions = remaining;
        else delete position.subscriptions;
        changed = true;
      }
    }
    return dropCoveredUnread(position) || changed;
  });
}

/** Unlike the unread baseline, a recorded read position is proof of delivery to chat. */
export function wasSessionReplyShown(sessionId: string, completedAt: number): boolean {
  const readAt = getSessionReplyReadState()?.sessions[sessionId]?.readAt;
  return readAt !== undefined && readAt >= completedAt;
}

/**
 * Which of the listed sessions carry a reply the chat has not shown, checked against OpenCode so
 * replies that arrived while the bot was offline count too. The current session is left out: its
 * replies reach the chat live.
 *
 * A check only ever raises a mark or leaves it: the mark comes off when the chat shows the reply
 * (the read position moves past it), never because a lookup could not see it — a lookup reads a
 * bounded tail, may miss a reply buried under later messages, and may fail outright.
 */
export async function loadUnreadReplySessionIds(sessions: ReplySession[]): Promise<Set<string>> {
  const currentSessionId = getCurrentSession()?.id;
  const checked = await Promise.all(
    sessions.map(async (session) => {
      const { id } = session;
      if (id === currentSessionId || isScheduledTaskSessionExcludedFromReplyBell(id)) return null;
      await resolveReplyPickups(session);
      const position = getSessionReplyReadState()?.sessions[id];
      if (!position?.subscriptions?.length) return null;

      let completedAt: number | null = null;
      try {
        completedAt = await loadLatestCompletedReplyAt(session);
      } catch (error) {
        logger.warn(
          `[Recent] Failed to check replies of session ${id}; keeping its known state:`,
          error,
        );
      }
      if (completedAt !== null) {
        const observedAt = completedAt;
        void updatePosition(id, (latest) => {
          if (!isNewReply(latest, observedAt) || observedAt <= (latest.unreadAt ?? 0)) return false;
          latest.unreadAt = observedAt;
          return true;
        });
      }
      return { id, completedAt };
    }),
  );

  const state = getSessionReplyReadState();
  const unread = new Set<string>();
  const current = getCurrentSession()?.id;
  for (const result of checked) {
    if (!result || result.id === current || isScheduledTaskSessionExcludedFromReplyBell(result.id))
      continue;
    const { id, completedAt } = result;
    const position = state?.sessions[id];
    const at = completedAt ?? position?.unreadAt;
    if (at !== undefined && isNewReply(position, at)) unread.add(id);
  }
  return unread;
}
