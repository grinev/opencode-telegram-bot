import fs from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { createTestHome } from "../helpers/test-environment.js";

it.each([
  { arg: "123456789:short-test", fileToken: "123456789:short-test", label: "a file-only token" },
  { arg: "123456789:synthetic_ArgumentTokenForTests", label: "a token-shaped argument" },
  {
    arg: "123456789:synthetic_ArgumentTokenForTests",
    specialFile: true,
    label: "a token-shaped argument with a non-regular .env",
  },
  { arg: "ordinary-command", label: "an ordinary argument" },
])("handles $label without changing usage or exit status", async ({ arg, fileToken, specialFile }) => {
  const home = await createTestHome("opencode-telegram-cli-argument-");
  const envFile = path.join(home, ".env");
  if (fileToken) {
    await fs.writeFile(envFile, `TELEGRAM_BOT_TOKEN=${fileToken}\n`);
  } else if (specialFile) {
    await fs.mkdir(envFile);
  }
  const envReads = vi.spyOn(fs, "readFile");
  const previousToken = process.env.TELEGRAM_BOT_TOKEN;
  vi.stubEnv("OPENCODE_TELEGRAM_HOME", home);
  vi.stubEnv("TELEGRAM_BOT_TOKEN", undefined);
  vi.stubEnv("OPENCODE_TELEGRAM_RUNTIME_MODE", "installed");
  const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  const previousExitCode = process.exitCode;
  const argv = process.argv;
  process.argv = [...argv.slice(0, 2), arg];
  try {
    vi.resetModules();
    await import("../../src/cli.js");
    await vi.waitFor(() => expect(process.exitCode).toBe(2));

    const expected = arg === "ordinary-command" ? arg : "***";
    expect(stderr).toHaveBeenCalledExactlyOnceWith(`Unknown command: ${expected}\n`);
    expect(stdout).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("Usage:"));
    expect(process.env.TELEGRAM_BOT_TOKEN).toBeUndefined();
    if (specialFile) {
      expect(envReads).not.toHaveBeenCalledWith(envFile, expect.anything());
    }
  } finally {
    process.exitCode = previousExitCode;
    process.argv = argv;
    vi.stubEnv("TELEGRAM_BOT_TOKEN", previousToken);
    stdout.mockRestore();
    stderr.mockRestore();
    envReads.mockRestore();
  }
});
