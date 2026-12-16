import type { Api } from "grammy";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { KeyboardManager } from "../../../src/bot/keyboards/keyboard-manager.js";

const settingsMock = vi.hoisted(() => ({
  showConnectionNotices: true,
  project: vi.fn<() => { id: string; worktree: string; name?: string } | undefined>(() => undefined),
  session: vi.fn<() => { id: string; title: string; directory: string } | undefined>(() => undefined),
}));

vi.mock("../../../src/app/stores/settings-store.js", () => ({
  getCurrentProject: settingsMock.project,
  getCurrentSession: settingsMock.session,
  getCurrentAgent: () => "build",
  getCurrentModel: () => ({ providerID: "p", modelID: "m" }),
  getShowConnectionNotices: () => settingsMock.showConnectionNotices,
}));

describe("bot/keyboards/keyboard-manager connection notices", () => {
  const initialStatus = {
    checkedAt: 1,
    connection: { revision: 1, pid: 1 },
  };
  const nextStatus = {
    checkedAt: 2,
    connection: { revision: 2, pid: 2 },
  };
  const thirdStatus = {
    checkedAt: 3,
    connection: { revision: 3, pid: 3 },
  };

  beforeEach(() => {
    vi.resetAllMocks();
    settingsMock.showConnectionNotices = true;
    settingsMock.project.mockReturnValue(undefined);
    settingsMock.session.mockReturnValue(undefined);
  });

  it("skips startup and reconnect notices when connection notices are off", async () => {
    settingsMock.showConnectionNotices = false;
    const manager = new KeyboardManager();
    const sendMessage = vi.fn();
    manager.initialize({ sendMessage } as unknown as Api, 42);
    manager.beginStartup();

    await manager.sendStartupUpdate(42, initialStatus, () => false);
    await manager.sendOpenCodeConnectionUpdate(42, nextStatus, false);

    expect(sendMessage).not.toHaveBeenCalled();
    expect(manager.observesOpenCodeConnection()).toBe(true);
  });

  it("delivers future reconnect notices after toggling notices from off to on without replaying past ones", async () => {
    settingsMock.showConnectionNotices = false;
    const manager = new KeyboardManager();
    const sendMessage = vi.fn();
    manager.initialize({ sendMessage } as unknown as Api, 42);
    manager.beginStartup();

    await manager.sendStartupUpdate(42, initialStatus, () => false);
    await manager.sendOpenCodeConnectionUpdate(42, nextStatus, false);
    expect(sendMessage).not.toHaveBeenCalled();

    settingsMock.showConnectionNotices = true;
    await manager.flushConnectionNotices(42);
    expect(sendMessage).not.toHaveBeenCalled();

    await manager.sendOpenCodeConnectionUpdate(42, thirdStatus, false);
    expect(sendMessage).toHaveBeenCalledExactlyOnceWith(42, "🔌 Connection to OpenCode restored", {
      reply_markup: expect.anything(),
      disable_notification: true,
    });
  });

  it("settles a pending startup retry when notices are turned off so it does not replay later", async () => {
    const refused = Object.assign(new Error("Connection refused"), { code: "ECONNREFUSED" });
    const sendMessage = vi.fn().mockRejectedValueOnce(refused);
    const manager = new KeyboardManager();
    manager.initialize({ sendMessage } as unknown as Api, 42);
    manager.beginStartup();

    await manager.sendStartupUpdate(42, { checkedAt: 1, connection: null }, () => false);
    expect(sendMessage).toHaveBeenCalledTimes(1);

    settingsMock.showConnectionNotices = false;
    await manager.flushConnectionNotices(42);
    expect(sendMessage).toHaveBeenCalledTimes(1);

    settingsMock.showConnectionNotices = true;
    await manager.flushConnectionNotices(42);
    expect(sendMessage).toHaveBeenCalledTimes(1);

    await manager.sendOpenCodeConnectionUpdate(42, nextStatus, false);
    expect(sendMessage).toHaveBeenCalledTimes(2);
    expect(sendMessage).toHaveBeenNthCalledWith(2, 42, "🔌 Connected to OpenCode", {
      reply_markup: expect.anything(),
      disable_notification: true,
    });
  });

  it("skips restored selection notices on reconnect when connection notices are off", async () => {
    const saved = { id: "session-1", directory: "/repo", title: "Restored session" };
    settingsMock.project.mockReturnValue({ id: "project-1", worktree: saved.directory });
    settingsMock.session.mockReturnValue(saved);
    settingsMock.showConnectionNotices = false;

    const manager = new KeyboardManager();
    const sendMessage = vi.fn();
    manager.initialize({ sendMessage } as unknown as Api, 42);
    manager.beginStartup();
    await manager.sendStartupUpdate(42, { checkedAt: 1, connection: null }, () => false);

    await manager.sendRestoredSelectionUpdate(42);
    await manager.sendRestoredSelectionUpdate(42, saved);
    expect(sendMessage).not.toHaveBeenCalled();

    settingsMock.showConnectionNotices = true;
    await manager.sendRestoredSelectionUpdate(42, saved);
    expect(sendMessage).toHaveBeenCalledExactlyOnceWith(
      42,
      "📋 Connected to session “Restored session”",
      { reply_markup: expect.anything(), disable_notification: true },
    );
  });

  it("rechecks the setting when queued restoration notices run", async () => {
    const saved = { id: "session-1", directory: "/repo", title: "Restored session" };
    settingsMock.project.mockReturnValue({ id: "project-1", worktree: saved.directory });
    settingsMock.session.mockReturnValue(saved);

    const sendMessage = vi.fn();
    const manager = new KeyboardManager();
    manager.initialize({ sendMessage } as unknown as Api, 42);
    manager.beginStartup();
    await manager.sendStartupUpdate(42, initialStatus, () => true);
    sendMessage.mockClear();

    let releaseBlockingSend!: () => void;
    const blockingSend = new Promise<void>((resolve) => {
      releaseBlockingSend = resolve;
    });
    sendMessage.mockImplementationOnce(() => blockingSend);

    const blockingTask = manager.sendKeyboardUpdate(42);
    const pendingRefresh = manager.sendRestoredSelectionUpdate(42);
    const pendingRestored = manager.sendRestoredSelectionUpdate(42, saved);

    settingsMock.showConnectionNotices = false;
    releaseBlockingSend();
    await Promise.all([blockingTask, pendingRefresh, pendingRestored]);

    expect(sendMessage).toHaveBeenCalledExactlyOnceWith(
      42,
      "📋 Current session: “Restored session”",
      { reply_markup: expect.anything(), disable_notification: true },
    );
  });

  it("does not announce a reconnect observed while off if re-enabled before a blocked queue drains", async () => {
    let releaseBlockingSend!: () => void;
    const blockingSend = new Promise<void>((resolve) => {
      releaseBlockingSend = resolve;
    });
    const sendMessage = vi.fn();
    const manager = new KeyboardManager();
    manager.initialize({ sendMessage } as unknown as Api, 42);
    manager.beginStartup();
    await manager.sendStartupUpdate(42, initialStatus, () => false);
    sendMessage.mockClear();

    sendMessage.mockImplementationOnce(() => blockingSend);
    const blockingTask = manager.sendKeyboardUpdate(42);
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1));

    settingsMock.showConnectionNotices = false;
    const mutedReconnect = manager.sendOpenCodeConnectionUpdate(42, nextStatus, false);

    settingsMock.showConnectionNotices = true;
    releaseBlockingSend();
    await Promise.all([blockingTask, mutedReconnect]);
    await manager.flushConnectionNotices(42);

    expect(sendMessage).toHaveBeenCalledExactlyOnceWith(42, "📋 No session selected", {
      reply_markup: expect.anything(),
      disable_notification: true,
    });
  });

  it("skips a delayed reconnect title notice when notices are turned off, while keeping live renames", async () => {
    vi.useFakeTimers();
    try {
      const saved = { id: "session-1", directory: "/repo", title: "Updated title" };
      settingsMock.project.mockReturnValue({ id: "project-1", worktree: saved.directory });
      settingsMock.session.mockReturnValue(saved);

      const sendMessage = vi.fn();
      const manager = new KeyboardManager();
      manager.initialize({ sendMessage } as unknown as Api, 42);
      manager.beginStartup();
      await manager.sendStartupUpdate(42, initialStatus, () => true);
      sendMessage.mockClear();

      manager.scheduleDashboardTitleUpdate(42, { isConnectionNotice: true });
      settingsMock.showConnectionNotices = false;
      await vi.advanceTimersByTimeAsync(1000);
      expect(sendMessage).not.toHaveBeenCalled();

      manager.scheduleDashboardTitleUpdate(42);
      await vi.advanceTimersByTimeAsync(1000);
      expect(sendMessage).toHaveBeenCalledExactlyOnceWith(
        42,
        "✏️ Session renamed: “Updated title”",
        { reply_markup: expect.anything(), disable_notification: true },
      );

      sendMessage.mockClear();
      settingsMock.showConnectionNotices = true;
      manager.scheduleDashboardTitleUpdate(42, { isConnectionNotice: true });
      await vi.advanceTimersByTimeAsync(1000);
      expect(sendMessage).toHaveBeenCalledExactlyOnceWith(42, "✏️ Session renamed: “Updated title”", {
        reply_markup: expect.anything(),
        disable_notification: true,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not replay a stalled startup send after OFF to ON, and still announces a newer connection", async () => {
    const refused = Object.assign(new Error("Connection refused"), { code: "ECONNREFUSED" });
    let rejectInitialSend!: (error: Error) => void;
    const initialSend = new Promise<void>((_, reject) => {
      rejectInitialSend = reject;
    });
    const sendMessage = vi.fn().mockImplementationOnce(() => initialSend);
    const manager = new KeyboardManager();
    manager.initialize({ sendMessage } as unknown as Api, 42);
    manager.beginStartup();

    const startupTask = manager.sendStartupUpdate(42, { checkedAt: 1, connection: null }, () => false);
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1));

    settingsMock.showConnectionNotices = false;
    const mutedFlush = manager.flushConnectionNotices(42);
    settingsMock.showConnectionNotices = true;
    const reconnectTask = manager.sendOpenCodeConnectionUpdate(42, nextStatus, false);

    rejectInitialSend(refused);
    await Promise.all([startupTask, mutedFlush, reconnectTask]);
    await manager.flushConnectionNotices(42);

    expect(sendMessage).toHaveBeenCalledTimes(2);
    expect(sendMessage).toHaveBeenNthCalledWith(2, 42, "🔌 Connected to OpenCode", {
      reply_markup: expect.anything(),
      disable_notification: true,
    });
  });

  it("still sends the reconnect refresh if a preceding queued live rename fails to send", async () => {
    vi.useFakeTimers();
    try {
      const saved = { id: "session-1", directory: "/repo", title: "Latest title" };
      settingsMock.project.mockReturnValue({ id: "project-1", worktree: saved.directory });
      settingsMock.session.mockReturnValue(saved);

      const sendMessage = vi.fn();
      const manager = new KeyboardManager();
      manager.initialize({ sendMessage } as unknown as Api, 42);
      manager.beginStartup();
      await manager.sendStartupUpdate(42, initialStatus, () => true);
      sendMessage.mockClear();

      let releaseBlockingSend!: () => void;
      const blockingSend = new Promise<void>((resolve) => {
        releaseBlockingSend = resolve;
      });
      sendMessage
        .mockImplementationOnce(() => blockingSend)
        .mockRejectedValueOnce(new Error("Telegram send failed"))
        .mockResolvedValueOnce(undefined);

      const blockingTask = manager.sendKeyboardUpdate(42);
      manager.scheduleDashboardTitleUpdate(42);
      await vi.advanceTimersByTimeAsync(1000);
      const refreshTask = manager.sendRestoredSelectionUpdate(42);

      releaseBlockingSend();
      await Promise.all([blockingTask, refreshTask]);

      expect(sendMessage).toHaveBeenCalledTimes(3);
      expect(sendMessage).toHaveBeenNthCalledWith(2, 42, "✏️ Session renamed: “Latest title”", {
        reply_markup: expect.anything(),
        disable_notification: true,
      });
      expect(sendMessage).toHaveBeenNthCalledWith(3, 42, "📋 Current session: “Latest title”", {
        reply_markup: expect.anything(),
        disable_notification: true,
      });
    } finally {
      vi.useRealTimers();
    }
  });
});
