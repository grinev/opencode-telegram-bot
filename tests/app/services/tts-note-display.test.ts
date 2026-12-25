import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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

import { config } from "../../../src/config.js";
import { loadUserMessages } from "../../../src/app/services/message-history-service.js";
import {
  buildSessionPickQuote,
  findLatestUserPrompt,
} from "../../../src/app/services/session-pick-reply.js";
import { buildExternalUserInputNotification } from "../../../src/app/services/external-user-input-service.js";

const NOTE = "Your reply will be converted to speech.";
const originalTts = { ...config.tts };

function userMessage(id: string, text: string, created = 1) {
  return {
    info: { id, role: "user", time: { created } },
    parts: [{ type: "text", text }],
  };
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

describe("TTS note display margins", () => {
  it("loads /messages history without the TTS note", async () => {
    messagesMock.mockResolvedValue({
      data: [
        userMessage("m1", `Review README\n[Note: ${NOTE}]`, 10),
        userMessage("m2", "Second prompt", 20),
      ],
      error: null,
    });

    const loaded = await loadUserMessages("session-1", "D:/repo");

    expect(loaded.map((item) => [item.id, item.text])).toEqual([
      ["m2", "Second prompt"],
      ["m1", "Review README"],
    ]);
  });

  it("trims whitespace before the note in /messages history", async () => {
    messagesMock.mockResolvedValue({
      data: [userMessage("m1", `Review README\n\n[Note: ${NOTE}]`)],
      error: null,
    });

    expect((await loadUserMessages("session-1", "D:/repo"))[0]?.text).toBe("Review README");
  });

  it("keeps the display cleanup stateless across repeated history loads", async () => {
    messagesMock.mockResolvedValue({
      data: [userMessage("m1", `Review README\n[Note: ${NOTE}]`)],
      error: null,
    });

    expect((await loadUserMessages("session-1", "D:/repo"))[0]?.text).toBe("Review README");
    expect((await loadUserMessages("session-1", "D:/repo"))[0]?.text).toBe("Review README");
  });

  it("quotes and selects user prompts without the TTS note", () => {
    const message = userMessage("m1", `Next task\n[Note: ${NOTE}]`);
    const quote = buildSessionPickQuote(message);

    expect(quote?.rawFallbackText).toContain("Next task");
    expect(quote?.rawFallbackText).not.toContain(NOTE);
    expect(findLatestUserPrompt([message])?.info.id).toBe("m1");
  });

  it("does not alter user-authored note-like text with different wording", () => {
    const text = "Explain this\n[Note: my own note]";
    const message = userMessage("m1", text);

    expect(buildSessionPickQuote(message)?.rawFallbackText).toContain("[Note: my own note]");
    expect(buildExternalUserInputNotification(text)?.rawFallbackText).toContain(
      "[Note: my own note]",
    );
  });

  it("strips the canonical note from external input notifications", () => {
    const notification = buildExternalUserInputNotification(`From TUI\n[Note: ${NOTE}]`);

    expect(notification?.rawFallbackText).toContain("From TUI");
    expect(notification?.rawFallbackText).not.toContain(NOTE);
  });
});
