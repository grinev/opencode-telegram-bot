import type { Context } from "grammy";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DashboardCardManager } from "../../../src/app/managers/dashboard-card-manager.js";
import type { InteractionState } from "../../../src/app/types/interaction.js";
import { handleDashboardClose, handleDashboardOpen, retireDashboardCard } from "../../../src/bot/dashboard/dashboard-card.js";
import { renderDashboard } from "../../../src/bot/render/dashboard.js";
import { TELEGRAM_TEXT_MESSAGE_LIMIT } from "../../../src/bot/render/limits.js";
import { t } from "../../../src/i18n/index.js";
import { deferred } from "../../helpers/deferred.js";

const selected = vi.hoisted(() => ({
  project: { id: "project", name: "Project", worktree: "/repo" },
  session: { id: "session", title: "Full session title", directory: "/repo" },
  getCurrentProject: vi.fn(),
  getCurrentSession: vi.fn(),
  readTodos: vi.fn(),
  git: vi.fn(),
}));

vi.mock("../../../src/app/stores/settings-store.js", () => ({
  getCurrentProject: selected.getCurrentProject,
  getCurrentSession: selected.getCurrentSession,
}));
vi.mock("../../../src/app/services/worktree-service.js", () => ({
  getGitWorktreeDisplayContext: selected.git,
}));
vi.mock("../../../src/app/services/session-todo-service.js", () => ({
  readSessionTodos: selected.readTodos,
}));

function fixture(label = "📋 [Project] Full session title") {
  const api = { sendMessage: vi.fn(), deleteMessage: vi.fn().mockResolvedValue(true) };
  api.sendMessage.mockResolvedValueOnce({ message_id: 11 }).mockResolvedValue({ message_id: 12 });
  const deps = {
    dashboardCardManager: new DashboardCardManager(),
    goalManager: { snapshot: () => ({ sessionId: null, goal: null }) },
    interactionManager: { getSnapshot: vi.fn<() => InteractionState | null>(() => null) },
    keyboardManager: { initialize: vi.fn(), sendKeyboardUpdate: vi.fn().mockResolvedValue(undefined) },
    sessionMetricsManager: {
      snapshot: vi.fn().mockResolvedValue({
        tokensUsed: 1_000, tokensLimit: 200_000, cost: 0.42,
        changedFiles: [{ file: "/repo/a.ts", additions: 2, deletions: 1 }],
      }),
    },
  };
  const reply = vi.fn();
  const ctx = { chat: { id: 1 }, message: { text: label }, api, reply } as unknown as Context;
  const close = (id: number, chatId = 1) => {
    const answerCallbackQuery = vi.fn();
    const callback = {
      api, answerCallbackQuery,
      callbackQuery: { data: "dashboard:close", message: { chat: { id: chatId }, message_id: id } },
    } as unknown as Context;
    return { callback, answerCallbackQuery };
  };
  const open = () => handleDashboardOpen(ctx, deps as unknown as Parameters<typeof handleDashboardOpen>[1]);
  return { api, close, ctx, deps, open, reply };
}

