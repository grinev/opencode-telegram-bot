import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { config } from "../../../src/config.js";
import {
  appendTtsNote,
  formatTtsNote,
  stripTtsNoteForDisplay,
} from "../../../src/app/services/tts-note-service.js";

const NOTE = "Your reply will be converted to speech.";
const originalTts = { ...config.tts };

beforeEach(() => {
  config.tts.provider = "openai";
  config.tts.apiUrl = "https://api.openai.com/v1";
  config.tts.apiKey = "sk-test-key";
  config.tts.notePrompt = NOTE;
});

afterEach(() => {
  Object.assign(config.tts, originalTts);
});

describe("app/services/tts-note-service", () => {
  it("formats the configured note", () => {
    expect(formatTtsNote()).toBe(`[Note: ${NOTE}]`);
  });

  it.each(["", "   ", "false", "FALSE", "0"])(
    "disables the note when TTS_NOTE_PROMPT is %j",
    (notePrompt) => {
      config.tts.notePrompt = notePrompt;

      expect(formatTtsNote()).toBeNull();
      expect(appendTtsNote("hello", "text_and_tts")).toBe("hello");
    },
  );

  it("appends the note only for spoken response mode and configured TTS", () => {
    expect(appendTtsNote("hello", "text_only")).toBe("hello");
    expect(appendTtsNote("hello", "text_and_tts")).toBe(`hello\n[Note: ${NOTE}]`);

    config.tts.apiUrl = "";
    config.tts.apiKey = "";
    expect(appendTtsNote("hello", "text_and_tts")).toBe("hello");
  });

  it("strips only the exact canonical trailing note", () => {
    expect(stripTtsNoteForDisplay(`hello\n[Note: ${NOTE}]`)).toBe("hello");
    expect(stripTtsNoteForDisplay(`[Note: ${NOTE}]\nhello`)).toBe(`[Note: ${NOTE}]\nhello`);
    expect(stripTtsNoteForDisplay("hello\n[Note: different wording]")).toBe(
      "hello\n[Note: different wording]",
    );
    expect(stripTtsNoteForDisplay(`hello [Note: ${NOTE}]`)).toBe(`hello [Note: ${NOTE}]`);
  });

  it("preserves STT notes while stripping the TTS note", () => {
    expect(
      stripTtsNoteForDisplay(`[Note: transcribed from voice]\nrun tests\n[Note: ${NOTE}]`),
    ).toBe("[Note: transcribed from voice]\nrun tests");
  });

  it("preserves user text that exactly matches the note when it was not appended as a footer", () => {
    expect(stripTtsNoteForDisplay(`[Note: ${NOTE}]`)).toBe(`[Note: ${NOTE}]`);
  });

  it("documents the exact trailing-footer collision", () => {
    expect(stripTtsNoteForDisplay(`user text\n[Note: ${NOTE}]`)).toBe("user text");
  });

  it("documents that changing TTS_NOTE_PROMPT leaves older notes visible", () => {
    const oldNote = `user text\n[Note: ${NOTE}]`;
    config.tts.notePrompt = "New note wording";

    expect(stripTtsNoteForDisplay(oldNote)).toBe(oldNote);
  });
});
