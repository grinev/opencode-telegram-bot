import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { Context } from "grammy";
import { t } from "../../../src/i18n/index.js";
import { config } from "../../../src/config.js";
import { defined } from "../../helpers/defined.js";

const mocked = vi.hoisted(() => ({
  scanDirectoryMock: vi.fn(),
  pathToDisplayPathMock: vi.fn((p: string) => p.replace("/home/user", "~")),
  buildEntryLabelMock: vi.fn((entry: { name: string }) => `📁 ${entry.name}`),
  buildTreeHeaderMock: vi.fn(
    (display: string, _count: number, page: number, totalPages: number) => {
      let h = `📂 ${display}`;
      if (totalPages > 1) h += `  (${page + 1}/${totalPages})`;
      return h;
    },
  ),
  isScanErrorMock: vi.fn(
    (result: unknown) => typeof result === "object" && result !== null && "error" in result,
  ),
  getBrowserRootsMock: vi.fn(() => ["/home/user"]),
  checkAllowedRootMock: vi.fn(),
  isAllowedRootMock: vi.fn(() => false),
  ensureActiveInlineMenuMock: vi.fn().mockResolvedValue(true),
  isForegroundBusyMock: vi.fn(() => false),
  replyBusyBlockedMock: vi.fn().mockResolvedValue(undefined),
  upsertSessionDirectoryMock: vi.fn().mockResolvedValue(undefined),
  getProjectByWorktreeMock: vi.fn().mockResolvedValue({
    id: "proj-1",
    worktree: "/home/user/my-project",
    name: "my-project",
  }),
  switchToProjectMock: vi.fn().mockResolvedValue({ keyboard: [[{ text: "mock" }]] }),
  interactionStartMock: vi.fn(),
}));

vi.mock("../../../src/app/services/file-browser-service.js", () => ({
  pathToDisplayPath: mocked.pathToDisplayPathMock,
  scanDirectory: mocked.scanDirectoryMock,
  buildEntryLabel: mocked.buildEntryLabelMock,
  buildTreeHeader: mocked.buildTreeHeaderMock,
  isScanError: mocked.isScanErrorMock,
  MAX_ENTRIES_PER_PAGE: 8,
  getBrowserRoots: mocked.getBrowserRootsMock,
  checkAllowedRoot: mocked.checkAllowedRootMock,
  isAllowedRoot: mocked.isAllowedRootMock,
}));

