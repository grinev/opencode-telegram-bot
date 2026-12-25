import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Context } from "grammy";
import { createIncomingPrompt } from "../../../src/app/types/prompt.js";
import { config } from "../../../src/config.js";
import { sendTtsResponseForSession } from "../../../src/bot/handlers/tts-response-handler.js";
import { applyInboxPromptPickup } from "../../../src/bot/events/handlers/inbox-prompt-pickup.js";

const mocked = vi.hoisted(() => ({
  currentProject: { id: "project-1", worktree: "D:/repo" },
  currentSession: { id: "session-1", title: "Session", directory: "D:/repo" },
  v2PromptAsyncMock: vi.fn(),
  getPromptQueueModeMock: vi.fn(),
  getTtsModeMock: vi.fn(),
}));

vi.mock("../../../src/opencode/client.js", () => ({
  opencodeServerVersion: "v2",
  opencodeClient: {
    session: {
      status: vi.fn(),
      create: vi.fn(),
      promptAsync: vi.fn(),
    },
  },
  opencodeV2Client: {
    session: {
      promptAsync: mocked.v2PromptAsyncMock,
      inbox: { list: vi.fn(), cancel: vi.fn() },
    },
  },
}));

vi.mock("../../../src/app/services/session-service.js", () => ({
  getCurrentSession: vi.fn(() => mocked.currentSession),
  setCurrentSession: vi.fn(),
  clearSession: vi.fn(),
}));

vi.mock("../../../src/app/services/session-cache-service.js", () => ({
  ingestSessionInfoForCache: vi.fn(),
  __resetSessionDirectoryCacheForTests: vi.fn(),
}));

vi.mock("../../../src/app/stores/settings-store.js", () => ({
  getCurrentProject: vi.fn(() => mocked.currentProject),
  getCurrentSession: vi.fn(() => mocked.currentSession),
  getTtsMode: mocked.getTtsModeMock,
  getPromptQueueMode: mocked.getPromptQueueModeMock,
  getShowAssistantRunFooter: vi.fn(() => false),
  getDeleteCompactProgressOnFinish: vi.fn(() => false),
}));

vi.mock("../../../src/app/services/agent-selection-service.js", () => ({
  getStoredAgent: vi.fn(() => "build"),
  resolveProjectAgent: vi.fn(async () => "build"),
}));

vi.mock("../../../src/app/services/model-selection-service.js", () => ({
  getStoredModel: vi.fn(() => ({ providerID: "openai", modelID: "gpt-5", variant: "default" })),
}));

vi.mock("../../../src/app/services/attach-service.js", () => ({
  attachToSession: vi.fn(),
  detachAttachedSession: vi.fn(),
  markAttachedSessionBusy: vi.fn().mockResolvedValue(undefined),
  markAttachedSessionIdle: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../../../src/app/services/missing-folder-notice-service.js", () => ({
  getMissingFolderNotice: vi.fn().mockResolvedValue(null),
}));

vi.mock("../../../src/app/services/prompt-attachment-service.js", () => ({
  resolvePendingAttachment: vi.fn().mockResolvedValue(null),
}));

import {
  clearPromptResponseMode,
  getPromptResponseMode,
  setPromptResponseMode,
} from "../../../src/bot/handlers/prompt.js";
import {
  __resetPromptQueueDispatchForTests,
  initializePromptQueueDispatch,
  tryEnqueuePrompt,
} from "../../../src/bot/handlers/prompt-queue-dispatch.js";
import { promptQueue } from "../../../src/app/managers/prompt-queue-manager.js";
import { createTestAppContainer } from "../../helpers/app-container.js";

const NOTE = "Your reply will be converted to speech.";
const SESSION = { id: "session-1", directory: "D:/repo" };
const originalTts = { ...config.tts };

let deps: ReturnType<typeof createDeps>;
let fetchMock: ReturnType<typeof vi.fn>;

function createContext(): Context {
  return {
    chat: { id: 777 },
    reply: vi.fn().mockResolvedValue({ message_id: 100 }),
    api: { editMessageReplyMarkup: vi.fn() },
  } as unknown as Context;
}

function createDeps() {
  const container = createTestAppContainer({
    externalUserInputSuppressionManager: {
      register: vi.fn(),
      clearText: vi.fn(),
      registerInbox: vi.fn(),
      consumeInbox: vi.fn(() => false),
      clearInbox: vi.fn(),
    } as never,
  });
  return { ...container, bot: {} as never };
}

