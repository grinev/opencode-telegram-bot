import { afterEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";
import { inspect } from "node:util";
import { HttpError } from "grammy";

const mocked = vi.hoisted(() => ({
  fetch: vi.fn(),
  sensitiveLogs: false,
}));

vi.mock("../../src/utils/safe-background-task.js", () => ({
  safeBackgroundTask: vi.fn(),
}));

vi.mock("../../src/bot/telegram-client-options.js", () => ({
  createTelegramBotOptions: () => ({
    client: { fetch: mocked.fetch, sensitiveLogs: mocked.sensitiveLogs },
  }),
}));

import {
  createBot,
  shouldRetryTelegramServerError,
  withBotLinkPreviewDefault,
} from "../../src/bot/index.js";
import { createTestAppContainer } from "../helpers/app-container.js";
import { telegramOutageNoticeService } from "../../src/app/services/telegram-outage-notice-service.js";
import { flushTelegramOutageNotices } from "../../src/bot/telegram-outage-notices.js";
import { config } from "../../src/config.js";

const container = createTestAppContainer();
const botInfo = {
  id: 1,
  is_bot: true,
  first_name: "Test bot",
  username: "test_bot",
  can_join_groups: true,
  can_read_all_group_messages: false,
  supports_inline_queries: false,
  can_connect_to_business: false,
  has_main_web_app: false,
  has_topics_enabled: false,
  allows_users_to_create_topics: false,
  can_manage_bots: false,
  supports_guest_queries: false,
  supports_join_request_queries: false,
} as const;

function telegramApiResponse(errorCode: number, result?: unknown): { json(): Promise<unknown> } {
  if (errorCode === 200) {
    return { json: () => Promise.resolve({ ok: true, result }) };
  }

  return {
    json: () =>
      Promise.resolve({
        ok: false,
        error_code: errorCode,
        description: `Telegram error ${errorCode}`,
        ...(errorCode === 429 ? { parameters: { retry_after: 1 } } : {}),
      }),
  };
}

describe("bot Telegram 5xx retry policy", () => {
  afterEach(() => {
    container.cleanupProcess("test");
    telegramOutageNoticeService.__resetForTests();
    vi.useRealTimers();
    mocked.fetch.mockReset();
    mocked.sensitiveLogs = false;
  });

  it("allows retries only for safe state-update methods", () => {
    for (const method of [
      "editMessageReplyMarkup",
      "editMessageText",
      "sendChatAction",
      "sendMessageDraft",
      "sendRichMessageDraft",
    ]) {
      expect(shouldRetryTelegramServerError(method)).toBe(true);
    }
  });

  it("does not retry message creation or unknown methods after 5xx", () => {
    for (const method of [
      "sendMessage",
      "sendRichMessage",
      "sendDocument",
      "sendAudio",
      "sendVoice",
      "deleteMessage",
      "unknownMethod",
    ]) {
      expect(shouldRetryTelegramServerError(method)).toBe(false);
    }
  });

  it("retries a transient server error for a safe edit method", async () => {
    vi.useFakeTimers();
    mocked.fetch
      .mockResolvedValueOnce(telegramApiResponse(502))
      .mockResolvedValueOnce(telegramApiResponse(200, true));
    const bot = createBot(container);

    const result = bot.api.editMessageText(123, 456, "updated");
    await vi.advanceTimersByTimeAsync(1000);

    await expect(result).resolves.toBe(true);
    expect(mocked.fetch).toHaveBeenCalledTimes(2);
  });

  it.each(["sendMessage", "sendVoice"] as const)(
    "does not retry a transient server error for %s",
    async (method) => {
      mocked.fetch.mockResolvedValueOnce(telegramApiResponse(502));
      const bot = createBot(container);

      await expect(bot.api[method](123, "test")).rejects.toMatchObject({ error_code: 502 });
      expect(mocked.fetch).toHaveBeenCalledTimes(1);
    },
  );

  it("counts a successful voice send as a chat delivery for outage notices", async () => {
    vi.useFakeTimers();
    mocked.fetch.mockResolvedValueOnce(telegramApiResponse(200, { message_id: 1 }));
    const bot = createBot(container);

    await bot.api.sendVoice(123, "voice-file-id");

    expect(telegramOutageNoticeService.msUntilAllowedSend()).toBe(1000);
  });

  it("retries a rate limit error when creating a message", async () => {
    vi.useFakeTimers();
    mocked.fetch
      .mockResolvedValueOnce(telegramApiResponse(429))
      .mockResolvedValueOnce(telegramApiResponse(200, { message_id: 1 }));
    const bot = createBot(container);

    const result = bot.api.sendMessage(123, "hello");
    await vi.advanceTimersByTimeAsync(1000);

    await expect(result).resolves.toEqual({ message_id: 1 });
    expect(mocked.fetch).toHaveBeenCalledTimes(2);
  });

  it("retries a connection-not-established error when creating a message", async () => {
    vi.useFakeTimers();
    const refused = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
    mocked.fetch
      .mockRejectedValueOnce(refused)
      .mockResolvedValueOnce(telegramApiResponse(200, { message_id: 1 }));
    const bot = createBot(container);

    const result = bot.api.sendMessage(123, "hello");
    await vi.advanceTimersByTimeAsync(1000);

    await expect(result).resolves.toEqual({ message_id: 1 });
    expect(mocked.fetch).toHaveBeenCalledTimes(2);
  });

  it("does not retry a connection reset when creating a message", async () => {
    const reset = Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
    mocked.fetch.mockRejectedValueOnce(reset);
    const bot = createBot(container);

    await expect(bot.api.sendMessage(123, "hello")).rejects.toThrow(
      "Network request for 'sendMessage' failed!",
    );
    expect(mocked.fetch).toHaveBeenCalledTimes(1);
  });

  it("does not retry a rate limit when sending an outage notice", async () => {
    mocked.fetch.mockResolvedValue(telegramApiResponse(429));
    const bot = createBot(container);
    telegramOutageNoticeService.markAssistantReplyUndelivered();

    await flushTelegramOutageNotices({ api: bot.api, chatId: 123 });

    expect(mocked.fetch).toHaveBeenCalledTimes(1);
  });

  it("still retries a concurrent send while an outage notice fetch is pending", async () => {
    vi.useFakeTimers();
    let releaseNotice: ((value: { json(): Promise<unknown> }) => void) | undefined;
    const refused = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
    mocked.fetch
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            releaseNotice = resolve;
          }),
      )
      .mockRejectedValueOnce(refused)
      .mockResolvedValue(telegramApiResponse(200, { message_id: 2 }));
    const bot = createBot(container);
    telegramOutageNoticeService.markAssistantReplyUndelivered();

    const notice = flushTelegramOutageNotices({ api: bot.api, chatId: 123 });
    await vi.waitFor(() => {
      expect(releaseNotice).toBeDefined();
    });

    const other = bot.api.sendMessage(123, "hello");
    await vi.advanceTimersByTimeAsync(1000);
    await expect(other).resolves.toEqual({ message_id: 2 });

    releaseNotice?.(telegramApiResponse(429));
    await notice;
    expect(mocked.fetch).toHaveBeenCalledTimes(3);
  });

  it("does not apply the API transformer retry to startup-managed methods", async () => {
    mocked.fetch.mockResolvedValue(telegramApiResponse(429));
    const bot = createBot(container);

    await expect(bot.api.getWebhookInfo()).rejects.toMatchObject({ error_code: 429 });
    expect(mocked.fetch).toHaveBeenCalledTimes(1);
  });

  it("masks frozen fetch failures from a per-update API before they reach callers", async () => {
    const bot = createBot(container);
    bot.botInfo = botInfo;
    const raw = Object.freeze(
      Object.assign(
        new Error(
          `request to https://api.telegram.org/bot${config.telegram.token}/getFile failed: socket hang up`,
        ),
        { code: "ECONNRESET", type: "system" },
      ),
    );
    mocked.fetch.mockRejectedValueOnce(raw);
    const middleware = vi.fn(async (ctx: Parameters<ReturnType<typeof bot.middleware>>[0]) => {
      const error: unknown = await ctx.api.getFile("file-id").catch((failure: unknown) => failure);
      expect(error).toBeInstanceOf(HttpError);
      expect(error).toHaveProperty("error.code", "ECONNRESET");
      expect(error).toHaveProperty("error.type", "system");
      expect(error).toHaveProperty(
        "error.message",
        "request to https://api.telegram.org/bot***/getFile failed: socket hang up",
      );
      expect(inspect({ error }, { depth: null })).not.toContain(config.telegram.token);
    });
    vi.spyOn(bot, "middleware").mockReturnValue(middleware);

    await bot.handleUpdate({ update_id: 1 });
    expect(middleware).toHaveBeenCalledOnce();
    expect(mocked.fetch).toHaveBeenCalledTimes(1);
  });

  it("masks JSON body read failures without retrying a request with an ambiguous outcome", async () => {
    mocked.fetch.mockImplementationOnce((url: string) =>
      Promise.resolve({
        json: () => Promise.reject(new Error(`invalid JSON body at ${url} reason: malformed JSON`)),
      }),
    );
    const bot = createBot(container);

    await expect(bot.api.sendMessage(123, "hello")).rejects.toMatchObject({
      name: "HttpError",
      error: {
        message:
          "invalid JSON body at https://api.telegram.org/bot***/sendMessage reason: malformed JSON",
      },
    });
    expect(mocked.fetch).toHaveBeenCalledTimes(1);
  });

  it("keeps a text-derived rate-limit delay after masking the response description", async () => {
    vi.useFakeTimers();
    mocked.fetch
      .mockImplementationOnce((url: string) =>
        Promise.resolve({
          json: async () => ({
            ok: false,
            error_code: 429,
            description: `Too many requests at ${url}; retry after 2`,
          }),
        }),
      )
      .mockResolvedValueOnce(telegramApiResponse(200, true));
    const bot = createBot(container);

    const result = bot.api.editMessageText(123, 456, "updated");
    await vi.advanceTimersByTimeAsync(1999);
    expect(mocked.fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toBe(true);
    expect(mocked.fetch).toHaveBeenCalledTimes(2);
  });

  it("keeps polling retries and masks network and malformed proxy diagnostics in grammY debug stderr", async () => {
    vi.useFakeTimers();
    mocked.sensitiveLogs = true;
    const require = createRequire(import.meta.url);
    const debug = createRequire(require.resolve("grammy"))("debug") as {
      enable: (namespaces: string) => void;
      disable: () => string;
    };
    const previousDebug = debug.disable();
    debug.enable("grammy:error");
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const bot = createBot(container);
    bot.botInfo = botInfo;
    mocked.fetch
      .mockResolvedValueOnce(telegramApiResponse(200, true))
      .mockImplementationOnce((url: string) =>
        Promise.reject(new Error(`request to ${url} failed: socket hang up`)),
      )
      .mockImplementationOnce((url: string) =>
        Promise.resolve({
          json: async () => ({
            ok: false,
            error_code: "502",
            description: `Proxy request failed: ${url}`,
          }),
        }),
      )
      .mockImplementationOnce(
        (_url: string, { signal }: { signal: AbortSignal }) =>
          new Promise((_, reject) => {
            signal.addEventListener("abort", () => reject(new Error("poll cancelled")), {
              once: true,
            });
          }),
      )
      .mockResolvedValueOnce(telegramApiResponse(200, []));
    const polling = bot.start();
    try {
      await vi.advanceTimersByTimeAsync(2999);
      expect(mocked.fetch).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(mocked.fetch).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(3000);
      expect(mocked.fetch).toHaveBeenCalledTimes(4);
      expect(String(mocked.fetch.mock.calls[3]?.[0])).toContain(
        `/bot${config.telegram.token}/getUpdates`,
      );
      const written = stderr.mock.calls.flat().join("\n");
      expect(written).toContain("grammy:error");
      expect(written).toContain(
        "request to https://api.telegram.org/bot***/getUpdates failed: socket hang up",
      );
      expect(written).toContain(
        "502: Proxy request failed: https://api.telegram.org/bot***/getUpdates",
      );
      expect(written).not.toContain(config.telegram.token);
    } finally {
      await bot.stop();
      await polling;
      debug.disable();
      if (previousDebug) debug.enable(previousDebug);
      stderr.mockRestore();
    }
  });
});

