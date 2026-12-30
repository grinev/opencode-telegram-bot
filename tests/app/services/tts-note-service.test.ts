import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { config } from "../../../src/config.js";
import {
  buildTtsNoteText,
  createTtsNotePart,
  formatTtsNote,
  getTtsNoteMetadata,
  getTtsNoteTextFromMetadata,
  isTtsNotePart,
  joinTtsNoteWireText,
  splitTtsNoteWireText,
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
  it("formats notes and disables them when the prompt is empty or false", () => {
    expect(formatTtsNote()).toBe(`[Note: ${NOTE}]`);
    expect(formatTtsNote("new_turn")).toContain("starts a new turn");
    expect(formatTtsNote("steer")).toContain("steered into the current turn");
    for (const value of ["", "   ", "false", "FALSE", "0"]) {
      config.tts.notePrompt = value;
      expect(formatTtsNote()).toBeNull();
    }
  });

  it("builds a note only when TTS is configured and the response will be voiced", () => {
    expect(buildTtsNoteText("text_only")).toBeNull();
    expect(buildTtsNoteText("text_and_tts")).toBe(`[Note: ${NOTE}]`);
    config.tts.apiUrl = "";
    config.tts.apiKey = "";
    expect(buildTtsNoteText("text_and_tts")).toBeNull();
  });

  it("round-trips the synthetic note part and wire text metadata", () => {
    const note = `[Note: ${NOTE}]`;
    const part = createTtsNotePart(note);
    expect(part).toMatchObject({
      type: "text",
      text: note,
      synthetic: true,
      metadata: getTtsNoteMetadata(note),
    });
    expect(part && isTtsNotePart(part)).toBe(true);
    expect(getTtsNoteTextFromMetadata(part?.metadata)).toBe(note);

    const body = "[Note: transcribed from voice]\nReview README";
    const wire = joinTtsNoteWireText(body, note);
    expect(wire).toBe(`${body}\n${note}`);
    expect(splitTtsNoteWireText(wire, getTtsNoteMetadata(note))).toEqual({ text: body, note });
  });

  it("keeps old notes, user lines, and malformed metadata visible", () => {
    const note = `[Note: ${NOTE}]`;
    const userLine = `${note}\n${note}`;
    expect(splitTtsNoteWireText(userLine, undefined)).toEqual({ text: userLine, note: null });
    expect(
      splitTtsNoteWireText(`Review README\n${note} more`, getTtsNoteMetadata(note)),
    ).toEqual({ text: `Review README\n${note} more`, note: null });
    expect(
      splitTtsNoteWireText(`Review README\n${note}`, {
        "opencode-telegram-bot": { kind: "tts-note", version: 2, text: note },
      }),
    ).toEqual({ text: `Review README\n${note}`, note: null });
  });
});
