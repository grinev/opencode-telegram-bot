import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot, Context } from "grammy";
import type { Event } from "@opencode-ai/sdk/v2";
import { createTestAppContainer } from "../../helpers/app-container.js";
import { deferred } from "../../helpers/deferred.js";
import type { AppContainer } from "../../../src/app/bootstrap/app-container.js";
import { promptQueue } from "../../../src/app/managers/prompt-queue-manager.js";
import { createIncomingPrompt } from "../../../src/app/types/prompt.js";
import { t } from "../../../src/i18n/index.js";
import {
  clearPromptResponseMode,
  getPromptResponseMode,
} from "../../../src/bot/handlers/prompt.js";
import { initializePromptQueueDispatch, tryEnqueuePrompt } from "../../../src/bot/handlers/prompt-queue-dispatch.js";

const mocked = vi.hoisted(() => ({
  submitTracked: vi.fn(),
  subscribeToEvents: vi.fn(),
  stopEventListening: vi.fn(),
}));

vi.mock("../../../src/opencode/client.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../src/opencode/client.js")>();
  return {
    ...actual,
    opencodeServerVersion: "v2",
    submitTrackedV2Prompt: (...args: Parameters<typeof actual.submitTrackedV2Prompt>) =>
      mocked.submitTracked(...args),
    opencodeV2Client: {
      session: { inbox: { list: vi.fn(), cancel: vi.fn(), receipts: vi.fn() } },
    } as never,
  };
});

vi.mock("../../../src/opencode/events.js", () => ({
  subscribeToEvents: mocked.subscribeToEvents,
  stopEventListening: mocked.stopEventListening,
}));

vi.mock("../../../src/app/services/agent-selection-service.js", () => ({
  getStoredAgent: vi.fn(() => "build"),
  resolveProjectAgent: vi.fn(async () => "build"),
}));

vi.mock("../../../src/app/services/model-selection-service.js", () => ({
  getStoredModel: vi.fn(() => ({ providerID: "openai", modelID: "gpt-5", variant: "default" })),
}));

vi.mock("../../../src/app/services/missing-folder-notice-service.js", () => ({
  getMissingFolderNotice: vi.fn(async () => null),
}));

let container: AppContainer;
let service: {
  cleanup(reason: string): void;
  setTelegramContext(bot: Bot<Context> | null, chatId: number | null): void;
  ensureEventSubscription(directory?: string): Promise<void>;
};
let api: { sendMessage: ReturnType<typeof vi.fn> };

function emitExternalUserMessage(text: string, messageId: string): void {
  container.summaryAggregator.processEvent({
    type: "message.updated",
    properties: {
      info: { id: messageId, sessionID: "session-1", role: "user", time: { created: 1 } },
    },
  } as unknown as Event);
  container.summaryAggregator.processEvent({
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

async function setup(): Promise<void> {
  container = createTestAppContainer();
  const [sessionService, settingsStore, { createEventSubscriptionService }] = await Promise.all([
    import("../../../src/app/services/session-service.js"),
    import("../../../src/app/stores/settings-store.js"),
    import("../../../src/bot/services/event-subscription-service.js"),
  ]);
  settingsStore.setPromptQueueMode("queue");
  sessionService.setCurrentSession({ id: "session-1", title: "Session", directory: "D:/repo" });
  api = { sendMessage: vi.fn().mockResolvedValue({ message_id: 10 }) };
  const bot = {
    api: {
      ...api,
      editMessageText: vi.fn().mockResolvedValue(undefined),
      deleteMessage: vi.fn().mockResolvedValue(undefined),
      sendDocument: vi.fn().mockResolvedValue({ message_id: 11 }),
      sendRichMessage: vi.fn().mockResolvedValue({ message_id: 12 }),
      sendMessageDraft: vi.fn().mockResolvedValue(undefined),
    },
  } as unknown as Bot<Context>;
  service = createEventSubscriptionService(container);
  service.setTelegramContext(bot, 42);
  await service.ensureEventSubscription("D:/repo");
  container.summaryAggregator.setSession("session-1");
  initializePromptQueueDispatch({ ...container, bot });
}

beforeEach(async () => {
  mocked.submitTracked.mockReset();
  mocked.subscribeToEvents.mockReset().mockResolvedValue(undefined);
  mocked.stopEventListening.mockReset();
  clearPromptResponseMode("session-1");
  await setup();
});

afterEach(() => {
  clearPromptResponseMode("session-1");
  service?.cleanup("test_cleanup");
});

describe("inbox pickup before HTTP response", () => {
  it("quotes the original prompt exactly once and applies its response mode", async () => {
    const ready = deferred<void>();
    const response = deferred<{ data?: unknown; error?: unknown }>();
    mocked.submitTracked.mockImplementationOnce(async (_params, beforeDispatch) => {
      const begin = await beforeDispatch("inbox-early");
      begin?.();
      ready.resolve();
      return response.promise;
    });
    const reply = vi.fn().mockResolvedValue({ message_id: 10 });
    const ctx = {
      chat: { id: 42 },
      api: { sendMessage: vi.fn().mockResolvedValue({ message_id: 11 }) },
      reply,
    } as unknown as Context;

    const queued = tryEnqueuePrompt(ctx, {
      ...createIncomingPrompt("voice follow up"),
      responseMode: "text_and_tts",
    });
    await ready.promise;
    emitExternalUserMessage("voice follow up", "inbox-early");
    await vi.waitFor(() => expect(promptQueue.wasInboxIdDelivered("inbox-early")).toBe(true));
    expect(api.sendMessage).not.toHaveBeenCalled();

    response.resolve({ data: { inboxID: "inbox-early" }, error: null });
    await queued;
    await vi.waitFor(() => {
      const quotes = (ctx.api.sendMessage as ReturnType<typeof vi.fn>).mock.calls.filter((call) =>
        String(call[1]).includes("voice follow up"),
      );
      expect(quotes).toHaveLength(1);
    });

    expect(getPromptResponseMode("session-1")).toBe("text_and_tts");
    expect(container.assistantRunState.hasRun("session-1")).toBe(true);
    expect(reply).toHaveBeenCalledWith(
      t("queue.added", { count: "0", max: "5" }),
      expect.anything(),
    );
  });
});
