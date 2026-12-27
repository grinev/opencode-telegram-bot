import { afterEach, describe, expect, it, vi } from "vitest";
import { InputFile } from "grammy";
import { sendTtsResponseForSession } from "../../../src/bot/handlers/tts-response-handler.js";
import { t } from "../../../src/i18n/index.js";
import { defined } from "../../helpers/defined.js";
import {
  clearPromptResponseMode,
  setPromptResponseMode,
} from "../../../src/bot/handlers/prompt.js";

vi.mock("../../../src/utils/logger.js", () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

describe("bot/handlers/tts-response-handler", () => {
  afterEach(() => clearPromptResponseMode("session-1"));

  it("speaks every assistant reply until the turn response mode is cleared", async () => {
    const sendVoiceMock = vi.fn().mockResolvedValue(undefined);
    const sendMessageMock = vi.fn().mockResolvedValue(undefined);
    const synthesizeSpeechMock = vi.fn().mockResolvedValue({
      buffer: Buffer.from("mp3"),
      filename: "assistant-reply.mp3",
      mimeType: "audio/mpeg",
    });
    const params = {
      api: { sendVoice: sendVoiceMock, sendMessage: sendMessageMock },
      sessionId: "session-1",
      chatId: 123,
      isTtsConfigured: () => true,
      synthesizeSpeech: synthesizeSpeechMock,
    };
    setPromptResponseMode("session-1", "text_and_tts");

    await sendTtsResponseForSession({ ...params, text: "First message" });
    await sendTtsResponseForSession({ ...params, text: "Main answer" });

    expect(sendVoiceMock).toHaveBeenCalledTimes(2);
    expect(synthesizeSpeechMock).toHaveBeenNthCalledWith(1, "First message");
    expect(synthesizeSpeechMock).toHaveBeenNthCalledWith(2, "Main answer");

    clearPromptResponseMode("session-1");
    expect(await sendTtsResponseForSession({ ...params, text: "Later turn" })).toBe(false);
    expect(sendVoiceMock).toHaveBeenCalledTimes(2);
  });

  it("sends the original MP3 as a voice message without extra options", async () => {
    const sendVoiceMock = vi
      .fn<(chatId: number, voice: InputFile) => Promise<void>>()
      .mockResolvedValue(undefined);
    const sendMessageMock = vi.fn().mockResolvedValue(undefined);
    const buffer = Buffer.from("mp3");
    const synthesizeSpeechMock = vi.fn().mockResolvedValue({
      buffer,
      filename: "assistant-reply.mp3",
      mimeType: "audio/mpeg",
    });

    const result = await sendTtsResponseForSession({
      api: { sendVoice: sendVoiceMock, sendMessage: sendMessageMock },
      sessionId: "session-1",
      chatId: 123,
      text: "Hello from audio",
      getResponseMode: () => "text_and_tts",
      isTtsConfigured: () => true,
      synthesizeSpeech: synthesizeSpeechMock,
    });

    expect(result).toBe(true);
    expect(synthesizeSpeechMock).toHaveBeenCalledWith("Hello from audio");
    expect(sendVoiceMock).toHaveBeenCalledExactlyOnceWith(123, expect.any(InputFile));
    const [, inputFile] = defined(sendVoiceMock.mock.calls[0]);
    expect(inputFile.filename).toBe("assistant-reply.mp3");
    await expect(inputFile.toRaw()).resolves.toBe(buffer);
    expect(sendMessageMock).not.toHaveBeenCalled();
  });

  it("skips audio when the session response mode is text only", async () => {
    const sendVoiceMock = vi.fn().mockResolvedValue(undefined);
    const sendMessageMock = vi.fn().mockResolvedValue(undefined);
    const synthesizeSpeechMock = vi.fn();

    const result = await sendTtsResponseForSession({
      api: { sendVoice: sendVoiceMock, sendMessage: sendMessageMock },
      sessionId: "session-1",
      chatId: 123,
      text: "Hello from text",
      getResponseMode: () => "text_only",
      isTtsConfigured: () => true,
      synthesizeSpeech: synthesizeSpeechMock,
    });

    expect(result).toBe(false);
    expect(synthesizeSpeechMock).not.toHaveBeenCalled();
    expect(sendVoiceMock).not.toHaveBeenCalled();
    expect(sendMessageMock).not.toHaveBeenCalled();
  });

  it("skips audio when TTS is not configured", async () => {
    const sendVoiceMock = vi.fn().mockResolvedValue(undefined);
    const sendMessageMock = vi.fn().mockResolvedValue(undefined);
    const synthesizeSpeechMock = vi.fn();

    const result = await sendTtsResponseForSession({
      api: { sendVoice: sendVoiceMock, sendMessage: sendMessageMock },
      sessionId: "session-1",
      chatId: 123,
      text: "Hello from audio",
      getResponseMode: () => "text_and_tts",
      isTtsConfigured: () => false,
      synthesizeSpeech: synthesizeSpeechMock,
    });

    expect(result).toBe(false);
    expect(synthesizeSpeechMock).not.toHaveBeenCalled();
    expect(sendVoiceMock).not.toHaveBeenCalled();
    expect(sendMessageMock).not.toHaveBeenCalled();
  });

  it.each(["synthesis", "voice delivery"])(
    "sends a user-facing error when %s fails",
    async (failure) => {
      const sendVoiceMock = vi.fn().mockRejectedValue(new Error("voice delivery failed"));
      const sendMessageMock = vi.fn().mockResolvedValue(undefined);
      const synthesizeSpeechMock = vi.fn().mockResolvedValue({
        buffer: Buffer.from("mp3"),
        filename: "assistant-reply.mp3",
        mimeType: "audio/mpeg",
      });
      if (failure === "synthesis") {
        synthesizeSpeechMock.mockRejectedValue(new Error("synthesis failed"));
      }

      const result = await sendTtsResponseForSession({
        api: { sendVoice: sendVoiceMock, sendMessage: sendMessageMock },
        sessionId: "session-1",
        chatId: 123,
        text: "Hello from audio",
        getResponseMode: () => "text_and_tts",
        isTtsConfigured: () => true,
        synthesizeSpeech: synthesizeSpeechMock,
      });

      expect(result).toBe(false);
      expect(sendVoiceMock).toHaveBeenCalledTimes(failure === "synthesis" ? 0 : 1);
      expect(sendMessageMock).toHaveBeenCalledExactlyOnceWith(123, t("tts.failed"));
    },
  );
});
