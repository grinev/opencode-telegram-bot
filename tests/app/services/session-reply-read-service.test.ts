import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  __resetReplyDispatchesForTests,
  dispatchTrackedReply,
  loadUnreadReplySessionIds,
  markSessionReplyRead,
  recordReplyInboxReceipt,
  reserveReplyInbox,
  trackObservedReply,
} from "../../../src/app/services/session-reply-read-service.js";
import type {
  ScheduledTaskSessionIgnoreInfo,
  SessionReplyReadState,
} from "../../../src/app/types/settings.js";
import { deferred } from "../../helpers/deferred.js";

const mocked = vi.hoisted(() => ({
  messages: vi.fn(),
  state: undefined as SessionReplyReadState | undefined,
  setState: vi.fn(),
  currentSession: undefined as { id: string; directory: string } | undefined,
  scheduled: [] as ScheduledTaskSessionIgnoreInfo[],
  warn: vi.fn(),
}));

vi.mock("../../../src/opencode/client.js", () => ({
  opencodeClient: { session: { messages: mocked.messages } },
}));
// The store clones on read, so the service never mutates what the file holds.
vi.mock("../../../src/app/stores/settings-store.js", () => ({
  getSessionReplyReadState: () =>
    mocked.state === undefined ? undefined : structuredClone(mocked.state),
  setSessionReplyReadState: mocked.setState,
  getCurrentSession: () => mocked.currentSession,
  getScheduledTaskSessionIgnores: () => mocked.scheduled,
}));
vi.mock("../../../src/utils/logger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: mocked.warn, error: vi.fn() },
}));

const reply = (completed: number | undefined, created = completed ?? 1) => ({
  info: { id: `m${created}`, role: "assistant", time: { created, completed } },
  parts: [{ type: "text", text: "the answer" }],
});

const answering = (messages: unknown[]) =>
  mocked.messages.mockResolvedValue({ data: messages, error: null });
const session = { id: "s", directory: "/repo" };

function resetReplyState(sessions: SessionReplyReadState["sessions"]): void {
  __resetReplyDispatchesForTests();
  mocked.setState.mockReset().mockImplementation(async (state: SessionReplyReadState) => {
    mocked.state = structuredClone(state);
  });
  mocked.state = { baselineAt: 100, sessions };
  mocked.scheduled = [];
  mocked.currentSession = undefined;
}