function fakeTelegramAudioApi() {
  return {
    sendAudio: vi.fn().mockResolvedValue(undefined),
    sendMessage: vi.fn().mockResolvedValue(undefined),
  };
}

beforeEach(() => {
  mocked.v2PromptAsyncMock.mockReset().mockResolvedValue({
    data: { inboxID: "inbox-1" },
    error: null,
  });
  mocked.getPromptQueueModeMock.mockReset().mockReturnValue("steer");
  mocked.getTtsModeMock.mockReset().mockReturnValue("auto");
  config.tts.provider = "openai";
  config.tts.apiUrl = "https://tts.test/v1";
  config.tts.apiKey = "sk-test-key";
  config.tts.notePrompt = NOTE;
  fetchMock = vi.fn().mockResolvedValue(new Response(new Uint8Array([1, 2, 3]), { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
  promptQueue.__resetForTests();
  __resetPromptQueueDispatchForTests();
  clearPromptResponseMode(SESSION.id);
  deps = createDeps();
  initializePromptQueueDispatch(deps);
});

afterEach(() => {
  promptQueue.__resetForTests();
  __resetPromptQueueDispatchForTests();
  clearPromptResponseMode(SESSION.id);
  Object.assign(config.tts, originalTts);
});

describe("TTS note + audio response mode integration", () => {
  it("keeps a voice steer into an active text turn silent and unnoted in auto mode", async () => {
    setPromptResponseMode(SESSION.id, "text_only");

    await tryEnqueuePrompt(createContext(), {
      ...createIncomingPrompt("run tests"),
      responseMode: "text_and_tts",
    });

    expect(mocked.v2PromptAsyncMock).toHaveBeenCalledWith(
      expect.objectContaining({
        parts: [{ type: "text", text: "run tests" }],
      }),
    );
    expect(promptQueue.findByInboxId("inbox-1")?.responseMode).toBe("text_only");
    expect(getPromptResponseMode(SESSION.id)).toBe("text_only");

    const api = fakeTelegramAudioApi();
    const sent = await sendTtsResponseForSession({
      api,
      sessionId: SESSION.id,
      chatId: 777,
      text: "reply",
    });

    expect(sent).toBe(false);
    expect(api.sendAudio).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("records a voiced queue pickup while detached and voices it after reattach", async () => {
    const attachedSession = mocked.currentSession;
    mocked.currentSession = null as never;

    await applyInboxPromptPickup(deps, SESSION.id, "queue", "text_and_tts");

    expect(getPromptResponseMode(SESSION.id)).toBe("text_and_tts");
    expect(deps.assistantRunState.hasBotRun(SESSION.id)).toBe(false);

    mocked.currentSession = attachedSession;
    const api = fakeTelegramAudioApi();
    const sent = await sendTtsResponseForSession({
      api,
      sessionId: SESSION.id,
      chatId: 777,
      text: "reply",
    });

    expect(sent).toBe(true);
    expect(api.sendAudio).toHaveBeenCalledOnce();
  });

  it("voices and adds the note to a text steer into an active voiced turn in auto mode", async () => {
    setPromptResponseMode(SESSION.id, "text_and_tts");

    await tryEnqueuePrompt(createContext(), createIncomingPrompt("Review README"));

    expect(mocked.v2PromptAsyncMock).toHaveBeenCalledWith(
      expect.objectContaining({
        parts: [{ type: "text", text: `Review README\n[Note: ${NOTE}]` }],
      }),
    );
    expect(promptQueue.findByInboxId("inbox-1")?.responseMode).toBe("text_and_tts");
    expect(getPromptResponseMode(SESSION.id)).toBe("text_and_tts");

    const api = fakeTelegramAudioApi();
    const sent = await sendTtsResponseForSession({
      api,
      sessionId: SESSION.id,
      chatId: 777,
      text: "reply",
    });

    expect(sent).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(
      "https://tts.test/v1/audio/speech",
      expect.objectContaining({ method: "POST" }),
    );
    expect(api.sendAudio).toHaveBeenCalledOnce();
    expect(api.sendMessage).not.toHaveBeenCalled();
  });
});
