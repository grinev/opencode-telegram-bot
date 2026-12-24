import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Event } from "@opencode-ai/sdk/v2";
import { SummaryAggregator } from "../../../src/app/managers/summary-aggregation-manager.js";
import {
  selectSessionById,
  type BackgroundSessionOpenDeps,
  type SessionSelectDeps,
} from "../../../src/bot/callbacks/session-callback-handler.js";
import { deferred } from "../../helpers/deferred.js";

const mocked = vi.hoisted(() => ({
  getSession: vi.fn(),
  messages: vi.fn(),
  message: vi.fn(),
  status: vi.fn(),
  setCurrentSession: vi.fn(),
  applySessionSettings: vi.fn(),
  attachToSession: vi.fn(),
  resolveProjectAgent: vi.fn(),
  getStoredModel: vi.fn(),
  markRead: vi.fn(),
  captureBoundary: vi.fn(),
  trackObserved: vi.fn(),
  holdOutbound: vi.fn(),
  drainOutbound: vi.fn(),
  heldReplyCompletionCursor: vi.fn(),
  completedHeldReplyAfter: vi.fn(),
  hasHeldTurnBoundaryAfter: vi.fn(),
  markAssistantReplyReplayed: vi.fn(),
  sendBotText: vi.fn(),
  sendRenderedBotPart: vi.fn(),
  getCurrentProject: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

vi.mock("../../../src/opencode/client.js", () => ({
  opencodeClient: {
    session: {
      get: mocked.getSession,
      messages: mocked.messages,
      message: mocked.message,
      status: mocked.status,
    },
  },
}));
vi.mock("../../../src/app/stores/settings-store.js", () => ({
  getCurrentProject: () => mocked.getCurrentProject(),
  getCurrentSession: () => undefined,
}));
vi.mock("../../../src/app/services/session-service.js", () => ({
  setCurrentSession: mocked.setCurrentSession,
}));
vi.mock("../../../src/app/services/session-settings-service.js", () => ({
  applySessionSettings: mocked.applySessionSettings,
}));
vi.mock("../../../src/app/services/session-reply-read-service.js", () => ({
  markSessionReplyRead: mocked.markRead,
  captureReplyBoundary: mocked.captureBoundary,
  trackObservedReply: mocked.trackObserved,
}));
vi.mock("../../../src/app/services/agent-selection-service.js", () => ({
  getStoredAgent: () => "build",
  resolveProjectAgent: mocked.resolveProjectAgent,
  selectAgent: vi.fn(),
}));
vi.mock("../../../src/app/services/model-selection-service.js", () => ({
  getStoredModel: mocked.getStoredModel,
  selectModel: vi.fn(),
}));
vi.mock("../../../src/app/services/attach-service.js", () => ({
  attachToSession: mocked.attachToSession,
}));
vi.mock("../../../src/app/services/run-control-service.js", () => ({
  isForegroundBusy: () => false,
}));
vi.mock("../../../src/bot/messages/telegram-text.js", () => ({
  AGENT_TEXT_LINK_PREVIEW_OPTIONS: {},
  sendBotText: mocked.sendBotText,
  sendRenderedBotPart: mocked.sendRenderedBotPart,
}));
vi.mock("../../../src/bot/messages/assistant-rendering.js", () => ({
  renderAssistantFinalPartsSafe: (text: string) => [{ text }],
}));
vi.mock("../../../src/utils/logger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: mocked.warn, error: mocked.error },
}));

const session = { id: "s1", title: "Session", directory: "/repo", projectID: "p1" };

function context() {
  const api = {
    sendMessage: vi.fn().mockResolvedValue({ message_id: 10 }),
    deleteMessage: vi.fn().mockResolvedValue(true),
  };
  return {
    chat: { id: 1 },
    api,
    answerCallbackQuery: vi.fn().mockResolvedValue(true),
    deleteMessage: vi.fn().mockResolvedValue(true),
    editMessageReplyMarkup: vi.fn().mockResolvedValue(true),
  };
}

function deps(): BackgroundSessionOpenDeps {
  return {
    bot: {} as SessionSelectDeps["bot"],
    attachManager: {} as SessionSelectDeps["attachManager"],
    ensureEventSubscription: vi.fn(),
    foregroundSessionState: {} as SessionSelectDeps["foregroundSessionState"],
    goalManager: {} as BackgroundSessionOpenDeps["goalManager"],
    interactionManager: {} as SessionSelectDeps["interactionManager"],
    permissionManager: {} as SessionSelectDeps["permissionManager"],
    questionManager: {} as SessionSelectDeps["questionManager"],
    resetInteractions: vi.fn(),
    resetAggregator: vi.fn(),
    sessionMetricsManager: {
      refreshContextLimit: vi.fn(),
    } as unknown as SessionSelectDeps["sessionMetricsManager"],
    keyboardManager: {
      updateAgent: vi.fn(),
      updateModel: vi.fn(),
      getContextInfo: () => undefined,
      updateContext: vi.fn(),
      getKeyboard: () => undefined,
    } as unknown as SessionSelectDeps["keyboardManager"],
    summaryAggregator: {
      holdOutbound: mocked.holdOutbound,
      hasDeferredOutbound: () => false,
      drainOutbound: mocked.drainOutbound,
      getHeldReplyCompletionCursor: mocked.heldReplyCompletionCursor,
      completedHeldReplyAfter: mocked.completedHeldReplyAfter,
      hasHeldTurnBoundaryAfter: mocked.hasHeldTurnBoundaryAfter,
      markAssistantReplyReplayed: mocked.markAssistantReplyReplayed,
    } as unknown as SessionSelectDeps["summaryAggregator"],
  };
}

const replyMessages = [
  { info: { id: "m1", role: "assistant", time: { created: 200, completed: 250 } }, parts: [{ type: "text", text: "the answer" }] },
];

describe("clearing the unread reply mark on session selection", () => {
  beforeEach(() => {
    mocked.getSession.mockReset().mockResolvedValue({ data: session, error: null });
    mocked.messages.mockReset().mockResolvedValue({ data: replyMessages, error: null });
    mocked.message.mockReset().mockResolvedValue({ data: null, error: null });
    mocked.status.mockReset().mockResolvedValue({ data: {}, error: null });
    mocked.applySessionSettings.mockReset().mockResolvedValue(false);
    mocked.attachToSession.mockReset().mockResolvedValue(undefined);
    mocked.resolveProjectAgent.mockReset().mockResolvedValue("build");
    mocked.getStoredModel.mockReset().mockReturnValue({ providerID: "p", modelID: "m" });
    mocked.markRead.mockReset();
    mocked.captureBoundary.mockReset().mockResolvedValue(null);
    mocked.trackObserved.mockReset();
    mocked.holdOutbound.mockReset().mockReturnValue(1);
    mocked.drainOutbound.mockReset().mockResolvedValue(undefined);
    mocked.heldReplyCompletionCursor.mockReset().mockReturnValue(4);
    mocked.completedHeldReplyAfter.mockReset().mockReturnValue(false);
    mocked.hasHeldTurnBoundaryAfter.mockReset().mockReturnValue(false);
    mocked.markAssistantReplyReplayed.mockReset();
    mocked.sendBotText.mockReset().mockResolvedValue(undefined);
    mocked.sendRenderedBotPart.mockReset().mockResolvedValue(undefined);
    mocked.getCurrentProject.mockReset().mockReturnValue({ id: "p1", worktree: "/repo", name: "repo" });
  });

  it("marks the session read with the shown reply's completion time", async () => {
    await selectSessionById(context() as never, deps(), "s1", {
      source: "menu",
      deleteCallbackMessage: true,
      removeCallbackReplyMarkup: false,
      postSelectAction: "preview",
    });

    expect(mocked.sendRenderedBotPart).toHaveBeenCalledTimes(1);
    expect(mocked.markRead).toHaveBeenCalledWith("s1", 250, true);
    expect(mocked.trackObserved).not.toHaveBeenCalled();
  });

  it("tracks a busy selection before replay and does not clear it with the older preview", async () => {
    mocked.status.mockResolvedValue({ data: { s1: { type: "busy" } }, error: null });
    mocked.sendRenderedBotPart.mockImplementation(async () => {
      expect(mocked.trackObserved).toHaveBeenCalledWith("s1", 250);
    });

    await selectSessionById(context() as never, deps(), "s1", {
      source: "menu", deleteCallbackMessage: true, removeCallbackReplyMarkup: false, postSelectAction: "preview",
    });

    expect(mocked.markRead).toHaveBeenCalledWith("s1", 250, false);
  });

  it("leaves the mark when the reply never reaches the chat", async () => {
    mocked.sendRenderedBotPart.mockRejectedValue(new Error("Bad Request: message is too long"));

    await expect(selectSessionById(context() as never, deps(), "s1", {
      source: "menu",
      deleteCallbackMessage: true,
      removeCallbackReplyMarkup: false,
      postSelectAction: "preview",
    })).rejects.toThrow("message is too long");

    expect(mocked.markRead).not.toHaveBeenCalled();
  });

  it("shows nothing and marks nothing for a selection with no reply to show", async () => {
    await selectSessionById(context() as never, deps(), "s1", {
      source: "background_notification",
      deleteCallbackMessage: false,
      removeCallbackReplyMarkup: true,
      postSelectAction: "none",
    });

    expect(mocked.messages).not.toHaveBeenCalled();
    expect(mocked.markRead).not.toHaveBeenCalled();
  });

  it("marks the session read after the notification's own latest-reply send", async () => {
    mocked.sendRenderedBotPart.mockImplementation(async () => {
      expect(mocked.holdOutbound).toHaveBeenCalledOnce();
      expect(mocked.drainOutbound).not.toHaveBeenCalled();
      expect(mocked.markRead).not.toHaveBeenCalled();
    });
    await selectSessionById(context() as never, deps(), "s1", {
      source: "background_notification",
      deleteCallbackMessage: false,
      removeCallbackReplyMarkup: true,
      postSelectAction: "latest_assistant_response",
    });

    expect(mocked.markRead).toHaveBeenCalledWith("s1", 250, true);
    expect(mocked.markAssistantReplyReplayed).toHaveBeenCalledWith("s1", "m1");
    await vi.waitFor(() => expect(mocked.drainOutbound).toHaveBeenCalledOnce());
  });

  it("uses the same history for a busy notice observation and its replay", async () => {
    mocked.status.mockImplementation(async () => {
      mocked.messages.mockResolvedValue({
        data: [{ info: { role: "assistant", time: { created: 290, completed: 300 } }, parts: [{ type: "text", text: "newer desktop answer" }] }],
      });
      return { data: { s1: { type: "busy" } }, error: null };
    });

    await selectSessionById(context() as never, deps(), "s1", {
      source: "background_notification", deleteCallbackMessage: false, removeCallbackReplyMarkup: true,
      postSelectAction: "latest_assistant_response",
    });

    expect(mocked.messages).toHaveBeenCalledOnce();
    expect(mocked.trackObserved).toHaveBeenCalledWith("s1", 300);
    expect(mocked.markRead).toHaveBeenCalledWith("s1", 300, false);
  });

  it("replays the latest notice reply when a new one finishes by the idle status check", async () => {
    mocked.status.mockImplementation(async () => {
      mocked.messages.mockResolvedValue({
        data: [{ info: { role: "assistant", time: { created: 290, completed: 300 } }, parts: [{ type: "text", text: "answer just finished" }] }],
      });
      return { data: {}, error: null };
    });

    await selectSessionById(context() as never, deps(), "s1", {
      source: "background_notification", deleteCallbackMessage: false, removeCallbackReplyMarkup: true,
      postSelectAction: "latest_assistant_response",
    });

    expect(mocked.attachToSession).toHaveBeenCalledBefore(mocked.messages);
    expect(mocked.sendRenderedBotPart).toHaveBeenCalledWith(expect.objectContaining({
      part: { text: "answer just finished" },
    }));
    expect(mocked.markRead).toHaveBeenCalledWith("s1", 300, true);
    expect(mocked.trackObserved).not.toHaveBeenCalled();
  });

  it("keeps the observation if the run goes idle but the notice still only shows the previous reply", async () => {
    mocked.status.mockResolvedValueOnce({ data: { s1: { type: "busy" } }, error: null });
    await selectSessionById(context() as never, deps(), "s1", {
      source: "background_notification", deleteCallbackMessage: false, removeCallbackReplyMarkup: true,
      postSelectAction: "latest_assistant_response",
    });

    expect(mocked.status).toHaveBeenCalledTimes(2);
    expect(mocked.trackObserved).toHaveBeenCalledWith("s1", 250);
    expect(mocked.markRead).toHaveBeenCalledWith("s1", 250, false);
  });

  it("shows a newer completion confirmed after the observed busy run goes idle", async () => {
    mocked.status.mockResolvedValueOnce({ data: { s1: { type: "busy" } }, error: null });
    mocked.messages.mockResolvedValueOnce({ data: replyMessages, error: null }).mockResolvedValueOnce({
      data: [{ info: { id: "m2", role: "assistant", time: { created: 290, completed: 300 } }, parts: [{ type: "text", text: "new answer" }] }],
      error: null,
    });

    await selectSessionById(context() as never, deps(), "s1", {
      source: "background_notification", deleteCallbackMessage: false, removeCallbackReplyMarkup: true,
      postSelectAction: "latest_assistant_response",
    });

    expect(mocked.trackObserved).toHaveBeenCalledWith("s1", 250);
    expect(mocked.markRead).toHaveBeenCalledWith("s1", 300, true);
    expect(mocked.markAssistantReplyReplayed).toHaveBeenCalledWith("s1", "m2");
  });

  it("uses the matching held completion as positive evidence when the snapshot already contains it", async () => {
    mocked.status.mockResolvedValueOnce({ data: { s1: { type: "busy" } }, error: null });
    mocked.completedHeldReplyAfter.mockReturnValue(true);

    await selectSessionById(context() as never, deps(), "s1", {
      source: "background_notification", deleteCallbackMessage: false, removeCallbackReplyMarkup: true,
      postSelectAction: "latest_assistant_response",
    });

    expect(mocked.completedHeldReplyAfter).toHaveBeenCalledWith("m1", 4);
    expect(mocked.markRead).toHaveBeenCalledWith("s1", 250, true);
  });

  it.each([true, false])(
    "counts an exact SSE completion during the first status request, not before it (%s)",
    async (duringStatusRequest) => {
      const status = deferred<{ data: { s1: { type: "busy" } }; error: null }>();
      const completionCursor = 5;
      let heldCursor = duringStatusRequest ? 4 : completionCursor;
      mocked.status.mockReturnValueOnce(status.promise);
      mocked.heldReplyCompletionCursor.mockImplementation(() => heldCursor);
      mocked.completedHeldReplyAfter.mockImplementation(
        (id: string, cursor: number) => id === "m1" && completionCursor > cursor,
      );

      const selection = selectSessionById(context() as never, deps(), "s1", {
        source: "background_notification",
        deleteCallbackMessage: false,
        removeCallbackReplyMarkup: true,
        postSelectAction: "latest_assistant_response",
      });
      await vi.waitFor(() => expect(mocked.status).toHaveBeenCalledOnce());
      heldCursor = completionCursor;
      status.resolve({ data: { s1: { type: "busy" } }, error: null });
      await selection;

      expect(mocked.trackObserved).toHaveBeenCalledWith("s1", 250);
      expect(mocked.markRead).toHaveBeenCalledWith("s1", 250, duringStatusRequest);
    },
  );

  it("does not use a matching completion during status when a new busy turn then ends without text", async () => {
    const status = deferred<{ data: { s1: { type: "busy" } }; error: null }>();
    const aggregator = new SummaryAggregator();
    const selectionDeps = { ...deps(), summaryAggregator: aggregator };
    mocked.attachToSession.mockImplementation(async () => { aggregator.setSession("s1"); });
    mocked.status.mockReturnValueOnce(status.promise);
    const selection = selectSessionById(context() as never, selectionDeps, "s1", {
      source: "background_notification",
      deleteCallbackMessage: false,
      removeCallbackReplyMarkup: true,
      postSelectAction: "latest_assistant_response",
    });
    await vi.waitFor(() => expect(mocked.status).toHaveBeenCalledOnce());
    const cursor = aggregator.getHeldReplyCompletionCursor();
    const emit = (type: string, properties: object) =>
      aggregator.processEvent({ type, properties } as Event);
    const busy = () => emit("session.status", { sessionID: "s1", status: { type: "busy" } });
    const idle = () => emit("session.idle", { sessionID: "s1" });
    busy();
    emit("message.updated", { info: { id: "m1", sessionID: "s1", role: "assistant", time: { created: 200 } } });
    emit("message.part.updated", {
      part: { id: "p1", sessionID: "s1", messageID: "m1", type: "text", text: "the answer" },
    });
    emit("message.updated", {
      info: { id: "m1", sessionID: "s1", role: "assistant", time: { created: 200, completed: 250 } },
    });
    expect(aggregator.completedHeldReplyAfter("m1", cursor)).toBe(true);

    idle();
    busy();
    status.resolve({ data: { s1: { type: "busy" } }, error: null });
    idle();
    await selection;

    expect(aggregator.completedHeldReplyAfter("m1", cursor)).toBe(false);
    expect(mocked.trackObserved).toHaveBeenCalledWith("s1", 250);
    expect(mocked.markRead).toHaveBeenCalledWith("s1", 250, false);
  });

  it("keeps observing when OpenCode history confirms newer work despite a matching held completion", async () => {
    mocked.status.mockResolvedValueOnce({ data: { s1: { type: "busy" } }, error: null });
    mocked.completedHeldReplyAfter.mockReturnValue(true);
    mocked.messages.mockResolvedValue({
      data: [
        ...replyMessages,
        { info: { id: "next", role: "user", time: { created: 300 } }, parts: [{ type: "text", text: "next run" }] },
      ],
    });

    await selectSessionById(context() as never, deps(), "s1", {
      source: "background_notification",
      deleteCallbackMessage: false,
      removeCallbackReplyMarkup: true,
      postSelectAction: "latest_assistant_response",
    });

    expect(mocked.trackObserved).toHaveBeenCalledWith("s1", 250);
    expect(mocked.markRead).toHaveBeenCalledWith("s1", 250, false);
  });

  it("leaves the mark when the notification's reply send fails", async () => {
    mocked.sendRenderedBotPart.mockRejectedValue(new Error("Forbidden: bot was blocked by the user"));

    await selectSessionById(context() as never, deps(), "s1", {
      source: "background_notification",
      deleteCallbackMessage: false,
      removeCallbackReplyMarkup: true,
      postSelectAction: "latest_assistant_response",
    });

    await vi.waitFor(() => expect(mocked.error).toHaveBeenCalled());
    expect(mocked.markRead).not.toHaveBeenCalled();
    expect(mocked.markAssistantReplyReplayed).not.toHaveBeenCalled();
  });

  it("leaves the mark when the reply the notification shows had failed", async () => {
    mocked.messages.mockResolvedValue({
      data: [{ info: { id: "m1", role: "assistant", error: "boom", time: { created: 200, completed: 250 } }, parts: [{ type: "text", text: "half an answer" }] }],
      error: null,
    });

    await selectSessionById(context() as never, deps(), "s1", {
      source: "background_notification",
      deleteCallbackMessage: false,
      removeCallbackReplyMarkup: true,
      postSelectAction: "latest_assistant_response",
    });

    await vi.waitFor(() => expect(mocked.sendRenderedBotPart).toHaveBeenCalled());
    expect(mocked.markRead).not.toHaveBeenCalled();
  });

  it("leaves the mark alone when the notification shows a reply still streaming", async () => {
    mocked.messages.mockResolvedValue({
      data: [{ info: { id: "m1", role: "assistant", time: { created: 200 } }, parts: [{ type: "text", text: "so far" }] }],
      error: null,
    });

    await selectSessionById(context() as never, deps(), "s1", {
      source: "background_notification",
      deleteCallbackMessage: false,
      removeCallbackReplyMarkup: true,
      postSelectAction: "latest_assistant_response",
    });

    await vi.waitFor(() => expect(mocked.sendRenderedBotPart).toHaveBeenCalled());
    expect(mocked.markRead).not.toHaveBeenCalled();
  });

  it("leaves the mark alone when the preview shows a reply still streaming", async () => {
    mocked.messages.mockResolvedValue({
      data: [{ info: { id: "m1", role: "assistant", time: { created: 200 } }, parts: [{ type: "text", text: "so far" }] }],
      error: null,
    });

    await selectSessionById(context() as never, deps(), "s1", {
      source: "menu",
      deleteCallbackMessage: true,
      removeCallbackReplyMarkup: false,
      postSelectAction: "preview",
    });

    expect(mocked.sendRenderedBotPart).toHaveBeenCalledTimes(1);
    expect(mocked.markRead).not.toHaveBeenCalled();
  });
});
