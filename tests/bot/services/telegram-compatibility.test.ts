import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableTelegramLegacyMode, setTelegramCompatibility, useLiveUpdates, useRichText } from "../../../src/bot/services/telegram-compatibility.js";

describe("Telegram compatibility settings", () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "telegram-compatibility-"));
    vi.stubEnv("OPENCODE_TELEGRAM_HOME", home);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { force: true, recursive: true });
  });

  it("defaults to enabled and saves the switches independently", () => {
    expect(useLiveUpdates()).toBe(true);
    expect(useRichText()).toBe(true);
    setTelegramCompatibility("richText", false);
    expect(useRichText()).toBe(false);
    expect(useLiveUpdates()).toBe(true);
    setTelegramCompatibility("liveUpdates", false);
    expect(JSON.parse(readFileSync(join(home, "telegram-compatibility.json"), "utf8"))).toEqual({ richText: false, liveUpdates: false });
  });

  it("picks up an SSH change without restarting", () => {
    expect(useLiveUpdates()).toBe(true);
    writeFileSync(join(home, "telegram-compatibility.json"), '{"liveUpdates":false}');
    expect(useLiveUpdates()).toBe(false);
  });

  it("turns both settings off idempotently and still allows individual changes", () => {
    enableTelegramLegacyMode();
    enableTelegramLegacyMode();
    expect(useRichText()).toBe(false);
    expect(useLiveUpdates()).toBe(false);
    setTelegramCompatibility("richText", true);
    expect(useRichText()).toBe(true);
    expect(useLiveUpdates()).toBe(false);
  });
});