describe("unread reply marks", () => {
  beforeEach(() => {
    mocked.messages.mockReset();
    mocked.warn.mockReset();
    resetReplyState({ s: { subscriptions: [{ after: 100 }] } });
  });

  it("marks a tracked session whose latest reply finished after its boundary", async () => {
    answering([reply(200)]);

    const unread = await loadUnreadReplySessionIds([{ id: "s", directory: "/repo" }]);

    expect([...unread]).toEqual(["s"]);
    expect(mocked.setState).toHaveBeenCalledWith({
      baselineAt: 100,
      sessions: { s: { subscriptions: [{ after: 100 }], unreadAt: 200 } },
    });
  });

  it("does not mark a reply finished before tracking began", async () => {
    answering([reply(50)]);

    const unread = await loadUnreadReplySessionIds([{ id: "s", directory: "/repo" }]);

    expect([...unread]).toEqual([]);
    expect(mocked.setState).not.toHaveBeenCalled();
  });

  it("compares the reply with the last shown one rather than with the baseline", async () => {
    resetReplyState({ s: { subscriptions: [{ after: 100 }], readAt: 300 } });
    answering([reply(200)]);

    expect([...(await loadUnreadReplySessionIds([{ id: "s", directory: "/repo" }]))]).toEqual([]);

    answering([reply(400)]);

    expect([...(await loadUnreadReplySessionIds([{ id: "s", directory: "/repo" }]))]).toEqual([
      "s",
    ]);
  });

  it("records nothing when the latest reply was already shown", async () => {
    resetReplyState({ s: { subscriptions: [{ after: 100 }], readAt: 400 } });
    answering([reply(400)]);

    const unread = await loadUnreadReplySessionIds([{ id: "s", directory: "/repo" }]);

    expect([...unread]).toEqual([]);
    expect(mocked.setState).not.toHaveBeenCalled();
  });

  it("keeps the mark when a reply still streaming hides the completed one", async () => {
    resetReplyState({ s: { subscriptions: [{ after: 100 }], unreadAt: 200 } });
    answering([reply(undefined, 300), reply(200, 200)]);

    const unread = await loadUnreadReplySessionIds([{ id: "s", directory: "/repo" }]);

    expect([...unread]).toEqual(["s"]);
    expect(mocked.setState).not.toHaveBeenCalled();
  });

  it("finds a completed reply that a streaming one above it must not hide", async () => {
    answering([reply(undefined, 300), reply(200, 200)]);

    const unread = await loadUnreadReplySessionIds([{ id: "s", directory: "/repo" }]);

    expect([...unread]).toEqual(["s"]);
  });

  it("reads further back for a reply buried under a full page", async () => {
    const chatter = Array.from({ length: 20 }, (_, index) => ({
      info: { id: `u${index + 2}`, role: "user", time: { created: 400 + index } },
      parts: [{ type: "text", text: "more" }],
    }));
    mocked.messages
      .mockResolvedValueOnce({ data: chatter, error: null })
      .mockResolvedValueOnce({ data: [reply(200, 200)], error: null });

    const unread = await loadUnreadReplySessionIds([{ id: "s", directory: "/repo" }]);

    expect([...unread]).toEqual(["s"]);
    expect(mocked.messages).toHaveBeenNthCalledWith(2, {
      sessionID: "s",
      directory: "/repo",
      limit: 20,
      before: "u2",
    });
  });

  it("asks for the whole history when the server ignores the cursor", async () => {
    const chatter = Array.from({ length: 20 }, (_, index) => ({
      info: { id: `u${index}`, role: "user", time: { created: 400 + index } },
      parts: [{ type: "text", text: "more" }],
    }));
    mocked.messages
      .mockResolvedValueOnce({ data: chatter, error: null })
      .mockResolvedValueOnce({ data: chatter, error: null })
      .mockResolvedValueOnce({ data: [reply(200, 200), ...chatter], error: null });

    const unread = await loadUnreadReplySessionIds([{ id: "s", directory: "/repo" }]);

    expect([...unread]).toEqual(["s"]);
    expect(mocked.messages).toHaveBeenLastCalledWith({ sessionID: "s", directory: "/repo" });
  });

  it("does not take a short page for the end of the history", async () => {
    const short = Array.from({ length: 3 }, (_, index) => ({
      info: { id: `u${index}`, role: "user", time: { created: 400 + index } },
      parts: [{ type: "text", text: "more" }],
    }));
    mocked.messages
      .mockResolvedValueOnce({ data: short, error: null })
      .mockResolvedValueOnce({ data: short, error: null })
      .mockResolvedValueOnce({ data: [reply(200, 200), ...short], error: null });

    const unread = await loadUnreadReplySessionIds([{ id: "s", directory: "/repo" }]);

    expect([...unread]).toEqual(["s"]);
    expect(mocked.messages).toHaveBeenLastCalledWith({ sessionID: "s", directory: "/repo" });
  });

  it("reads the whole history when the first page comes back empty", async () => {
    mocked.messages
      .mockResolvedValueOnce({ data: [], error: null })
      .mockResolvedValueOnce({ data: [reply(200, 200)], error: null });

    const unread = await loadUnreadReplySessionIds([{ id: "s", directory: "/repo" }]);

    expect([...unread]).toEqual(["s"]);
    expect(mocked.messages).toHaveBeenLastCalledWith({ sessionID: "s", directory: "/repo" });
  });

  it("reports no reply when the whole history is empty too", async () => {
    mocked.messages.mockResolvedValue({ data: [], error: null });

    const unread = await loadUnreadReplySessionIds([{ id: "s", directory: "/repo" }]);

    expect([...unread]).toEqual([]);
    expect(mocked.messages).toHaveBeenLastCalledWith({ sessionID: "s", directory: "/repo" });
  });

  it("does not invent a mark when the whole history holds no reply", async () => {
    const chatter = Array.from({ length: 20 }, (_, index) => ({
      info: { id: `u${index}`, role: "user", time: { created: 400 + index } },
      parts: [{ type: "text", text: "more" }],
    }));
    answering(chatter);

    const unread = await loadUnreadReplySessionIds([{ id: "s", directory: "/repo" }]);

    expect([...unread]).toEqual([]);
    expect(mocked.messages).toHaveBeenLastCalledWith({ sessionID: "s", directory: "/repo" });
  });

  it("keeps the mark when the read tail holds no reply at all", async () => {
    resetReplyState({ s: { subscriptions: [{ after: 100 }], unreadAt: 200 } });
    answering([
      {
        info: { role: "user", time: { created: 300 } },
        parts: [{ type: "text", text: "and now?" }],
      },
    ]);

    const unread = await loadUnreadReplySessionIds([{ id: "s", directory: "/repo" }]);

    expect([...unread]).toEqual(["s"]);
    expect(mocked.setState).not.toHaveBeenCalled();
  });

  it("keeps the known mark when the check fails", async () => {
    resetReplyState({ s: { subscriptions: [{ after: 100 }], readAt: 200, unreadAt: 300 } });
    mocked.messages.mockResolvedValue({
      data: undefined,
      error: new Error("UnexpectedStatus: 500"),
    });

    const unread = await loadUnreadReplySessionIds([{ id: "s", directory: "/repo" }]);

    expect([...unread]).toEqual(["s"]);
    expect(mocked.setState).not.toHaveBeenCalled();
  });

  it("does not invent a mark from a failed check", async () => {
    mocked.messages.mockRejectedValue(new Error("offline"));

    const unread = await loadUnreadReplySessionIds([{ id: "s", directory: "/repo" }]);

    expect([...unread]).toEqual([]);
    expect(mocked.setState).not.toHaveBeenCalled();
  });

  it("leaves the current session out", async () => {
    mocked.currentSession = { id: "s", directory: "/repo" };
    answering([reply(200)]);

    const unread = await loadUnreadReplySessionIds([{ id: "s", directory: "/repo" }]);

    expect([...unread]).toEqual([]);
    expect(mocked.messages).not.toHaveBeenCalled();
  });

  it("does not mark a reply that is still streaming", async () => {
    answering([reply(undefined)]);

    expect([...(await loadUnreadReplySessionIds([{ id: "s", directory: "/repo" }]))]).toEqual([]);
  });

  it("ignores tools, user input and replies without text", async () => {
    answering([
      { info: { role: "user", time: { created: 200 } }, parts: [{ type: "text", text: "hi" }] },
      {
        info: { role: "assistant", time: { created: 250, completed: 260 } },
        parts: [{ type: "tool" }],
      },
    ]);

    expect([...(await loadUnreadReplySessionIds([{ id: "s", directory: "/repo" }]))]).toEqual([]);
  });

  it("does nothing at all without a read state", async () => {
    mocked.state = undefined;
    answering([reply(200)]);

    expect([...(await loadUnreadReplySessionIds([{ id: "s", directory: "/repo" }]))]).toEqual([]);
    markSessionReplyRead("s", 200);
    expect(mocked.setState).not.toHaveBeenCalled();
  });

  it("does not query desktop-only sessions even with legacy unread marks", async () => {
    resetReplyState({ s: { unreadAt: 200 } });
    answering([reply(300)]);
    expect(await loadUnreadReplySessionIds([session])).toEqual(new Set());
    expect(mocked.messages).not.toHaveBeenCalled();
  });

  it("does not query or track a retained scheduled session", async () => {
    mocked.scheduled = [{ sessionId: "s", createdAt: "2020-01-01", retainedForReplyBell: true }];
    await trackObservedReply("s", 90);
    await reserveReplyInbox("s", "inbox");
    expect(await loadUnreadReplySessionIds([session])).toEqual(new Set());
    expect(mocked.messages).not.toHaveBeenCalled();
    expect(mocked.setState).not.toHaveBeenCalled();
  });

  it("cannot resurrect a subscription read while a history check was in flight", async () => {
    const history = deferred<{ data: unknown[] }>();
    mocked.messages.mockReturnValue(history.promise);
    const reading = loadUnreadReplySessionIds([session]);
    await vi.waitFor(() => expect(mocked.messages).toHaveBeenCalled());

    markSessionReplyRead("s", 200);
    history.resolve({ data: [reply(200)] });

    expect(await reading).toEqual(new Set());
    expect(mocked.state?.sessions.s).toEqual({ readAt: 200 });
  });
});

