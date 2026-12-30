import { rm } from "node:fs/promises";
import { createTestHome } from "../../helpers/test-environment.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot, Context } from "grammy";
import type { Event } from "@opencode-ai/sdk/v2";
import { setRuntimeMode } from "../../../src/runtime/mode.js";
import { resetSingletonState } from "../../helpers/reset-singleton-state.js";
import { defined } from "../../helpers/defined.js";
import { createTestAppContainer } from "../../helpers/app-container.js";
import type { AppContainer } from "../../../src/app/bootstrap/app-container.js";
import type { ResponseStreamingMode } from "../../../src/app/types/settings.js";

const mocked = vi.hoisted(() => ({
  subscribeToEvents: vi.fn(),
  stopEventListening: vi.fn(),
  reconcileBusyState: vi.fn(),
  fetchSessionTitle: vi.fn(),
  getSession: vi.fn(),
  loadRecentSessionDirectories: vi.fn(),
  reconciliationStreamer: {
    current: null as { hasActiveStream(sessionId: string): boolean } | null,
  },
}));

vi.mock("../../../src/app/services/session-service.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../../src/app/services/session-service.js")>();
  return { ...actual, fetchSessionTitle: mocked.fetchSessionTitle };
});

vi.mock("../../../src/app/services/recent-sessions-service.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../../src/app/services/recent-sessions-service.js")>();
  return { ...actual, loadRecentSessionDirectories: mocked.loadRecentSessionDirectories };
});

vi.mock("../../../src/opencode/events.js", () => ({
  subscribeToEvents: mocked.subscribeToEvents,
  stopEventListening: mocked.stopEventListening,
}));

/**
 * The service registers its response streamers with the busy reconciliation
 * service on construction. Capturing that registration is the only public way
 * to ask whether a session still has a live assistant stream.
 */
vi.mock("../../../src/app/services/busy-reconciliation-service.js", () => ({
  reconcileBusyState: mocked.reconcileBusyState,
  setResponseStreamerForReconciliation: (streamer: {
    hasActiveStream(sessionId: string): boolean;
  }) => {
    mocked.reconciliationStreamer.current = streamer;
  },
  setPromptResponseModeClearerForReconciliation: () => {},
}));

type FakeBotApi = {
  sendMessage: ReturnType<typeof vi.fn>;
  sendRichMessage: ReturnType<typeof vi.fn>;
  sendMessageDraft: ReturnType<typeof vi.fn>;
  editMessageText: ReturnType<typeof vi.fn>;
  deleteMessage: ReturnType<typeof vi.fn>;
  sendDocument: ReturnType<typeof vi.fn>;
};

type Aggregator = { setSession(sessionId: string): void; processEvent(event: Event): void };

function createFakeBot(): { bot: Bot<Context>; api: FakeBotApi } {
  const api: FakeBotApi = {
    sendMessage: vi.fn().mockResolvedValue({ message_id: 100 }),
    sendRichMessage: vi
      .fn()
      .mockRejectedValue(Object.assign(new Error("Bad Request: rich message unavailable"), { error_code: 400 })),
    sendMessageDraft: vi.fn().mockResolvedValue(undefined),
    editMessageText: vi.fn().mockResolvedValue(undefined),
    deleteMessage: vi.fn().mockResolvedValue(undefined),
    sendDocument: vi.fn().mockResolvedValue({ message_id: 101 }),
  };

  return { bot: { api } as unknown as Bot<Context>, api };
}

function emitAssistantMessage(aggregator: Aggregator, messageId = "message-1"): void {
  aggregator.processEvent({
    type: "message.updated",
    properties: {
      info: {
        id: messageId,
        sessionID: "session-1",
        role: "assistant",
        time: { created: Date.now() },
      },
    },
  } as unknown as Event);
}

function emitAssistantTextPart(aggregator: Aggregator, text: string, messageId = "message-1"): void {
  aggregator.processEvent({
    type: "message.part.updated",
    properties: {
      part: {
        id: "text-1",
        sessionID: "session-1",
        messageID: messageId,
        type: "text",
        text,
      },
    },
  } as unknown as Event);
}

function emitAssistantCompleted(
  aggregator: Aggregator,
  messageId = "message-1",
  failed = false,
): void {
  aggregator.processEvent({
    type: "message.updated",
    properties: {
      info: {
        id: messageId,
        sessionID: "session-1",
        role: "assistant",
        agent: "test-agent",
        providerID: "test-provider",
        modelID: "test-model",
        time: { created: Date.now() - 1000, completed: Date.now() },
        ...(failed ? { error: { name: "UnknownError", data: { message: "Failed" } } } : {}),
      },
    },
  } as unknown as Event);
}

function emitSessionIdle(
  aggregator: Aggregator,
  options: { interrupted?: boolean; reason?: "user" | "shutdown" } = {},
): void {
  aggregator.processEvent({
    type: "session.idle",
    properties: {
      sessionID: "session-1",
      ...(options.interrupted ? { interrupted: true, ...(options.reason ? { reason: options.reason } : {}) } : {}),
    },
  } as unknown as Event);
}

function emitSessionBusy(aggregator: Aggregator): void {
  aggregator.processEvent({
    type: "session.status",
    properties: { sessionID: "session-1", status: { type: "busy" } },
  } as unknown as Event);
}

function emitBashTool(aggregator: Aggregator, status: "running" | "completed"): void {
  aggregator.processEvent({
    type: "message.part.updated",
    properties: {
      part: {
        id: "part-bash",
        sessionID: "session-1",
        messageID: "message-1",
        type: "tool",
        callID: "call-bash",
        tool: "bash",
        state: {
          status,
          input: { command: "npm test" },
          metadata: {},
          ...(status === "completed" ? { output: "ok" } : {}),
        },
      },
    },
  } as unknown as Event);
}

function countTelegramWrites(api: FakeBotApi): number {
  return (
    api.sendMessage.mock.calls.length +
    api.sendMessageDraft.mock.calls.length +
    api.editMessageText.mock.calls.length
  );
}

function collectSentTexts(api: FakeBotApi): string[] {
  return [
    ...api.sendMessage.mock.calls.map((call) => String(call[1])),
    ...api.editMessageText.mock.calls.map((call) => String(call[2])),
  ];
}

function findFooterCalls(api: FakeBotApi): unknown[][] {
  return api.sendMessage.mock.calls.filter((call) =>
    String(call[1]).includes("test-provider/test-model"),
  );
}

/**
 * Lets the aggregator's setImmediate dispatch and the callbacks it triggers
 * run to completion. Anything that has to cross the stream throttle waits with
 * vi.waitFor instead of assuming a 1s first flush.
 */
