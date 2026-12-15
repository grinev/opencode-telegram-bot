import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Context } from "grammy";
import { t } from "../../../src/i18n/index.js";
import { config } from "../../../src/config.js";

const mocked = vi.hoisted(() => ({
  currentProject: { id: "project-1", worktree: "/repo", name: "Repo" } as {
    id: string;
    worktree: string;
    name?: string;
  } | null,
  getGitWorktreeContextMock: vi.fn(),
  missingWorktreePaths: new Set<string>(),
  replyWithInlineMenuMock: vi.fn(),
  ensureActiveInlineMenuMock: vi.fn().mockResolvedValue(true),
  isForegroundBusyMock: vi.fn(() => false),
  replyBusyBlockedMock: vi.fn().mockResolvedValue(undefined),
  upsertSessionDirectoryMock: vi.fn().mockResolvedValue(undefined),
  getProjectByWorktreeMock: vi.fn(),
  switchToProjectMock: vi.fn().mockResolvedValue({ inline_keyboard: [] }),
  clearAllInteractionStateMock: vi.fn(),
}));

vi.mock("../../../src/app/stores/settings-store.js", () => ({
  getCurrentProject: vi.fn(() => mocked.currentProject),
}));

vi.mock("../../../src/app/services/worktree-service.js", () => ({
  getCurrentFolderWorktreeContext: mocked.getGitWorktreeContextMock,
  listPresentWorktrees: vi.fn(async (worktrees: Array<{ path: string }>) =>
    worktrees
      .map((entry, gitIndex) => ({ entry, gitIndex }))
      .filter(({ entry }) => !mocked.missingWorktreePaths.has(entry.path)),
  ),
}));

vi.mock("../../../src/bot/menus/inline-menu.js", () => ({
  appendInlineMenuCancelButton: vi.fn((keyboard: unknown) => keyboard),
  ensureActiveInlineMenu: mocked.ensureActiveInlineMenuMock,
  replyWithInlineMenu: mocked.replyWithInlineMenuMock,
}));

vi.mock("../../../src/app/services/run-control-service.js", () => ({
  isForegroundBusy: mocked.isForegroundBusyMock,
}));

vi.mock("../../../src/bot/messages/busy-blocked-renderer.js", () => ({
  replyBusyBlocked: mocked.replyBusyBlockedMock,
}));

vi.mock("../../../src/app/services/session-cache-service.js", () => ({
  upsertSessionDirectory: mocked.upsertSessionDirectoryMock,
  __resetSessionDirectoryCacheForTests: vi.fn(),
}));

vi.mock("../../../src/app/services/project-service.js", () => ({
  getProjectByWorktree: mocked.getProjectByWorktreeMock,
}));

vi.mock("../../../src/app/services/project-switch-service.js", () => ({
  switchToProject: mocked.switchToProjectMock,
}));