describe("on-demand dashboard", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    selected.getCurrentProject.mockReturnValue(selected.project);
    selected.getCurrentSession.mockReturnValue(selected.session);
    selected.readTodos.mockResolvedValue(null);
    selected.git.mockResolvedValue({
      mainProjectPath: "/repo", activeWorktreePath: "/repo", branch: "main", isLinkedWorktree: false,
    });
  });

  it("sends a stale keyboard update before the current plain snapshot and replaces it with a fresh card", async () => {
    const { api, deps, open } = fixture("📋 [Old project] Old session");
    await open();
    await open();

    expect(deps.keyboardManager.sendKeyboardUpdate).toHaveBeenCalledBefore(api.sendMessage);
    expect(api.sendMessage).toHaveBeenCalledTimes(2);
    expect(api.sendMessage.mock.calls[0]?.[0]).toBe(1);
    expect(api.sendMessage.mock.calls[0]?.[1]).toMatch(/Full session title[\s\S]*\$0\.42[\s\S]*a\.ts \(\+2 -1\)/);
    expect(api.sendMessage.mock.calls[0]?.[2]).toMatchObject({
      entities: [expect.objectContaining({ type: "expandable_blockquote" })],
      link_preview_options: { is_disabled: true },
      reply_markup: { inline_keyboard: [[{ text: "❌ Close", callback_data: "dashboard:close" }]] },
    });
    expect(api.deleteMessage).toHaveBeenCalledExactlyOnceWith(1, 11);
    expect(api.sendMessage.mock.calls[0]?.[1]).not.toMatch(/Model:|Agent:|Effort:/);
  });

  it("leaves failed deletes inactive and closes only the matching current card", async () => {
    const { api, close, deps, open } = fixture();
    api.deleteMessage.mockRejectedValueOnce(new Error("message too old"));
    await open();
    await open();

    expect(deps.keyboardManager.sendKeyboardUpdate).not.toHaveBeenCalled();
    const expired = close(11);
    const wrongChat = close(12, 2);
    const active = close(12);
    await handleDashboardClose(expired.callback, deps.dashboardCardManager);
    await handleDashboardClose(wrongChat.callback, deps.dashboardCardManager);
    await handleDashboardClose(active.callback, deps.dashboardCardManager);

    expect(expired.answerCallbackQuery).toHaveBeenCalledWith(expect.objectContaining({ text: expect.any(String) }));
    expect(wrongChat.answerCallbackQuery).toHaveBeenCalledWith(expect.objectContaining({ text: expect.any(String) }));
    expect(active.answerCallbackQuery).toHaveBeenCalledWith();
    expect(api.deleteMessage.mock.calls).toEqual([[1, 11], [1, 12]]);
  });

  it("retires an in-flight send after the selection changes and never activates the returned id", async () => {
    const { api, ctx, deps, open, close } = fixture();
    const pending = deferred<{ message_id: number }>();
    api.sendMessage.mockReset().mockReturnValue(pending.promise);
    const sending = open();
    await vi.waitFor(() => expect(api.sendMessage).toHaveBeenCalledTimes(1));
    retireDashboardCard(ctx.api, deps.dashboardCardManager);
    pending.resolve({ message_id: 42 });
    await sending;
    const old = close(42);
    await handleDashboardClose(old.callback, deps.dashboardCardManager);
    expect(api.deleteMessage).toHaveBeenCalledExactlyOnceWith(1, 42);
    expect(old.answerCallbackQuery).toHaveBeenCalledWith(expect.objectContaining({ text: expect.any(String) }));
  });

  it("retires an in-flight send if a permission prompt opens", async () => {
    const { api, deps, open, close, reply } = fixture();
    const pending = deferred<{ message_id: number }>();
    api.sendMessage.mockReset().mockReturnValue(pending.promise);
    const sending = open();
    await vi.waitFor(() => expect(api.sendMessage).toHaveBeenCalledTimes(1));
    deps.interactionManager.getSnapshot.mockReturnValue({ kind: "permission", expectedInput: "callback" } as InteractionState);
    pending.resolve({ message_id: 42 });
    await sending;
    const old = close(42);
    await handleDashboardClose(old.callback, deps.dashboardCardManager);

    expect(api.deleteMessage).toHaveBeenCalledExactlyOnceWith(1, 42);
    expect(reply).toHaveBeenCalledExactlyOnceWith(t("permission.blocked.expected_reply"));
    expect(old.answerCallbackQuery).toHaveBeenCalledExactlyOnceWith({ text: t("inline.inactive_callback") });
  });

  it("does not load session metrics when there is only a project", async () => {
    selected.getCurrentSession.mockReturnValue(undefined);
    const { api, deps, open } = fixture("📋 [Project] No session");
    await open();
    expect(deps.sessionMetricsManager.snapshot).not.toHaveBeenCalled();
    expect(api.sendMessage.mock.calls[0]?.[1]).toContain("Session not selected. Use /sessions or /new.");
    expect(api.sendMessage.mock.calls[0]?.[1]).toContain("Project (/repo): main");
    expect(selected.readTodos).not.toHaveBeenCalled();
  });

  it("keeps a deep relative Files path when Git metadata is unavailable", async () => {
    selected.git.mockRejectedValue(new Error("not a Git repository"));
    const { api, deps, open } = fixture();
    deps.sessionMetricsManager.snapshot.mockResolvedValue({
      tokensUsed: null, tokensLimit: 200_000, cost: null,
      changedFiles: [{ file: "packages/app/src/views/screen.ts", additions: 2, deletions: 0 }],
    });

    await open();

    expect(api.sendMessage.mock.calls[0]?.[1]).toContain(
      "📄 Files: 1 (+2)\npackages/app/src/views/screen.ts (+2)",
    );
  });

  it("fits extreme title and project headings into one card without dropping cost and file totals", () => {
    const { text } = renderDashboard({
      session: { ...selected.session, title: "🚀".repeat(2000) },
      project: { ...selected.project, name: "P".repeat(600) },
      git: null,
      goal: "Current goal",
      metrics: {
        tokensUsed: 1_000, tokensLimit: 200_000, cost: 0.42,
        changedFiles: [{ file: "a.ts", additions: 2, deletions: 1 }],
      },
      todos: null,
    });
    expect(text.length).toBeLessThanOrEqual(TELEGRAM_TEXT_MESSAGE_LIMIT);
    expect(text).toContain("…");
    expect(text).toContain("Current goal");
    expect(text).toContain("$0.42");
    expect(text).toContain("📄 Files: 1 (+2 -1)");
  });

  it("renders TODO lines between the cost and files block inside one expandable blockquote", () => {
    const result = renderDashboard({
      project: selected.project,
      session: { ...selected.session, title: "🚀 Full session title" },
      git: null,
      goal: null,
      metrics: {
        tokensUsed: 1_000, tokensLimit: 200_000, cost: 0.42,
        changedFiles: [{ file: "/repo/a.ts", additions: 2, deletions: 1 }],
      },
      todos: [
        { content: "Read *the* config [literally]", status: "completed" },
        { content: "Fix _the_ parser", status: "in_progress" },
        { content: "Discard this step", status: "cancelled" },
      ],
    });
    const block = [
      "📝 TODO: ✅ 1 · 🔄 1 · 🔲 0",
      "✅ Read *the* config [literally]",
      "🔄 Fix _the_ parser",
      "❌ Discard this step",
    ].join("\n");

    expect(result.text).toContain(`Cost: $0.42 spent\n\n${block}\n\n📄 Files: 1 (+2 -1)`);
    expect(result.entities).toHaveLength(2);
    expect(result.entities[0]).toMatchObject({
      type: "expandable_blockquote",
      offset: result.text.indexOf(block.split("\n")[0]!),
      length: block.length,
    });
    const entity = result.entities[0]!;
    expect(result.text.slice(entity.offset, entity.offset + entity.length)).toBe(block);
  });

  it("omits the TODO section for empty or unavailable lists without changing the card text", () => {
    const base = {
      project: selected.project,
      session: selected.session,
      git: null,
      goal: null,
      metrics: {
        tokensUsed: 1_000, tokensLimit: 200_000, cost: 0.42,
        changedFiles: [{ file: "/repo/a.ts", additions: 2, deletions: 1 }],
      },
    };

    const unavailable = renderDashboard({ ...base, todos: null });
    const empty = renderDashboard({ ...base, todos: [] });

    expect(unavailable.entities).toHaveLength(1);
    expect(empty).toEqual(unavailable);
    expect(unavailable.text).toBe([
      "Full session title",
      "Project: Project (/repo)",
      "Context: 1K / 200K (1%)",
      "Cost: $0.42 spent",
      "",
      "📄 Files: 1 (+2 -1)",
      "a.ts (+2 -1)",
    ].join("\n"));
    expect(unavailable.text).not.toContain("📝 TODO:");
  });

  it("budgets TODOs after files and prioritizes open items in an oversized card", () => {
    const changedFiles = Array.from({ length: 12 }, (_, index) => ({
      file: `/repo/file-${index}.ts`, additions: 1, deletions: 0,
    }));
    const todos = Array.from({ length: 300 }, (_, index) => ({
      content: `todo-${String(index).padStart(3, "0")}-${"x".repeat(80)}`,
      status: index % 2 === 0 ? "completed" : "in_progress",
    }));
    const dashboard = {
      project: selected.project,
      session: selected.session,
      git: null,
      goal: null,
      metrics: { tokensUsed: null, tokensLimit: 200_000, cost: null, changedFiles },
    };
    const withoutTodos = renderDashboard({ ...dashboard, todos: null });
    const withTodos = renderDashboard({ ...dashboard, todos });
    const fileTitle = "📄 Files: 12 (+12)";
    const filesPart = (text: string) => text.slice(text.indexOf(fileTitle));
    const expectedFilesPart = [
      fileTitle,
      ...Array.from({ length: 10 }, (_, index) => `file-${index}.ts (+1)`),
      t("pinned.files.more", { count: 2 }),
    ].join("\n");
    const entity = withTodos.entities[0]!;
    const blockLines = withTodos.text.slice(entity.offset, entity.offset + entity.length).split("\n");
    const shownItems = blockLines.slice(1, -1);
    const shownIndices = shownItems.map((line) => Number(line.match(/^🔄 todo-(\d{3})-/)?.[1]));
    const hiddenCount = todos.length - shownItems.length;

    expect(withTodos.text.length).toBeLessThanOrEqual(TELEGRAM_TEXT_MESSAGE_LIMIT);
    expect(filesPart(withoutTodos.text)).toBe(expectedFilesPart);
    expect(filesPart(withTodos.text)).toBe(filesPart(withoutTodos.text));
    expect(blockLines[0]).toBe("📝 TODO: ✅ 150 · 🔄 150 · 🔲 0");
    expect(shownItems.length).toBeGreaterThan(0);
    expect(shownItems[0]).toBe(`🔄 todo-001-${"x".repeat(80)}`);
    expect(shownItems.every((line) => line.startsWith("🔄 todo-"))).toBe(true);
    expect(shownIndices).toEqual([...shownIndices].sort((left, right) => left - right));
    expect(blockLines.at(-1)).toBe(t("pinned.files.more", { count: hiddenCount }));
  });

  it("hides completed and cancelled items before cutting open items when the open list fits", () => {
    const closed = Array.from({ length: 60 }, (_, index) => ({
      content: `Closed ${index} ${"x".repeat(100)}`,
      status: index % 2 === 0 ? "completed" : "cancelled",
    }));
    const todos = [
      ...closed,
      { content: "Open 1", status: "in_progress" },
      { content: "Open 2", status: "pending" },
    ];
    const result = renderDashboard({
      project: selected.project,
      session: selected.session,
      git: null,
      goal: null,
      metrics: { tokensUsed: null, tokensLimit: 200_000, cost: null, changedFiles: [] },
      todos,
    });
    const entity = result.entities[0]!;
    const blockLines = result.text.slice(entity.offset, entity.offset + entity.length).split("\n");

    expect(blockLines).toEqual([
      "📝 TODO: ✅ 30 · 🔄 1 · 🔲 1",
      "🔄 Open 1",
      "🔲 Open 2",
      t("pinned.files.more", { count: 60 }),
    ]);
  });

  it("sends TODO entities without parse mode and still sends when todo lookup returns null", async () => {
    selected.readTodos.mockResolvedValueOnce([
      { content: "Keep *this* [literal]", status: "in_progress" },
    ]);
    const { api, open } = fixture();

    await open();

    const [chatId, text, options] = api.sendMessage.mock.calls[0]!;
    expect(chatId).toBe(1);
    expect(text).toContain("🔄 Keep *this* [literal]");
    expect(options).toMatchObject({
      entities: [
        expect.objectContaining({ type: "expandable_blockquote" }),
        expect.objectContaining({ type: "expandable_blockquote" }),
      ],
    });
    expect(options).not.toHaveProperty("parse_mode");
    expect(selected.readTodos).toHaveBeenCalledExactlyOnceWith({ id: "session", directory: "/repo" });

    selected.readTodos.mockResolvedValueOnce(null);
    const nullLookup = fixture();
    await nullLookup.open();

    expect(nullLookup.api.sendMessage).toHaveBeenCalledTimes(1);
    expect(nullLookup.api.sendMessage.mock.calls[0]?.[2]).toMatchObject({
      entities: [expect.objectContaining({ type: "expandable_blockquote" })],
    });
  });

  describe("collapsible files block", () => {
    const filesDashboard = (
      changedFiles: { file: string; additions: number; deletions: number }[],
      todos: { content: string; status: string }[] | null = null,
    ) =>
      renderDashboard({
        project: selected.project,
        session: selected.session,
        git: null,
        goal: null,
        metrics: { tokensUsed: null, tokensLimit: 200_000, cost: null, changedFiles },
        todos,
      });
    const quoted = (result: ReturnType<typeof renderDashboard>, index: number) => {
      const entity = result.entities[index]!;
      return result.text.slice(entity.offset, entity.offset + entity.length);
    };

    it("renders an overview line with totals and unindented file lines", () => {
      const result = filesDashboard([
        { file: "/repo/a.ts", additions: 40, deletions: 5 },
        { file: "/repo/b.ts", additions: 2, deletions: 2 },
        { file: "/repo/c.ts", additions: 0, deletions: 0 },
      ]);

      expect(result.text).toContain("\n📄 Files: 3 (+42 -7)\na.ts (+40 -5)\nb.ts (+2 -2)\nc.ts");
      expect(result.text.endsWith("\nc.ts")).toBe(true);
    });

    it("omits zero sides of the totals", () => {
      const additionsOnly = filesDashboard([
        { file: "/repo/a.ts", additions: 3, deletions: 0 },
        { file: "/repo/b.ts", additions: 2, deletions: 0 },
      ]);
      const deletionsOnly = filesDashboard([{ file: "/repo/a.ts", additions: 0, deletions: 2 }]);
      const unchanged = filesDashboard([{ file: "/repo/a.ts", additions: 0, deletions: 0 }]);

      expect(additionsOnly.text).toContain("📄 Files: 2 (+5)\n");
      expect(deletionsOnly.text).toContain("📄 Files: 1 (-2)\n");
      expect(unchanged.text).toContain("📄 Files: 1\na.ts");
    });

    it("lists at most 10 files but counts and sums all of them", () => {
      const result = filesDashboard(
        Array.from({ length: 12 }, (_, index) => ({ file: `/repo/f${index}.ts`, additions: 1, deletions: 1 })),
      );

      expect(quoted(result, 0)).toBe([
        "📄 Files: 12 (+12 -12)",
        ...Array.from({ length: 10 }, (_, index) => `f${index}.ts (+1 -1)`),
        "... and 2 more",
      ].join("\n"));
    });

    it("wraps the files section from the overview through the last line in one entity", () => {
      const result = filesDashboard([
        { file: "/repo/a.ts", additions: 1, deletions: 0 },
        { file: "/repo/b.ts", additions: 0, deletions: 1 },
      ]);

      expect(result.entities).toHaveLength(1);
      expect(result.entities[0]).toMatchObject({ type: "expandable_blockquote" });
      expect(quoted(result, 0)).toBe("📄 Files: 2 (+1 -1)\na.ts (+1)\nb.ts (-1)");
      expect(result.text.endsWith(quoted(result, 0))).toBe(true);
    });

    it("uses two non-overlapping entities with the todo section first", () => {
      const result = filesDashboard(
        [{ file: "/repo/a.ts", additions: 2, deletions: 1 }],
        [{ content: "Fix parser", status: "in_progress" }],
      );
      const [todo, files] = result.entities;

      expect(result.entities).toHaveLength(2);
      expect(quoted(result, 0)).toBe("📝 TODO: ✅ 0 · 🔄 1 · 🔲 0\n🔄 Fix parser");
      expect(quoted(result, 1)).toBe("📄 Files: 1 (+2 -1)\na.ts (+2 -1)");
      expect(todo!.offset + todo!.length).toBeLessThan(files!.offset);
      expect(result.text.slice(todo!.offset + todo!.length, files!.offset)).toBe("\n\n");
    });

    it("renders paths with markdown characters literally", () => {
      const result = filesDashboard([{ file: "/repo/src/my_file[1]*.ts", additions: 1, deletions: 0 }]);

      expect(quoted(result, 0)).toBe("📄 Files: 1 (+1)\nsrc/my_file[1]*.ts (+1)");
    });

    it("adds no files entity when there are no changed files", () => {
      const todos = [{ content: "Fix parser", status: "in_progress" }];
      const result = filesDashboard([], todos);

      expect(result.entities).toHaveLength(1);
      expect(result.text).toBe([
        "Full session title",
        "Project: Project (/repo)",
        "",
        "📝 TODO: ✅ 0 · 🔄 1 · 🔲 0",
        "🔄 Fix parser",
      ].join("\n"));
      expect(quoted(result, 0)).toBe("📝 TODO: ✅ 0 · 🔄 1 · 🔲 0\n🔄 Fix parser");
      expect(filesDashboard([])).toEqual({ text: "Full session title\nProject: Project (/repo)", entities: [] });
    });
  });
});
