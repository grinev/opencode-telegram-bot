import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Context } from "grammy";
import { t } from "../../../src/i18n/index.js";

const mocked = vi.hoisted(() => ({
  resolveLocalOpencodeTargetMock: vi.fn(),
  findServerPidMock: vi.fn(),
  killServerProcessMock: vi.fn(),
  clearStandServerPidMock: vi.fn(),
  editBotTextMock: vi.fn(),
  loggerInfoMock: vi.fn(),
  loggerErrorMock: vi.fn(),
  clearRuntimeStateMock: vi.fn(),
  getBusySessionsMock: vi.fn(),
  clearAllForegroundMock: vi.fn(),
  attachGetSnapshotMock: vi.fn(),
  markAttachedSessionIdleMock: vi.fn(),
  clearPromptResponseModeMock: vi.fn(),
  notifyUnavailableMock: vi.fn(),
  config: {
    opencode: {
      apiUrl: "http://localhost:4096",
    },
  },
}));

vi.mock("../../../src/config.js", () => ({
  config: mocked.config,
}));

vi.mock("../../../src/opencode/process.js", () => ({
  resolveLocalOpencodeTarget: mocked.resolveLocalOpencodeTargetMock,
  findServerPid: mocked.findServerPidMock,
  killServerProcess: mocked.killServerProcessMock,
  clearStandServerPid: mocked.clearStandServerPidMock,
}));

vi.mock("../../../src/bot/messages/telegram-text.js", () => ({
  editBotText: mocked.editBotTextMock,
}));

vi.mock("../../../src/utils/logger.js", () => ({
  logger: {
    debug: vi.fn(),
    info: mocked.loggerInfoMock,
    warn: vi.fn(),
    error: mocked.loggerErrorMock,
  },
}));

vi.mock("../../../src/app/services/attach-service.js", () => ({
  markAttachedSessionIdle: mocked.markAttachedSessionIdleMock,
}));

vi.mock("../../../src/bot/handlers/prompt.js", () => ({
  clearPromptResponseMode: mocked.clearPromptResponseModeMock,
}));

const withdrawPromptQueueMock = vi.hoisted(() => vi.fn());
const withdrawAllHandedOverPromptsMock = vi.hoisted(() => vi.fn());

vi.mock("../../../src/bot/handlers/prompt-handover.js", () => ({
  withdrawAllHandedOverPrompts: withdrawAllHandedOverPromptsMock,
}));

vi.mock("../../../src/app/services/prompt-inbox-service.js", () => ({
  withdrawPromptQueue: withdrawPromptQueueMock,
}));

import { opencodeStopCommand } from "../../../src/bot/commands/opencode-stop-command.js";
import { promptQueue } from "../../../src/app/managers/prompt-queue-manager.js";
import {
  __resetOpencodeServerTargetForTests,
  switchOpencodeServer,
} from "../../../src/opencode/server-target.js";
import { createIncomingPrompt } from "../../../src/app/types/prompt.js";
import { startInteractionForTest } from "../../helpers/interaction.js";
import { createTestAppContainer } from "../../helpers/app-container.js";
import type { AppContainer } from "../../../src/app/bootstrap/app-container.js";

function createContext(): Context {
  return {
    chat: { id: 42, type: "private" },
    api: {},
    reply: vi.fn().mockResolvedValue({ message_id: 11 }),
  } as unknown as Context;
}

function createDeps() {
  return {
    ...container,
    resetRuntimeStreams: mocked.clearRuntimeStateMock,
    foregroundSessionState: {
      getBusySessions: mocked.getBusySessionsMock,
      clearAll: mocked.clearAllForegroundMock,
    } as never,
    attachManager: { getSnapshot: mocked.attachGetSnapshotMock } as never,
    opencodeReadyLifecycle: { notifyUnavailable: mocked.notifyUnavailableMock } as never,
  };
}

let container: AppContainer;

beforeEach(() => {
  container = createTestAppContainer();
});