describe("marking a session read", () => {
  beforeEach(() => {
    resetReplyState({});
  });

  it("records the shown reply's completion time", () => {
    markSessionReplyRead("s", 500);

    expect(mocked.setState).toHaveBeenCalledWith({
      baselineAt: 100,
      sessions: { s: { readAt: 500 } },
    });
  });

  it("keeps a mark left by a reply that finished after the shown one", () => {
    resetReplyState({
      s: { subscriptions: [{ after: 350 }, { after: 500 }], readAt: 400, unreadAt: 600 },
    });

    markSessionReplyRead("s", 500);

    expect(mocked.setState).toHaveBeenCalledWith({
      baselineAt: 100,
      sessions: { s: { subscriptions: [{ after: 500 }], readAt: 500, unreadAt: 600 } },
    });
  });

  it("drops a mark the shown reply covers", () => {
    resetReplyState({ s: { subscriptions: [{ after: null }], unreadAt: 400 } });

    markSessionReplyRead("s", 500);

    expect(mocked.setState).toHaveBeenCalledWith({
      baselineAt: 100,
      sessions: { s: { readAt: 500 } },
    });
  });

  it("never moves the position backwards", () => {
    resetReplyState({ s: { readAt: 500 } });

    markSessionReplyRead("s", 400);

    expect(mocked.setState).not.toHaveBeenCalled();
  });

  it("keeps an observation through an older busy replay, then clears on delivery", async () => {
    await trackObservedReply("s", 200);
    markSessionReplyRead("s", 200);
    answering([reply(300), reply(200)]);
    expect(await loadUnreadReplySessionIds([session])).toEqual(new Set(["s"]));

    markSessionReplyRead("s", 300);
    answering([reply(400)]);
    expect(await loadUnreadReplySessionIds([session])).toEqual(new Set());
    expect(mocked.state?.sessions.s).toEqual({ readAt: 300 });
  });

  it("can close an old subscription with an idle replay when nothing is waiting", async () => {
    await trackObservedReply("s", 200);
    markSessionReplyRead("s", 200, true);
    expect(mocked.state?.sessions.s).toEqual({ readAt: 200 });
  });

  it("replaying an unread reply does not clear a newly observed busy turn", async () => {
    resetReplyState({ s: { subscriptions: [{ after: null }], unreadAt: 200 } });
    await trackObservedReply("s", 200);
    markSessionReplyRead("s", 200);

    expect(mocked.state?.sessions.s).toEqual({ subscriptions: [{ after: 200 }], readAt: 200 });
    answering([reply(300), reply(200)]);
    expect(await loadUnreadReplySessionIds([session])).toEqual(new Set(["s"]));
  });
});

