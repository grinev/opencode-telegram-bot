import { describe, expect, it, vi } from "vitest";
import { KeyboardManager } from "../../../src/bot/keyboards/keyboard-manager.js";
import { loadSettings, setShowConnectionNotices } from "../../../src/app/stores/settings-store.js";

describe("bot/keyboards/keyboard-manager connection notices", () => {
  const status = {
    checkedAt: 1,
    connection: { revision: 1, pid: 1 },
  };

  it("skips the startup notice when connection notices are off", async () => {
    await loadSettings();
    setShowConnectionNotices(false);

    const manager = new KeyboardManager();
    const flush = vi.spyOn(manager, "flushConnectionNotices");
    manager.beginStartup();

    await manager.sendStartupUpdate(1, status, () => false);

    expect(flush).not.toHaveBeenCalled();
    expect(manager.observesOpenCodeConnection()).toBe(false);
  });

  it("skips later connection notices when connection notices are off", async () => {
    await loadSettings();
    setShowConnectionNotices(false);

    const manager = new KeyboardManager();
    const flush = vi.spyOn(manager, "flushConnectionNotices");
    manager.beginStartup();

    await manager.sendOpenCodeConnectionUpdate(1, status, false);

    expect(flush).not.toHaveBeenCalled();
    expect(manager.observesOpenCodeConnection()).toBe(false);
  });
});
