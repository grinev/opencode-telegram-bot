import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Context } from "grammy";
import { t } from "../../../src/i18n/index.js";
import { config } from "../../../src/config.js";
import {
  handleProjectSearchCallback,
  handleProjectSearchTextInput,
  handleProjectSelect,
} from "../../../src/bot/callbacks/project-callback-handler.js";
import { handleSearchCancel } from "../../../src/bot/callbacks/search-interaction.js";
import { createTestAppContainer } from "../../helpers/app-container.js";
import type { AppContainer } from "../../../src/app/bootstrap/app-container.js";
import { deferred } from "../../helpers/deferred.js";
import { interactionGuardMiddleware } from "../../../src/bot/middleware/interaction-guard.js";
import * as runControl from "../../../src/app/services/run-control-service.js";

const mocked = vi.hoisted(() => ({
  getProjectsMock: vi.fn(),
  ensureActiveInlineMenuMock: vi.fn(),
  clearAllInteractionStateMock: vi.fn(),
  loadEligibleGlobalSessions: vi.fn(),
  switchToProject: vi.fn(),
}));

vi.mock("../../../src/app/services/project-service.js", () => ({
  getProjects: mocked.getProjectsMock,
  getListedProjects: mocked.getProjectsMock,
}));

vi.mock("../../../src/app/services/global-project-sessions-service.js", async (original) => ({
  ...await original<typeof import("../../../src/app/services/global-project-sessions-service.js")>(),
  loadEligibleGlobalSessions: mocked.loadEligibleGlobalSessions,
}));

vi.mock("../../../src/app/services/project-switch-service.js", () => ({
  switchToProject: mocked.switchToProject,
}));

vi.mock("../../../src/bot/menus/inline-menu.js", () => ({
  appendInlineMenuCancelButton: vi.fn(),
  ensureActiveInlineMenu: mocked.ensureActiveInlineMenuMock,
  replyWithInlineMenu: vi.fn(),
}));

function createCallbackContext(data: string): Context {
  return {
    callbackQuery: { data } as Context["callbackQuery"],
    answerCallbackQuery: vi.fn().mockResolvedValue(undefined),
    editMessageText: vi.fn().mockResolvedValue(undefined),
    deleteMessage: vi.fn().mockResolvedValue(undefined),
    reply: vi.fn().mockResolvedValue({ message_id: 78, chat: { id: 1 } }),
  } as unknown as Context;
}

function createDeps() {
  return {
    ...container,
    resetInteractions: mocked.clearAllInteractionStateMock,
  };
}

let container: AppContainer;

beforeEach(() => {
  container = createTestAppContainer();
});

