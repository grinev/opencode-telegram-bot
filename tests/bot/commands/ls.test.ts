import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import path from "node:path";
import type { Context } from "grammy";
import { t } from "../../../src/i18n/index.js";

const PROJECT_ROOT = path.resolve("/repo/project");
const DOCS_PATH = path.join(PROJECT_ROOT, "docs");
const README_PATH = path.join(PROJECT_ROOT, "README.md");
const OUTSIDE_PATH = path.resolve("/other");

const mocked = vi.hoisted(() => ({
  readdirMock: vi.fn(),
  statMock: vi.fn(),
  realpathMock:
    vi.fn<(filePath: string, callback: (error: Error | null, resolved?: string) => void) => void>(),
  isForegroundBusyMock: vi.fn(),
  replyBusyBlockedMock: vi.fn(),
  getCurrentProjectMock: vi.fn(),
  ensureActiveInlineMenuMock: vi.fn(),
  clearActiveInlineMenuMock: vi.fn(),
  interactionStartMock: vi.fn(),
  interactionClearMock: vi.fn(),
  sendDownloadedFileMock: vi.fn(),
  loggerDebugMock: vi.fn(),
  loggerErrorMock: vi.fn(),
}));

vi.mock("node:fs", () => ({
  existsSync: () => false,
  promises: {
    readdir: mocked.readdirMock,
    stat: mocked.statMock,
  },
  realpath: { native: mocked.realpathMock },
}));

vi.mock("../../../src/app/services/run-control-service.js", () => ({
  isForegroundBusy: mocked.isForegroundBusyMock,
}));

vi.mock("../../../src/bot/messages/busy-blocked-renderer.js", () => ({
  replyBusyBlocked: mocked.replyBusyBlockedMock,
}));

vi.mock("../../../src/app/stores/settings-store.js", () => ({
  getCurrentProject: mocked.getCurrentProjectMock,
}));

vi.mock("../../../src/bot/menus/inline-menu.js", () => ({
  appendInlineMenuCancelButton: vi.fn((kb: unknown) => kb),
  ensureActiveInlineMenu: mocked.ensureActiveInlineMenuMock,
  clearActiveInlineMenu: mocked.clearActiveInlineMenuMock,
}));

vi.mock("../../../src/bot/messages/send-downloaded-file.js", () => ({
  sendDownloadedFile: mocked.sendDownloadedFileMock,
}));

vi.mock("../../../src/utils/logger.js", () => ({
  logger: {
    debug: mocked.loggerDebugMock,
    error: mocked.loggerErrorMock,
    info: vi.fn(),
    warn: vi.fn(),
  },
}));

import { lsCommand } from "../../../src/bot/commands/ls-command.js";
import {
  clearSessionDirectories,
  handleLsCallback,
} from "../../../src/bot/callbacks/file-browser-callback-handler.js";
import { clearLsPathIndex } from "../../../src/bot/menus/file-browser-menu.js";
import { createTestAppContainer } from "../../helpers/app-container.js";

function createCommandContext(): Context {
  return {
    chat: { id: 123 },
    from: { id: 42 },
    match: "",
    reply: vi.fn().mockResolvedValue({ message_id: 77 }),
  } as unknown as Context;
}

