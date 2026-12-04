import type { CommandContext, Context } from "grammy";
import { describe, expect, it, vi } from "vitest";
import { recentCommand } from "../../../src/bot/commands/recent-command.js";

const { list, status, showMenu } = vi.hoisted(() => ({ list: vi.fn(), status: vi.fn(), showMenu: vi.fn() }));
vi.mock("../../../src/config.js", () => ({ config: { bot: { sessionsListLimit: 8 } } }));
vi.mock("../../../src/opencode/client.js", () => ({ opencodeClient: { experimental: { session: { list } }, session: { status } } }));
vi.mock("../../../src/app/stores/settings-store.js", () => ({ getCurrentSession: () => ({ id: "current" }) }));
vi.mock("../../../src/app/services/run-control-service.js", () => ({ isForegroundBusy: () => false }));
vi.mock("../../../src/bot/menus/inline-menu.js", () => ({ replyWithInlineMenu: showMenu }));

describe("/recent", () => {
  it("lists root sessions across projects and survives a project status failure", async () => {
    list.mockResolvedValueOnce({ data: [
      { id: "current", title: "My session", directory: "/work/beta", time: { updated: 1 } },
      { id: "child", title: "Child", directory: "/work/alpha", time: { updated: 3 }, parentID: "recent" },
      { id: "recent", title: "New session", directory: "/work/alpha", time: { updated: 2 } },
    ] });
    status.mockImplementation(async ({ directory }) => {
      if (directory.endsWith("beta")) throw new Error("Offline");
      return { data: { recent: { type: "busy" } } };
    });
    const ctx = { reply: vi.fn() } as unknown as CommandContext<Context>;
    await recentCommand(ctx);
    expect(list).toHaveBeenCalledWith({ roots: true, limit: 8 });
    expect(showMenu).toHaveBeenCalledWith(ctx, expect.objectContaining({
      menuKind: "recent",
      metadata: { sessions: [
        { id: "recent", directory: "/work/alpha" },
        { id: "current", directory: "/work/beta" },
      ] },
      keyboard: expect.objectContaining({ inline_keyboard: expect.arrayContaining([
        [expect.objectContaining({ text: expect.stringMatching(/^▶ .*alpha$/), callback_data: "recent:0" })],
        [expect.objectContaining({ text: expect.stringMatching(/^✅ .*beta$/), callback_data: "recent:1" })],
      ]) }),
    }));
  });
});