describe("bot/commands/opencode-stop-command", () => {
  beforeEach(() => {
    mocked.resolveLocalOpencodeTargetMock.mockReset();
    mocked.findServerPidMock.mockReset();
    mocked.killServerProcessMock.mockReset();
    mocked.clearStandServerPidMock.mockReset();
    mocked.editBotTextMock.mockReset();
    mocked.loggerInfoMock.mockReset();
    mocked.loggerErrorMock.mockReset();
    mocked.clearRuntimeStateMock.mockReset();
    mocked.getBusySessionsMock.mockReset();
    mocked.clearAllForegroundMock.mockReset();
    mocked.attachGetSnapshotMock.mockReset();
    mocked.markAttachedSessionIdleMock.mockReset();
    mocked.clearPromptResponseModeMock.mockReset();
    mocked.notifyUnavailableMock.mockReset();
    promptQueue.__resetForTests();
    __resetOpencodeServerTargetForTests();
    container.interactionManager.clear("test_setup");

    mocked.config.opencode.apiUrl = "http://localhost:4096";
    mocked.resolveLocalOpencodeTargetMock.mockReturnValue({ host: "localhost", port: 4096 });
    mocked.editBotTextMock.mockResolvedValue(undefined);
    mocked.getBusySessionsMock.mockReturnValue([]);
    mocked.attachGetSnapshotMock.mockReturnValue(null);
    mocked.markAttachedSessionIdleMock.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("warns when running in a container even if the API URL is local", async () => {
    const ctx = createContext();
    vi.stubEnv("OPENCODE_TELEGRAM_CONTAINER", "1");

    await opencodeStopCommand(ctx as never, createDeps());

    expect(ctx.reply).toHaveBeenCalledWith(t("runtime.container.command_unavailable"));
    expect(mocked.findServerPidMock).not.toHaveBeenCalled();
    expect(mocked.resolveLocalOpencodeTargetMock).not.toHaveBeenCalled();
    expect(mocked.clearRuntimeStateMock).not.toHaveBeenCalled();
  });

  it("warns when OPENCODE_API_URL points to a remote server", async () => {
    const ctx = createContext();
    mocked.config.opencode.apiUrl = "https://example.com";
    mocked.resolveLocalOpencodeTargetMock.mockReturnValue(null);

    await opencodeStopCommand(ctx as never, createDeps());

    expect(ctx.reply).toHaveBeenCalledWith(t("opencode_stop.remote_configured"));
    expect(mocked.findServerPidMock).not.toHaveBeenCalled();
    expect(mocked.clearRuntimeStateMock).not.toHaveBeenCalled();
  });

  it("reports not_running when no local process is found", async () => {
    const ctx = createContext();
    mocked.findServerPidMock.mockResolvedValue(null);

    await opencodeStopCommand(ctx as never, createDeps());

    expect(ctx.reply).toHaveBeenCalledWith(t("opencode_stop.not_running"));
    expect(mocked.killServerProcessMock).not.toHaveBeenCalled();
    expect(mocked.clearRuntimeStateMock).not.toHaveBeenCalled();
  });

  it("stops the server the bot switched to instead of the configured one", async () => {
    const ctx = createContext();
    switchOpencodeServer({ url: "http://127.0.0.1:28894" });
    mocked.resolveLocalOpencodeTargetMock.mockReturnValue({ host: "127.0.0.1", port: 28894 });
    mocked.findServerPidMock.mockResolvedValue(789);
    mocked.killServerProcessMock.mockResolvedValue(true);

    await opencodeStopCommand(ctx as never, createDeps());

    expect(mocked.resolveLocalOpencodeTargetMock).toHaveBeenCalledWith("http://127.0.0.1:28894");
    expect(mocked.findServerPidMock).toHaveBeenCalledWith(28894);
    expect(mocked.killServerProcessMock).toHaveBeenCalledWith(789, 5000);
  });

  it("stops the process found on the configured port without a health check", async () => {
    const ctx = createContext();
    mocked.findServerPidMock.mockResolvedValue(456);
    mocked.killServerProcessMock.mockResolvedValue(true);

    await opencodeStopCommand(ctx as never, createDeps());

    expect(ctx.reply).toHaveBeenCalledWith(t("opencode_stop.stopping", { pid: 456 }));
    expect(mocked.killServerProcessMock).toHaveBeenCalledWith(456, 5000);
    expect(mocked.clearStandServerPidMock).toHaveBeenCalledWith(456);
    expect(mocked.clearRuntimeStateMock).toHaveBeenCalledWith("opencode_stop");
    expect(mocked.clearAllForegroundMock).toHaveBeenCalledWith("opencode_stop");
    expect(promptQueue.size()).toBe(0);
    expect(container.interactionManager.isActive()).toBe(false);
    expect(mocked.notifyUnavailableMock).toHaveBeenCalledWith("opencode_stop");
    expect(mocked.editBotTextMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ text: t("opencode_stop.success") }),
    );
  });

  it("withdraws prompts waiting in the OpenCode inbox before stopping the server", async () => {
    const ctx = createContext();
    const order: string[] = [];
    withdrawPromptQueueMock.mockReset().mockImplementation(async () => {
      order.push("withdraw");
    });
    withdrawAllHandedOverPromptsMock.mockReset().mockImplementation(async () => {
      order.push("withdraw_handed_over");
    });
    mocked.findServerPidMock.mockResolvedValue(456);
    mocked.killServerProcessMock.mockImplementation(async () => {
      order.push("kill");
      return true;
    });

    await opencodeStopCommand(ctx as never, createDeps());

    expect(withdrawPromptQueueMock).toHaveBeenCalledWith(
      "opencode_stop",
      expect.anything(),
    );
    expect(withdrawAllHandedOverPromptsMock).toHaveBeenCalledWith("opencode_stop");
    expect(order).toEqual(["withdraw", "withdraw_handed_over", "kill"]);
  });

  it("ends the lost run in the chat after the kill and before the local reset", async () => {
    const ctx = createContext();
    const order: string[] = [];
    mocked.findServerPidMock.mockResolvedValue(456);
    mocked.killServerProcessMock.mockImplementation(async () => {
      order.push("kill");
      return true;
    });
    mocked.clearRuntimeStateMock.mockImplementation(() => {
      order.push("reset");
    });
    const endRunLostWithServer = vi.fn(async (reason: string) => {
      order.push(`end:${reason}`);
    });

    await opencodeStopCommand(ctx as never, { ...createDeps(), endRunLostWithServer });

    expect(order).toEqual(["kill", "end:opencode_stop", "reset"]);
  });

  it("clears busy sessions and attached state after a successful stop", async () => {
    const ctx = createContext();
    mocked.findServerPidMock.mockResolvedValue(456);
    mocked.killServerProcessMock.mockResolvedValue(true);
    mocked.getBusySessionsMock.mockReturnValue([
      { sessionId: "session-1", directory: "D:/repo", markedAt: 1 },
      { sessionId: "session-2", directory: "D:/repo", markedAt: 2 },
    ]);
    mocked.attachGetSnapshotMock.mockReturnValue({
      sessionId: "session-1",
      directory: "D:/repo",
      busy: true,
    });
    promptQueue.add(createIncomingPrompt("queued after hang"));
    startInteractionForTest(container.interactionManager, {
      kind: "question",
      expectedInput: "mixed",
    });

    await opencodeStopCommand(ctx as never, createDeps());

    expect(promptQueue.size()).toBe(0);
    expect(container.interactionManager.isActive()).toBe(false);

    expect(mocked.markAttachedSessionIdleMock).toHaveBeenCalledWith("session-1", expect.anything());
    expect(mocked.clearPromptResponseModeMock).toHaveBeenCalledWith("session-1");
    expect(mocked.clearPromptResponseModeMock).toHaveBeenCalledWith("session-2");
  });

  it("reports stop_error and skips cleanup when process termination fails", async () => {
    const ctx = createContext();
    mocked.findServerPidMock.mockResolvedValue(456);
    mocked.killServerProcessMock.mockResolvedValue(false);

    await opencodeStopCommand(ctx as never, createDeps());

    expect(mocked.clearRuntimeStateMock).not.toHaveBeenCalled();
    expect(mocked.clearAllForegroundMock).not.toHaveBeenCalled();
    expect(mocked.clearStandServerPidMock).not.toHaveBeenCalled();
    expect(mocked.editBotTextMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        text: t("opencode_stop.stop_error", { error: t("common.unknown_error") }),
      }),
    );
  });
});
