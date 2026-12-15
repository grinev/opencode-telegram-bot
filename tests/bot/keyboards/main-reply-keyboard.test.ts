import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createAgentKeyboard,
  createMainKeyboard,
  removeKeyboard,
} from "../../../src/bot/keyboards/main-reply-keyboard.js";
import { defined } from "../../helpers/defined.js";
import { deferred } from "../../helpers/deferred.js";
import { KeyboardManager } from "../../../src/bot/keyboards/keyboard-manager.js";
import type { Api } from "grammy";

const selection = vi.hoisted(() => ({ project: vi.fn(), session: vi.fn() }));
vi.mock("../../../src/app/stores/settings-store.js", () => ({
  getCurrentProject: selection.project,
  getCurrentSession: selection.session,
  getCurrentAgent: () => "build",
  getCurrentModel: () => ({ providerID: "p", modelID: "m" }),
  getShowConnectionNotices: () => true,
}));

beforeEach(() => vi.resetAllMocks());

function getButtonText(button: string | { text: string }): string {
  return typeof button === "string" ? button : button.text;
}

function buttonTextAt(
  keyboard: ReturnType<typeof createMainKeyboard>,
  row: number,
  col: number,
): string {
  return getButtonText(defined(keyboard.keyboard[row]?.[col], `button[${row}][${col}]`));
}

