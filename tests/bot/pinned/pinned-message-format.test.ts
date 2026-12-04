import { describe, expect, it } from "vitest";
import { formatModelDisplayName, formatOpenAiQuota } from "../../../src/bot/pinned/pinned-message-format.js";

describe("formatModelDisplayName", () => {
  it("appends a non-empty variant in parentheses", () => {
    expect(formatModelDisplayName("opencode-go", "deepseek-v4-flash", "low")).toBe(
      "opencode-go/deepseek-v4-flash (low)",
    );
  });

  it("shows the literal default variant", () => {
    expect(formatModelDisplayName("opencode-go", "deepseek-v4-flash", "default")).toBe(
      "opencode-go/deepseek-v4-flash (default)",
    );
  });

  it("omits parentheses when variant is absent", () => {
    expect(formatModelDisplayName("opencode-go", "deepseek-v4-flash")).toBe(
      "opencode-go/deepseek-v4-flash",
    );
  });

  it("omits an empty variant", () => {
    expect(formatModelDisplayName("opencode-go", "deepseek-v4-flash", "")).toBe(
      "opencode-go/deepseek-v4-flash",
    );
  });

  it("does not append a variant when the model is unknown", () => {
    expect(formatModelDisplayName(undefined, undefined, "low")).toBe("Unknown");
  });
});

describe("OpenAI quota formatting", () => {
  it("shows used/remaining quota and keeps an absent window unknown", () => {
    const lines = formatOpenAiQuota({ status: "available", fetchedAt: 0,
      fiveHour: { used: 12.5, remaining: 87.5, resetAt: null }, weekly: null });
    expect(lines[0]).toContain("12.5% used");
    expect(lines[0]).toContain("87.5% left");
    expect(lines[1]).toBe("OpenAI 7d: Unknown");
  });
  it("does not disguise unavailable account quota as zero percent", () => {
    const lines = formatOpenAiQuota({ status: "unsupported", fetchedAt: 0, fiveHour: null, weekly: null });
    expect(lines.join(" ")).toContain("usage unavailable");
    expect(lines.join(" ")).not.toContain("0%");
    expect(lines[1]).toBe("https://chatgpt.com/settings/usage");
  });
  it("does not blame the active sign-in for a transport failure", () => {
    const lines = formatOpenAiQuota({ status: "unavailable", fetchedAt: 0, fiveHour: null, weekly: null });
    expect(lines[0]).toBe("OpenAI 5h / 7d: usage unavailable");
    expect(lines[0]).not.toContain("sign-in");
  });
});