function createCallbackContext(data: string, messageId: number = 77): Context {
  return {
    chat: { id: 123 },
    from: { id: 42 },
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

function createDeps() {
  return createTestAppContainer({
    interactionManager: {
      start: mocked.interactionStartMock,
      getSnapshot: vi.fn(() => null),
      clear: mocked.interactionClearMock,
    } as never,
  });
}

describe("bot/commands/ls", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  beforeEach(() => {
    clearSessionDirectories();
    clearLsPathIndex();
    mocked.readdirMock.mockReset().mockResolvedValue([
      { name: "docs", isDirectory: () => true },
      { name: "README.md", isDirectory: () => false },
    ]);
    mocked.statMock.mockReset().mockResolvedValue({
      isFile: () => true,
      size: 1234,
      mtime: new Date("2024-01-02T00:00:00.000Z"),
    });
    mocked.isForegroundBusyMock.mockReset().mockReturnValue(false);
    mocked.replyBusyBlockedMock.mockReset().mockResolvedValue(undefined);
    mocked.realpathMock
      .mockReset()
      .mockImplementation((filePath, callback) => callback(null, filePath));
    mocked.getCurrentProjectMock.mockReset().mockReturnValue({
      id: "project-1",
      worktree: PROJECT_ROOT,
      name: "project",
    });
    mocked.ensureActiveInlineMenuMock.mockReset().mockResolvedValue(true);
    mocked.clearActiveInlineMenuMock.mockReset();
    mocked.interactionStartMock.mockReset();
    mocked.interactionClearMock.mockReset();
    mocked.sendDownloadedFileMock.mockReset().mockResolvedValue(true);
    mocked.loggerDebugMock.mockReset();
    mocked.loggerErrorMock.mockReset();
  });

  it("warns instead of listing when running in a container", async () => {
    vi.stubEnv("OPENCODE_TELEGRAM_CONTAINER", "1");
    const ctx = createCommandContext();

    await lsCommand(ctx as never, createDeps());

    expect(ctx.reply).toHaveBeenCalledWith(t("runtime.container.command_unavailable"));
    expect(mocked.realpathMock).not.toHaveBeenCalled();
    expect(mocked.readdirMock).not.toHaveBeenCalled();
  });

  it("opens an inline browser for the current project", async () => {
    const ctx = createCommandContext();

    await lsCommand(ctx as never, createDeps());

    expect(mocked.readdirMock).toHaveBeenCalledWith(PROJECT_ROOT, { withFileTypes: true });
    expect(ctx.reply).toHaveBeenCalledWith(
      expect.stringContaining(`<code>${PROJECT_ROOT}</code>`),
      expect.objectContaining({ parse_mode: "HTML", reply_markup: expect.anything() }),
    );
    expect(mocked.interactionStartMock).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "inline",
        expectedInput: "callback",
        metadata: expect.objectContaining({ menuKind: "ls", messageId: 77 }),
      }),
    );
  });

  it("does not start an inline interaction for an empty project root", async () => {
    mocked.readdirMock.mockResolvedValue([]);

    const ctx = createCommandContext();
    await lsCommand(ctx as never, createDeps());

    expect(ctx.reply).toHaveBeenCalledWith(expect.stringContaining(t("ls.total", { count: 0 })), {
      parse_mode: "HTML",
    });
    expect(mocked.interactionStartMock).not.toHaveBeenCalled();
  });

  it("requires an active project", async () => {
    mocked.getCurrentProjectMock.mockReturnValue(undefined);

    const ctx = createCommandContext();
    await lsCommand(ctx as never, createDeps());

    expect(mocked.readdirMock).not.toHaveBeenCalled();
    expect(ctx.reply).toHaveBeenCalledWith(t("bot.project_not_selected"));
  });

  it("blocks the command when foreground is busy", async () => {
    mocked.isForegroundBusyMock.mockReturnValue(true);

    const ctx = createCommandContext();
    await lsCommand(ctx as never, createDeps());

    expect(mocked.replyBusyBlockedMock).toHaveBeenCalledWith(ctx);
    expect(mocked.readdirMock).not.toHaveBeenCalled();
  });

  it("uses an explicit path argument when provided", async () => {
    const ctx = {
      chat: { id: 123 },
      from: { id: 42 },
      match: DOCS_PATH,
      reply: vi.fn().mockResolvedValue({ message_id: 77 }),
    } as unknown as Context;

    await lsCommand(ctx as never, createDeps());

    expect(mocked.readdirMock).toHaveBeenCalledWith(DOCS_PATH, { withFileTypes: true });
    expect(ctx.reply).toHaveBeenCalledWith(
      expect.stringContaining(`<code>${DOCS_PATH}</code>`),
      expect.objectContaining({ parse_mode: "HTML", reply_markup: expect.anything() }),
    );
  });

  it("rejects an explicit path outside the current project", async () => {
    const ctx = {
      chat: { id: 123 },
      from: { id: 42 },
      match: "/etc",
      reply: vi.fn().mockResolvedValue({ message_id: 77 }),
    } as unknown as Context;

    await lsCommand(ctx as never, createDeps());

    expect(mocked.readdirMock).not.toHaveBeenCalled();
    expect(ctx.reply).toHaveBeenCalledWith(`❌ ${t("ls.access_denied")}`);
  });

  it("denies an explicit directory whose resolved destination is outside the project", async () => {
    mocked.realpathMock.mockImplementation((filePath, callback) =>
      callback(null, filePath === DOCS_PATH ? OUTSIDE_PATH : filePath),
    );
    const ctx = createCommandContext();
    Object.assign(ctx, { match: DOCS_PATH });

    await lsCommand(ctx as never, createDeps());

    expect(ctx.reply).toHaveBeenCalledWith(`❌ ${t("ls.access_denied")}`);
    expect(mocked.readdirMock).not.toHaveBeenCalled();
  });

  it("reports an unresolved explicit path as a browse failure without listing", async () => {
    mocked.realpathMock.mockImplementation((_filePath, callback) =>
      callback(Object.assign(new Error("Cannot resolve"), { code: "ELOOP" })),
    );
    const ctx = createCommandContext();
    Object.assign(ctx, { match: DOCS_PATH });

    await lsCommand(ctx as never, createDeps());

    expect(ctx.reply).toHaveBeenCalledWith(`❌ ${t("ls.scan_error")}`);
    expect(mocked.readdirMock).not.toHaveBeenCalled();
  });

  it("shows an error when the target directory cannot be listed", async () => {
    mocked.readdirMock.mockRejectedValue(new Error("Permission denied"));

    const ctx = createCommandContext();
    await lsCommand(ctx as never, createDeps());

    expect(ctx.reply).toHaveBeenCalledWith(`❌ ${t("ls.scan_error")}: Permission denied`);
  });

  it("lists directories before files", async () => {
    mocked.readdirMock.mockResolvedValue([
      { name: "z-last-dir", isDirectory: () => true },
      { name: "a-file.txt", isDirectory: () => false },
      { name: "b-dir", isDirectory: () => true },
      { name: "c-file.txt", isDirectory: () => false },
    ]);

    const ctx = createCommandContext();
    await lsCommand(ctx as never, createDeps());

    const keyboard = (ctx.reply as ReturnType<typeof vi.fn>).mock.calls[0]?.[1]?.reply_markup;
    const labels = keyboard.inline_keyboard.slice(0, 4).map((row: Array<{ text: string }>) => row[0]?.text);

    expect(labels).toEqual(["📁 b-dir", "📁 z-last-dir", "📄 a-file.txt", "📄 c-file.txt"]);
  });

  it("navigates into a directory when tapping its button", async () => {
    const commandCtx = createCommandContext();
    await lsCommand(commandCtx as never, createDeps());

    const keyboard = (commandCtx.reply as ReturnType<typeof vi.fn>).mock.calls[0]?.[1]?.reply_markup;
    const callbackData = keyboard.inline_keyboard[0][0].callback_data as string;

    mocked.readdirMock.mockResolvedValue([{ name: "nested.txt", isDirectory: () => false }]);

    const callbackCtx = createCallbackContext(callbackData);
    const handled = await handleLsCallback(callbackCtx, createDeps());

    expect(handled).toBe(true);
    expect(mocked.readdirMock).toHaveBeenLastCalledWith(DOCS_PATH, { withFileTypes: true });
    expect(callbackCtx.editMessageText).toHaveBeenCalled();
  });

  it("shows file details when tapping a file", async () => {
    const commandCtx = createCommandContext();
    await lsCommand(commandCtx as never, createDeps());

    const keyboard = (commandCtx.reply as ReturnType<typeof vi.fn>).mock.calls[0]?.[1]?.reply_markup;
    const callbackData = keyboard.inline_keyboard[1][0].callback_data as string;

    const callbackCtx = createCallbackContext(callbackData);
    const handled = await handleLsCallback(callbackCtx, createDeps());

    expect(handled).toBe(true);
    expect(callbackCtx.editMessageText).toHaveBeenCalledWith(
      expect.stringContaining(t("ls.file.header")),
      expect.objectContaining({ parse_mode: "HTML", reply_markup: expect.anything() }),
    );
    expect(callbackCtx.editMessageText).toHaveBeenCalledWith(
      expect.stringContaining("README.md"),
      expect.objectContaining({ parse_mode: "HTML", reply_markup: expect.anything() }),
    );
    expect(mocked.sendDownloadedFileMock).not.toHaveBeenCalled();
  });

  it("downloads from file details view and ends the interaction", async () => {
    const callbackCtx = createCallbackContext(`ls:download:${README_PATH}`);
    const handled = await handleLsCallback(callbackCtx, createDeps());

    expect(handled).toBe(true);
    expect(callbackCtx.answerCallbackQuery).toHaveBeenCalledWith({ text: t("commands.download.downloading") });
    expect(mocked.sendDownloadedFileMock).toHaveBeenCalledWith(callbackCtx, README_PATH, {
      announce: false,
    });
    expect(mocked.clearActiveInlineMenuMock).toHaveBeenCalledWith("ls_downloaded", expect.anything());
    expect(callbackCtx.deleteMessage).toHaveBeenCalled();
  });

  it("returns to the file list from file details back button", async () => {
    const callbackCtx = createCallbackContext(`ls:back:${PROJECT_ROOT}|0`);
    const handled = await handleLsCallback(callbackCtx, createDeps());

    expect(handled).toBe(true);
    expect(callbackCtx.editMessageText).toHaveBeenCalledWith(
      expect.stringContaining(`<code>${PROJECT_ROOT}</code>`),
      expect.objectContaining({ parse_mode: "HTML", reply_markup: expect.anything() }),
    );
  });

  it("shows a next page button when directory contents exceed one page", async () => {
    mocked.readdirMock.mockResolvedValue(
      Array.from({ length: 9 }, (_, index) => ({
        name: `dir-${index + 1}`,
        isDirectory: () => true,
      })),
    );

    const ctx = createCommandContext();
    await lsCommand(ctx as never, createDeps());

    const keyboard = (ctx.reply as ReturnType<typeof vi.fn>).mock.calls[0]?.[1]?.reply_markup;
    const flatButtons = keyboard.inline_keyboard.flat();

    expect(flatButtons.some((button: { text?: string }) => button.text === t("open.next_page"))).toBe(true);
  });

  it("loads the next page when tapping the next button", async () => {
    mocked.readdirMock.mockResolvedValue(
      Array.from({ length: 9 }, (_, index) => ({
        name: `dir-${index + 1}`,
        isDirectory: () => true,
      })),
    );

    const commandCtx = createCommandContext();
    await lsCommand(commandCtx as never, createDeps());

    const keyboard = (commandCtx.reply as ReturnType<typeof vi.fn>).mock.calls[0]?.[1]?.reply_markup;
    const flatButtons = keyboard.inline_keyboard.flat();
    const nextButton = flatButtons.find((button: { text?: string }) => button.text === t("open.next_page"));

    expect(nextButton?.callback_data).toBeDefined();

    const callbackCtx = createCallbackContext(nextButton?.callback_data as string);
    const handled = await handleLsCallback(callbackCtx, createDeps());

    expect(handled).toBe(true);
    expect(callbackCtx.editMessageText).toHaveBeenCalledWith(
      expect.stringContaining("(2/2)"),
      expect.objectContaining({ parse_mode: "HTML", reply_markup: expect.anything() }),
    );
  });

  it("blocks callbacks when foreground is busy", async () => {
    mocked.isForegroundBusyMock.mockReturnValue(true);

    const ctx = createCallbackContext(`ls:nav:${DOCS_PATH}`);
    const handled = await handleLsCallback(ctx, createDeps());

    expect(handled).toBe(true);
    expect(mocked.replyBusyBlockedMock).toHaveBeenCalledWith(ctx);
    expect(ctx.editMessageText).not.toHaveBeenCalled();
  });

  it("ignores stale callbacks when the inline menu is inactive", async () => {
    mocked.ensureActiveInlineMenuMock.mockResolvedValue(false);

    const ctx = createCallbackContext(`ls:nav:${DOCS_PATH}`);
    const handled = await handleLsCallback(ctx, createDeps());

    expect(handled).toBe(true);
    expect(ctx.editMessageText).not.toHaveBeenCalled();
    expect(mocked.sendDownloadedFileMock).not.toHaveBeenCalled();
  });

  it("denies navigation outside the current project", async () => {
    const ctx = createCallbackContext("ls:nav:/etc");
    const handled = await handleLsCallback(ctx, createDeps());

    expect(handled).toBe(true);
    expect(ctx.answerCallbackQuery).toHaveBeenCalledWith({
      text: t("ls.access_denied"),
      show_alert: true,
    });
    expect(ctx.editMessageText).not.toHaveBeenCalled();
  });

  it("denies pagination outside the current project", async () => {
    const ctx = createCallbackContext("ls:pg:/etc|1");
    const handled = await handleLsCallback(ctx, createDeps());

    expect(handled).toBe(true);
    expect(ctx.answerCallbackQuery).toHaveBeenCalledWith({
      text: t("ls.access_denied"),
      show_alert: true,
    });
    expect(ctx.editMessageText).not.toHaveBeenCalled();
  });

  it("denies file details outside the current project", async () => {
    const ctx = createCallbackContext("ls:file:/etc/passwd|0");
    const handled = await handleLsCallback(ctx, createDeps());

    expect(handled).toBe(true);
    expect(ctx.answerCallbackQuery).toHaveBeenCalledWith({
      text: t("ls.access_denied"),
      show_alert: true,
    });
    expect(mocked.sendDownloadedFileMock).not.toHaveBeenCalled();
  });

  it("denies download outside the current project", async () => {
    const ctx = createCallbackContext("ls:download:/etc/passwd");
    const handled = await handleLsCallback(ctx, createDeps());

    expect(handled).toBe(true);
    expect(ctx.answerCallbackQuery).toHaveBeenCalledWith({
      text: t("ls.access_denied"),
      show_alert: true,
    });
    expect(mocked.sendDownloadedFileMock).not.toHaveBeenCalled();
  });

  it.each([
    `ls:nav:${DOCS_PATH}`,
    `ls:pg:${DOCS_PATH}|1`,
    `ls:back:${DOCS_PATH}|0`,
    `ls:file:${README_PATH}|0`,
    `ls:download:${README_PATH}`,
  ])("rejects %s when its in-project path resolves outside", async (data) => {
    mocked.realpathMock.mockImplementation((filePath, callback) =>
      callback(null, filePath === PROJECT_ROOT ? filePath : OUTSIDE_PATH),
    );
    const ctx = createCallbackContext(data);

    expect(await handleLsCallback(ctx, createDeps())).toBe(true);

    expect(ctx.answerCallbackQuery).toHaveBeenCalledExactlyOnceWith({
      text: t("ls.access_denied"),
      show_alert: true,
    });
    expect(mocked.readdirMock).not.toHaveBeenCalled();
    expect(mocked.statMock).not.toHaveBeenCalled();
    expect(mocked.sendDownloadedFileMock).not.toHaveBeenCalled();
    expect(ctx.editMessageText).not.toHaveBeenCalled();
  });

  it("does not start a download when its path no longer resolves", async () => {
    mocked.realpathMock.mockImplementation((_filePath, callback) =>
      callback(Object.assign(new Error("File not found"), { code: "ENOENT" })),
    );
    const ctx = createCallbackContext(`ls:download:${README_PATH}`);

    expect(await handleLsCallback(ctx, createDeps())).toBe(true);

    expect(ctx.answerCallbackQuery).toHaveBeenCalledExactlyOnceWith({
      text: t("commands.download.error"),
    });
    expect(mocked.sendDownloadedFileMock).not.toHaveBeenCalled();
  });

  it("shows a back button for navigating to parent directory", async () => {
    mocked.readdirMock.mockResolvedValue([{ name: "nested.txt", isDirectory: () => false }]);

    const ctx = {
      chat: { id: 123 },
      from: { id: 42 },
      match: DOCS_PATH,
      reply: vi.fn().mockResolvedValue({ message_id: 77 }),
    } as unknown as Context;

    await lsCommand(ctx as never, createDeps());

    const keyboard = (ctx.reply as ReturnType<typeof vi.fn>).mock.calls[0]?.[1]?.reply_markup;
    const flatButtons = keyboard.inline_keyboard.flat();
    expect(
      flatButtons.some(
        (button: { callback_data?: string }) => button.callback_data === `ls:nav:${PROJECT_ROOT}`,
      ),
    ).toBe(true);
  });

  it("does not show a back button at the project root", async () => {
    mocked.readdirMock.mockResolvedValue([{ name: "README.md", isDirectory: () => false }]);

    const ctx = createCommandContext();
    await lsCommand(ctx as never, createDeps());

    const keyboard = (ctx.reply as ReturnType<typeof vi.fn>).mock.calls[0]?.[1]?.reply_markup;
    const flatButtons = keyboard.inline_keyboard.flat();

    expect(flatButtons.some((button: { text?: string }) => button.text === t("open.back"))).toBe(false);
  });

  it("reuses a cached directory only when it is inside the current project", async () => {
    const firstCtx = {
      chat: { id: 123 },
      from: { id: 42 },
      match: DOCS_PATH,
      reply: vi.fn().mockResolvedValue({ message_id: 77 }),
    } as unknown as Context;

    await lsCommand(firstCtx as never, createDeps());

    const secondCtx = createCommandContext();
    await lsCommand(secondCtx as never, createDeps());

    expect(mocked.readdirMock).toHaveBeenLastCalledWith(DOCS_PATH, { withFileTypes: true });
  });

  it("rechecks a remembered directory before listing it again", async () => {
    const firstCtx = createCommandContext();
    Object.assign(firstCtx, { match: DOCS_PATH });
    await lsCommand(firstCtx as never, createDeps());
    mocked.readdirMock.mockClear();
    mocked.realpathMock.mockImplementation((filePath, callback) =>
      callback(null, filePath === DOCS_PATH ? OUTSIDE_PATH : filePath),
    );

    const nextCtx = createCommandContext();
    await lsCommand(nextCtx as never, createDeps());

    expect(nextCtx.reply).toHaveBeenCalledExactlyOnceWith(`❌ ${t("ls.access_denied")}`);
    expect(mocked.readdirMock).not.toHaveBeenCalled();
  });

  it("falls back to the project root when cached directory is outside the current project", async () => {
    mocked.getCurrentProjectMock.mockReturnValueOnce(undefined);

    const firstCtx = createCommandContext();
    await lsCommand(firstCtx as never, createDeps());

    mocked.getCurrentProjectMock.mockReturnValue({
      id: "project-1",
      worktree: PROJECT_ROOT,
      name: "project",
    });

    const secondCtx = createCommandContext();
    await lsCommand(secondCtx as never, createDeps());

    expect(mocked.readdirMock).toHaveBeenLastCalledWith(PROJECT_ROOT, { withFileTypes: true });
  });
});
