import { beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import type { Context } from "grammy";
import type { VoiceMessageDeps } from "../../../src/bot/handlers/voice-handler.js";
import { markTranscribedAudio } from "../../../src/app/services/stt-service.js";
import { t } from "../../../src/i18n/index.js";
import { defined } from "../../helpers/defined.js";

const mocked = vi.hoisted(() => ({
  getTtsModeMock: vi.fn(),
  getPromptQueueModeMock: vi.fn(),
  getShowBottomKeyboardMock: vi.fn(() => false),
  flushPendingPromptMock: vi.fn(),
}));

vi.mock("../../../src/app/stores/settings-store.js", () => ({
  getTtsMode: mocked.getTtsModeMock,
  getPromptQueueMode: mocked.getPromptQueueModeMock,
  getShowBottomKeyboard: mocked.getShowBottomKeyboardMock,
}));

vi.mock("../../../src/utils/logger.js", () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock("../../../src/bot/handlers/message-merger.js", () => ({
  flushPendingPrompt: mocked.flushPendingPromptMock,
  __resetMessageMergerForTests: vi.fn(),
}));

async function loadVoiceModule() {
  vi.resetModules();
  return import("../../../src/bot/handlers/voice-handler.js");
}

function createVoiceContext(): {
  ctx: Context;
  replyMock: ReturnType<typeof vi.fn>;
  editMessageTextMock: ReturnType<typeof vi.fn>;
} {
  const replyMock = vi.fn().mockResolvedValue({ message_id: 101 });
  const editMessageTextMock = vi.fn().mockResolvedValue(true);

  const ctx = {
    chat: { id: 777 },
    message: {
      voice: {
        file_id: "voice-file-id",
        file_size: 1234,
      },
    },
    reply: replyMock,
    api: {
      editMessageText: editMessageTextMock,
    },
  } as unknown as Context;

  return { ctx, replyMock, editMessageTextMock };
}

function createVoiceDeps(overrides: Record<string, unknown> = {}): {
  deps: VoiceMessageDeps;
  processPromptMock: ReturnType<typeof vi.fn>;
  downloadMock: ReturnType<typeof vi.fn>;
  transcribeMock: ReturnType<typeof vi.fn>;
} {
  const processPromptMock = vi.fn().mockResolvedValue(true);
  const downloadMock = vi.fn().mockResolvedValue({
    buffer: Buffer.from("audio"),
    filename: "file_1.oga",
  });
  const transcribeMock = vi.fn().mockResolvedValue({ text: "run tests" });

  const deps: VoiceMessageDeps = {
    bot: {} as VoiceMessageDeps["bot"],
    ensureEventSubscription: vi.fn().mockResolvedValue(undefined),
    isSttConfigured: vi.fn(() => true),
    downloadTelegramFile: downloadMock,
    transcribeAudio: transcribeMock,
    processPrompt: (ctx, input, promptDeps, options) =>
      processPromptMock(ctx, input.text, promptDeps, input.fileParts, options),
    ...overrides,
  };

  return { deps, processPromptMock, downloadMock, transcribeMock };
}

function mockHttpsDownload(): ReturnType<typeof vi.fn> {
  const httpsGetMock = vi.fn(
    (
      _url: unknown,
      _options: unknown,
      callback: (
        response: EventEmitter & {
          statusCode: number;
          headers: Record<string, string>;
          resume: () => void;
        },
      ) => void,
    ) => {
      const response = new EventEmitter() as EventEmitter & {
        statusCode: number;
        headers: Record<string, string>;
        resume: () => void;
      };
      response.statusCode = 200;
      response.headers = {};
      response.resume = vi.fn();

      const request = new EventEmitter() as EventEmitter & {
        setTimeout: (timeout: number, callback: () => void) => void;
        destroy: (error?: Error) => void;
      };
      request.setTimeout = vi.fn();
      request.destroy = vi.fn((error?: Error) => {
        if (error) {
          request.emit("error", error);
        }
      });

      setTimeout(() => {
        callback(response);
        response.emit("data", Buffer.from("audio"));
        response.emit("end");
      }, 0);

      return request;
    },
  );

  vi.doMock("node:https", () => ({
    default: { get: httpsGetMock },
  }));

  return httpsGetMock;
}

describe("bot/handlers/voice-handler", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocked.getTtsModeMock.mockReturnValue("off");
    mocked.getPromptQueueModeMock.mockReturnValue("off");
    mocked.getShowBottomKeyboardMock.mockReturnValue(false);
    vi.doUnmock("node:https");
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "test-telegram-token");
    vi.stubEnv("TELEGRAM_ALLOWED_USER_ID", "123456789");
    vi.stubEnv("OPENCODE_MODEL_PROVIDER", "test-provider");
    vi.stubEnv("OPENCODE_MODEL_ID", "test-model");
    vi.stubEnv("TELEGRAM_API_ROOT", "");
    vi.stubEnv("STT_NOTE_PROMPT", "");
  });

  it("edits the status message with quoted recognized text", async () => {
    const { handleVoiceMessage } = await loadVoiceModule();
    const { ctx, replyMock, editMessageTextMock } = createVoiceContext();
    const { deps, processPromptMock } = createVoiceDeps({
      transcribeAudio: vi.fn().mockResolvedValue({ text: "Line 1\nLine 2" }),
    });

    await handleVoiceMessage(ctx, deps);

    expect(replyMock).toHaveBeenCalledWith(t("stt.recognizing"));
    expect(editMessageTextMock).toHaveBeenCalledWith(
      777,
      101,
      "🎤 Recognized:\n> Line 1\n> Line 2",
      { parse_mode: "MarkdownV2" },
    );
    expect(processPromptMock).toHaveBeenCalledWith(ctx, markTranscribedAudio("Line 1\nLine 2"), deps, [], {
      responseMode: "text_only",
    });
  });

  it("transcribes and queues a voice message while the agent is busy", async () => {
    mocked.getPromptQueueModeMock.mockReturnValue("queue");
    const { handleVoiceMessage } = await loadVoiceModule();
    const { foregroundSessionState } = await import(
      "../../../src/app/managers/foreground-session-state-manager.js"
    );
    const { promptQueue } = await import("../../../src/app/managers/prompt-queue-manager.js");
    foregroundSessionState.__resetForTests();
    promptQueue.__resetForTests();
    foregroundSessionState.markBusy("session-1", "/repo");
    const { ctx } = createVoiceContext();
    const { deps, processPromptMock, transcribeMock } = createVoiceDeps();

    await handleVoiceMessage(ctx, deps);

    expect(transcribeMock).toHaveBeenCalledTimes(1);
    expect(processPromptMock).not.toHaveBeenCalled();
    expect(promptQueue.list()).toEqual([
      expect.objectContaining({
        text: markTranscribedAudio("run tests"),
        displayText: "run tests",
        responseMode: "text_only",
      }),
    ]);
    expect(promptQueue.mediaSize()).toBe(1234);
  });

  it("refuses voice without a reliable size before downloading while busy", async () => {
    mocked.getPromptQueueModeMock.mockReturnValue("queue");
    const { handleVoiceMessage } = await loadVoiceModule();
    const { foregroundSessionState } = await import(
      "../../../src/app/managers/foreground-session-state-manager.js"
    );
    const { promptQueue } = await import("../../../src/app/managers/prompt-queue-manager.js");
    foregroundSessionState.__resetForTests();
    promptQueue.__resetForTests();
    foregroundSessionState.markBusy("session-1", "/repo");
    const { ctx } = createVoiceContext();
    // Simulate missing Telegram file_size metadata.
    if (ctx.message && "voice" in ctx.message && ctx.message.voice) {
      delete (ctx.message.voice as { file_size?: number }).file_size;
    }
    const { deps, processPromptMock, downloadMock, transcribeMock } = createVoiceDeps();

    await handleVoiceMessage(ctx, deps);

    expect(downloadMock).not.toHaveBeenCalled();
    expect(transcribeMock).not.toHaveBeenCalled();
    expect(processPromptMock).not.toHaveBeenCalled();
    expect(promptQueue.size()).toBe(0);

    foregroundSessionState.__resetForTests();
    promptQueue.__resetForTests();
  });

  it("continues with prompt processing when recognized text message edit fails", async () => {
    const { handleVoiceMessage } = await loadVoiceModule();
    const { ctx, replyMock, editMessageTextMock } = createVoiceContext();
    const { deps, processPromptMock } = createVoiceDeps();

    editMessageTextMock.mockRejectedValueOnce(new Error("message is too long"));

    await handleVoiceMessage(ctx, deps);

    expect(mocked.flushPendingPromptMock).toHaveBeenCalledWith(777);
    expect(replyMock).toHaveBeenCalledWith(t("stt.recognizing"));
    expect(processPromptMock).toHaveBeenCalledWith(ctx, markTranscribedAudio("run tests"), deps, [], {
      responseMode: "text_only",
    });
  });

  it("returns not-configured message and does not process prompt", async () => {
    const { handleVoiceMessage } = await loadVoiceModule();
    const { ctx, replyMock } = createVoiceContext();
    const { deps, processPromptMock, downloadMock } = createVoiceDeps({
      isSttConfigured: () => false,
    });

    await handleVoiceMessage(ctx, deps);

    expect(replyMock).toHaveBeenCalledWith(t("stt.not_configured"));
    expect(downloadMock).not.toHaveBeenCalled();
    expect(processPromptMock).not.toHaveBeenCalled();
  });

  it("shows empty-result message and skips prompt processing", async () => {
    const { handleVoiceMessage } = await loadVoiceModule();
    const { ctx, editMessageTextMock } = createVoiceContext();
    const { deps, processPromptMock } = createVoiceDeps({
      transcribeAudio: vi.fn().mockResolvedValue({ text: "   " }),
    });

    await handleVoiceMessage(ctx, deps);

    expect(editMessageTextMock).toHaveBeenCalledWith(777, 101, t("stt.empty_result"));
    expect(processPromptMock).not.toHaveBeenCalled();
  });

  it("adds STT note to the LLM prompt when STT_NOTE_PROMPT is set", async () => {
    vi.stubEnv(
      "STT_NOTE_PROMPT",
      "The following text is transcribed from voice. It may contain phonetic errors. Infer the intended meaning from context.",
    );

    const { handleVoiceMessage } = await loadVoiceModule();
    const { logger } = await import("../../../src/utils/logger.js");
    const { ctx } = createVoiceContext();
    const { deps, processPromptMock } = createVoiceDeps();
    const note =
      "The following text is transcribed from voice. It may contain phonetic errors. Infer the intended meaning from context.";

    await handleVoiceMessage(ctx, deps);

    expect(processPromptMock).toHaveBeenCalledWith(ctx, `[Note: ${note}]\n${markTranscribedAudio("run tests")}`, deps, [], {
      responseMode: "text_only",
    });
    expect(logger.debug).toHaveBeenCalledWith(
      `[Voice] Added STT note to LLM prompt: [Note: ${note}]`,
    );
  });

  it("requests an audio reply for voice prompts when TTS mode is auto", async () => {
    mocked.getTtsModeMock.mockReturnValue("auto");
    const { handleVoiceMessage } = await loadVoiceModule();
    const { ctx } = createVoiceContext();
    const { deps, processPromptMock } = createVoiceDeps();

    await handleVoiceMessage(ctx, deps);

    expect(processPromptMock).toHaveBeenCalledWith(ctx, markTranscribedAudio("run tests"), deps, [], {
      responseMode: "text_and_tts",
    });
  });

  it.each(["", "false", "0", "   "])(
    "does not add a custom STT note when STT_NOTE_PROMPT is %j (default transcription marker still applies)",
    async (notePrompt) => {
      vi.stubEnv("STT_NOTE_PROMPT", notePrompt);

      const { handleVoiceMessage } = await loadVoiceModule();
      const { logger } = await import("../../../src/utils/logger.js");
      const { ctx } = createVoiceContext();
      const { deps, processPromptMock } = createVoiceDeps();

      await handleVoiceMessage(ctx, deps);

      expect(processPromptMock).toHaveBeenCalledWith(ctx, markTranscribedAudio("run tests"), deps, [], {
        responseMode: "text_only",
      });
      expect(logger.debug).not.toHaveBeenCalledWith(
        expect.stringContaining("[Voice] Added STT note to LLM prompt:"),
        expect.anything(),
      );
    },
  );

  it("downloads voice files from the default Telegram file URL when TELEGRAM_API_ROOT is unset", async () => {
    const httpsGetMock = mockHttpsDownload();
    const { handleVoiceMessage } = await loadVoiceModule();
    const { ctx } = createVoiceContext();
    const getFileMock = vi.fn().mockResolvedValue({
      file_path: "voice/file_123.oga",
      file_size: 5,
    });
    (ctx.api as unknown as { getFile: typeof getFileMock }).getFile = getFileMock;
    const { deps, processPromptMock } = createVoiceDeps({
      downloadTelegramFile: undefined,
      transcribeAudio: vi.fn().mockResolvedValue({ text: "hello" }),
    });

    await handleVoiceMessage(ctx, deps);

    const call = defined(httpsGetMock.mock.calls[0]);
    const [url] = call;
    expect(String(url)).toBe(
      "https://api.telegram.org/file/bottest-telegram-token/voice/file_123.oga",
    );
    expect(processPromptMock).toHaveBeenCalledWith(ctx, markTranscribedAudio("hello"), deps, [], {
      responseMode: "text_only",
    });
  });

  it("downloads voice files from TELEGRAM_API_ROOT without a double slash", async () => {
    vi.stubEnv("TELEGRAM_API_ROOT", "https://tg-proxy.example.com/");
    const httpsGetMock = mockHttpsDownload();
    const { handleVoiceMessage } = await loadVoiceModule();
    const { ctx } = createVoiceContext();
    const getFileMock = vi.fn().mockResolvedValue({
      file_path: "voice/file_123.oga",
      file_size: 5,
    });
    (ctx.api as unknown as { getFile: typeof getFileMock }).getFile = getFileMock;
    const { deps } = createVoiceDeps({
      downloadTelegramFile: undefined,
    });

    await handleVoiceMessage(ctx, deps);

    const call = defined(httpsGetMock.mock.calls[0]);
    const [url] = call;
    expect(String(url)).toBe(
      "https://tg-proxy.example.com/file/bottest-telegram-token/voice/file_123.oga",
    );
  });
});
