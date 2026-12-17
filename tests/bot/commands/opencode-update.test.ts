import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CommandContext, Context } from "grammy";
import { t } from "../../../src/i18n/index.js";

const mocked = vi.hoisted(() => ({
  readLocalOpencodeVersionMock: vi.fn(),
  resolveLocalOpencodeTargetMock: vi.fn(),
  upgradeLocalOpencodeMock: vi.fn(),
  editBotTextMock: vi.fn(),
}));

vi.mock("../../../src/opencode/process.js", () => ({
  readLocalOpencodeVersion: mocked.readLocalOpencodeVersionMock,
  resolveLocalOpencodeTarget: mocked.resolveLocalOpencodeTargetMock,
  upgradeLocalOpencode: mocked.upgradeLocalOpencodeMock,
}));

vi.mock("../../../src/opencode/server-target.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../src/opencode/server-target.js")>()),
  getActiveOpencodeServer: () => ({ url: "http://localhost:4096" }),
}));

vi.mock("../../../src/bot/messages/telegram-text.js", () => ({
  editBotText: mocked.editBotTextMock,
}));

vi.mock("../../../src/utils/logger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { opencodeUpdateCommand } from "../../../src/bot/commands/opencode-update-command.js";

function createContext(messageId = 10): CommandContext<Context> {
  return {
    chat: { id: 42, type: "private" },
    api: {},
    reply: vi.fn().mockResolvedValue({ message_id: messageId }),
  } as unknown as CommandContext<Context>;
}

async function runUpdate(ctx: CommandContext<Context>): Promise<void> {
  await opencodeUpdateCommand(ctx);
  await vi.waitFor(() => expect(mocked.editBotTextMock).toHaveBeenCalled());
}

describe("bot/commands/opencode-update", () => {
  beforeEach(() => {
    mocked.readLocalOpencodeVersionMock.mockReset().mockResolvedValue("2.5.0");
    mocked.resolveLocalOpencodeTargetMock.mockReset().mockReturnValue({ host: "localhost", port: 4096 });
    mocked.upgradeLocalOpencodeMock.mockReset().mockResolvedValue({ ok: true, output: "" });
    mocked.editBotTextMock.mockReset().mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("warns in a container and for a remote server", async () => {
    vi.stubEnv("OPENCODE_TELEGRAM_CONTAINER", "1");
    const containerCtx = createContext();
    await opencodeUpdateCommand(containerCtx);
    expect(containerCtx.reply).toHaveBeenCalledWith(t("runtime.container.command_unavailable"));

    vi.unstubAllEnvs();
    mocked.resolveLocalOpencodeTargetMock.mockReturnValue(null);
    const remoteCtx = createContext();
    await opencodeUpdateCommand(remoteCtx);
    expect(remoteCtx.reply).toHaveBeenCalledWith(t("opencode_update.remote_configured"));

    expect(mocked.upgradeLocalOpencodeMock).not.toHaveBeenCalled();
  });

  it("runs the upgrade and reports the installed version", async () => {
    const ctx = createContext();

    await runUpdate(ctx);

    expect(ctx.reply).toHaveBeenCalledWith(t("opencode_update.updating"));
    expect(mocked.upgradeLocalOpencodeMock).toHaveBeenCalledOnce();
    expect(mocked.editBotTextMock).toHaveBeenCalledWith({
      api: ctx.api,
      chatId: 42,
      messageId: 10,
      text: t("opencode_update.success", { version: "2.5.0" }),
    });
  });

  it("shows the CLI error output, or the generic error when it printed nothing", async () => {
    mocked.upgradeLocalOpencodeMock.mockResolvedValue({ ok: false, output: "npm ERR! EACCES" });
    await runUpdate(createContext());
    expect(mocked.editBotTextMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        text: t("opencode_update.failed_with_error", { error: "npm ERR! EACCES" }),
      }),
    );

    mocked.editBotTextMock.mockClear();
    mocked.upgradeLocalOpencodeMock.mockResolvedValue({ ok: false, output: "" });
    await runUpdate(createContext());
    expect(mocked.editBotTextMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        text: t("opencode_update.failed_with_error", { error: t("common.unknown_error") }),
      }),
    );
  });

  it("still reports failure when the upgrade throws", async () => {
    mocked.upgradeLocalOpencodeMock.mockRejectedValue(new Error("boom"));

    await runUpdate(createContext());

    expect(mocked.editBotTextMock).toHaveBeenCalledWith(
      expect.objectContaining({
        text: t("opencode_update.failed_with_error", { error: t("common.unknown_error") }),
      }),
    );
  });
});