vi.mock("../../../src/bot/menus/inline-menu.js", () => ({
  appendInlineMenuCancelButton: vi.fn((kb: unknown) => kb),
  ensureActiveInlineMenu: mocked.ensureActiveInlineMenuMock,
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
  syncSessionDirectoryCache: vi.fn().mockResolvedValue(undefined),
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

import { openCommand } from "../../../src/bot/commands/open-command.js";
import { handleOpenCallback } from "../../../src/bot/callbacks/file-browser-callback-handler.js";
import {
  clearOpenPathIndex,
  encodeOpenPathForCallback,
  OPEN_CALLBACK_NAV_PREFIX,
} from "../../../src/bot/menus/file-browser-menu.js";
import { createTestAppContainer } from "../../helpers/app-container.js";

// --- Context factories ---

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
    deleteMessage: vi.fn().mockResolvedValue(undefined),
    reply: vi.fn().mockResolvedValue(undefined),
    api: {},
  } as unknown as Context;
}

// --- Test data helpers ---

function makeScanResult(
  entries: Array<{ name: string; fullPath: string }>,
  currentPath: string,
  hasParent: boolean = true,
  page: number = 0,
) {
  return {
    entries,
    totalCount: entries.length,
    page,
    currentPath,
    displayPath: currentPath.replace("/home/user", "~"),
    hasParent,
    parentPath: hasParent ? currentPath.replace(/\/[^/]+$/, "") || "/" : null,
  };
}

// --- Tests ---

function createDeps() {
  return createTestAppContainer({
    interactionManager: {
      start: mocked.interactionStartMock,
      getSnapshot: vi.fn(() => null),
      clear: vi.fn(),
    } as never,
  });
}

describe("open command", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  beforeEach(() => {
    config.projectFolders.include = [];
    config.projectFolders.exclude = [];
    clearOpenPathIndex();
    // Reset hoisted mocks that need custom return values
    mocked.scanDirectoryMock.mockReset();
    mocked.getBrowserRootsMock.mockReset().mockReturnValue(["/home/user"]);
    mocked.checkAllowedRootMock.mockReset().mockResolvedValue({ kind: "allowed" });
    mocked.isAllowedRootMock.mockReset().mockReturnValue(false);
    mocked.ensureActiveInlineMenuMock.mockReset().mockResolvedValue(true);
    mocked.isForegroundBusyMock.mockReset().mockReturnValue(false);
    mocked.getProjectByWorktreeMock.mockReset().mockResolvedValue({
      id: "proj-1",
      worktree: "/home/user/my-project",
      name: "my-project",
    });
    mocked.switchToProjectMock.mockReset().mockResolvedValue({ keyboard: [[{ text: "mock" }]] });
    mocked.upsertSessionDirectoryMock.mockReset().mockResolvedValue(undefined);
    mocked.interactionStartMock.mockReset();
  });

  describe("openCommand", () => {
    it("explains that there are no eligible roots without scanning or opening a menu", async () => {
      mocked.getBrowserRootsMock.mockReturnValue([]);
      const ctx = createCommandContext();
      await openCommand(ctx as never, createDeps());
      expect(ctx.reply).toHaveBeenCalledExactlyOnceWith(t("open.no_allowed_roots"));
      expect(mocked.scanDirectoryMock).not.toHaveBeenCalled();
      expect(mocked.interactionStartMock).not.toHaveBeenCalled();
    });

    it("should show directory browser on success", async () => {
      const entries = [
        { name: "projects", fullPath: "/home/user/projects" },
        { name: "documents", fullPath: "/home/user/documents" },
      ];
      mocked.scanDirectoryMock.mockResolvedValue(makeScanResult(entries, "/home/user"));

      const ctx = createCommandContext();
      await openCommand(ctx as never, createDeps());

      expect(mocked.scanDirectoryMock).toHaveBeenCalledWith("/home/user", 0);
      expect(ctx.reply).toHaveBeenCalledTimes(1);
      // Verify interaction was registered
      expect(mocked.interactionStartMock).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "inline",
          expectedInput: "callback",
          metadata: expect.objectContaining({ menuKind: "open" }),
        }),
      );
    });

    it("should block when foreground is busy", async () => {
      mocked.isForegroundBusyMock.mockReturnValue(true);

      const ctx = createCommandContext();
      await openCommand(ctx as never, createDeps());

      expect(mocked.replyBusyBlockedMock).toHaveBeenCalledWith(ctx);
      expect(mocked.scanDirectoryMock).not.toHaveBeenCalled();
    });

    it("should warn instead of browsing when running in a container", async () => {
      vi.stubEnv("OPENCODE_TELEGRAM_CONTAINER", "1");

      const ctx = createCommandContext();
      await openCommand(ctx as never, createDeps());

      expect(ctx.reply).toHaveBeenCalledWith(t("runtime.container.command_unavailable"));
      expect(mocked.scanDirectoryMock).not.toHaveBeenCalled();
    });

    it("should show error message when scanDirectory returns error", async () => {
      mocked.scanDirectoryMock.mockResolvedValue({ error: "Permission denied", code: "EACCES" });

      const ctx = createCommandContext();
      await openCommand(ctx as never, createDeps());

      expect(ctx.reply).toHaveBeenCalledWith(t("open.scan_error", { error: "Permission denied" }));
    });

    it.each([
      { error: t("open.access_denied"), code: "EACCES", outsideRoot: true },
      { error: "Directory not found: /home/user", code: "ENOENT" },
    ])("shows the single-root scanner's $code feedback without opening a menu", async (result) => {
      mocked.scanDirectoryMock.mockResolvedValue(result);
      const ctx = createCommandContext();

      await openCommand(ctx as never, createDeps());

      expect(ctx.reply).toHaveBeenCalledExactlyOnceWith(t("open.scan_error", { error: result.error }));
      expect(mocked.interactionStartMock).not.toHaveBeenCalled();
    });

    it("should handle unexpected errors gracefully", async () => {
      mocked.scanDirectoryMock.mockRejectedValue(new Error("unexpected"));

      const ctx = createCommandContext();
      await openCommand(ctx as never, createDeps());

      expect(ctx.reply).toHaveBeenCalledWith(t("open.open_error"));
    });
  });

  describe("handleOpenCallback", () => {
    it("refuses a previously shown folder without touching the project or session cache", async () => {
      config.projectFolders.exclude = ["/home/user/my-project"];
      const ctx = createCallbackContext("open:sel:/home/user/my-project");
      expect(await handleOpenCallback(ctx, createDeps())).toBe(true);
      expect(ctx.answerCallbackQuery).toHaveBeenCalledWith({ text: t("projects.folder_filtered"), show_alert: true });
      expect(mocked.checkAllowedRootMock).not.toHaveBeenCalled();
      expect(mocked.upsertSessionDirectoryMock).not.toHaveBeenCalled();
      expect(mocked.switchToProjectMock).not.toHaveBeenCalled();
    });

    it("should return false for non-open callback data", async () => {
      const ctx = createCallbackContext("project:abc");
      const result = await handleOpenCallback(ctx, createDeps());
      expect(result).toBe(false);
    });

    it("should return false when callback data is undefined", async () => {
      const ctx = { callbackQuery: {} } as unknown as Context;
      const result = await handleOpenCallback(ctx, createDeps());
      expect(result).toBe(false);
    });

    it("should block when foreground is busy", async () => {
      mocked.isForegroundBusyMock.mockReturnValue(true);
      const ctx = createCallbackContext("open:roots");

      const result = await handleOpenCallback(ctx, createDeps());

      expect(result).toBe(true);
      expect(mocked.replyBusyBlockedMock).toHaveBeenCalledWith(ctx);
    });

    it("should return true when ensureActiveInlineMenu returns false (stale menu)", async () => {
      mocked.ensureActiveInlineMenuMock.mockResolvedValue(false);
      const ctx = createCallbackContext("open:roots");

      const result = await handleOpenCallback(ctx, createDeps());

      expect(result).toBe(true);
      // Should NOT call editMessageText or navigateTo
      expect(ctx.editMessageText).not.toHaveBeenCalled();
    });

    it("should show root selection on open:roots callback", async () => {
      mocked.getBrowserRootsMock.mockReturnValue(["/home/user", "/opt/repos"]);

      const ctx = createCallbackContext("open:roots");
      const result = await handleOpenCallback(ctx, createDeps());

      expect(result).toBe(true);
      expect(ctx.answerCallbackQuery).toHaveBeenCalledWith();
      expect(ctx.editMessageText).toHaveBeenCalled();
    });

    it.each([
      ["open:nav:/home/user/projects", "/home/user/projects"],
      ["open:pg:/home/user/projects|1", "/home/user/projects"],
      ["open:sel:/home/user/projects", "/home/user/projects"],
      ["open:roots", "/home/user"],
    ])("denies %s when its path is outside the allowed roots", async (data, target) => {
      mocked.checkAllowedRootMock.mockResolvedValue({ kind: "outside" });

      const ctx = createCallbackContext(data);
      const result = await handleOpenCallback(ctx, createDeps());

      expect(result).toBe(true);
      expect(mocked.checkAllowedRootMock).toHaveBeenCalledExactlyOnceWith(target);
      expect(ctx.answerCallbackQuery).toHaveBeenCalledWith({
        text: t("open.access_denied"),
        show_alert: true,
      });
      expect(mocked.scanDirectoryMock).not.toHaveBeenCalled();
      expect(mocked.upsertSessionDirectoryMock).not.toHaveBeenCalled();
      expect(mocked.switchToProjectMock).not.toHaveBeenCalled();
    });

    it.each([
      ["open:nav:/home/user/projects", t("open.scan_error", { error: "~/projects" })],
      ["open:sel:/home/user/projects", t("open.select_error")],
    ])("reports an operation error when the path for %s no longer resolves", async (data, text) => {
      mocked.checkAllowedRootMock.mockResolvedValue({ kind: "unresolved", error: new Error() });
      const ctx = createCallbackContext(data);

      expect(await handleOpenCallback(ctx, createDeps())).toBe(true);

      expect(ctx.answerCallbackQuery).toHaveBeenCalledExactlyOnceWith({ text });
      expect(mocked.scanDirectoryMock).not.toHaveBeenCalled();
      expect(mocked.upsertSessionDirectoryMock).not.toHaveBeenCalled();
    });

    it("should navigate into subdirectory on open:nav: callback", async () => {
      const targetPath = "/home/user/projects";
      mocked.scanDirectoryMock.mockResolvedValue(
        makeScanResult([{ name: "my-app", fullPath: "/home/user/projects/my-app" }], targetPath),
      );

      const ctx = createCallbackContext(`open:nav:${targetPath}`);
      const result = await handleOpenCallback(ctx, createDeps());

      expect(result).toBe(true);
      expect(mocked.scanDirectoryMock).toHaveBeenCalledWith(targetPath, 0);
      expect(ctx.editMessageText).toHaveBeenCalled();
    });

    it("should navigate up to parent on open:nav: with parent path", async () => {
      const parentPath = "/home/user";
      mocked.scanDirectoryMock.mockResolvedValue(
        makeScanResult([{ name: "projects", fullPath: "/home/user/projects" }], parentPath),
      );

      const ctx = createCallbackContext(`open:nav:${parentPath}`);
      const result = await handleOpenCallback(ctx, createDeps());

      expect(result).toBe(true);
      expect(mocked.scanDirectoryMock).toHaveBeenCalledWith(parentPath, 0);
    });

    it("should handle pagination callback", async () => {
      const currentPath = "/home/user";
      mocked.scanDirectoryMock.mockResolvedValue(
        makeScanResult([{ name: "z-dir", fullPath: "/home/user/z-dir" }], currentPath),
      );

      const ctx = createCallbackContext(`open:pg:${currentPath}|1`);
      const result = await handleOpenCallback(ctx, createDeps());

      expect(result).toBe(true);
      expect(mocked.scanDirectoryMock).toHaveBeenCalledWith(currentPath, 1);
    });

    it("should select directory as project on open:sel: callback", async () => {
      const dirPath = "/home/user/my-project";

      const ctx = createCallbackContext(`open:sel:${dirPath}`);
      const result = await handleOpenCallback(ctx, createDeps());

      expect(result).toBe(true);
      // Verify full selection flow: upsert first so getProjectByWorktree can
      // find the directory, then switch.
      expect(mocked.upsertSessionDirectoryMock).toHaveBeenCalledWith(dirPath, expect.any(Number));
      expect(mocked.getProjectByWorktreeMock).toHaveBeenCalledWith(dirPath);
      expect(mocked.switchToProjectMock).toHaveBeenCalledWith(
        ctx,
        expect.objectContaining({ id: "proj-1", worktree: "/home/user/my-project" }),
        "open_project_selected",
        expect.objectContaining({ presentation: expect.any(Object) }),
      );
      const upsertOrder = defined(mocked.upsertSessionDirectoryMock.mock.invocationCallOrder[0]);
      const getProjectOrder = defined(mocked.getProjectByWorktreeMock.mock.invocationCallOrder[0]);
      expect(upsertOrder).toBeLessThan(getProjectOrder);

      expect(ctx.answerCallbackQuery).toHaveBeenCalledWith();
      expect(ctx.reply).toHaveBeenCalledWith(
        expect.stringContaining("~"),
        expect.objectContaining({ reply_markup: expect.anything() }),
      );
      expect(ctx.deleteMessage).toHaveBeenCalled();
    });

    it("should show error on select failure", async () => {
      mocked.getProjectByWorktreeMock.mockRejectedValue(new Error("not found"));

      const ctx = createCallbackContext("open:sel:/home/user/bad-dir");
      const result = await handleOpenCallback(ctx, createDeps());

      expect(result).toBe(true);
      expect(ctx.answerCallbackQuery).toHaveBeenCalledWith({
        text: t("open.select_error"),
      });
      expect(ctx.reply).not.toHaveBeenCalled();
    });

    it("should show error when navigation scan fails", async () => {
      mocked.scanDirectoryMock.mockResolvedValue({ error: "Permission denied", code: "EACCES" });

      const ctx = createCallbackContext("open:nav:/root/forbidden");
      const result = await handleOpenCallback(ctx, createDeps());

      expect(result).toBe(true);
      // Navigation error is shown as callback query answer
      expect(ctx.answerCallbackQuery).toHaveBeenCalledWith({
        text: t("open.scan_error", { error: "/root/forbidden" }),
      });
    });

    it("keeps the modal refusal when the scanner confirms a path is outside the root", async () => {
      mocked.scanDirectoryMock.mockResolvedValue({
        error: t("open.access_denied"),
        code: "EACCES",
        outsideRoot: true,
      });
      const ctx = createCallbackContext("open:nav:/home/user/projects");

      expect(await handleOpenCallback(ctx, createDeps())).toBe(true);

      expect(ctx.answerCallbackQuery).toHaveBeenCalledExactlyOnceWith({
        text: t("open.access_denied"),
        show_alert: true,
      });
      expect(ctx.editMessageText).not.toHaveBeenCalled();
    });

    it("localizes and caps a scan failure for a long root selected through a compact button", async () => {
      vi.stubEnv("BOT_LOCALE", "ru");
      const directory = `D:/${"long-folder/".repeat(24)}`;
      mocked.scanDirectoryMock.mockResolvedValue({ error: `Directory not found: ${directory}`, code: "ENOENT" });
      const ctx = createCallbackContext(encodeOpenPathForCallback(OPEN_CALLBACK_NAV_PREFIX, directory));

      expect(await handleOpenCallback(ctx, createDeps())).toBe(true);
      expect(ctx.answerCallbackQuery).toHaveBeenCalledExactlyOnceWith({
        text: t("open.scan_error", { error: directory }).slice(0, 200),
      });
    });
  });

  describe("clearOpenPathIndex", () => {
    it("should invalidate previously encoded indexed paths", async () => {
      // Use a very long path to force index encoding (> 64 bytes with prefix)
      const longPath = "/home/user/" + "a".repeat(60);
      const entries = [{ name: "a".repeat(60), fullPath: longPath }];
      mocked.scanDirectoryMock.mockResolvedValue(makeScanResult(entries, "/home/user"));

      // openCommand builds keyboard with encoded paths
      const ctx = createCommandContext();
      await openCommand(ctx as never, createDeps());

      // Extract callback_data from the keyboard built by ctx.reply
      const replyCall = defined((ctx.reply as ReturnType<typeof vi.fn>).mock.calls[0]);
      const keyboard = replyCall[1]?.reply_markup;
      const firstRow = keyboard?.inline_keyboard?.[0];
      const callbackData = firstRow?.[0]?.callback_data as string;

      // Verify it uses indexed encoding (contains #)
      expect(callbackData).toMatch(/open:nav:#\d+/);

      // Now clear the index
      clearOpenPathIndex();

      // Trying to handle the now-stale callback should not navigate
      // (decodePathFromCallback returns null for unknown index)
      const navCtx = createCallbackContext(callbackData);
      const result = await handleOpenCallback(navCtx, createDeps());

      // Should return false because the indexed path can't be resolved
      // and no other prefix matches
      expect(result).toBe(false);
    });
  });

  describe("path encoding (indirect via keyboard inspection)", () => {
    it("should encode short paths directly in callback_data", async () => {
      const shortPath = "/home/user/proj";
      const entries = [{ name: "proj", fullPath: shortPath }];
      mocked.scanDirectoryMock.mockResolvedValue(makeScanResult(entries, "/home/user"));

      const ctx = createCommandContext();
      await openCommand(ctx as never, createDeps());

      const replyCall = defined((ctx.reply as ReturnType<typeof vi.fn>).mock.calls[0]);
      const keyboard = replyCall[1]?.reply_markup;
      const firstRow = keyboard?.inline_keyboard?.[0];
      const callbackData = firstRow?.[0]?.callback_data as string;

      // Short path should be encoded directly (no # index)
      expect(callbackData).toBe(`open:nav:${shortPath}`);
    });

    it("should encode long paths with index in callback_data", async () => {
      const longPath = "/home/user/" + "x".repeat(60);
      const entries = [{ name: "x".repeat(60), fullPath: longPath }];
      mocked.scanDirectoryMock.mockResolvedValue(makeScanResult(entries, "/home/user"));

      const ctx = createCommandContext();
      await openCommand(ctx as never, createDeps());

      const replyCall = defined((ctx.reply as ReturnType<typeof vi.fn>).mock.calls[0]);
      const keyboard = replyCall[1]?.reply_markup;
      const firstRow = keyboard?.inline_keyboard?.[0];
      const callbackData = firstRow?.[0]?.callback_data as string;

      // Long path should use indexed encoding
      expect(callbackData).toMatch(/^open:nav:#\d+$/);
      expect(callbackData).not.toContain(longPath);
    });

    it("should round-trip indexed path through navigate callback", async () => {
      const longPath = "/home/user/" + "y".repeat(60);
      const entries = [{ name: "y".repeat(60), fullPath: longPath }];
      mocked.scanDirectoryMock.mockResolvedValue(makeScanResult(entries, "/home/user"));

      // Build keyboard to get encoded callback_data
      const cmdCtx = createCommandContext();
      await openCommand(cmdCtx as never, createDeps());

      const replyCall = defined((cmdCtx.reply as ReturnType<typeof vi.fn>).mock.calls[0]);
      const callbackData = replyCall[1]?.reply_markup?.inline_keyboard?.[0]?.[0]
        ?.callback_data as string;
      expect(callbackData).toMatch(/^open:nav:#\d+$/);

      // Now feed the encoded callback_data back into handleOpenCallback
      mocked.scanDirectoryMock.mockReset();
      mocked.scanDirectoryMock.mockResolvedValue(makeScanResult([], longPath));

      const navCtx = createCallbackContext(callbackData);
      const result = await handleOpenCallback(navCtx, createDeps());

      expect(result).toBe(true);
      // Prove the path was decoded correctly — scanDirectory received the original long path
      expect(mocked.scanDirectoryMock).toHaveBeenCalledWith(longPath, 0);
    });
  });
});
