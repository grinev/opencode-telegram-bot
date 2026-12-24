import { Agent as HttpsAgent } from "https";
import { describe, expect, it, vi } from "vitest";
import { HttpError } from "grammy";
import { createTelegramBotOptions } from "../../src/bot/telegram-client-options.js";
import { createBot } from "../../src/bot/index.js";
import { config } from "../../src/config.js";
import { createTestAppContainer } from "../helpers/app-container.js";

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock("node-fetch", () => ({ default: fetchMock }));
vi.mock("../../src/utils/safe-background-task.js", () => ({ safeBackgroundTask: vi.fn() }));

function makeTelegramConfig(overrides: Partial<Parameters<typeof createTelegramBotOptions>[0]> = {}) {
  return {
    apiRoot: "",
    proxySecret: "",
    proxyUrl: "",
    forceIpv4: false,
    ...overrides,
  };
}

describe("createTelegramBotOptions", () => {
  it("does not configure an agent for direct Telegram API requests by default", () => {
    const options = createTelegramBotOptions(makeTelegramConfig());

    expect(options.client).toBeUndefined();
  });

  it("configures an IPv4 HTTPS agent for direct Telegram API requests when enabled", () => {
    const options = createTelegramBotOptions(makeTelegramConfig({ forceIpv4: true }));
    const agent = options.client?.baseFetchConfig?.agent;

    expect(agent).toBeInstanceOf(HttpsAgent);
    expect((agent as HttpsAgent).options.family).toBe(4);
    expect(options.client?.baseFetchConfig?.compress).toBe(true);
  });

  it("keeps reverse-proxy options when IPv4 mode is enabled", () => {
    const options = createTelegramBotOptions(
      makeTelegramConfig({
        apiRoot: "https://tg-proxy.example.com",
        proxySecret: "secret-abc",
        forceIpv4: true,
      }),
    );

    expect(options.client?.apiRoot).toBe("https://tg-proxy.example.com");
    expect(options.client?.fetch).toBeTypeOf("function");
    expect(options.client?.baseFetchConfig?.agent).toBeInstanceOf(HttpsAgent);
  });

  it("keeps forward proxy wiring when IPv4 mode is also enabled", () => {
    const options = createTelegramBotOptions(
      makeTelegramConfig({
        proxyUrl: "https://proxy.example.com:8443",
        forceIpv4: true,
      }),
    );

    expect(options.client?.baseFetchConfig?.agent).not.toBeInstanceOf(HttpsAgent);
    expect(options.client?.baseFetchConfig?.compress).toBe(true);
  });

  it("preserves reverse-proxy authentication and IPv4 on a redacted request failure", async () => {
    const savedConfig = { ...config.telegram };
    const root = "https://tg-proxy.example.com/custom";
    Object.assign(config.telegram, {
      apiRoot: root,
      proxySecret: "test-proxy-secret",
      proxyUrl: "",
      forceIpv4: true,
    });
    const container = createTestAppContainer();
    fetchMock.mockImplementationOnce((url: string) =>
      Promise.reject(new Error(`request to ${url} failed`)),
    );
    try {
      const bot = createBot(container);
      const error: unknown = await bot.api.getMe().catch((failure: unknown) => failure);

      expect(error).toBeInstanceOf(HttpError);
      expect(error).toHaveProperty("error.message", `request to ${root}/bot***/getMe failed`);
      expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
        `${root}/bot${config.telegram.token}/getMe`,
        expect.objectContaining({
          agent: expect.objectContaining({ options: expect.objectContaining({ family: 4 }) }),
          headers: expect.objectContaining({ "X-Proxy-Secret": "test-proxy-secret" }),
        }),
      );
    } finally {
      Object.assign(config.telegram, savedConfig);
      container.cleanupProcess("test");
      fetchMock.mockReset();
    }
  });
});