async function settle(iterations = 4): Promise<void> {
  for (let attempt = 0; attempt < iterations; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
}

const STREAM_WAIT_TIMEOUT_MS = 10_000;

function hasActiveStream(sessionId: string): boolean {
  return mocked.reconciliationStreamer.current?.hasActiveStream(sessionId) ?? false;
}

/** Feeds raw events to the handler the service passed to subscribeToEvents. */
function getEventDispatcher(): (event: unknown, directory?: string) => void {
  const subscription = mocked.subscribeToEvents.mock.calls.at(-1);
  if (!subscription) {
    throw new Error("subscribeToEvents was never called");
  }

  const handler = subscription[1] as (envelope: { directory: string; event: unknown }) => void;
  return (event, directory = "D:/repo") => handler({ directory, event });
}

function emitExternalUserMessage(
  aggregator: Aggregator,
  text: string,
  messageId = "user-message-1",
): void {
  aggregator.processEvent({
    type: "message.updated",
    properties: {
      info: {
        id: messageId,
        sessionID: "session-1",
        role: "user",
        time: { created: Date.now() },
      },
    },
  } as unknown as Event);

  aggregator.processEvent({
    type: "message.part.updated",
    properties: {
      part: {
        id: `user-text-${messageId}`,
        sessionID: "session-1",
        messageID: messageId,
        type: "text",
        text,
      },
    },
  } as unknown as Event);
}

function emitSessionError(aggregator: Aggregator, message: string): void {
  aggregator.processEvent({
    type: "session.error",
    properties: { sessionID: "session-1", error: { message } },
  } as unknown as Event);
}

describe("bot/services/event-subscription-service lifecycle", () => {
  let tempHome: string;
  let activeService: { cleanup(reason: string): void } | null = null;
  let activeContainer: AppContainer;

  beforeEach(async () => {
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "test-telegram-token");
    vi.stubEnv("TELEGRAM_ALLOWED_USER_ID", "123456789");
    vi.stubEnv("OPENCODE_MODEL_PROVIDER", "test-provider");
    vi.stubEnv("OPENCODE_MODEL_ID", "test-model");
    vi.stubEnv("OPENCODE_TELEGRAM_HOME", await createTestHome("event-service-lifecycle-"));
    tempHome = process.env.OPENCODE_TELEGRAM_HOME!;
    setRuntimeMode("installed");

    mocked.subscribeToEvents.mockReset();
    mocked.stopEventListening.mockReset();
    mocked.reconcileBusyState.mockReset();
    mocked.fetchSessionTitle.mockReset();
    mocked.fetchSessionTitle.mockImplementation(async (session: { title: string }) => session.title);
    mocked.getSession.mockReset().mockResolvedValue({ data: undefined });
    mocked.loadRecentSessionDirectories.mockReset();
    mocked.loadRecentSessionDirectories.mockResolvedValue(["D:/repo"]);
    mocked.subscribeToEvents.mockResolvedValue(undefined);
    mocked.reconciliationStreamer.current = null;
    const { opencodeClient } = await import("../../../src/opencode/client.js");
    vi.spyOn(opencodeClient.session, "get").mockImplementation(mocked.getSession);

    const [settingsStore, abortSuppression] = await Promise.all([
      import("../../../src/app/stores/settings-store.js"),
      import("../../../src/app/managers/abort-suppression-manager.js"),
    ]);
    settingsStore.__resetSettingsForTests();
    abortSuppression.__resetUserAbortErrorSuppressionForTests();
    await resetSingletonState();
  });

  afterEach(async () => {
    vi.useRealTimers();
    activeService?.cleanup("test_cleanup");
    activeService = null;

    const settingsStore = await import("../../../src/app/stores/settings-store.js");
    await settingsStore.flushSettings();
    settingsStore.__resetSettingsForTests();
    vi.unstubAllEnvs();
    await rm(tempHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  async function setupService(
    options: {
      responseStreamingMode?: ResponseStreamingMode;
      showAssistantRunFooter?: boolean;
      startAssistantRun?: boolean;
    } = {},
  ): Promise<{
    api: FakeBotApi;
    summaryAggregator: Aggregator;
    service: {
      setTelegramContext(bot: Bot<Context> | null, chatId: number | null): void;
      ensureEventSubscription(directory?: string): Promise<void>;
      clearRuntimeState(reason: string): void;
      cleanup(reason: string): void;
    };
  }> {
    const [
      { createEventSubscriptionService },
      sessionService,
      settingsStore,
    ] = await Promise.all([
      import("../../../src/bot/services/event-subscription-service.js"),
      import("../../../src/app/services/session-service.js"),
      import("../../../src/app/stores/settings-store.js"),
    ]);
    activeContainer = createTestAppContainer();
    const { summaryAggregator, assistantRunState } = activeContainer;

    sessionService.setCurrentSession({
      id: "session-1",
      title: "Test session",
      directory: "D:/repo",
    });
    settingsStore.setOutputMode("full");
    settingsStore.setSendDiffFileAttachments(false);
    settingsStore.setResponseStreamingMode(options.responseStreamingMode ?? "edit");
    settingsStore.setShowThinkingContent(true);
    settingsStore.setShowAssistantRunFooter(options.showAssistantRunFooter ?? false);

    const { bot, api } = createFakeBot();
    const service = createEventSubscriptionService(activeContainer);
    activeService = service;
    service.clearRuntimeState("test_setup");
    if (options.startAssistantRun) {
      assistantRunState.startRun("session-1", {
        startedAt: Date.now() - 1000,
        configuredAgent: "test-agent",
        configuredProviderID: "test-provider",
        configuredModelID: "test-model",
      });
    }
    service.setTelegramContext(bot, 42);
    await service.ensureEventSubscription("D:/repo");
    summaryAggregator.setSession("session-1");
    emitAssistantMessage(summaryAggregator);

    return { api, summaryAggregator, service };
  }

  it("carries interrupted idle to a recovering foreground tool without reviving it", async () => {
    const { ToolCallStreamer } = await import("../../../src/bot/streaming/tool-call-streamer.js");
    const breakSpy = vi.spyOn(ToolCallStreamer.prototype, "breakSession");
    try {
      const { api, summaryAggregator } = await setupService();
      activeContainer.foregroundSessionState.markBusy("session-1", "D:/repo");
      emitBashTool(summaryAggregator, "running");
      await vi.waitFor(
        () => expect(api.sendMessage).toHaveBeenCalled(),
        { timeout: STREAM_WAIT_TIMEOUT_MS },
      );
      api.editMessageText.mockRejectedValueOnce({
        error: Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }),
      });
      emitBashTool(summaryAggregator, "completed");
      await vi.waitFor(
        () => expect(api.editMessageText).toHaveBeenCalledTimes(1),
        { timeout: STREAM_WAIT_TIMEOUT_MS },
      );
      emitSessionIdle(summaryAggregator, { interrupted: true, reason: "user" });
      await vi.waitFor(
        () => {
          expect(breakSpy).toHaveBeenCalledWith("session-1", "session_interrupted");
          expect(activeContainer.foregroundSessionState.isBusy()).toBe(false);
          expect(api.editMessageText).toHaveBeenCalledTimes(2);
        },
        { timeout: STREAM_WAIT_TIMEOUT_MS },
      );
      expect(api.editMessageText).toHaveBeenLastCalledWith(42, 100, expect.not.stringContaining("⏳"));
      emitBashTool(summaryAggregator, "completed");
      await settle();
      expect(api.sendMessage).toHaveBeenCalledTimes(1);
      expect(api.editMessageText).toHaveBeenCalledTimes(2);
    } finally {
      breakSpy.mockRestore();
    }
  }, 30_000);

  describe("assistant completion without a usable target", () => {
    it("clears the run and idles the session when the Telegram context is gone", async () => {
      const { api, summaryAggregator, service } = await setupService({ startAssistantRun: true });
      const { foregroundSessionState, assistantRunState } = activeContainer;
      foregroundSessionState.markBusy("session-1", "D:/repo");

      emitAssistantTextPart(summaryAggregator, "Answer");
      await settle();
      expect(hasActiveStream("session-1")).toBe(true);
      const writesBefore = countTelegramWrites(api);

      service.setTelegramContext(null, null);
      emitAssistantCompleted(summaryAggregator);
      await vi.waitFor(
        () => {
          expect(foregroundSessionState.isBusy()).toBe(false);
        },
        { timeout: STREAM_WAIT_TIMEOUT_MS },
      );

      expect(countTelegramWrites(api)).toBe(writesBefore);
      expect(hasActiveStream("session-1")).toBe(false);
      expect(assistantRunState.finishRun("session-1", "assertion")).toBeNull();
    });

    it("drops the response when the session changed while the agent was answering", async () => {
      const { api, summaryAggregator } = await setupService({ startAssistantRun: true });
      const sessionService = await import("../../../src/app/services/session-service.js");
      const { foregroundSessionState, assistantRunState, scheduledTaskRuntime } = activeContainer;
      foregroundSessionState.markBusy("session-1", "D:/repo");
      const flushSpy = vi.spyOn(scheduledTaskRuntime, "flushDeferredDeliveries");

      emitAssistantTextPart(summaryAggregator, "Answer");
      await settle();
      const writesBefore = countTelegramWrites(api);

      sessionService.setCurrentSession({
        id: "session-2",
        title: "Other session",
        directory: "D:/repo",
      });
      emitAssistantCompleted(summaryAggregator);
      await vi.waitFor(
        () => {
          expect(foregroundSessionState.isBusy()).toBe(false);
        },
        { timeout: STREAM_WAIT_TIMEOUT_MS },
      );

      expect(countTelegramWrites(api)).toBe(writesBefore);
      expect(hasActiveStream("session-1")).toBe(false);
      expect(assistantRunState.finishRun("session-1", "assertion")).toBeNull();
      expect(flushSpy).toHaveBeenCalled();
    });
  });

  describe("session idle ordering", () => {
    it("resets stream throttle on idle even when no run was started", async () => {
      const { summaryAggregator } = await setupService();
      const { noteStreamActivity, getStreamThrottleMs } = await import(
        "../../../src/bot/streaming/stream-throttle.js"
      );

      noteStreamActivity("session-1", Date.now() - 10 * 60_000);
      expect(getStreamThrottleMs("session-1")).toBe(5_000);

      emitSessionIdle(summaryAggregator);
      await settle();

      expect(getStreamThrottleMs("session-1")).toBe(1_000);
    });

    it("holds the run footer until the pending completion task finishes", async () => {
      const { api, summaryAggregator } = await setupService({
        startAssistantRun: true,
        showAssistantRunFooter: true,
      });

      let releaseSend: (message: { message_id: number }) => void = () => {};
      api.sendMessage.mockReturnValueOnce(
        new Promise<{ message_id: number }>((resolve) => {
          releaseSend = resolve;
        }),
      );

      emitAssistantTextPart(summaryAggregator, "Answer");
      emitAssistantCompleted(summaryAggregator);
      emitSessionIdle(summaryAggregator);
      await vi.waitFor(
        () => {
          expect(api.sendMessage).toHaveBeenCalled();
        },
        { timeout: STREAM_WAIT_TIMEOUT_MS },
      );
      await settle();

      // The gated send proves the completion task is still running; the footer
      // belongs strictly after it.
      expect(api.sendMessage).toHaveBeenCalledTimes(1);
      expect(findFooterCalls(api)).toHaveLength(0);

      releaseSend({ message_id: 100 });

      await vi.waitFor(
        () => {
          expect(findFooterCalls(api)).toHaveLength(1);
        },
        { timeout: STREAM_WAIT_TIMEOUT_MS },
      );
      expect(api.sendMessage.mock.calls.at(-1)?.[1]).toContain("test-provider/test-model");
    }, 30_000);

    it("leaves an incomplete run on idle and sends one footer after it completes", async () => {
      const { api, summaryAggregator } = await setupService({
        startAssistantRun: true,
        showAssistantRunFooter: true,
      });
      const { assistantRunState, foregroundSessionState } = activeContainer;
      foregroundSessionState.markBusy("session-1", "D:/repo");

      emitSessionIdle(summaryAggregator);
      await vi.waitFor(
        () => {
          expect(foregroundSessionState.isBusy()).toBe(false);
        },
        { timeout: STREAM_WAIT_TIMEOUT_MS },
      );

      expect(findFooterCalls(api)).toHaveLength(0);
      expect(assistantRunState.isResponseCompleted("session-1")).toBe(false);

      assistantRunState.markResponseCompleted("session-1", {
        agent: "test-agent",
        providerID: "test-provider",
        modelID: "test-model",
      });
      expect(assistantRunState.isResponseCompleted("session-1")).toBe(true);

      emitSessionIdle(summaryAggregator);
      await vi.waitFor(
        () => {
          expect(findFooterCalls(api)).toHaveLength(1);
        },
        { timeout: STREAM_WAIT_TIMEOUT_MS },
      );

      emitSessionIdle(summaryAggregator);
      await settle();

      expect(findFooterCalls(api)).toHaveLength(1);
    }, 30_000);

    it("skips the footer for a session that went idle after losing focus", async () => {
      const { api, summaryAggregator } = await setupService({
        startAssistantRun: true,
        showAssistantRunFooter: true,
      });
      const sessionService = await import("../../../src/app/services/session-service.js");
      const { foregroundSessionState } = activeContainer;
      foregroundSessionState.markBusy("session-1", "D:/repo");

      emitAssistantTextPart(summaryAggregator, "Answer");
      emitAssistantCompleted(summaryAggregator);
      await settle();

      sessionService.setCurrentSession({
        id: "session-2",
        title: "Other session",
        directory: "D:/repo",
      });
      emitSessionIdle(summaryAggregator);
      await vi.waitFor(
        () => {
          expect(foregroundSessionState.isBusy()).toBe(false);
        },
        { timeout: STREAM_WAIT_TIMEOUT_MS },
      );

      expect(findFooterCalls(api)).toHaveLength(0);
    }, 30_000);
  });

  describe("footer of a turn the bot did not start", () => {
    async function setup(
      options: { showAssistantRunFooter?: boolean; startAssistantRun?: boolean } = {},
    ): Promise<{ api: FakeBotApi; summaryAggregator: Aggregator }> {
      return setupService({
        showAssistantRunFooter: options.showAssistantRunFooter ?? true,
        ...(options.startAssistantRun ? { startAssistantRun: true } : {}),
      });
    }

    async function answerTurn(api: FakeBotApi, summaryAggregator: Aggregator): Promise<void> {
      emitAssistantTextPart(summaryAggregator, "Command finished");
      emitAssistantCompleted(summaryAggregator);
      await vi.waitFor(
        () => {
          expect(collectSentTexts(api).some((text) => text.includes("Command finished"))).toBe(
            true,
          );
        },
        { timeout: STREAM_WAIT_TIMEOUT_MS },
      );
    }

    it("sends one footer timed from the moment the session went busy", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-09-28T10:00:00Z"));
      const { api, summaryAggregator } = await setup();

      emitSessionBusy(summaryAggregator);
      vi.setSystemTime(new Date("2026-09-28T10:01:00Z"));
      await answerTurn(api, summaryAggregator);
      vi.setSystemTime(new Date("2026-09-28T10:01:05Z"));
      emitSessionIdle(summaryAggregator);

      await vi.waitFor(
        () => {
          expect(findFooterCalls(api)).toHaveLength(1);
        },
        { timeout: STREAM_WAIT_TIMEOUT_MS },
      );
      expect(String(findFooterCalls(api)[0]?.[1])).toContain("🕒 1m 5s");
      expect(activeContainer.assistantRunState.hasRun("session-1")).toBe(false);
    }, 30_000);

    it("keeps the start of a run the bot opened itself", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-09-28T10:00:00Z"));
      const { api, summaryAggregator } = await setup({ startAssistantRun: true });

      vi.setSystemTime(new Date("2026-09-28T10:00:05Z"));
      emitSessionBusy(summaryAggregator);
      await answerTurn(api, summaryAggregator);
      vi.setSystemTime(new Date("2026-09-28T10:00:15Z"));
      emitSessionIdle(summaryAggregator);

      await vi.waitFor(
        () => {
          expect(findFooterCalls(api)).toHaveLength(1);
        },
        { timeout: STREAM_WAIT_TIMEOUT_MS },
      );
      expect(String(findFooterCalls(api)[0]?.[1])).toContain("🕒 16s");
    }, 30_000);

    it("sends no footer when the turn's start was never seen", async () => {
      const { api, summaryAggregator } = await setup();

      await answerTurn(api, summaryAggregator);
      emitSessionIdle(summaryAggregator);
      await settle();

      expect(findFooterCalls(api)).toHaveLength(0);
    }, 30_000);

    it("sends no footer when the footer is turned off", async () => {
      const { api, summaryAggregator } = await setup({ showAssistantRunFooter: false });

      emitSessionBusy(summaryAggregator);
      await answerTurn(api, summaryAggregator);
      emitSessionIdle(summaryAggregator);
      await settle();

      expect(findFooterCalls(api)).toHaveLength(0);
    }, 30_000);

    it("sends no footer for a turn that ended with a session error", async () => {
      const { api, summaryAggregator } = await setup();

      emitSessionBusy(summaryAggregator);
      await answerTurn(api, summaryAggregator);
      emitSessionError(summaryAggregator, "Provider failed");
      emitSessionIdle(summaryAggregator);
      await settle();

      expect(findFooterCalls(api)).toHaveLength(0);
      expect(activeContainer.assistantRunState.hasRun("session-1")).toBe(false);
    }, 30_000);

    it("names the interruption on a delivered turn stopped from an attached client", async () => {
      const { api, summaryAggregator } = await setup();

      emitSessionBusy(summaryAggregator);
      await answerTurn(api, summaryAggregator);
      emitSessionIdle(summaryAggregator, { interrupted: true, reason: "user" });

      await vi.waitFor(
        () => {
          expect(findFooterCalls(api)).toHaveLength(1);
        },
        { timeout: STREAM_WAIT_TIMEOUT_MS },
      );
      expect(String(findFooterCalls(api)[0]?.[1])).toMatch(/interrupted|прерван/);
      expect(activeContainer.assistantRunState.hasRun("session-1")).toBe(false);
    }, 30_000);

    it("sends no footer when /abort has already marked a delivered turn footerless", async () => {
      const { api, summaryAggregator } = await setup({ startAssistantRun: true });

      emitSessionBusy(summaryAggregator);
      await answerTurn(api, summaryAggregator);
      activeContainer.assistantRunState.suppressFooter("session-1");
      emitSessionIdle(summaryAggregator, { interrupted: true, reason: "user" });
      await settle();

      expect(findFooterCalls(api)).toHaveLength(0);
      expect(activeContainer.assistantRunState.hasRun("session-1")).toBe(false);
    }, 30_000);

    it("sends no footer when a permission reject ends a delivered turn", async () => {
      const { api, summaryAggregator } = await setup();

      emitSessionBusy(summaryAggregator);
      await answerTurn(api, summaryAggregator);
      summaryAggregator.processEvent({
        type: "permission.replied",
        properties: { sessionID: "session-1", requestID: "perm-1", reply: "reject" },
      } as unknown as Event);
      emitSessionIdle(summaryAggregator, { interrupted: true, reason: "user" });
      await settle();

      expect(findFooterCalls(api)).toHaveLength(0);
    }, 30_000);

    it("sends no footer when a shutdown idle arrives before the reconnect clear", async () => {
      const { api, summaryAggregator } = await setup();

      emitSessionBusy(summaryAggregator);
      await answerTurn(api, summaryAggregator);
      emitSessionIdle(summaryAggregator, { interrupted: true, reason: "shutdown" });
      await settle();

      expect(findFooterCalls(api)).toHaveLength(0);
      expect(activeContainer.assistantRunState.hasRun("session-1")).toBe(false);
    }, 30_000);

    it("still sends the footer of a bot run stopped from an attached client", async () => {
      const { api, summaryAggregator } = await setup({ startAssistantRun: true });

      emitSessionBusy(summaryAggregator);
      await answerTurn(api, summaryAggregator);
      emitSessionIdle(summaryAggregator, { interrupted: true, reason: "user" });

      await vi.waitFor(
        () => {
          expect(findFooterCalls(api)).toHaveLength(1);
        },
        { timeout: STREAM_WAIT_TIMEOUT_MS },
      );
      expect(String(findFooterCalls(api)[0]?.[1])).toMatch(/interrupted|прерван/);
    }, 30_000);

    it("forgets the running turn when the event stream reconnects", async () => {
      const { summaryAggregator } = await setup();
      const onReconnect = mocked.subscribeToEvents.mock.calls.at(-1)?.[2] as (info: {
        serverRestarted: boolean | null;
      }) => void;

      emitSessionBusy(summaryAggregator);
      onReconnect({ serverRestarted: null });

      expect(activeContainer.summaryAggregator.getLiveTurnStartedAt("session-1")).toBeNull();
    }, 30_000);

    it("opens no run for a reply that completes after its turn went idle", async () => {
      const { api, summaryAggregator } = await setup();

      emitSessionBusy(summaryAggregator);
      emitSessionIdle(summaryAggregator);
      await answerTurn(api, summaryAggregator);
      emitSessionIdle(summaryAggregator);
      await settle();

      expect(findFooterCalls(api)).toHaveLength(0);
      expect(activeContainer.assistantRunState.hasRun("session-1")).toBe(false);
    }, 30_000);
  });

  describe("streaming mode switching", () => {
    it("keeps the new session's capture while a session-pick clear is deferred", async () => {
      const { api } = await setupService({ responseStreamingMode: "off" });
      const { summaryAggregator } = activeContainer;
      const settingsStore = await import("../../../src/app/stores/settings-store.js");
      summaryAggregator.setSession("previous-session");
      const hold = summaryAggregator.holdOutbound();
      summaryAggregator.setSession("session-1");
      emitAssistantMessage(summaryAggregator, "new-answer");
      emitAssistantTextPart(summaryAggregator, "New session reply", "new-answer");

      settingsStore.setResponseStreamingMode("edit");
      await summaryAggregator.drainOutbound(0, hold);
      await settle();
      expect(countTelegramWrites(api)).toBe(0);
      expect(hasActiveStream("session-1")).toBe(true);

      emitAssistantCompleted(summaryAggregator, "new-answer");
      await vi.waitFor(() =>
        expect(collectSentTexts(api)).toEqual(["New session reply"]),
      );
    });

    it("keeps an Off answer final-only after a switch, and streams the next answer", async () => {
      const { api, summaryAggregator } = await setupService({ responseStreamingMode: "off" });
      const settingsStore = await import("../../../src/app/stores/settings-store.js");

      // The assistant message has started but hasn't produced text yet.
      settingsStore.setResponseStreamingMode("edit");
      emitAssistantTextPart(summaryAggregator, "Hidden partial");
      await settle();
      expect(hasActiveStream("session-1")).toBe(true);
      expect(countTelegramWrites(api)).toBe(0);

      emitAssistantTextPart(summaryAggregator, "Complete Off answer");
      emitAssistantCompleted(summaryAggregator);
      await vi.waitFor(() => {
        expect(collectSentTexts(api)).toEqual(["Complete Off answer"]);
        expect(hasActiveStream("session-1")).toBe(false);
      });

      emitAssistantMessage(summaryAggregator, "message-2");
      emitAssistantTextPart(summaryAggregator, "Visible Edit partial", "message-2");
      await vi.waitFor(() => {
        expect(collectSentTexts(api)).toEqual(["Complete Off answer", "Visible Edit partial"]);
      }, { timeout: STREAM_WAIT_TIMEOUT_MS });
    });

    it("finishes an answer with the streamer it was started with after a switch to draft", async () => {
      const { api, summaryAggregator } = await setupService({ responseStreamingMode: "edit" });
      const settingsStore = await import("../../../src/app/stores/settings-store.js");

      emitAssistantTextPart(summaryAggregator, "Partial answer");
      await vi.waitFor(
        () => {
          expect(api.sendMessage).toHaveBeenCalledTimes(1);
        },
        { timeout: STREAM_WAIT_TIMEOUT_MS },
      );

      settingsStore.setResponseStreamingMode("draft");
      emitAssistantTextPart(summaryAggregator, "Partial answer, now complete");
      emitAssistantCompleted(summaryAggregator);
      await vi.waitFor(
        () => {
          expect(collectSentTexts(api).at(-1)).toBe("Partial answer, now complete");
        },
        { timeout: STREAM_WAIT_TIMEOUT_MS },
      );

      expect(api.sendMessageDraft).not.toHaveBeenCalled();
      expect(api.sendMessage).toHaveBeenCalledTimes(1);
    }, 30_000);

    it("finishes a draft answer through the draft streamer after a switch to edit", async () => {
      const { api, summaryAggregator } = await setupService({ responseStreamingMode: "draft" });
      const settingsStore = await import("../../../src/app/stores/settings-store.js");

      emitAssistantTextPart(summaryAggregator, "Partial answer");
      await vi.waitFor(
        () => {
          expect(api.sendMessageDraft).toHaveBeenCalled();
        },
        { timeout: STREAM_WAIT_TIMEOUT_MS },
      );
      expect(api.sendMessage).not.toHaveBeenCalled();

      settingsStore.setResponseStreamingMode("edit");
      emitAssistantTextPart(summaryAggregator, "Partial answer, now complete");
      emitAssistantCompleted(summaryAggregator);
      await vi.waitFor(
        () => {
          expect(api.sendMessage).toHaveBeenCalledTimes(1);
        },
        { timeout: STREAM_WAIT_TIMEOUT_MS },
      );

      // The draft is persisted with a real message, never edited in place.
      expect(api.editMessageText).not.toHaveBeenCalled();
      expect(defined(api.sendMessage.mock.calls[0]?.[1])).toBe("Partial answer, now complete");
    }, 30_000);
  });

  describe("Off reply lifecycle", () => {
    it.each([true, false])("does not duplicate a held reply or suppress a different one (replayed=%s)", async (replayed) => {
      const { api, summaryAggregator } = await setupService({ responseStreamingMode: "off", showAssistantRunFooter: false });
      const { summaryAggregator: outbound } = activeContainer;
      const hold = outbound.holdOutbound();
      emitAssistantTextPart(summaryAggregator, "First reply");
      emitAssistantCompleted(summaryAggregator);
      if (replayed) {
        outbound.markAssistantReplyReplayed("session-1", "message-1");
      }

      emitAssistantMessage(summaryAggregator, "message-2");
      emitAssistantTextPart(summaryAggregator, "Next reply", "message-2");
      emitAssistantCompleted(summaryAggregator, "message-2");
      await outbound.drainOutbound(0, hold);

      await vi.waitFor(() => expect(collectSentTexts(api)).toEqual(replayed ? ["Next reply"] : ["First reply", "Next reply"]));
    });

    it("sends each completed reply before idle and does not publish a failed step", async () => {
      const { api, summaryAggregator } = await setupService({
        responseStreamingMode: "off",
        showAssistantRunFooter: true,
        startAssistantRun: true,
      });
      emitAssistantTextPart(summaryAggregator, "First complete reply");
      emitAssistantCompleted(summaryAggregator);
      await vi.waitFor(() => expect(collectSentTexts(api)).toEqual(["First complete reply"]));

      emitAssistantMessage(summaryAggregator, "message-2");
      emitAssistantTextPart(summaryAggregator, "Second complete reply", "message-2");
      emitAssistantCompleted(summaryAggregator, "message-2");
      await vi.waitFor(() =>
        expect(collectSentTexts(api)).toEqual(["First complete reply", "Second complete reply"]),
      );

      emitAssistantMessage(summaryAggregator, "message-3");
      emitAssistantTextPart(summaryAggregator, "Unfinished reply", "message-3");
      emitAssistantCompleted(summaryAggregator, "message-3", true);
      emitSessionError(summaryAggregator, "Provider failed");
      await vi.waitFor(() =>
        expect(collectSentTexts(api).at(-1)).toContain("Provider failed"),
      );

      expect(collectSentTexts(api)).toHaveLength(3);
      expect(api.sendMessageDraft).not.toHaveBeenCalled();
      expect(api.editMessageText).not.toHaveBeenCalled();
      expect(findFooterCalls(api)).toHaveLength(0);
    });

    it("does not revive interrupted text after switching modes and receiving late events", async () => {
      const { api, summaryAggregator } = await setupService({ responseStreamingMode: "off" });
      const settingsStore = await import("../../../src/app/stores/settings-store.js");
      emitAssistantTextPart(summaryAggregator, "Unfinished reply");
      emitSessionIdle(summaryAggregator, { interrupted: true, reason: "user" });
      settingsStore.setResponseStreamingMode("draft");

      emitAssistantTextPart(summaryAggregator, "Late unfinished snapshot");
      emitAssistantCompleted(summaryAggregator);
      await settle();

      expect(countTelegramWrites(api)).toBe(0);
      expect(hasActiveStream("session-1")).toBe(false);
    });
  });

  describe("runtime state teardown", () => {
    it("clearRuntimeState drops active assistant streams and runs", async () => {
      const { summaryAggregator, service } = await setupService({ startAssistantRun: true });
      const { assistantRunState } = activeContainer;

      emitAssistantTextPart(summaryAggregator, "Answer");
      await settle();
      expect(hasActiveStream("session-1")).toBe(true);

      service.clearRuntimeState("test_clear");

      expect(hasActiveStream("session-1")).toBe(false);
      expect(assistantRunState.finishRun("session-1", "assertion")).toBeNull();
    });

    it("clearRuntimeState can be invoked without a method receiver", async () => {
      const { summaryAggregator, service } = await setupService({ startAssistantRun: true });
      const { assistantRunState } = activeContainer;

      emitAssistantTextPart(summaryAggregator, "Answer");
      await settle();
      expect(hasActiveStream("session-1")).toBe(true);

      const clearRuntimeState = service.clearRuntimeState;
      clearRuntimeState("test_unbound_clear");

      expect(hasActiveStream("session-1")).toBe(false);
      expect(assistantRunState.finishRun("session-1", "assertion")).toBeNull();
    });

    it("clearRuntimeState stops the elapsed-time timers of running tools", async () => {
      const { api, summaryAggregator, service } = await setupService();

      vi.useFakeTimers({
        toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
      });
      emitBashTool(summaryAggregator, "running");
      await vi.advanceTimersByTimeAsync(29_000);
      const writesBefore = collectSentTexts(api).length;
      expect(writesBefore).toBeGreaterThan(0);

      service.clearRuntimeState("test_clear");
      await vi.advanceTimersByTimeAsync(120_000);

      expect(collectSentTexts(api)).toHaveLength(writesBefore);
    });

    it("cleanup stops event listening and detaches the Telegram context", async () => {
      const { api, summaryAggregator, service } = await setupService();

      emitBashTool(summaryAggregator, "completed");
      await vi.waitFor(
        () => {
          expect(countTelegramWrites(api)).toBeGreaterThan(0);
        },
        { timeout: STREAM_WAIT_TIMEOUT_MS },
      );
      const writesBefore = countTelegramWrites(api);
      mocked.stopEventListening.mockClear();

      service.cleanup("test_cleanup");

      expect(mocked.stopEventListening).toHaveBeenCalledTimes(1);

      // The aggregator lost its session with the cleanup, so replaying the same
      // stream cannot reach Telegram anymore.
      emitAssistantMessage(summaryAggregator);
      emitAssistantTextPart(summaryAggregator, "Answer");
      emitBashTool(summaryAggregator, "completed");
      await settle();

      expect(countTelegramWrites(api)).toBe(writesBefore);
    }, 30_000);
  });

  describe("raw event routing", () => {
    const busyEvents: Record<string, unknown>[] = [
      {
        type: "message.updated",
        properties: { info: { id: "m-9", sessionID: "session-9", role: "assistant", time: {} } },
      },
      { type: "message.part.updated", properties: { part: { sessionID: "session-9" } } },
      { type: "message.part.delta", properties: { sessionID: "session-9" } },
      { type: "question.asked", properties: { sessionID: "session-9" } },
      { type: "permission.asked", properties: { sessionID: "session-9" } },
      { type: "session.status", properties: { sessionID: "session-9", status: { type: "busy" } } },
    ];

    const idleEvents: Record<string, unknown>[] = [
      {
        type: "message.updated",
        properties: {
          info: { id: "m-9", sessionID: "session-9", role: "assistant", time: { completed: 2 } },
        },
      },
      { type: "session.idle", properties: { sessionID: "session-9" } },
      { type: "session.status", properties: { sessionID: "session-9", status: { type: "idle" } } },
    ];

    it("reconciles the attached session on a heartbeat from the global stream", async () => {
      await setupService();
      activeContainer.attachManager.attach("session-1", "D:/repo");

      getEventDispatcher()({ type: "server.heartbeat", properties: {} }, "D:/other");

      expect(mocked.reconcileBusyState).toHaveBeenCalledWith("D:/repo", expect.anything());
    });

    it("marks the attached session busy while the agent is working", async () => {
      await setupService();
      const { attachManager } = activeContainer;
      const dispatch = getEventDispatcher();

      for (const event of busyEvents) {
        attachManager.attach("session-9", "D:/repo");
        dispatch(event);
        await settle(1);

        expect(attachManager.isBusy(), `event ${event.type} should mark busy`).toBe(true);
      }
    });

    it("leaves the attached session idle for events that report no work", async () => {
      await setupService();
      const { attachManager } = activeContainer;
      const dispatch = getEventDispatcher();

      for (const event of idleEvents) {
        attachManager.attach("session-9", "D:/repo");
        dispatch(event);
        await settle(1);

        expect(attachManager.isBusy(), `event ${event.type} should not mark busy`).toBe(false);
      }
    });

    it("ignores progress events belonging to another session", async () => {
      await setupService();
      const { attachManager } = activeContainer;
      attachManager.attach("session-9", "D:/repo");

      getEventDispatcher()({
        type: "message.part.updated",
        properties: { part: { sessionID: "session-other" } },
      });
      await settle(1);

      expect(attachManager.isBusy()).toBe(false);
    });

    async function setupBackgroundNoticeService() {
      const { api } = await setupService();
      const { setCurrentProject } = await import("../../../src/app/stores/settings-store.js");
      setCurrentProject({ id: "project-1", name: "repo", worktree: "D:/repo" });
      return { api, dispatch: getEventDispatcher() };
    }

    it("announces a background root session that finished answering", async () => {
      const { api, dispatch } = await setupBackgroundNoticeService();
      mocked.getSession.mockResolvedValue({
        data: { id: "session-9", title: "Background work", directory: "D:/repo" },
      });

      dispatch({
        type: "session.created",
        properties: { info: { id: "session-9", title: "Background work" } },
      });
      dispatch({
        type: "message.updated",
        properties: {
          info: { id: "m-9", sessionID: "session-9", role: "assistant", time: { completed: 2 } },
        },
      });
      dispatch({ type: "session.idle", properties: { sessionID: "session-9" } });

      await vi.waitFor(() => {
        expect(api.sendMessage).toHaveBeenCalledTimes(1);
      });
      expect(defined(api.sendMessage.mock.calls[0]?.[1])).toContain("[repo] Background work");
      expect(defined(api.sendMessage.mock.calls[0])[2]).toHaveProperty("reply_markup");
    });

    it("delivers a worktree reply when selection clears between completion and idle", async () => {
      const { api, service } = await setupService();
      const { setCurrentProject, clearProject, clearSession } =
        await import("../../../src/app/stores/settings-store.js");
      setCurrentProject({ id: "project-1", name: "repo", worktree: "D:/repo" });
      const directory = "D:/worktrees/linked";
      mocked.getSession.mockResolvedValue({
        data: { id: "session-9", title: "Background work", directory },
      });
      const [completed, idle] = idleEvents;
      getEventDispatcher()(completed, directory);

      clearSession();
      clearProject();
      await service.ensureEventSubscription();
      getEventDispatcher()(idle, directory);
      getEventDispatcher()(completed, directory);
      getEventDispatcher()(idle, directory);

      await vi.waitFor(() => expect(api.sendMessage).toHaveBeenCalledTimes(1));
      expect(defined(api.sendMessage.mock.calls[0]?.[1])).toContain("[linked] Background work");
      expect(mocked.getSession).toHaveBeenCalledExactlyOnceWith({ sessionID: "session-9", directory });
    });

    it.each(["before sending", "during an accepted send"])(
      "hands off a followed reply only if it did not reach Telegram after switching %s",
      async (timing) => {
        const { api, service, summaryAggregator } = await setupService({
          responseStreamingMode: "off",
        });
        const { setCurrentProject, clearSession, setSessionReplyReadState, getSessionReplyReadState } =
          await import("../../../src/app/stores/settings-store.js");
        await setSessionReplyReadState({ baselineAt: 1, sessions: { "session-1": { subscriptions: [{ after: null }] } } });
        mocked.getSession.mockResolvedValue({
          data: { id: "session-1", title: "Test session", directory: "D:/repo" },
        });
        const completeLiveSend = timing === "during an accepted send";
        let acceptSend!: (value: { message_id: number }) => void;
        if (completeLiveSend) {
          api.sendMessage.mockReturnValueOnce(new Promise((resolve) => { acceptSend = resolve; }));
        }
        emitAssistantTextPart(summaryAggregator, "Foreground answer");
        const completedAt = Date.now();
        getEventDispatcher()({
          type: "message.updated",
          properties: {
            info: {
              id: "message-1", sessionID: "session-1", role: "assistant",
              time: { completed: completedAt },
            },
          },
        });
        if (completeLiveSend) await vi.waitFor(() => expect(api.sendMessage).toHaveBeenCalledOnce());

        clearSession();
        setCurrentProject({ id: "other", name: "other", worktree: "D:/other" });
        summaryAggregator.setSession("new-session");
        await service.ensureEventSubscription("D:/other");
        getEventDispatcher()({ type: "session.idle", properties: { sessionID: "session-1" } });
        if (completeLiveSend) {
          await settle();
          expect(api.sendMessage).toHaveBeenCalledOnce();
          acceptSend({ message_id: 100 });
          await vi.waitFor(() => {
            expect(getSessionReplyReadState()?.sessions["session-1"]).toEqual({ readAt: completedAt });
          });
        } else {
          await vi.waitFor(() => expect(api.sendMessage).toHaveBeenCalledOnce());
          expect(getSessionReplyReadState()?.sessions["session-1"]).toEqual({ subscriptions: [{ after: null }] });
        }
        await settle();

        expect(api.sendMessage).toHaveBeenCalledOnce();
        expect(defined(api.sendMessage.mock.calls[0]?.[1])).toContain(
          completeLiveSend ? "Foreground answer" : "[repo] Test session",
        );
      },
    );

    it.each(["full text", "prefix only"])(
      "checks what Edit streaming actually delivered before switching (%s)",
      async (streamed) => {
        const { api, service, summaryAggregator } = await setupService({
          responseStreamingMode: "edit",
        });
        const { clearSession, setSessionReplyReadState, getSessionReplyReadState } =
          await import("../../../src/app/stores/settings-store.js");
        await setSessionReplyReadState({ baselineAt: 1, sessions: { "session-1": { subscriptions: [{ after: null }] } } });
        mocked.getSession.mockResolvedValue({
          data: { id: "session-1", title: "Test session", directory: "D:/repo" },
        });
        const answer = "Complete foreground answer";
        const fullTextShown = streamed === "full text";
        emitAssistantTextPart(summaryAggregator, fullTextShown ? answer : "Complete foreground");
        await vi.waitFor(() => expect(api.sendMessage).toHaveBeenCalledOnce(), {
          timeout: STREAM_WAIT_TIMEOUT_MS,
        });

        // The final edit itself is held and gets dropped by the selection change.
        activeContainer.summaryAggregator.holdOutbound();
        if (!fullTextShown) emitAssistantTextPart(summaryAggregator, answer);
        const completedAt = Date.now();
        getEventDispatcher()({
          type: "message.updated",
          properties: {
            info: {
              id: "message-1", sessionID: "session-1", role: "assistant",
              time: { completed: completedAt },
            },
          },
        });
        clearSession();
        summaryAggregator.setSession("new-session");
        await service.ensureEventSubscription("D:/other");
        getEventDispatcher()({ type: "session.idle", properties: { sessionID: "session-1" } });

        if (fullTextShown) {
          await vi.waitFor(() => {
            expect(getSessionReplyReadState()?.sessions["session-1"]).toEqual({ readAt: completedAt });
          });
        } else {
          await vi.waitFor(() => expect(api.sendMessage).toHaveBeenCalledTimes(2));
        }
        await settle();
        expect(api.sendMessage).toHaveBeenCalledTimes(fullTextShown ? 1 : 2);
        if (!fullTextShown) {
          expect(defined(api.sendMessage.mock.calls[1]?.[1])).toContain("[repo] Test session");
          expect(getSessionReplyReadState()?.sessions["session-1"]).toEqual({ subscriptions: [{ after: null }] });
        }
      },
      30_000,
    );

    it("does not announce a subagent whose parent was missing from the event stream", async () => {
      const { api, dispatch } = await setupBackgroundNoticeService();
      mocked.getSession.mockResolvedValue({
        data: { id: "session-9", parentID: "session-1", title: "Subagent", directory: "D:/repo" },
      });

      dispatch({
        type: "session.updated",
        properties: { info: { id: "session-9", title: "Subagent", directory: "D:/repo" } },
      });
      for (const event of idleEvents) dispatch(event);

      await vi.waitFor(() => expect(mocked.getSession).toHaveBeenCalledOnce());
      expect(api.sendMessage).not.toHaveBeenCalled();
    });

    it("labels an untitled background session as a new session, never by its id", async () => {
      const { api, dispatch } = await setupBackgroundNoticeService();
      mocked.getSession.mockResolvedValue({
        data: { id: "bg-session-123456", title: "", directory: "D:/repo" },
      });

      dispatch({
        type: "message.updated",
        properties: {
          info: {
            id: "m-9",
            sessionID: "bg-session-123456",
            role: "assistant",
            time: { completed: 2 },
          },
        },
      });
      dispatch({ type: "session.idle", properties: { sessionID: "bg-session-123456" } });

      await vi.waitFor(() => {
        expect(api.sendMessage).toHaveBeenCalledTimes(1);
      });
      expect(defined(api.sendMessage.mock.calls[0]?.[1])).toContain(
        "[repo] new session",
      );
      expect(defined(api.sendMessage.mock.calls[0]?.[1])).not.toContain("bg-session");
    });
  });

  describe("session errors and retries", () => {
    it("reports the session error and releases the run", async () => {
      const { api, summaryAggregator } = await setupService({ startAssistantRun: true });
      const { foregroundSessionState, assistantRunState } = activeContainer;
      foregroundSessionState.markBusy("session-1", "D:/repo");

      emitSessionError(summaryAggregator, "provider exploded");

      await vi.waitFor(() => {
        expect(api.sendMessage).toHaveBeenCalledTimes(1);
      });
      expect(defined(api.sendMessage.mock.calls[0]?.[1])).toContain("provider exploded");
      expect(foregroundSessionState.isBusy()).toBe(false);
      expect(assistantRunState.finishRun("session-1", "assertion")).toBeNull();
    });

    it("stays silent for the error that follows a user-requested abort", async () => {
      const { api, summaryAggregator } = await setupService();
      const { markUserAbortRequested } = await import("../../../src/app/managers/abort-suppression-manager.js");
      const { foregroundSessionState } = activeContainer;
      foregroundSessionState.markBusy("session-1", "D:/repo");
      markUserAbortRequested("session-1");

      emitSessionError(summaryAggregator, "Aborted");

      await vi.waitFor(() => {
        expect(foregroundSessionState.isBusy()).toBe(false);
      });
      expect(api.sendMessage).not.toHaveBeenCalled();
    });

    it("truncates an oversized session error", async () => {
      const { api, summaryAggregator } = await setupService();

      emitSessionError(summaryAggregator, "x".repeat(5000));

      await vi.waitFor(() => {
        expect(api.sendMessage).toHaveBeenCalledTimes(1);
      });
      const text = String(defined(api.sendMessage.mock.calls[0]?.[1]));
      expect(text).toContain("...");
      expect(text.length).toBeLessThan(3700);
    });

    it("streams a retry notice while the provider is backing off", async () => {
      const { api, summaryAggregator } = await setupService();

      summaryAggregator.processEvent({
        type: "session.status",
        properties: {
          sessionID: "session-1",
          status: { type: "retry", attempt: 2, message: "rate limited", next: Date.now() + 1000 },
        },
      } as unknown as Event);

      await vi.waitFor(
        () => {
          expect(collectSentTexts(api).some((text) => text.includes("rate limited"))).toBe(true);
        },
        { timeout: STREAM_WAIT_TIMEOUT_MS },
      );
    }, 30_000);

    it.each(["edit", "off"] as const)("releases the session when the final %s answer cannot be delivered", async (mode) => {
      const { api, summaryAggregator } = await setupService({
        startAssistantRun: true,
        responseStreamingMode: mode,
      });
      const { foregroundSessionState, assistantRunState } = activeContainer;
      const { telegramOutageNoticeService } = await import(
        "../../../src/app/services/telegram-outage-notice-service.js"
      );
      foregroundSessionState.markBusy("session-1", "D:/repo");
      const clearSpy = vi.spyOn(summaryAggregator as unknown as { clear(): void }, "clear");
      const markSpy = vi.spyOn(telegramOutageNoticeService, "markAssistantReplyUndelivered");
      api.sendMessage.mockRejectedValue(new Error("telegram unreachable"));
      api.editMessageText.mockRejectedValue(new Error("telegram unreachable"));

      emitAssistantTextPart(summaryAggregator, "Answer");
      emitAssistantCompleted(summaryAggregator);

      await vi.waitFor(
        () => {
          expect(foregroundSessionState.isBusy()).toBe(false);
        },
        { timeout: STREAM_WAIT_TIMEOUT_MS },
      );
      expect(assistantRunState.finishRun("session-1", "assertion")).toBeNull();
      expect(clearSpy).not.toHaveBeenCalled();
      expect(markSpy).toHaveBeenCalled();
      expect(api.sendMessage.mock.calls.filter((call) => call[1] === "Answer")).toHaveLength(1);
    }, 30_000);
  });

  describe("assistant stream resilience", () => {
    it("keeps streaming after Telegram reports an edit as unmodified", async () => {
      const { api, summaryAggregator } = await setupService({ responseStreamingMode: "edit" });

      emitAssistantTextPart(summaryAggregator, "Answer");
      await vi.waitFor(
        () => {
          expect(api.sendMessage).toHaveBeenCalledTimes(1);
        },
        { timeout: STREAM_WAIT_TIMEOUT_MS },
      );

      api.editMessageText.mockRejectedValueOnce(new Error("Bad Request: message is not modified"));
      emitAssistantTextPart(summaryAggregator, "Answer with more");
      await vi.waitFor(
        () => {
          expect(api.editMessageText).toHaveBeenCalledTimes(1);
        },
        { timeout: STREAM_WAIT_TIMEOUT_MS },
      );

      emitAssistantTextPart(summaryAggregator, "Answer with even more");
      emitAssistantCompleted(summaryAggregator);
      await vi.waitFor(
        () => {
          expect(collectSentTexts(api).at(-1)).toBe("Answer with even more");
        },
        { timeout: STREAM_WAIT_TIMEOUT_MS },
      );

      // A broken stream would be torn down and resent as a fresh message.
      expect(api.sendMessage).toHaveBeenCalledTimes(1);
      expect(api.deleteMessage).not.toHaveBeenCalled();
    }, 30_000);

    it("notifies the user about input typed outside Telegram", async () => {
      const { api, summaryAggregator } = await setupService();

      emitExternalUserMessage(summaryAggregator, "typed in the terminal");

      await vi.waitFor(() => {
        expect(api.sendMessage).toHaveBeenCalledTimes(1);
      });
      expect(String(defined(api.sendMessage.mock.calls[0]?.[1]))).toContain("typed in the terminal");
      expect(api.sendMessage.mock.calls[0]?.[2]).toMatchObject({ disable_notification: true });
    });

    it("stays silent about input the bot itself sent", async () => {
      const { api, summaryAggregator } = await setupService();
      const { externalUserInputSuppressionManager } = activeContainer;
      externalUserInputSuppressionManager.register("session-1", "sent from Telegram");

      emitExternalUserMessage(summaryAggregator, "sent from Telegram");
      await settle();

      expect(api.sendMessage).not.toHaveBeenCalled();
    });
  });

  describe("prompt picked up from the OpenCode V2 inbox", () => {
    async function mirrorInboxPrompt(
      delivery: "steer" | "queue",
      options: { responseMode?: "text_only" | "text_and_tts" } = {},
    ): Promise<void> {
      const { promptQueue } = await import("../../../src/app/managers/prompt-queue-manager.js");
      promptQueue.confirmReservation(promptQueue.reserve()!, {
        displayText: "photo caption",
        ...(options.responseMode ? { responseMode: options.responseMode } : {}),
        inbox: {
          sessionId: "session-1",
          inboxId: "user-message-1",
          delivery,
          ...(options.responseMode ? { responseMode: options.responseMode } : {}),
        },
      });
    }

    it("drops the button and quotes a steered prompt inside the running run", async () => {
      const { api, summaryAggregator } = await setupService({
        startAssistantRun: true,
        showAssistantRunFooter: true,
      });
      await mirrorInboxPrompt("steer");
      const { promptQueue } = await import("../../../src/app/managers/prompt-queue-manager.js");

      emitExternalUserMessage(summaryAggregator, "See attached file");
      await vi.waitFor(
        () => {
          expect(api.sendMessage).toHaveBeenCalledWith(
            expect.any(Number),
            expect.stringContaining("photo caption"),
            expect.objectContaining({ disable_notification: true }),
          );
        },
        { timeout: STREAM_WAIT_TIMEOUT_MS },
      );

      expect(promptQueue.size()).toBe(0);
      expect(collectSentTexts(api).some((text) => text.includes("See attached file"))).toBe(false);
      expect(findFooterCalls(api)).toHaveLength(0);
      expect(activeContainer.assistantRunState.hasRun("session-1")).toBe(true);
    }, 30_000);

    it("closes the answered run with its footer and opens a new one for a queued prompt", async () => {
      const { api, summaryAggregator } = await setupService({
        startAssistantRun: true,
        showAssistantRunFooter: true,
      });
      await mirrorInboxPrompt("queue");
      const { assistantRunState } = activeContainer;
      assistantRunState.markResponseCompleted("session-1", {
        agent: "test-agent",
        providerID: "test-provider",
        modelID: "test-model",
      });

      emitExternalUserMessage(summaryAggregator, "Next task");
      await vi.waitFor(
        () => {
          expect(api.sendMessage).toHaveBeenCalledWith(
            expect.any(Number),
            expect.stringContaining("photo caption"),
            expect.objectContaining({ disable_notification: true }),
          );
        },
        { timeout: STREAM_WAIT_TIMEOUT_MS },
      );

      expect(findFooterCalls(api)).toHaveLength(1);
      expect(findFooterCalls(api)[0]?.[2]).not.toHaveProperty("disable_notification");
      expect(assistantRunState.hasRun("session-1")).toBe(true);
      expect(assistantRunState.isResponseCompleted("session-1")).toBe(false);
      expect(activeContainer.foregroundSessionState.isBusy()).toBe(true);
    }, 30_000);

    it("keeps a step that arrives before the queued pickup callback off the closed run", async () => {
      const { api, summaryAggregator } = await setupService({
        startAssistantRun: true,
        showAssistantRunFooter: true,
      });
      await mirrorInboxPrompt("queue");
      const { assistantRunState } = activeContainer;
      assistantRunState.markResponseCompleted("session-1", {
        agent: "test-agent",
        providerID: "test-provider",
        modelID: "test-model",
      });

      emitExternalUserMessage(summaryAggregator, "Next task");
      summaryAggregator.processEvent({
        type: "message.updated",
        properties: {
          info: {
            id: "next-step",
            sessionID: "session-1",
            role: "assistant",
            agent: "test-agent",
            providerID: "test-provider",
            modelID: "test-model",
            time: { created: 1, streamed: 1_000, completed: 1_000 },
            tokens: { input: 0, output: 50, reasoning: 0, cache: { read: 0, write: 0 } },
          },
        },
      } as unknown as Event);

      await vi.waitFor(
        () => {
          expect(findFooterCalls(api)).toHaveLength(1);
        },
        { timeout: STREAM_WAIT_TIMEOUT_MS },
      );

      expect(String(findFooterCalls(api)[0]?.[1])).not.toContain("tok/s");
      expect(assistantRunState.finishRun("session-1", "test")?.steps.map((step) => step.messageID)).toEqual([
        "next-step",
      ]);
    }, 30_000);

    it("keeps a steered follow-up's step on the same run", async () => {
      const { api, summaryAggregator } = await setupService({
        startAssistantRun: true,
        showAssistantRunFooter: true,
      });
      await mirrorInboxPrompt("steer");
      const { assistantRunState } = activeContainer;
      assistantRunState.markResponseCompleted("session-1", {
        agent: "test-agent",
        providerID: "test-provider",
        modelID: "test-model",
      });

      emitExternalUserMessage(summaryAggregator, "Keep going");
      summaryAggregator.processEvent({
        type: "message.updated",
        properties: {
          info: {
            id: "steer-step",
            sessionID: "session-1",
            role: "assistant",
            time: { created: 1, streamed: 1_000, completed: 1_000 },
            tokens: { input: 0, output: 50, reasoning: 0, cache: { read: 0, write: 0 } },
          },
        },
      } as unknown as Event);
      await settle();

      expect(findFooterCalls(api)).toHaveLength(0);
      expect(assistantRunState.finishRun("session-1", "test")?.steps.map((step) => step.messageID)).toContain(
        "steer-step",
      );
    }, 30_000);

    it("opens a steered prompt's own run in place of a turn the bot did not start", async () => {
      const { summaryAggregator } = await setupService({ showAssistantRunFooter: true });
      const { assistantRunState, foregroundSessionState } = activeContainer;
      assistantRunState.startObservedRun("session-1", Date.now());
      await mirrorInboxPrompt("steer");

      emitExternalUserMessage(summaryAggregator, "Hi");
      await vi.waitFor(
        () => {
          expect(assistantRunState.hasBotRun("session-1")).toBe(true);
        },
        { timeout: STREAM_WAIT_TIMEOUT_MS },
      );

      expect(foregroundSessionState.isBusy()).toBe(true);
    }, 30_000);

    it("closes a turn the bot did not start with its footer before a queued prompt", async () => {
      const { api, summaryAggregator } = await setupService({ showAssistantRunFooter: true });
      const { assistantRunState } = activeContainer;
      assistantRunState.startObservedRun("session-1", Date.now());
      assistantRunState.markResponseCompleted("session-1", {
        agent: "test-agent",
        providerID: "test-provider",
        modelID: "test-model",
      });
      await mirrorInboxPrompt("queue");

      emitExternalUserMessage(summaryAggregator, "Next task");
      await vi.waitFor(
        () => {
          expect(assistantRunState.hasBotRun("session-1")).toBe(true);
        },
        { timeout: STREAM_WAIT_TIMEOUT_MS },
      );

      expect(findFooterCalls(api)).toHaveLength(1);
      expect(assistantRunState.isResponseCompleted("session-1")).toBe(false);
    }, 30_000);


    it("clears inbox id suppression on pickup and still quotes a same-text TUI message", async () => {
      const { api, summaryAggregator } = await setupService({ startAssistantRun: true });
      const suppression = activeContainer.externalUserInputSuppressionManager;
      suppression.registerInbox("session-1", "user-message-1");
      await mirrorInboxPrompt("steer", { responseMode: "text_only" });

      emitExternalUserMessage(summaryAggregator, "photo caption", "user-message-1");
      await vi.waitFor(
        () => {
          expect(api.sendMessage).toHaveBeenCalledWith(
            expect.any(Number),
            expect.stringContaining("photo caption"),
            expect.objectContaining({ disable_notification: true }),
          );
        },
        { timeout: STREAM_WAIT_TIMEOUT_MS },
      );
      expect(suppression.consumeInbox("session-1", "user-message-1")).toBe(false);

      const quotesBefore = api.sendMessage.mock.calls.length;
      emitExternalUserMessage(summaryAggregator, "photo caption", "tui-message-2");
      await vi.waitFor(() => expect(api.sendMessage.mock.calls.length).toBeGreaterThan(quotesBefore), {
        timeout: STREAM_WAIT_TIMEOUT_MS,
      });
      expect(String(api.sendMessage.mock.calls.at(-1)?.[1])).toContain("photo caption");
    }, 30_000);

    it("quotes a same-text TUI message while a bot inbox admission is pending", async () => {
      const { api, summaryAggregator } = await setupService();
      activeContainer.externalUserInputSuppressionManager.registerInbox(
        "session-1",
        "bot-inbox-1",
      );

      emitExternalUserMessage(summaryAggregator, "same text", "tui-message-1");
      await vi.waitFor(
        () => {
          expect(api.sendMessage).toHaveBeenCalledWith(
            expect.any(Number),
            expect.stringContaining("same text"),
            expect.objectContaining({ disable_notification: true }),
          );
        },
        { timeout: STREAM_WAIT_TIMEOUT_MS },
      );
      expect(
        activeContainer.externalUserInputSuppressionManager.consumeInbox(
          "session-1",
          "bot-inbox-1",
        ),
      ).toBe(true);
    }, 30_000);

    it("keeps an active steered voice prompt on the running text turn's mode", async () => {
      await setupService({ startAssistantRun: true });
      const promptModule = await import("../../../src/bot/handlers/prompt.js");
      const runToken = activeContainer.assistantRunState.getActiveBotRunToken("session-1")!;
      promptModule.setPromptResponseMode("session-1", "text_only");
      await mirrorInboxPrompt("steer", { responseMode: "text_and_tts" });

      emitExternalUserMessage(activeContainer.summaryAggregator, "voice steer");
      await settle();

      expect(promptModule.getPromptResponseMode("session-1")).toBe("text_only");
      expect(activeContainer.assistantRunState.getActiveBotRunToken("session-1")).toBe(runToken);
      promptModule.clearPromptResponseMode("session-1");
    }, 30_000);

    it("keeps a newer active bot run when a stale steered prompt is picked up", async () => {
      const { api, summaryAggregator } = await setupService({ startAssistantRun: true });
      const promptModule = await import("../../../src/bot/handlers/prompt.js");
      activeContainer.assistantRunState.finishRun("session-1", "session_idle");
      activeContainer.assistantRunState.startRun("session-1", { startedAt: Date.now() });
      const newerToken = activeContainer.assistantRunState.getActiveBotRunToken("session-1")!;
      promptModule.setPromptResponseMode("session-1", "text_and_tts");
      await mirrorInboxPrompt("steer", { responseMode: "text_only" });

      emitExternalUserMessage(summaryAggregator, "steer later");
      await vi.waitFor(
        () => {
          expect(api.sendMessage).toHaveBeenCalledWith(
            expect.any(Number),
            expect.stringContaining("photo caption"),
            expect.objectContaining({ disable_notification: true }),
          );
        },
        { timeout: STREAM_WAIT_TIMEOUT_MS },
      );

      expect(promptModule.getPromptResponseMode("session-1")).toBe("text_and_tts");
      expect(activeContainer.assistantRunState.getActiveBotRunToken("session-1")).toBe(newerToken);
      promptModule.clearPromptResponseMode("session-1");
    }, 30_000);

    it("uses the voice prompt's own mode when its turn ends before pickup", async () => {
      await setupService({ startAssistantRun: true });
      const promptModule = await import("../../../src/bot/handlers/prompt.js");
      const runToken = activeContainer.assistantRunState.getActiveBotRunToken("session-1")!;
      promptModule.setPromptResponseMode("session-1", "text_only");
      await mirrorInboxPrompt("steer", { responseMode: "text_and_tts" });
      activeContainer.assistantRunState.finishRun("session-1", "session_idle");
      promptModule.clearPromptResponseMode("session-1");

      emitExternalUserMessage(activeContainer.summaryAggregator, "voice follow-up");
      await vi.waitFor(
        () => {
          expect(promptModule.getPromptResponseMode("session-1")).toBe("text_and_tts");
        },
        { timeout: STREAM_WAIT_TIMEOUT_MS },
      );
      expect(activeContainer.assistantRunState.getActiveBotRunToken("session-1")).not.toBe(
        runToken,
      );
      promptModule.clearPromptResponseMode("session-1");
    }, 30_000);

    it("remembers a user message that matches no waiting prompt", async () => {
      const { api, summaryAggregator } = await setupService();
      const { promptQueue } = await import("../../../src/app/managers/prompt-queue-manager.js");

      emitExternalUserMessage(summaryAggregator, "From the CLI");
      await vi.waitFor(
        () => {
          expect(collectSentTexts(api).some((text) => text.includes("From the CLI"))).toBe(true);
        },
        { timeout: STREAM_WAIT_TIMEOUT_MS },
      );

      expect(promptQueue.wasInboxIdDelivered("user-message-1")).toBe(true);
    }, 30_000);
  });
});