describe("bot/commands/projects handleProjectSelect", () => {
  beforeEach(() => {
    config.projectFolders.include = [];
    config.projectFolders.exclude = [];
    mocked.getProjectsMock.mockReset();
    mocked.ensureActiveInlineMenuMock.mockReset();
    mocked.clearAllInteractionStateMock.mockReset();
    mocked.ensureActiveInlineMenuMock.mockResolvedValue(true);
  });

  it("uses callback feedback and does not send chat reply on projects:page:* load error", async () => {
    const ctx = createCallbackContext("projects:page:1");
    const pageLoadError = new Error("failed to load page");
    mocked.getProjectsMock.mockRejectedValue(pageLoadError);

    const handled = await handleProjectSelect(ctx, createDeps());

    expect(handled).toBe(true);
    expect(ctx.answerCallbackQuery).toHaveBeenCalledWith({
      text: t("projects.page_load_error"),
    });
    expect(ctx.reply).not.toHaveBeenCalled();
    expect(mocked.clearAllInteractionStateMock).not.toHaveBeenCalled();
  });

  it("keeps project:* selection error behavior with state cleanup and chat error reply", async () => {
    const ctx = createCallbackContext("project:abc");
    mocked.getProjectsMock.mockResolvedValue([
      {
        id: "different-id",
        name: "Other project",
        worktree: "/tmp/other",
      },
    ]);

    const handled = await handleProjectSelect(ctx, createDeps());

    expect(handled).toBe(true);
    expect(mocked.clearAllInteractionStateMock).toHaveBeenCalledWith("project_select_error");
    expect(ctx.answerCallbackQuery).toHaveBeenCalledWith({ text: t("projects.select_error") });
    expect(ctx.reply).not.toHaveBeenCalled();
  });

  it("blocks project selection callback while foreground session is busy", async () => {
    container.foregroundSessionState.markBusy("session-1", "D:\\Projects\\Repo");

    const ctx = createCallbackContext("project:abc");
    const handled = await handleProjectSelect(ctx, createDeps());

    expect(handled).toBe(true);
    expect(mocked.getProjectsMock).not.toHaveBeenCalled();
    expect(ctx.answerCallbackQuery).toHaveBeenCalledWith({
      text: t("bot.session_busy"),
    });
  });

  it("does not block permission callbacks while foreground session is busy", async () => {
    container.foregroundSessionState.markBusy("session-1", "D:\\Projects\\Repo");

    const ctx = createCallbackContext("permission:once");
    const handled = await handleProjectSelect(ctx, createDeps());

    expect(handled).toBe(false);
    expect(ctx.answerCallbackQuery).not.toHaveBeenCalled();
    expect(mocked.getProjectsMock).not.toHaveBeenCalled();
  });

  it("does not block question callbacks while foreground session is busy", async () => {
    container.foregroundSessionState.markBusy("session-1", "D:\\Projects\\Repo");

    const ctx = createCallbackContext("question:select:0:1");
    const handled = await handleProjectSelect(ctx, createDeps());

    expect(handled).toBe(false);
    expect(ctx.answerCallbackQuery).not.toHaveBeenCalled();
    expect(mocked.getProjectsMock).not.toHaveBeenCalled();
  });

  it("moves from the search prompt to callback results and ignores whitespace", async () => {
    container.interactionManager.start({
      kind: "custom",
      expectedInput: "text",
      metadata: { flow: "project-search", stage: "input" },
    });
    const ctx = {
      message: { text: "  " },
      reply: vi.fn().mockResolvedValue({ message_id: 77, chat: { id: 1 } }),
      api: { editMessageReplyMarkup: vi.fn().mockResolvedValue(true) },
    } as unknown as Context;
    expect(await handleProjectSearchTextInput(ctx, createDeps())).toBe(true);
    expect(mocked.getProjectsMock).not.toHaveBeenCalled();
    Object.assign(ctx.message!, { text: " APP " });
    mocked.getProjectsMock.mockResolvedValue([{ id: "1", worktree: "/test/app" }]);
    await handleProjectSearchTextInput(ctx, createDeps());
    expect(ctx.reply).toHaveBeenCalledWith(t("projects.search.results", { query: " APP " }));
    expect(ctx.api.editMessageReplyMarkup).toHaveBeenCalledWith(1, 77, {
      reply_markup: expect.anything(),
    });
    expect(container.interactionManager.getSnapshot()?.expectedInput).toBe("callback");
    expect(container.interactionManager.getSnapshot()?.metadata.ids).toEqual(["1"]);
  });

  it("leaves search results intact when a page load fails", async () => {
    container.interactionManager.start({
      kind: "custom",
      expectedInput: "callback",
      metadata: {
        flow: "project-search",
        stage: "results",
        query: "app",
        messageId: 77,
        ids: ["1"],
      },
    });
    const ctx = createCallbackContext("projects:search:page:1");
    Object.assign(ctx.callbackQuery!, { message: { message_id: 77 } });
    mocked.getProjectsMock.mockRejectedValue(new Error("offline"));
    await handleProjectSearchCallback(ctx, createDeps());
    expect(ctx.answerCallbackQuery).toHaveBeenCalledWith({ text: t("projects.page_load_error") });
    expect(container.interactionManager.getSnapshot()?.metadata.ids).toEqual(["1"]);
    expect(ctx.editMessageText).not.toHaveBeenCalled();
  });

  it("rejects stale search callbacks without disturbing another interaction", async () => {
    const ctx = createCallbackContext("projects:search:cancel");
    await handleSearchCancel(ctx, createDeps());
    expect(ctx.answerCallbackQuery).toHaveBeenCalledWith({
      text: t("inline.inactive_callback"),
      show_alert: true,
    });
  });

  it("does not overwrite a replacement interaction during a search fetch", async () => {
    container.interactionManager.start({
      kind: "custom",
      expectedInput: "text",
      metadata: { flow: "project-search", stage: "input" },
    });
    mocked.getProjectsMock.mockImplementation(async () => {
      container.interactionManager.start({
        kind: "custom",
        expectedInput: "callback",
        metadata: { flow: "replacement" },
      });
      return [{ id: "1", worktree: "/repo/app" }];
    });
    const ctx = { message: { text: "app" }, reply: vi.fn() } as unknown as Context;
    await handleProjectSearchTextInput(ctx, createDeps());
    expect(container.interactionManager.getSnapshot()?.metadata.flow).toBe("replacement");
    expect(ctx.reply).not.toHaveBeenCalled();
  });

  it("starts search with idle commands refused and supports search again", async () => {
    container.interactionManager.start({
      kind: "inline",
      expectedInput: "callback",
      metadata: { menuKind: "project", messageId: 9 },
    });
    const ctx = createCallbackContext("projects:search");
    Object.assign(ctx, { deleteMessage: vi.fn().mockResolvedValue(undefined) });
    await handleProjectSearchCallback(ctx, createDeps());
    expect(container.interactionManager.getSnapshot()?.allowedCommands).toEqual([]);
    const prompt = [
      t("projects.search.prompt"),
      {
        reply_markup: expect.objectContaining({
          inline_keyboard: [[{ text: t("projects.search.cancel"), callback_data: "projects:search:cancel" }]],
        }),
      },
    ];
    expect(ctx.reply).toHaveBeenNthCalledWith(1, ...prompt);
    container.interactionManager.transition({
      expectedInput: "callback",
      metadata: { flow: "project-search", stage: "results", messageId: 77 },
    });
    Object.assign(ctx.callbackQuery!, {
      data: "projects:search:again",
      message: { message_id: 77 },
    });
    await handleProjectSearchCallback(ctx, createDeps());
    expect(ctx.reply).toHaveBeenNthCalledWith(2, ...prompt);
    expect(container.interactionManager.getSnapshot()?.expectedInput).toBe("text");
  });

  it("reloads a results page and keeps the new identifiers", async () => {
    container.interactionManager.start({
      kind: "custom",
      expectedInput: "callback",
      metadata: {
        flow: "project-search",
        stage: "results",
        query: "app",
        messageId: 77,
        ids: ["old"],
      },
    });
    mocked.getProjectsMock.mockResolvedValue([{ id: "new", worktree: "/repo/app" }]);
    const ctx = createCallbackContext("projects:search:page:1");
    Object.assign(ctx.callbackQuery!, { message: { message_id: 77 } });
    await handleProjectSearchCallback(ctx, createDeps());
    await vi.waitFor(() => {
      expect(ctx.editMessageText).toHaveBeenCalled();
      expect(container.interactionManager.getSnapshot()?.metadata.ids).toEqual(["new"]);
    });
  });

  it("rejects a project row queued from the keyboard replaced by a page refresh", async () => {
    container.interactionManager.start({
      kind: "custom",
      expectedInput: "callback",
      metadata: {
        flow: "project-search", stage: "results", query: "app", messageId: 77,
        ids: ["old"], rowRevision: "old-page",
      },
    });
    mocked.getProjectsMock.mockResolvedValue([{ id: "new", worktree: "/repo/app" }]);
    const page = createCallbackContext("projects:search:page:0");
    Object.assign(page.callbackQuery!, { message: { message_id: 77 } });
    await handleProjectSearchCallback(page, createDeps());
    await vi.waitFor(() => expect(container.interactionManager.getSnapshot()?.metadata.ids).toEqual(["new"]));

    const old = createCallbackContext("projects:search:result:old-page:0");
    Object.assign(old.callbackQuery!, { message: { message_id: 77 } });
    await handleProjectSearchCallback(old, createDeps());
    expect(old.answerCallbackQuery).toHaveBeenCalledWith({ text: t("inline.inactive_callback"), show_alert: true });
    expect(mocked.getProjectsMock).toHaveBeenCalledOnce();
    expect(mocked.clearAllInteractionStateMock).not.toHaveBeenCalled();
  });

  it("lets Cancel win while selecting a global search result checks eligible sessions", async () => {
    config.projectFolders.include = ["/repo"];
    container.interactionManager.start({
      kind: "custom",
      expectedInput: "callback",
      metadata: {
        flow: "project-search", stage: "results", messageId: 77, chatId: 1,
        ids: ["global"], rowRevision: "current",
      },
    });
    mocked.getProjectsMock.mockResolvedValue([{ id: "global", worktree: "/" }]);
    const lookup = deferred<unknown[]>();
    mocked.loadEligibleGlobalSessions.mockReturnValueOnce(lookup.promise);
    const select = createCallbackContext("projects:search:result:current:0");
    Object.assign(select.callbackQuery!, { message: { message_id: 77, chat: { id: 1 } } });
    await handleProjectSearchCallback(select, createDeps());
    await vi.waitFor(() => expect(mocked.loadEligibleGlobalSessions).toHaveBeenCalled());

    const cancel = createCallbackContext("projects:search:cancel");
    Object.assign(cancel.callbackQuery!, { message: { message_id: 77, chat: { id: 1 } } });
    await handleSearchCancel(cancel, createDeps());
    expect(container.interactionManager.getSnapshot()).toBeNull();
    lookup.resolve([{ id: "eligible" }]);
    await vi.waitFor(() => expect(select.answerCallbackQuery).toHaveBeenCalledWith());
    expect(mocked.clearAllInteractionStateMock).not.toHaveBeenCalled();
    expect(select.reply).not.toHaveBeenCalled();
    expect(mocked.switchToProject).not.toHaveBeenCalled();
  });

  it("serializes /new behind a search selection that has committed but has not finished updating the keyboard", async () => {
    container.interactionManager.start({
      kind: "custom",
      expectedInput: "callback",
      metadata: {
        flow: "project-search", stage: "results", messageId: 77, chatId: 1,
        ids: ["project"], rowRevision: "current",
      },
    });
    mocked.getProjectsMock.mockResolvedValue([{ id: "project", worktree: "/repo" }]);
    const refresh = deferred<void>();
    mocked.switchToProject.mockImplementationOnce(async () => {
      container.interactionManager.clear("project_switched");
      await refresh.promise;
      return { keyboard: [] };
    });
    const select = createCallbackContext("projects:search:result:current:0");
    Object.assign(select.callbackQuery!, { message: { message_id: 77, chat: { id: 1 } } });
    await handleProjectSearchCallback(select, createDeps());
    await vi.waitFor(() => expect(mocked.switchToProject).toHaveBeenCalledOnce());
    expect(container.interactionManager.getSnapshot()).toBeNull();

    const next = vi.fn(async () => {
      expect(select.reply).toHaveBeenCalledWith(
        t("projects.selected", { project: "/repo" }), expect.anything(),
      );
    });
    const command = interactionGuardMiddleware({ message: { text: "/new" } } as Context, next, createDeps());
    expect(next).not.toHaveBeenCalled();
    refresh.resolve();
    await command;
    expect(next).toHaveBeenCalledOnce();
  });

  it("holds /new if a search selection commits while its busy reconciliation is in flight", async () => {
    container.interactionManager.start({
      kind: "custom",
      expectedInput: "callback",
      metadata: {
        flow: "project-search", stage: "results", messageId: 77, chatId: 1,
        ids: ["project"], rowRevision: "current",
      },
    });
    const lookup = deferred<Array<{ id: string; worktree: string }>>();
    mocked.getProjectsMock.mockReturnValueOnce(lookup.promise);
    const refresh = deferred<void>();
    mocked.switchToProject.mockImplementationOnce(async () => {
      container.interactionManager.clear("project_switched");
      await refresh.promise;
      return { keyboard: [] };
    });
    const select = createCallbackContext("projects:search:result:current:0");
    Object.assign(select.callbackQuery!, { message: { message_id: 77, chat: { id: 1 } } });
    await handleProjectSearchCallback(select, createDeps());

    container.foregroundSessionState.markBusy("finishing", "/previous");
    const reconcile = deferred<void>();
    const reconcileStatus = vi.spyOn(runControl, "reconcileForegroundBusyState").mockReturnValueOnce(reconcile.promise);
    const next = vi.fn(async () => {
      expect(select.reply).toHaveBeenCalledWith(
        t("projects.selected", { project: "/repo" }), expect.anything(),
      );
    });
    const command = interactionGuardMiddleware({ message: { text: "/new" } } as Context, next, createDeps());
    expect(reconcileStatus).toHaveBeenCalledOnce();
    container.foregroundSessionState.markIdle("finishing");
    lookup.resolve([{ id: "project", worktree: "/repo" }]);
    await vi.waitFor(() => expect(mocked.switchToProject).toHaveBeenCalledOnce());

    reconcile.resolve();
    await Promise.resolve();
    expect(next).not.toHaveBeenCalled();
    refresh.resolve();
    await command;
    expect(next).toHaveBeenCalledOnce();
  });

  it.each([[0, false], [1, true]] as const)(
    "cancels a project search page (%i) during lookup (late error: %s)",
    async (pageNumber, fail) => {
      container.interactionManager.start({
        kind: "custom",
        expectedInput: "callback",
        metadata: { flow: "project-search", stage: "results", token: Symbol(), query: "app", messageId: 77, chatId: 1 },
      });
      const lookup = deferred<void>();
      mocked.getProjectsMock.mockImplementation(async () => {
        await lookup.promise;
        if (fail) throw new Error("offline");
        return [{ id: "new", worktree: "/repo/app" }];
      });
      const page = createCallbackContext(`projects:search:page:${pageNumber}`);
      Object.assign(page.callbackQuery!, { message: { message_id: 77, chat: { id: 1 } } });
      await handleProjectSearchCallback(page, createDeps());
      expect(mocked.getProjectsMock).toHaveBeenCalled();

      const cancel = createCallbackContext("projects:search:cancel");
      Object.assign(cancel.callbackQuery!, { message: { message_id: 77, chat: { id: 1 } } });
      await handleSearchCancel(cancel, createDeps());
      expect(cancel.deleteMessage).toHaveBeenCalled();
      expect(container.interactionManager.getSnapshot()).toBeNull();
      lookup.resolve();
      await vi.waitFor(() => expect(page.answerCallbackQuery).toHaveBeenCalledWith());
      expect(page.editMessageText).not.toHaveBeenCalled();
      expect(page.answerCallbackQuery).toHaveBeenCalledTimes(1);
    },
  );

  it("does not publish an error from a superseded project search page", async () => {
    container.interactionManager.start({
      kind: "custom",
      expectedInput: "callback",
      metadata: { flow: "project-search", stage: "results", token: Symbol(), query: "app", messageId: 77, chatId: 1 },
    });
    const lookup = deferred<void>();
    mocked.getProjectsMock.mockImplementationOnce(async () => {
      await lookup.promise;
      throw new Error("offline");
    }).mockResolvedValueOnce([{ id: "new", worktree: "/repo/app" }]);
    const older = createCallbackContext("projects:search:page:1");
    const newer = createCallbackContext("projects:search:page:0");
    for (const ctx of [older, newer]) {
      Object.assign(ctx.callbackQuery!, { message: { message_id: 77 } });
      await handleProjectSearchCallback(ctx, createDeps());
    }
    await vi.waitFor(() => expect(container.interactionManager.getSnapshot()?.metadata.ids).toEqual(["new"]));
    lookup.resolve();
    await vi.waitFor(() => expect(older.answerCallbackQuery).toHaveBeenCalledWith());
    expect(older.answerCallbackQuery).toHaveBeenCalledTimes(1);
    expect(older.editMessageText).not.toHaveBeenCalled();
  });

  it("rejects a project button that names a folder now filtered out", async () => {
    config.projectFolders.exclude = ["/repo"];
    mocked.getProjectsMock.mockResolvedValue([{ id: "abc", worktree: "/repo/app" }]);
    const ctx = createCallbackContext("project:abc");
    await handleProjectSelect(ctx, createDeps());
    expect(ctx.answerCallbackQuery).toHaveBeenCalledWith({ text: t("projects.folder_filtered"), show_alert: true });
    expect(mocked.clearAllInteractionStateMock).not.toHaveBeenCalled();
    expect(ctx.reply).not.toHaveBeenCalled();
  });

  it("cancels search results while busy without stopping the run", async () => {
    container.interactionManager.start({
      kind: "custom",
      expectedInput: "callback",
      metadata: { flow: "project-search", stage: "results", messageId: 77, chatId: 1 },
    });
    container.foregroundSessionState.markBusy("session-1", "/repo");
    const ctx = createCallbackContext("projects:search:cancel");
    Object.assign(ctx.callbackQuery!, { message: { message_id: 77, chat: { id: 1 } } });
    Object.assign(ctx, { deleteMessage: vi.fn().mockResolvedValue(undefined) });
    await handleSearchCancel(ctx, createDeps());
    expect(container.interactionManager.getSnapshot()).toBeNull();
    expect(ctx.answerCallbackQuery).toHaveBeenCalledWith({ text: t("common.cancelled") });
    expect(ctx.deleteMessage).toHaveBeenCalled();
    expect(container.foregroundSessionState.isBusy()).toBe(true);
  });

  it("blocks result callbacks while busy without clearing search", async () => {
    container.interactionManager.start({
      kind: "custom",
      expectedInput: "callback",
      metadata: { flow: "project-search", stage: "results", messageId: 77 },
    });
    container.foregroundSessionState.markBusy("session-1", "/repo");
    const ctx = createCallbackContext("projects:search:again");
    await handleProjectSearchCallback(ctx, createDeps());
    expect(ctx.answerCallbackQuery).toHaveBeenCalledWith({ text: t("bot.session_busy") });
    expect(container.interactionManager.getSnapshot()?.metadata.flow).toBe("project-search");
  });

  it("uses the existing selection error for a result that disappeared", async () => {
    container.interactionManager.start({
      kind: "custom",
      expectedInput: "callback",
      metadata: { flow: "project-search", stage: "results", messageId: 77, ids: ["gone"], rowRevision: "current" },
    });
    const ctx = createCallbackContext("projects:search:result:current:0");
    Object.assign(ctx.callbackQuery!, { message: { message_id: 77 } });
    mocked.getProjectsMock.mockResolvedValue([]);
    await handleProjectSearchCallback(ctx, createDeps());
    await vi.waitFor(() => {
      expect(mocked.clearAllInteractionStateMock).toHaveBeenCalledWith("project_select_error");
      expect(ctx.answerCallbackQuery).toHaveBeenCalledWith({ text: t("projects.select_error") });
    });
  });

  it("does not reset a replacement interaction when selecting a result", async () => {
    container.interactionManager.start({
      kind: "custom",
      expectedInput: "callback",
      metadata: { flow: "project-search", stage: "results", messageId: 77, ids: ["gone"], rowRevision: "current" },
    });
    mocked.getProjectsMock.mockImplementation(async () => {
      container.interactionManager.start({
        kind: "custom",
        expectedInput: "callback",
        metadata: { flow: "replacement" },
      });
      return [];
    });
    const ctx = createCallbackContext("projects:search:result:current:0");
    Object.assign(ctx.callbackQuery!, { message: { message_id: 77 } });
    await handleProjectSearchCallback(ctx, createDeps());
    expect(container.interactionManager.getSnapshot()?.metadata.flow).toBe("replacement");
    expect(mocked.clearAllInteractionStateMock).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(ctx.answerCallbackQuery).toHaveBeenCalledWith());
  });
});
