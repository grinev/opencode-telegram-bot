import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { activeOpenAi, fetch } = vi.hoisted(() => ({ activeOpenAi: vi.fn(), fetch: vi.fn() }));
vi.mock("node-fetch", () => ({ default: fetch }));
vi.mock("../../../src/opencode/client.js", () => ({
  opencodeServerVersion: "v2",
  opencodeV2Client: { credential: { activeOpenAi } },
}));
import { getOpenAiQuota, parseOpenAiQuota, resetOpenAiQuotaCache } from "../../../src/app/services/openai-quota-service.js";

const payload = { rate_limit: {
  primary_window: { used_percent: 20, limit_window_seconds: 604800, reset_at: 2000000 },
  secondary_window: { used_percent: 5, limit_window_seconds: 18000, reset_after_seconds: 60 },
} };

describe("OpenAI subscription quota", () => {
  beforeEach(() => { resetOpenAiQuotaCache(); fetch.mockReset(); });
  afterEach(() => { vi.unstubAllGlobals(); });

  it("classifies reversed windows by duration, not primary/secondary position", () => {
    const result = parseOpenAiQuota(payload, 1000);
    expect(result.weekly).toEqual({ used: 20, remaining: 80, resetAt: 2000000000 });
    expect(result.fiveHour).toEqual({ used: 5, remaining: 95, resetAt: 61000 });
  });
  it("never invents a percentage for missing/unknown windows", () => {
    expect(parseOpenAiQuota({ rate_limit: { primary_window: { used_percent: 10 } } }).status).toBe("unavailable");
    expect(parseOpenAiQuota(null).fiveHour).toBeNull();
    expect(parseOpenAiQuota({ rate_limit: { primary_window: { used_percent: null, limit_window_seconds: 18000 } } }).status).toBe("unavailable");
  });
  it("preserves zero usage and clamps out-of-range percentages", () => {
    expect(parseOpenAiQuota({ rate_limit: { primary_window: { used_percent: 0, limit_window_seconds: 18000 } } }).fiveHour?.remaining).toBe(100);
    expect(parseOpenAiQuota({ rate_limit: { primary_window: { used_percent: 150, limit_window_seconds: 18000 } } }).fiveHour?.remaining).toBe(0);
  });
  it("does not send a new SIWC token to the incompatible Codex usage API", async () => {
    activeOpenAi.mockResolvedValue({ data: { id: "one", access: "not-logged", direct: true } });
    expect((await getOpenAiQuota()).status).toBe("unsupported");
    expect(fetch).not.toHaveBeenCalled();
  });
  it("reads the active account's compatible grant and caches for one minute", async () => {
    fetch.mockResolvedValue({ ok: true, json: async () => payload });
    activeOpenAi.mockResolvedValue({ data: { id: "one", access: "opaque-test-token", direct: false } });
    expect((await getOpenAiQuota()).weekly?.used).toBe(20);
    await getOpenAiQuota();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]?.[0]).toBe("https://chatgpt.com/backend-api/wham/usage");
  });
  it("uses a scoped IPv4 connection with a finite timeout, not global DNS changes", async () => {
    fetch.mockResolvedValue({ ok: true, json: async () => payload });
    activeOpenAi.mockResolvedValue({ data: { id: "one", access: "opaque-test-token", direct: false } });
    expect((await getOpenAiQuota()).status).toBe("available");
    expect(fetch.mock.calls[0]?.[1]).toMatchObject({
      agent: { options: { family: 4, keepAlive: true } },
      timeout: 15_000,
      size: 1024 * 1024,
    });
  });
  it("does not reuse another active account's quota", async () => {
    fetch.mockResolvedValue({ ok: true, json: async () => payload });
    activeOpenAi.mockResolvedValue({ data: { id: "one", access: "one", direct: false } });
    await getOpenAiQuota();
    activeOpenAi.mockResolvedValue({ data: { id: "two", access: "two", direct: false } });
    await getOpenAiQuota();
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it("retries a transient connection failure once without changing the login", async () => {
    fetch.mockRejectedValueOnce(new Error("network")).mockResolvedValueOnce({ ok: true, json: async () => payload });
    activeOpenAi.mockResolvedValue({ data: { id: "one", access: "secret", direct: false } });
    expect((await getOpenAiQuota()).status).toBe("available");
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it("retries a temporary provider error once", async () => {
    fetch.mockResolvedValueOnce({ ok: false, status: 503 }).mockResolvedValueOnce({ ok: true, json: async () => payload });
    activeOpenAi.mockResolvedValue({ data: { id: "one", access: "secret", direct: false } });
    expect((await getOpenAiQuota()).status).toBe("available");
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it("returns unknown on authorization or network failures, without stale numbers", async () => {
    fetch.mockResolvedValue({ ok: false, status: 401 });
    activeOpenAi.mockResolvedValue({ data: { id: "one", access: "secret", direct: false } });
    expect((await getOpenAiQuota()).status).toBe("unavailable");
    expect(fetch).toHaveBeenCalledTimes(1);
    resetOpenAiQuotaCache();
    fetch.mockRejectedValue(new Error("network"));
    expect((await getOpenAiQuota()).weekly).toBeNull();
  });
});
