import { inspect } from "node:util";
import { describe, expect, it, vi } from "vitest";
import {
  redactTelegramBotToken,
  redactTelegramError,
} from "../../src/utils/telegram-token-redaction.js";
import { getTelegramRetryAfterMs } from "../../src/utils/telegram-rate-limit-retry.js";

const TOKEN = "123456789:synthetic_TelegramBotTokenForTests";

describe("Telegram bot token redaction", () => {
  it("masks every exact occurrence, including bare tokens", () => {
    vi.stubEnv("TELEGRAM_BOT_TOKEN", TOKEN);
    expect(
      redactTelegramBotToken(`${TOKEN} https://api.telegram.org/bot${TOKEN}/getMe ${TOKEN}`),
    ).toBe("*** https://api.telegram.org/bot***/getMe ***");
  });

  it.each([undefined, ""])("recognizes token paths without a configured token (%s)", (token) => {
    vi.stubEnv("TELEGRAM_BOT_TOKEN", token);
    expect(
      redactTelegramBotToken(
        `https://api.telegram.org/bot${TOKEN}/getUpdates http://localhost:9000/tg/file/bot${encodeURIComponent(TOKEN)}/voice.ogg`,
      ),
    ).toBe(
      "https://api.telegram.org/bot***/getUpdates http://localhost:9000/tg/file/bot***/voice.ogg",
    );
    const ordinary = "src/bot/index.ts /file/bot-preview /bot123:9000 unrelated-secret";
    expect(redactTelegramBotToken(ordinary)).toBe(ordinary);
  });

  it("copies frozen diagnostics with nested causes and aggregate errors without keeping unsafe references", () => {
    const endpoint = `https://api.example.test/bot${TOKEN}/getUpdates`;
    const network = Object.assign(new Error(`request to ${endpoint} failed`), {
      name: "FetchError",
      code: "ENOTFOUND",
      errno: "ENOTFOUND",
      type: "system",
    });
    const cause = new AggregateError(
      [Object.freeze(Object.assign(new TypeError("Invalid URL"), { input: endpoint }))],
      "Diagnostic errors",
      { cause: network },
    );
    Object.defineProperty(network, "cause", { value: cause });
    Object.freeze(network);

    const sanitized = redactTelegramError(network, TOKEN);
    expect(sanitized).not.toBe(network);
    expect(sanitized).toMatchObject({
      message: "request to https://api.example.test/bot***/getUpdates failed",
      name: "FetchError",
      code: "ENOTFOUND",
      errno: "ENOTFOUND",
      type: "system",
    });
    expect(inspect(sanitized, { depth: null })).toContain(
      "input: 'https://api.example.test/bot***/getUpdates'",
    );
    expect(inspect(sanitized, { depth: null, showHidden: true })).not.toContain(TOKEN);
    expect(getTelegramRetryAfterMs({ error: sanitized })).toBe(1000);
    expect(network.message).toContain(TOKEN);
  });

  it("detects a token in an inspection-visible input even when absent from the message and stack", () => {
    const error = Object.assign(new TypeError("Invalid URL"), { input: `bot${TOKEN}` });
    expect(redactTelegramError(error, TOKEN)).toMatchObject({
      message: "Invalid URL",
      input: "bot***",
    });
    const ordinary = new Error("transport unavailable");
    expect(redactTelegramError(ordinary, TOKEN)).toBe(ordinary);
  });

  it("retains a rate limit and delay derived solely from redacted diagnostic text", () => {
    const error = new Error(
      `too many requests at https://api.telegram.org/bot${TOKEN}/getMe; retry after 4`,
    );
    const sanitized = redactTelegramError(error, TOKEN);
    expect(sanitized).toHaveProperty(
      "message",
      "too many requests at https://api.telegram.org/bot***/getMe; retry after 4",
    );
    expect(getTelegramRetryAfterMs(sanitized)).toBe(4000);
  });
});