vi.mock("../../../src/utils/logger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { worktreeCommand } from "../../../src/bot/commands/worktree-command.js";
import { handleWorktreeCallback } from "../../../src/bot/callbacks/worktree-callback-handler.js";
import { createTestAppContainer } from "../../helpers/app-container.js";

function createDeps() {
  return createTestAppContainer({
    resetInteractions: mocked.clearAllInteractionStateMock,
  });
}

function bindWorktreePage(deps: ReturnType<typeof createDeps>, paths: Array<[number, string]>) {
  deps.interactionManager.start({
    kind: "inline",
    expectedInput: "callback",
    metadata: {
      menuKind: "worktree",
      messageId: 42,
      rowRevision: "displayed",
      worktreePaths: new Map(paths),
    },
  });
}

function createCommandContext(): Context {
  return {
    chat: { id: 123 },
    reply: vi.fn().mockResolvedValue({ message_id: 42 }),
  } as unknown as Context;
}

function createCallbackContext(data: string, messageId: number = 42): Context {
  return {
    chat: { id: 123 },
    callbackQuery: {
      data,
      message: { message_id: messageId },
    } as Context["callbackQuery"],
    answerCallbackQuery: vi.fn().mockResolvedValue(undefined),
    editMessageText: vi.fn().mockResolvedValue(undefined),
    reply: vi.fn().mockResolvedValue(undefined),
    deleteMessage: vi.fn().mockResolvedValue(undefined),
    api: {},
  } as unknown as Context;
}

describe("bot/commands/worktree", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  beforeEach(() => {
    config.projectFolders.exclude = [];
    mocked.currentProject = { id: "project-1", worktree: "/repo", name: "Repo" };
    mocked.getGitWorktreeContextMock.mockReset();
    mocked.missingWorktreePaths = new Set();
    mocked.replyWithInlineMenuMock.mockReset();
    mocked.ensureActiveInlineMenuMock.mockReset().mockResolvedValue(true);
    mocked.isForegroundBusyMock.mockReset().mockReturnValue(false);
    mocked.replyBusyBlockedMock.mockReset().mockResolvedValue(undefined);
    mocked.upsertSessionDirectoryMock.mockReset().mockResolvedValue(undefined);
    mocked.getProjectByWorktreeMock.mockReset().mockResolvedValue({
      id: "project-2",
      worktree: "/repo-feature",
      name: "/repo-feature",
    });
    mocked.switchToProjectMock.mockReset().mockResolvedValue({ inline_keyboard: [] });
    mocked.clearAllInteractionStateMock.mockReset();
  });

  it("warns instead of loading git worktrees when running in a container", async () => {
    vi.stubEnv("OPENCODE_TELEGRAM_CONTAINER", "1");
    const ctx = createCommandContext();
    await worktreeCommand(ctx as never, createDeps());

    expect(ctx.reply).toHaveBeenCalledWith(t("runtime.container.command_unavailable"));
    expect(mocked.getGitWorktreeContextMock).not.toHaveBeenCalled();
  });

  it("asks to select a project first when no project is active", async () => {
    mocked.currentProject = null;

    const ctx = createCommandContext();
    await worktreeCommand(ctx as never, createDeps());

    expect(ctx.reply).toHaveBeenCalledWith(t("worktree.project_not_selected"));
    expect(mocked.replyWithInlineMenuMock).not.toHaveBeenCalled();
  });

  it("shows an inline worktree menu for the current repository", async () => {
    mocked.getGitWorktreeContextMock.mockResolvedValue({
      mainProjectPath: "/repo",
      activeWorktreePath: "/repo",
      branch: "main",
      isLinkedWorktree: false,
      worktrees: [
        { path: "/repo", branch: "main", isCurrent: true, isMain: true },
        { path: "/repo-feature", branch: "feature/chat", isCurrent: false, isMain: false },
      ],
    });

    const ctx = createCommandContext();
    await worktreeCommand(ctx as never, createDeps());

    expect(mocked.replyWithInlineMenuMock).toHaveBeenCalledWith(
      ctx,
      expect.objectContaining({
        menuKind: "worktree",
        text: t("worktree.select_with_current"),
      }),
      expect.anything(),
    );

    const keyboard = mocked.replyWithInlineMenuMock.mock.calls[0]?.[1]?.keyboard as {
      inline_keyboard: Array<Array<{ text: string }>>;
    };
    expect(keyboard.inline_keyboard[0]?.[0]?.text).toContain("1. repo [/repo]");
    expect(keyboard.inline_keyboard[1]?.[0]?.text).toContain("2. repo-feature [/repo-feature]");
  });

  it("leaves out a worktree whose folder is gone, keeping each button on its git row", async () => {
    mocked.getGitWorktreeContextMock.mockResolvedValue({
      mainProjectPath: "/repo",
      activeWorktreePath: "/repo",
      branch: "main",
      isLinkedWorktree: false,
      worktrees: [
        { path: "/repo", branch: "main", isCurrent: true, isMain: true },
        { path: "/repo-gone", branch: "feature/gone", isCurrent: false, isMain: false },
        { path: "/repo-feature", branch: "feature/chat", isCurrent: false, isMain: false },
      ],
    });
    mocked.missingWorktreePaths = new Set(["/repo-gone"]);

    const ctx = createCommandContext();
    await worktreeCommand(ctx as never, createDeps());

    const keyboard = mocked.replyWithInlineMenuMock.mock.calls[0]?.[1]?.keyboard as {
      inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
    };
    expect(keyboard.inline_keyboard.flat()).toHaveLength(2);
    expect(keyboard.inline_keyboard[1]?.[0]?.text).toContain("2. repo-feature [/repo-feature]");
    expect(keyboard.inline_keyboard[1]?.[0]?.callback_data).toMatch(/^worktree:[\da-f]{12}:2$/);
  });

  it("shows the empty state when every worktree folder is gone", async () => {
    mocked.getGitWorktreeContextMock.mockResolvedValue({
      mainProjectPath: "/repo",
      activeWorktreePath: "/repo",
      branch: "main",
      isLinkedWorktree: false,
      worktrees: [{ path: "/repo", branch: "main", isCurrent: true, isMain: true }],
    });
    mocked.missingWorktreePaths = new Set(["/repo"]);

    const ctx = createCommandContext();
    await worktreeCommand(ctx as never, createDeps());

    expect(ctx.reply).toHaveBeenCalledWith(t("worktree.empty"));
    expect(mocked.replyWithInlineMenuMock).not.toHaveBeenCalled();
  });

  it("switches to a selected linked worktree and resets the session", async () => {
    mocked.getGitWorktreeContextMock.mockResolvedValue({
      mainProjectPath: "/repo",
      activeWorktreePath: "/repo",
      branch: "main",
      isLinkedWorktree: false,
      worktrees: [
        { path: "/repo", branch: "main", isCurrent: true, isMain: true },
        { path: "/repo-feature", branch: "feature/chat", isCurrent: false, isMain: false },
      ],
    });

    const deps = createDeps();
    bindWorktreePage(deps, [[1, "/repo-feature"]]);
    const ctx = createCallbackContext("worktree:displayed:1");
    const handled = await handleWorktreeCallback(ctx, deps);

    expect(handled).toBe(true);
    expect(mocked.upsertSessionDirectoryMock).toHaveBeenCalledWith(
      "/repo-feature",
      expect.any(Number),
    );
    expect(mocked.getProjectByWorktreeMock).toHaveBeenCalledWith("/repo-feature");
    expect(mocked.switchToProjectMock).toHaveBeenCalledWith(
      ctx,
      expect.objectContaining({ worktree: "/repo-feature" }),
      "worktree_switched",
      expect.objectContaining({ presentation: expect.any(Object) }),
    );
    expect(ctx.reply).toHaveBeenCalledWith(t("worktree.selected", { worktree: "/repo-feature" }), {
      reply_markup: { inline_keyboard: [] },
    });
    expect(ctx.deleteMessage).toHaveBeenCalled();
  });

  it("does not retarget a filtered button when the Git list was reordered", async () => {
    config.projectFolders.exclude = ["/repo-filtered"];
    mocked.getGitWorktreeContextMock.mockResolvedValue({
      worktrees: [{ path: "/repo" }, { path: "/repo-feature" }, { path: "/repo-filtered" }],
    });
    const deps = createDeps();
    bindWorktreePage(deps, [[1, "/repo-filtered"]]);
    const ctx = createCallbackContext("worktree:displayed:1");
    await handleWorktreeCallback(ctx, deps);

    expect(ctx.answerCallbackQuery).toHaveBeenCalledWith({ text: t("projects.folder_filtered"), show_alert: true });
    expect(mocked.upsertSessionDirectoryMock).not.toHaveBeenCalled();
    expect(mocked.switchToProjectMock).not.toHaveBeenCalled();
  });

  it("does not retarget a queued row at the same Git index on a replacement page", async () => {
    mocked.getGitWorktreeContextMock.mockResolvedValue({
      worktrees: [{ path: "/repo" }, { path: "/repo-replacement" }],
    });
    const deps = createDeps();
    bindWorktreePage(deps, [[1, "/repo-before"]]);
    await handleWorktreeCallback(createCallbackContext("worktree:page:1"), deps);
    expect(deps.interactionManager.getSnapshot()?.metadata.worktreePaths).toEqual(
      new Map([[0, "/repo"], [1, "/repo-replacement"]]),
    );

    const ctx = createCallbackContext("worktree:displayed:1");
    await handleWorktreeCallback(ctx, deps);
    expect(ctx.answerCallbackQuery).toHaveBeenCalledWith({ text: t("inline.inactive_callback"), show_alert: true });
    expect(mocked.upsertSessionDirectoryMock).not.toHaveBeenCalled();
    expect(mocked.switchToProjectMock).not.toHaveBeenCalled();
  });

  it("acknowledges when the selected worktree is already active", async () => {
    mocked.getGitWorktreeContextMock.mockResolvedValue({
      mainProjectPath: "/repo",
      activeWorktreePath: "/repo",
      branch: "main",
      isLinkedWorktree: false,
      worktrees: [
        { path: "/repo", branch: "main", isCurrent: true, isMain: true },
        { path: "/repo-feature", branch: "feature/chat", isCurrent: false, isMain: false },
      ],
    });

    const deps = createDeps();
    bindWorktreePage(deps, [[0, "/repo"]]);
    const ctx = createCallbackContext("worktree:displayed:0");
    const handled = await handleWorktreeCallback(ctx, deps);

    expect(handled).toBe(true);
    expect(ctx.answerCallbackQuery).toHaveBeenCalledWith({
      text: t("worktree.already_selected_callback"),
      show_alert: true,
    });
    expect(mocked.switchToProjectMock).not.toHaveBeenCalled();
  });
});
