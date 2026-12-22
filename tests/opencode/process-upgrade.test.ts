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
      stdout: `${"x".repeat(5000)}Upgrade complete\n`,
      stderr: "",
    });

    const result = await upgradeLocalOpencode();

    expect(mocked.execFileAsyncMock).toHaveBeenCalledWith(
      expect.stringContaining("opencode"),
      ["upgrade"],
      expect.objectContaining({ timeout: expect.any(Number) }),
    );
    expect(result.status).toBe("updated");
    expect(result.output.length).toBe(1500);
    expect(result.output.endsWith("Upgrade complete")).toBe(true);
  });

  it.each([
    ["\x1b[31mUpgrade failed\x1b[0m\nEACCES\nDone", "failed"],
    ["opencode upgrade skipped: 1.18.8 is already installed\nDone", "current"],
    ["Done", "failed"],
  ])("checks the CLI verdict even on exit 0: %s", async (stderr, status) => {
    mocked.execFileAsyncMock.mockResolvedValue({ stdout: "", stderr });
    expect((await upgradeLocalOpencode()).status).toBe(status);
  });

  it("reports the CLI's error output when the upgrade fails", async () => {
    mocked.execFileAsyncMock.mockRejectedValue({
      stdout: "Resolving...",
      stderr: "npm ERR! code EACCES",
      message: "Command failed",
    });

    const result = await upgradeLocalOpencode();

    expect(result.status).toBe("failed");
    expect(result.output).toBe("Resolving...\nnpm ERR! code EACCES");
  });
});