describe("bot/keyboards/main-reply-keyboard", () => {
  it("creates main keyboard with defaults", () => {
    const keyboard = createMainKeyboard("build", {
      providerID: "openrouter",
      modelID: "openai/gpt-4o",
    });

    expect(keyboard.keyboard[0]).toEqual([{ text: "📋 [No project] No session" }]);
    expect(buttonTextAt(keyboard, 1, 0)).toBe("🛠️ Build Agent");
    expect(buttonTextAt(keyboard, 1, 1)).toBe("📊 0");
    expect(buttonTextAt(keyboard, 2, 0)).toBe("🧠 openrouter\nopenai/gpt-4o");
    expect(buttonTextAt(keyboard, 2, 1)).toBe("💡 Default");
    expect(buttonTextAt(keyboard, 3, 0)).toBe("🗂");
    expect(keyboard.resize_keyboard).toBe(true);
    expect(keyboard.is_persistent).toBe(true);
  });

  it("creates main keyboard with context info and custom variant", () => {
    const keyboard = createMainKeyboard(
      "plan",
      {
        providerID: "provider",
        modelID: "model",
      },
      {
        tokensUsed: 150000,
        tokensLimit: 1500000,
      },
      "⚡ Fast",
    );

    expect(buttonTextAt(keyboard, 1, 0)).toBe("📋 Plan Agent");
    expect(buttonTextAt(keyboard, 1, 1)).toBe("📊 150K / 1.5M (10%)");
    expect(buttonTextAt(keyboard, 2, 1)).toBe("⚡ Fast");
  });

  it("keeps the fixed 2x2 grid below the dashboard when no prompt is queued", () => {
    const keyboard = createMainKeyboard(
      "build",
      { providerID: "openrouter", modelID: "openai/gpt-4o" },
      undefined,
      undefined,
      [],
    );

    expect(keyboard.keyboard.filter((row) => row.length > 0).map((row) => row.length)).toEqual([1, 2, 2, 1]);
  });

  it("puts queued prompt rows above the fixed grid", () => {
    const keyboard = createMainKeyboard(
      "build",
      { providerID: "openrouter", modelID: "openai/gpt-4o" },
      undefined,
      undefined,
      ["❌ 1. first", "❌ 2. second"],
    );

    expect(buttonTextAt(keyboard, 0, 0)).toBe("❌ 1. first");
    expect(buttonTextAt(keyboard, 1, 0)).toBe("❌ 2. second");
    expect(buttonTextAt(keyboard, 2, 0)).toBe("📋 [No project] No session");
    expect(buttonTextAt(keyboard, 3, 0)).toBe("🛠️ Build Agent");
    expect(buttonTextAt(keyboard, 3, 1)).toBe("📊 0");
    expect(buttonTextAt(keyboard, 4, 0)).toBe("🧠 openrouter\nopenai/gpt-4o");
    expect(buttonTextAt(keyboard, 4, 1)).toBe("💡 Default");
    expect(buttonTextAt(keyboard, 5, 0)).toBe("🗂");
  });

  it("places the two goal buttons below waiting messages and above the fixed grid", () => {
    const keyboard = createMainKeyboard("build", { providerID: "p", modelID: "m" }, undefined, undefined,
      ["queued 1", "queued 2"], ["goal objective", "pause"]);
    expect(keyboard.keyboard[2]).toEqual([{ text: "goal objective" }, { text: "pause" }]);
    expect(buttonTextAt(keyboard, 0, 0)).toBe("queued 1");
    expect(buttonTextAt(keyboard, 3, 0)).toBe("📋 [No project] No session");
    expect(buttonTextAt(keyboard, 4, 0)).toBe("🛠️ Build Agent");
    expect(buttonTextAt(keyboard, 6, 0)).toBe("🗂");
  });

  it("shortens the project without splitting an emoji and keeps the full session title", () => {
    const worktree = `D:\\projects\\${"🚀".repeat(30)}`;
    selection.project.mockReturnValue({ id: "project", worktree, name: worktree });
    selection.session.mockReturnValue({
      id: "session",
      directory: worktree,
      title: `${"🧪".repeat(20)}\nline two`,
    });
    const keyboard = createMainKeyboard("build", { providerID: "p", modelID: "m" });
    expect(buttonTextAt(keyboard, 0, 0)).toBe(`📋 [${"🚀".repeat(27)}…] ${"🧪".repeat(20)} line two`);
  });

  it("distinguishes a detached selection from an unnamed session", () => {
    const project = { id: "project", worktree: "/projects/demo" };
    selection.project.mockReturnValue(project);
    const keyboard = () => createMainKeyboard("build", { providerID: "p", modelID: "m" });
    expect(buttonTextAt(keyboard(), 0, 0)).toBe("📋 [demo] No session");
    selection.session.mockReturnValue({ id: "session", directory: project.worktree, title: "" });
    expect(buttonTextAt(keyboard(), 0, 0)).toBe("📋 [demo] New session");
  });

  it("coalesces title corrections without debouncing an explicit keyboard update", async () => {
    vi.useFakeTimers();
    try {
      const manager = new KeyboardManager();
      const sendMessage = vi.fn().mockResolvedValue({ message_id: 1 });
      manager.initialize({ sendMessage } as unknown as Api, 42);
      selection.project.mockReturnValue({ id: "project", worktree: "/repo" });
      selection.session.mockReturnValue({ id: "session", directory: "/repo", title: "First" });
      manager.scheduleDashboardTitleUpdate(42);
      selection.session.mockReturnValue({ id: "session", directory: "/repo", title: "Latest" });
      manager.scheduleDashboardTitleUpdate(42);
      await vi.advanceTimersByTimeAsync(1000);

      expect(sendMessage).toHaveBeenCalledExactlyOnceWith(42, "✏️ Session renamed: “Latest”", {
        reply_markup: expect.objectContaining({
          keyboard: expect.arrayContaining([[{ text: "📋 [repo] Latest" }]]),
        }),
      });
      manager.scheduleDashboardTitleUpdate(42);
      await manager.sendKeyboardUpdate(42);
      expect(sendMessage).toHaveBeenNthCalledWith(2, 42, "📋 Current session: “Latest”", {
        reply_markup: expect.anything(),
      });
      await vi.advanceTimersByTimeAsync(1000);
      expect(sendMessage).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { connection: { revision: 0, pid: undefined }, status: "No session selected" },
    { connection: null, status: "⚠️ Could not connect to OpenCode" },
  ])("reports startup with $status and attaches the keyboard", async ({ connection, status }) => {
    const manager = new KeyboardManager();
    const sendMessage = vi.fn();
    manager.initialize({ sendMessage } as unknown as Api, 42);
    manager.beginStartup();

    await manager.sendStartupUpdate(42, { checkedAt: 1, connection }, () => false);

    expect(sendMessage).toHaveBeenCalledExactlyOnceWith(42, `🟢 Bot started\n${status}`, {
      reply_markup: expect.objectContaining({
        keyboard: expect.arrayContaining([[{ text: "📋 [No project] No session" }]]),
      }),
    });
  });

  it("folds restoration corrections and the restored session into a single startup notice", async () => {
    const manager = new KeyboardManager();
    const sendMessage = vi.fn();
    const saved = { id: "session", directory: "/repo", title: "Old title" };
    selection.project.mockReturnValue({ id: "project", worktree: saved.directory });
    selection.session.mockReturnValue({ ...saved, title: "Latest title" });
    manager.initialize({ sendMessage } as unknown as Api, 42);
    manager.beginStartup();

    await manager.sendRestoredSelectionUpdate(42);
    await manager.sendRestoredSelectionUpdate(42, saved);
    await manager.sendStartupUpdate(42, { checkedAt: 1, connection: { revision: 0, pid: 1 } }, () => true);

    expect(sendMessage).toHaveBeenCalledExactlyOnceWith(
      42,
      "🟢 Bot started\nConnected to session “Latest title”",
      {
        reply_markup: expect.objectContaining({
          keyboard: expect.arrayContaining([[{ text: "📋 [repo] Latest title" }]]),
        }),
      },
    );
  });

  it("distinguishes OpenCode becoming available from a restored connection", async () => {
    const manager = new KeyboardManager();
    const sendMessage = vi.fn();
    manager.initialize({ sendMessage } as unknown as Api, 42);
    manager.beginStartup();
    await manager.sendStartupUpdate(42, { checkedAt: 1, connection: null }, () => false);
    sendMessage.mockClear();

    const connection = { revision: 0, pid: 1 };
    const recovered = { revision: 1, pid: 2 };
    await manager.sendOpenCodeConnectionUpdate(42, { checkedAt: 2, connection }, false);
    await manager.sendOpenCodeConnectionUpdate(42, { checkedAt: 3, connection }, false);
    await manager.sendOpenCodeConnectionUpdate(42, { checkedAt: 4, connection: { ...connection, revision: 1 } }, false);
    await manager.sendOpenCodeConnectionUpdate(42, { checkedAt: 5, connection: recovered }, true);
    await manager.sendOpenCodeConnectionUpdate(42, { checkedAt: 6, connection: recovered }, false);

    expect(sendMessage.mock.calls.map(([, text]) => text)).toEqual([
      "🔌 Connected to OpenCode",
      "🔌 Connection to OpenCode restored",
    ]);
  });

  it("uses the newer server observed during startup instead of announcing its recovery twice", async () => {
    const manager = new KeyboardManager();
    const sendMessage = vi.fn();
    const original = { revision: 0, pid: 1 };
    const replacement = { revision: 1, pid: 2 };
    manager.initialize({ sendMessage } as unknown as Api, 42);
    manager.beginStartup();

    await manager.sendOpenCodeConnectionUpdate(42, { checkedAt: 2, connection: replacement }, false);
    expect(sendMessage).not.toHaveBeenCalled();
    await manager.sendStartupUpdate(42, { checkedAt: 1, connection: original }, () => false);
    await manager.sendOpenCodeConnectionUpdate(42, { checkedAt: 3, connection: replacement }, false);

    expect(sendMessage).toHaveBeenCalledExactlyOnceWith(
      42,
      "🟢 Bot started\nNo session selected",
      { reply_markup: expect.anything() },
    );
  });

  it("retries notices that did not reach Telegram without replaying delivered notices", async () => {
    const manager = new KeyboardManager();
    const refused = Object.assign(new Error("Connection refused"), { code: "ECONNREFUSED" });
    const sendMessage = vi.fn().mockRejectedValueOnce(refused);
    manager.initialize({ sendMessage } as unknown as Api, 42);
    manager.beginStartup();
    await manager.sendStartupUpdate(42, { checkedAt: 1, connection: null }, () => false);
    await manager.flushConnectionNotices(42);
    await manager.flushConnectionNotices(42);

    sendMessage.mockRejectedValueOnce(refused);
    await manager.sendOpenCodeConnectionUpdate(
      42, { checkedAt: 2, connection: { revision: 0, pid: 1 } }, false,
    );
    await manager.flushConnectionNotices(42);
    await manager.flushConnectionNotices(42);

    expect(sendMessage.mock.calls.map(([, text]) => text)).toEqual([
      "🟢 Bot started\n⚠️ Could not connect to OpenCode",
      "🟢 Bot started\n⚠️ Could not connect to OpenCode",
      "🔌 Connected to OpenCode",
      "🔌 Connected to OpenCode",
    ]);
  });

  it("reports the restored session by name only while it is still selected", async () => {
    const manager = new KeyboardManager();
    const sendMessage = vi.fn();
    const restored = { id: "first", directory: "/repo", title: "First session" };
    selection.project.mockReturnValue({ id: "project", worktree: restored.directory });
    selection.session.mockReturnValue(restored);
    manager.initialize({ sendMessage } as unknown as Api, 42);
    await manager.sendRestoredSelectionUpdate(42, restored);
    expect(sendMessage).toHaveBeenCalledExactlyOnceWith(
      42,
      "📋 Connected to session “First session”",
      expect.objectContaining({ reply_markup: expect.anything() }),
    );

    const sending = deferred<void>();
    sendMessage.mockClear().mockReturnValueOnce(sending.promise);
    const update = manager.sendKeyboardUpdate(42);
    await Promise.resolve();
    const notice = manager.sendRestoredSelectionUpdate(42, restored);
    selection.session.mockReturnValue({ ...restored, id: "second", title: "Second session" });
    sending.resolve();
    await Promise.all([update, notice]);

    expect(sendMessage).toHaveBeenCalledTimes(1);
  });

  it("puts the current session summary in the next keyboard", () => {
    const manager = new KeyboardManager();
    manager.initialize({ sendMessage: vi.fn() } as unknown as Api, 42);
    manager.updateSessionCounts({ running: 2, idle: 5, permission: 1, question: 0, unread: 0 });

    expect(manager.getKeyboard()?.keyboard).toEqual(
      expect.arrayContaining([[{ text: "🗂 ⏳2 ○5 🔐1 ❓0" }]]),
    );
  });

  it("creates custom agent keyboard and remove payload", () => {
    const keyboard = createAgentKeyboard("custom");
    const nonEmptyRows = keyboard.keyboard.filter((row) => row.length > 0);

    expect(nonEmptyRows).toEqual([[{ text: "🤖 Custom Agent" }]]);
    expect(keyboard.resize_keyboard).toBe(true);
    expect(keyboard.is_persistent).toBe(true);

    expect(removeKeyboard()).toEqual({ remove_keyboard: true });
  });
});
