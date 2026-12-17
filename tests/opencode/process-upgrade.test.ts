import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as path from "node:path";
import * as fs from "node:fs";
import * as os from "node:os";

const mocked = vi.hoisted(() => ({
  execFileAsyncMock: vi.fn(),
}));

vi.mock("node:child_process", async () => {
  const util = await import("node:util");
  const execFile = Object.assign(vi.fn(), {
    [util.promisify.custom]: mocked.execFileAsyncMock,
  });
  return { exec: vi.fn(), execFile, spawn: vi.fn() };
});

import { upgradeLocalOpencode } from "../../src/opencode/process.js";

describe("opencode/process upgradeLocalOpencode", () => {
  let tempRoot: string;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-upgrade-"));
    fs.writeFileSync(
      path.join(tempRoot, process.platform === "win32" ? "opencode.exe" : "opencode"),
      "",
      { mode: 0o755 },
    );
    vi.stubEnv("PATH", tempRoot);
    vi.stubEnv("OPENCODE_BIN_PATH", "");
    mocked.execFileAsyncMock.mockReset();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it("runs `opencode upgrade` and keeps the tail of its output", async () => {
    mocked.execFileAsyncMock.mockResolvedValue({
      stdout: `${"x".repeat(5000)}2.5.0 installed\n`,
      stderr: "",
    });

    const result = await upgradeLocalOpencode();

    expect(mocked.execFileAsyncMock).toHaveBeenCalledWith(
      expect.stringContaining("opencode"),
      ["upgrade"],
      expect.objectContaining({ timeout: expect.any(Number) }),
    );
    expect(result.ok).toBe(true);
    expect(result.output.length).toBe(1500);
    expect(result.output.endsWith("2.5.0 installed")).toBe(true);
  });

  it("reports the CLI's error output when the upgrade fails", async () => {
    mocked.execFileAsyncMock.mockRejectedValue({
      stdout: "Resolving...",
      stderr: "npm ERR! code EACCES",
      message: "Command failed",
    });

    const result = await upgradeLocalOpencode();

    expect(result.ok).toBe(false);
    expect(result.output).toBe("Resolving...\nnpm ERR! code EACCES");
  });
});
