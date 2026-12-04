import { afterEach, describe, expect, it, vi } from "vitest";
import { ensureTestEnvironment } from "./test-environment.js";

describe("test environment isolation", () => {
  afterEach(() => { vi.unstubAllEnvs(); ensureTestEnvironment(); });

  it("never inherits the live bot's settings directory", () => {
    vi.stubEnv("OPENCODE_TELEGRAM_HOME", "/opt/bot/data");
    ensureTestEnvironment();
    expect(process.env.OPENCODE_TELEGRAM_HOME).not.toBe("/opt/bot/data");
    expect(process.env.OPENCODE_TELEGRAM_HOME).toContain("test-home");
  });

  it("does not inherit live Telegram credentials or the production API version", () => {
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "production-token-placeholder");
    vi.stubEnv("OPENCODE_SERVER_VERSION", "v2");
    ensureTestEnvironment();
    expect(process.env.TELEGRAM_BOT_TOKEN).toBe("test-telegram-token");
    expect(process.env.OPENCODE_SERVER_VERSION).toBe("v1");
  });
});