describe("tracking Telegram submissions", () => {
  beforeEach(() => {
    mocked.messages.mockReset();
    resetReplyState({});
  });

  it("awaits the durable reservation before dispatch and does not recreate it on late acknowledgement", async () => {
    const written = deferred<void>();
    const ack = deferred<{ error?: unknown }>();
    mocked.setState.mockImplementationOnce((state: SessionReplyReadState) => {
      mocked.state = structuredClone(state);
      return written.promise;
    });
    const sending = vi.fn(() => ack.promise);
    const request = dispatchTrackedReply(session, async (before) => {
      await before("inbox");
      return sending();
    });
    await vi.waitFor(() => expect(mocked.state?.sessions.s?.inbox).toEqual({ inbox: null }));
    expect(sending).not.toHaveBeenCalled();
    written.resolve();
    await vi.waitFor(() => expect(sending).toHaveBeenCalledOnce());

    recordReplyInboxReceipt("s", { kind: "delivered", inputId: "inbox", at: 300, sequence: 10 });
    answering([reply(400), reply(200)]);
    expect(await loadUnreadReplySessionIds([session])).toEqual(new Set(["s"]));
    markSessionReplyRead("s", 400);
    ack.resolve({});
    await request;
    expect(mocked.state?.sessions.s).toEqual({ readAt: 400 });
  });

  it("uses the pickup boundary after a restart, excluding a reply completed in the queue wait", async () => {
    await reserveReplyInbox("s", "inbox");
    mocked.state = JSON.parse(JSON.stringify(mocked.state)) as SessionReplyReadState;
    answering([reply(200)]);
    expect(await loadUnreadReplySessionIds([session])).toEqual(new Set());

    recordReplyInboxReceipt("s", { kind: "delivered", inputId: "inbox", at: 300, sequence: 10 });
    expect(await loadUnreadReplySessionIds([session])).toEqual(new Set());
    expect(mocked.state?.sessions.s?.subscriptions).toEqual([{ after: 200 }]);
    answering([reply(400), reply(200)]);
    expect(await loadUnreadReplySessionIds([session])).toEqual(new Set(["s"]));
  });

  it("re-arms on a later queued pickup, but not if its reply was already shown", async () => {
    await trackObservedReply("s", null);
    await reserveReplyInbox("s", "inbox");
    markSessionReplyRead("s", 200);
    recordReplyInboxReceipt("s", { kind: "delivered", inputId: "inbox", at: 300, sequence: 10 });
    answering([reply(400), reply(200)]);
    expect(await loadUnreadReplySessionIds([session])).toEqual(new Set(["s"]));

    await reserveReplyInbox("s", "later");
    markSessionReplyRead("s", 600);
    recordReplyInboxReceipt("s", { kind: "delivered", inputId: "later", at: 500, sequence: 11 });
    answering([reply(700), reply(600), reply(400)]);
    expect(await loadUnreadReplySessionIds([session])).toEqual(new Set());
    expect(mocked.state?.sessions.s).toEqual({ readAt: 600 });
  });

  it("leaves an unknown outcome tracked and rolls back only a definite rejection", async () => {
    answering([reply(200)]);
    await dispatchTrackedReply(session, async (before) => {
      (await before())?.();
      return { error: { name: "InvalidRequestError" } };
    });
    expect(mocked.state?.sessions.s).toBeUndefined();
    await dispatchTrackedReply(session, async (before) => {
      (await before())?.();
      return { error: new Error("timeout") };
    });
    expect(mocked.state?.sessions.s?.subscriptions).toEqual([{ after: 200 }]);
  });

  it("does not roll back a later opaque dispatch when an earlier rejection comes back", async () => {
    answering([reply(200)]);
    const first = deferred<{ error?: unknown }>();
    const waiting = dispatchTrackedReply(session, async (before) => {
      (await before())?.();
      return first.promise;
    });
    await vi.waitFor(() => expect(mocked.state?.sessions.s?.subscriptions).toHaveLength(1));

    answering([reply(300)]);
    await dispatchTrackedReply(session, async (before) => {
      (await before())?.();
      return {};
    });
    first.resolve({ error: { name: "InvalidRequestError" } });
    await waiting;

    expect(mocked.state?.sessions.s).toEqual({ subscriptions: [{ after: 300 }] });
    expect(await loadUnreadReplySessionIds([session])).toEqual(new Set());
    answering([reply(400)]);
    expect(await loadUnreadReplySessionIds([session])).toEqual(new Set(["s"]));
  });

  it("does not subscribe a cancelled inbox entry or an unsent command", async () => {
    await reserveReplyInbox("s", "inbox");
    recordReplyInboxReceipt("s", { kind: "cancelled", inputId: "inbox" });
    await dispatchTrackedReply(session, async () => ({ error: new Error("selection failed") }));
    expect(mocked.state?.sessions.s).toBeUndefined();
  });

  it("a late delivery does not consume the next V1 prompt while it is awaiting acknowledgement", async () => {
    await trackObservedReply("s", null);
    answering([reply(200)]);
    const sent = deferred<void>();
    const ack = deferred<{ error?: unknown }>();
    const next = dispatchTrackedReply(session, async (before) => {
      (await before())?.();
      sent.resolve();
      return ack.promise;
    });
    await sent.promise;

    markSessionReplyRead("s", 200);
    ack.resolve({});
    await next;

    expect(mocked.state?.sessions.s).toEqual({ subscriptions: [{ after: 200 }], readAt: 200 });
    answering([reply(300), reply(200)]);
    expect(await loadUnreadReplySessionIds([session])).toEqual(new Set(["s"]));
  });

  it("retains an earlier unseen V2 reply when its receipt arrives after a later pickup", async () => {
    await reserveReplyInbox("s", "earlier");
    await reserveReplyInbox("s", "later");
    answering([reply(250), reply(100)]);
    recordReplyInboxReceipt("s", { kind: "delivered", inputId: "later", at: 300, sequence: 20 });
    expect(await loadUnreadReplySessionIds([session])).toEqual(new Set());

    recordReplyInboxReceipt("s", { kind: "delivered", inputId: "earlier", at: 200, sequence: 10 });
    expect(await loadUnreadReplySessionIds([session])).toEqual(new Set(["s"]));
    markSessionReplyRead("s", 250);
    expect(mocked.state?.sessions.s).toEqual({ subscriptions: [{ after: 250 }], readAt: 250 });
  });

  it("does not consume an opaque reservation when Telegram shows a reply before the request", async () => {
    answering([reply(100)]);
    const written = deferred<void>();
    const submitted = vi.fn();
    mocked.setState.mockImplementationOnce((state: SessionReplyReadState) => {
      mocked.state = structuredClone(state);
      return written.promise;
    });
    const request = dispatchTrackedReply(session, async (before) => {
      (await before())?.();
      submitted();
      return {};
    });
    await vi.waitFor(() => expect(mocked.state?.sessions.s?.subscriptions).toHaveLength(1));
    expect(submitted).not.toHaveBeenCalled();

    markSessionReplyRead("s", 200);
    written.resolve();
    await request;

    expect(mocked.state?.sessions.s).toEqual({ subscriptions: [{ after: 200 }], readAt: 200 });
    answering([reply(300), reply(200)]);
    expect(await loadUnreadReplySessionIds([session])).toEqual(new Set(["s"]));
  });
});
