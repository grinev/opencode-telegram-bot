import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { config } from "../../../src/config.js";
import { getTtsNoteMetadata } from "../../../src/app/services/tts-note-service.js";

const messagesMock = vi.hoisted(() => vi.fn());
const getMock = vi.hoisted(() => vi.fn());

vi.mock("../../../src/opencode/client.js", () => ({
  opencodeClient: {
    session: {
      messages: messagesMock,
      get: getMock,
    },
  },
}));

import { loadUserMessages } from "../../../src/app/services/message-history-service.js";
import {
  buildSessionPickQuote,
  findLatestUserPrompt,
} from "../../../src/app/services/session-pick-reply.js";

const NOTE = "Your reply will be converted to speech.";
const originalTts = { ...config.tts };

function userMessage(
  id: string,
  parts: Array<{ type: string; text: string; synthetic?: boolean; metadata?: unknown }>,
  created = 1,
) {
  return { info: { id, role: "user", time: { created } }, parts };
}

function notePart(text: string) {
  return { type: "text", text, synthetic: true, metadata: getTtsNoteMetadata(text) };
}

beforeEach(() => {
  config.tts.provider = "openai";
  config.tts.apiUrl = "https://api.openai.com/v1";
  config.tts.apiKey = "sk-test-key";
  config.tts.notePrompt = NOTE;
  messagesMock.mockReset();
  getMock.mockReset().mockResolvedValue({ data: { id: "session-1" }, error: null });
});

afterEach(() => {
  Object.assign(config.tts, originalTts);
});

describe("TTS note display", () => {
  it("hides the synthetic note in history and quotes even after the prompt changes", async () => {
    const oldNote = "[Note: old wording]";
    messagesMock.mockResolvedValue({
      data: [userMessage("m1", [{ type: "text", text: "Review README" }, notePart(oldNote)], 10)],
      error: null,
    });
    config.tts.notePrompt = "new wording";
    expect((await loadUserMessages("session-1", "D:/repo")).map((item) => item.text)).toEqual([
      "Review README",
    ]);

    config.tts.notePrompt = "";
    expect((await loadUserMessages("session-1", "D:/repo")).map((item) => item.text)).toEqual([
      "Review README",
    ]);

    const message = userMessage("m1", [{ type: "text", text: "Next task" }, notePart(oldNote)]);
    expect(buildSessionPickQuote(message)?.rawFallbackText).toContain("Next task");
    expect(buildSessionPickQuote(message)?.rawFallbackText).not.toContain(oldNote);
    expect(findLatestUserPrompt([message])?.info.id).toBe("m1");
  });

  it("shows user-authored matching lines and old inline notes", async () => {
    const text = `Review README\n[Note: ${NOTE}]`;
    messagesMock.mockResolvedValue({
      data: [userMessage("m1", [{ type: "text", text }], 10)],
      error: null,
    });

    expect((await loadUserMessages("session-1", "D:/repo")).map((item) => item.text)).toEqual([
      text,
    ]);
    expect(
      buildSessionPickQuote(userMessage("m1", [{ type: "text", text }]))?.rawFallbackText,
    ).toContain(`[Note: ${NOTE}]`);
  });
});