describe("bot link preview default", () => {
  afterEach(() => {
    container.cleanupProcess("test");
    telegramOutageNoticeService.__resetForTests();
    vi.useRealTimers();
    mocked.fetch.mockReset();
  });

  function sentPayload(callIndex: number): Record<string, unknown> {
    const init = mocked.fetch.mock.calls[callIndex]?.[1] as { body: string };
    return JSON.parse(init.body) as Record<string, unknown>;
  }

  it("turns the preview off on a text send or edit that names none", () => {
    expect(withBotLinkPreviewDefault("sendMessage", { chat_id: 1, text: "a" })).toEqual({
      chat_id: 1,
      text: "a",
      link_preview_options: { is_disabled: true },
    });
    expect(
      withBotLinkPreviewDefault("editMessageText", { chat_id: 1, message_id: 2, text: "a" }),
    ).toEqual({
      chat_id: 1,
      message_id: 2,
      text: "a",
      link_preview_options: { is_disabled: true },
    });
  });

  it("keeps a preview choice the caller made", () => {
    const payload = { chat_id: 1, text: "a", link_preview_options: { is_disabled: false } };

    expect(withBotLinkPreviewDefault("sendMessage", payload)).toBe(payload);
  });

  it("leaves rich edits and other methods alone", () => {
    const richEdit = { chat_id: 1, message_id: 2, rich_message: { blocks: [] } };
    const richSend = { chat_id: 1, rich_message: { blocks: [] } };
    const document = { chat_id: 1, caption: "a" };

    expect(withBotLinkPreviewDefault("editMessageText", richEdit)).toBe(richEdit);
    expect(withBotLinkPreviewDefault("sendRichMessage", richSend)).toBe(richSend);
    expect(withBotLinkPreviewDefault("sendDocument", document)).toBe(document);
  });

  it("sends the bot's text with the preview off, retries included", async () => {
    vi.useFakeTimers();
    mocked.fetch
      .mockResolvedValueOnce(telegramApiResponse(429))
      .mockResolvedValueOnce(telegramApiResponse(200, { message_id: 1 }));
    const bot = createBot(container);

    const result = bot.api.sendMessage(123, "🌐 webfetch https://example.com/");
    await vi.advanceTimersByTimeAsync(1000);

    await expect(result).resolves.toEqual({ message_id: 1 });
    expect(sentPayload(0).link_preview_options).toEqual({ is_disabled: true });
    expect(sentPayload(1).link_preview_options).toEqual({ is_disabled: true });
  });

  it("sends the agent's text with the preview it asked for", async () => {
    mocked.fetch.mockResolvedValue(telegramApiResponse(200, true));
    const bot = createBot(container);

    await bot.api.editMessageText(123, 456, "https://example.com/", {
      link_preview_options: { is_disabled: false },
    });

    expect(sentPayload(0).link_preview_options).toEqual({ is_disabled: false });
  });
});
