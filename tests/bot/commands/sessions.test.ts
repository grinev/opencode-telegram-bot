import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot, Context } from "grammy";
import {
  handleBackgroundSessionOpen,
  handleSessionSearchCallback,
  handleSessionSearchTextInput,
  handleSessionSelect,
} from "../../../src/bot/callbacks/session-callback-handler.js";
import { sessionsCommand } from "../../../src/bot/commands/sessions-command.js";
import { buildBackgroundSessionOpenKeyboard } from "../../../src/bot/menus/session-selection-menu.js";
import { t } from "../../../src/i18n/index.js";
import { config } from "../../../src/config.js";
import { handleSearchCancel } from "../../../src/bot/callbacks/search-interaction.js";
import { deferred } from "../../helpers/deferred.js";
import { defined } from "../../helpers/defined.js";
import { safeBackgroundTask } from "../../../src/utils/safe-background-task.js";
import { startInteractionForTest } from "../../helpers/interaction.js";
import { createTestAppContainer } from "../../helpers/app-container.js";
import type { AppContainer } from "../../../src/app/bootstrap/app-container.js";

const mocked = vi.hoisted(() => ({
  currentProject: {
    id: "project-1",
    worktree: "/repo",
  } as { id: string; worktree: string; name?: string } | null,
  currentSession: null as { id: string; title: string; directory: string } | null,
  sessionListMock: vi.fn(),
  listProjectRootsMock: vi.fn(),
  fileListMock: vi.fn(),
  sessionGetMock: vi.fn(),
  sessionMessagesMock: vi.fn(),
  sessionStatusMock: vi.fn(),
  sessionMessageMock: vi.fn(),
  setCurrentSessionMock: vi.fn(),
  clearInteractionMock: vi.fn(),
  keyboardInitializeMock: vi.fn(),
  keyboardGetKeyboardMock: vi.fn(() => ({ inline_keyboard: [] })),
  keyboardUpdateAgentMock: vi.fn(),
  keyboardUpdateModelMock: vi.fn(),
  keyboardUpdateContextMock: vi.fn(),
  keyboardSendKeyboardUpdateMock: vi.fn().mockResolvedValue(undefined),
  applySessionSettingsMock: vi.fn(),
  pinnedOnModelChangeMock: vi.fn(),
  getStoredModelMock: vi.fn(() => ({
    providerID: "opencode-go",
    modelID: "deepseek-v4-flash",
    variant: "default",
  })),
  keyboardGetContextInfoMock: vi.fn(() => null),
  resolveProjectAgentMock: vi.fn(async () => "build"),
  getStoredAgentMock: vi.fn(() => "build"),
  selectAgentMock: vi.fn(),
  selectModelMock: vi.fn(),
  attachToSessionMock: vi.fn(),
  ensureEventSubscriptionMock: vi.fn(),
  switchToProjectMock: vi.fn(
    async (_ctx: unknown, project: { id: string; worktree: string; name?: string } | undefined) => {
      mocked.currentProject = project ?? null;
      return { inline_keyboard: [] };
    },
  ),
}));

vi.mock("../../../src/opencode/client.js", () => ({
  opencodeServerVersion: "v2",
  opencodeV2Client: {
    file: { list: mocked.fileListMock },
    session: { listProjectRoots: mocked.listProjectRootsMock },
  },
  opencodeClient: {
    session: {
      list: mocked.sessionListMock,
      get: mocked.sessionGetMock,
      messages: mocked.sessionMessagesMock,
      status: mocked.sessionStatusMock,
      message: mocked.sessionMessageMock,
    },
  },
}));

vi.mock("../../../src/app/stores/settings-store.js", () => ({
  getCurrentProject: vi.fn(() => mocked.currentProject ?? undefined),
  getCurrentSession: vi.fn(() => mocked.currentSession),
  getSessionReplyReadState: vi.fn(() => undefined),
}));

vi.mock("../../../src/app/services/session-service.js", () => ({
  setCurrentSession: mocked.setCurrentSessionMock,
}));

vi.mock("../../../src/app/services/agent-selection-service.js", () => ({
  resolveProjectAgent: mocked.resolveProjectAgentMock,
  getStoredAgent: mocked.getStoredAgentMock,
  selectAgent: mocked.selectAgentMock,
}));

vi.mock("../../../src/app/services/model-selection-service.js", () => ({
  getStoredModel: mocked.getStoredModelMock,
  selectModel: mocked.selectModelMock,
}));

vi.mock("../../../src/app/services/session-settings-service.js", () => ({
  applySessionSettings: mocked.applySessionSettingsMock,
}));

vi.mock("../../../src/app/services/attach-service.js", () => ({
  attachToSession: mocked.attachToSessionMock,
}));

vi.mock("../../../src/app/services/project-switch-service.js", () => ({
  switchToProject: mocked.switchToProjectMock,
}));

vi.mock("../../../src/utils/safe-background-task.js", () => ({
  safeBackgroundTask: vi.fn(({ taskName, task }: { taskName: string; task: () => Promise<unknown> }) => {
    if (taskName.startsWith("search.page.")) void task();
  }),
}));

const safeBackgroundTaskMock = vi.mocked(safeBackgroundTask);

type SessionStub = {
  id: string;
  title: string;
  directory: string;
  time: {
    created: number;
  };
};

type SessionMessageStub = {
  info: {
    role: "user" | "assistant";
    summary?: boolean;
    time: {
      created: number;
    };
  };
  parts: Array<{ type: string; text?: string }>;
};

function createSession(index: number): SessionStub {
  return {
    id: `session-${index + 1}`,
    title: `Session ${index + 1}`,
    directory: "/repo",
    time: {
      created: 1700000000000 + index * 1000,
    },
  };
}

function createSessionMessage(
  role: "user" | "assistant",
  text: string | null,
  created: number,
  summary = false,
): SessionMessageStub {
  return {
    info: {
      role,
      summary,
      time: {
        created,
      },
    },
    parts: text === null ? [] : [{ type: "text", text }],
  };
}

function createCommandContext(): Context {
  return {
    chat: { id: 111 },
    reply: vi.fn().mockResolvedValue({ message_id: 456, chat: { id: 111 } }),
    answerCallbackQuery: vi.fn().mockResolvedValue(undefined),
    deleteMessage: vi.fn().mockResolvedValue(undefined),
    api: {
      sendMessage: vi.fn().mockResolvedValue({ message_id: 999 }),
      deleteMessage: vi.fn().mockResolvedValue(true),
      editMessageText: vi.fn().mockResolvedValue(true),
      editMessageReplyMarkup: vi.fn().mockResolvedValue(true),
    },
  } as unknown as Context;
}

function createCallbackContext(data: string, messageId: number): Context {
  return {
    chat: { id: 111 },
    callbackQuery: {
      data,
      message: {
        message_id: messageId,
        chat: { id: 111 },
      },
    } as Context["callbackQuery"],
    answerCallbackQuery: vi.fn().mockResolvedValue(undefined),
    deleteMessage: vi.fn().mockResolvedValue(undefined),
    editMessageText: vi.fn().mockResolvedValue(undefined),
    editMessageReplyMarkup: vi.fn().mockResolvedValue(undefined),
    reply: vi.fn().mockResolvedValue({ message_id: 457, chat: { id: 111 } }),
    api: {
      sendMessage: vi.fn().mockResolvedValue({ message_id: 888 }),
      sendRichMessage: vi
        .fn()
        .mockRejectedValue(
          Object.assign(new Error("Bad Request: rich message unavailable"), { error_code: 400 }),
        ),
      deleteMessage: vi.fn().mockResolvedValue(true),
      editMessageText: vi.fn().mockResolvedValue(true),
    },
  } as unknown as Context;
}

function createDeps() {
  return {
    ...container,
    ensureEventSubscription: mocked.ensureEventSubscriptionMock,
    resetInteractions: mocked.clearInteractionMock,
    keyboardManager: {
      initialize: mocked.keyboardInitializeMock,
      getKeyboard: mocked.keyboardGetKeyboardMock,
      getContextInfo: mocked.keyboardGetContextInfoMock,
      updateAgent: mocked.keyboardUpdateAgentMock,
      updateModel: mocked.keyboardUpdateModelMock,
      updateContext: mocked.keyboardUpdateContextMock,
      sendKeyboardUpdate: mocked.keyboardSendKeyboardUpdateMock,
    } as never,
    sessionMetricsManager: {
      refreshContextLimit: mocked.pinnedOnModelChangeMock,
    } as never,
    bot: { api: {} } as Bot<Context>,
  };
}

function getKeyboardButtons(ctx: Context): Array<Array<{ text: string; callback_data?: string }>> {
  const calls = (ctx.reply as ReturnType<typeof vi.fn>).mock.calls;
  const options = calls[0]?.[1] as {
    reply_markup: { inline_keyboard: Array<Array<{ text: string; callback_data?: string }>> };
  };
  return options.reply_markup.inline_keyboard;
}

let container: AppContainer;

beforeEach(() => {
  container = createTestAppContainer();
});

describe("bot/commands/sessions", () => {
  beforeEach(() => {
    container.interactionManager.clear("test_setup");
    config.projectFolders.include = [];
    config.projectFolders.exclude = [];
    mocked.currentProject = {
      id: "project-1",
      worktree: "/repo",
    };
    mocked.currentSession = null;

    mocked.sessionListMock.mockReset();
    mocked.listProjectRootsMock.mockReset();
    mocked.fileListMock.mockReset().mockResolvedValue({ data: [], error: undefined });
    mocked.sessionGetMock.mockReset();
    mocked.sessionMessagesMock.mockReset();
    mocked.sessionMessagesMock.mockResolvedValue({ data: [], error: null });
    mocked.sessionStatusMock.mockReset();
    mocked.sessionStatusMock.mockResolvedValue({ data: {}, error: null });
    mocked.sessionMessageMock.mockReset();
    mocked.setCurrentSessionMock.mockReset();
    mocked.clearInteractionMock.mockReset();
    mocked.keyboardInitializeMock.mockReset();
    mocked.keyboardGetKeyboardMock.mockReset();
    mocked.keyboardGetKeyboardMock.mockReturnValue({ inline_keyboard: [] });
    mocked.keyboardGetContextInfoMock.mockReset();
    mocked.keyboardGetContextInfoMock.mockReturnValue(null);
    mocked.keyboardUpdateAgentMock.mockReset();
    mocked.keyboardUpdateModelMock.mockReset();
    mocked.keyboardUpdateContextMock.mockReset();
    mocked.applySessionSettingsMock.mockReset();
    mocked.applySessionSettingsMock.mockResolvedValue(false);
    mocked.pinnedOnModelChangeMock.mockReset();
    mocked.pinnedOnModelChangeMock.mockResolvedValue(undefined);
    mocked.resolveProjectAgentMock.mockReset();
    mocked.resolveProjectAgentMock.mockResolvedValue("build");
    mocked.getStoredAgentMock.mockClear();
    mocked.selectAgentMock.mockReset();
    mocked.selectModelMock.mockReset();
    mocked.attachToSessionMock.mockReset();
    mocked.attachToSessionMock.mockResolvedValue({
      busy: false,
      alreadyAttached: false,
      restoredQuestion: false,
      restoredPermissions: 0,
    });
    mocked.ensureEventSubscriptionMock.mockReset();
    mocked.keyboardSendKeyboardUpdateMock.mockResolvedValue(undefined);
    mocked.switchToProjectMock.mockClear();
    safeBackgroundTaskMock.mockReset();
  });

  it("shows next-page button when sessions exceed page size", async () => {
    const sessions = Array.from({ length: 11 }, (_, index) => createSession(index));
    mocked.sessionListMock.mockResolvedValueOnce({ data: sessions, error: null });

    const ctx = createCommandContext();
    await sessionsCommand(ctx as never, createDeps());

    expect(mocked.sessionListMock).toHaveBeenCalledWith({
      directory: "/repo",
      limit: 11,
      roots: true,
    });

    const keyboardRows = getKeyboardButtons(ctx);
    expect(keyboardRows[0]?.[0]?.callback_data).toBe("session:search");
    expect(keyboardRows[1]?.[0]?.callback_data).toBe("session:session-1");
    expect(keyboardRows[10]?.[0]?.callback_data).toBe("session:session-10");
    expect(keyboardRows[11]?.[0]?.callback_data).toBe("session:page:1");
    expect(keyboardRows[12]?.[0]?.callback_data).toBe("inline:cancel:session");
  });

  it("searches all root sessions by title or id and paginates results", async () => {
    const sessions = Array.from({ length: 12 }, (_, index) => createSession(index));
    mocked.sessionListMock.mockResolvedValue({ data: sessions, error: null });
    startInteractionForTest(container.interactionManager, {
      kind: "inline",
      expectedInput: "callback",
      metadata: { menuKind: "session", messageId: 456 },
    });
    const search = createCallbackContext("session:search", 456);
    await handleSessionSearchCallback(search, createDeps());
    expect(search.deleteMessage).toHaveBeenCalled();
    const prompt = [
      t("sessions.search.prompt"),
      {
        reply_markup: expect.objectContaining({
          inline_keyboard: [[{ text: t("sessions.search.cancel"), callback_data: "session:search:cancel" }]],
        }),
      },
    ];
    expect(search.reply).toHaveBeenCalledWith(...prompt);
    const text = {
      ...createCommandContext(),
      message: { text: " SESSION " },
    } as unknown as Context;
    await handleSessionSearchTextInput(text, createDeps());
    expect(mocked.sessionListMock).toHaveBeenCalledWith({ directory: "/repo", roots: true });
    expect(text.reply).toHaveBeenCalledWith(t("sessions.search.results", { query: " SESSION " }));
    expect(text.api.editMessageReplyMarkup).toHaveBeenCalledWith(111, 457);
    const page = createCallbackContext("session:search:page:1", 456);
    await handleSessionSearchCallback(page, createDeps());
    await vi.waitFor(() => expect(page.editMessageText).toHaveBeenCalledWith(
      t("sessions.search.results_page", { query: " SESSION ", page: 2 }),
      expect.anything(),
    ));
    const again = createCallbackContext("session:search:again", 456);
    await handleSessionSearchCallback(again, createDeps());
    expect(again.reply).toHaveBeenCalledWith(...prompt);
  });

  it("marks the attached session in the list without moving it to the first row", async () => {
    const sessions = Array.from({ length: 3 }, (_, index) => createSession(index));
    mocked.sessionListMock.mockResolvedValueOnce({ data: sessions, error: null });
    mocked.currentSession = { id: "session-2", title: "Session 2", directory: "/repo" };

    const ctx = createCommandContext();
    await sessionsCommand(ctx as never, createDeps());

    const rows = getKeyboardButtons(ctx);
    expect(rows[1]?.[0]?.text).toContain(`1. Session 1 (`);
    expect(rows[2]?.[0]?.text?.startsWith(`2. ${t("sessions.current_marker")} Session 2 (`)).toBe(
      true,
    );
  });

  it("marks the attached session on a later page of search results", async () => {
    const sessions = Array.from({ length: 12 }, (_, index) => createSession(index));
    mocked.sessionListMock.mockResolvedValue({ data: sessions, error: null });
    mocked.currentSession = { id: "session-12", title: "Session 12", directory: "/repo" };
    startInteractionForTest(container.interactionManager, {
      kind: "custom",
      expectedInput: "text",
      metadata: { flow: "session-search", stage: "input", token: "test" },
    });

    const ctx = { ...createCommandContext(), message: { text: "Session" } } as unknown as Context;
    await handleSessionSearchTextInput(ctx, createDeps());
    const options = vi.mocked(ctx.api.editMessageReplyMarkup).mock.calls[0]?.[2];
    expect(options?.reply_markup?.inline_keyboard[0]?.[0]?.text).not.toContain(
      t("sessions.current_marker"),
    );

    const page = createCallbackContext("session:search:page:1", 456);
    await handleSessionSearchCallback(page, createDeps());
    await vi.waitFor(() => expect(page.editMessageText).toHaveBeenCalledOnce());
    const pageOptions = (page.editMessageText as ReturnType<typeof vi.fn>).mock.calls[0]?.[1] as {
      reply_markup: { inline_keyboard: Array<Array<{ text: string; callback_data?: string }>> };
    };
    expect(
      pageOptions.reply_markup.inline_keyboard[1]?.[0]?.text?.startsWith(
        `12. ${t("sessions.current_marker")} Session 12 (`,
      ),
    ).toBe(true);
    expect(pageOptions.reply_markup.inline_keyboard[1]?.[0]?.callback_data).toMatch(
      /^session:search:result:[\da-f]{12}:11$/,
    );
  });

  it.each([[0, true], [1, false]] as const)(
    "cancels a session search page (%i) during folder lookup (late error: %s)",
    async (pageNumber, fail) => {
      config.projectFolders.include = ["/repo"];
      container.interactionManager.start({
        kind: "custom",
        expectedInput: "callback",
        metadata: { flow: "session-search", stage: "results", token: Symbol(), query: "Session", messageId: 456, chatId: 111 },
      });
      mocked.sessionListMock.mockResolvedValue({ data: [createSession(0)], error: null });
      const lookup = deferred<void>();
      mocked.fileListMock.mockImplementation(async () => {
        await lookup.promise;
        if (fail) throw new Error("offline");
        return { data: [], error: undefined };
      });
      const page = createCallbackContext(`session:search:page:${pageNumber}`, 456);
      await handleSessionSearchCallback(page, createDeps());
      await vi.waitFor(() => expect(mocked.fileListMock).toHaveBeenCalled());

      const cancel = createCallbackContext("session:search:cancel", 456);
      await handleSearchCancel(cancel, createDeps());
      expect(cancel.deleteMessage).toHaveBeenCalled();
      expect(container.interactionManager.getSnapshot()).toBeNull();
      lookup.resolve();
      await vi.waitFor(() => expect(page.answerCallbackQuery).toHaveBeenCalledWith());
      expect(page.editMessageText).not.toHaveBeenCalled();
      expect(page.answerCallbackQuery).toHaveBeenCalledTimes(1);
    },
  );

  it("uses only the most recent session search page refresh and its row bindings", async () => {
    container.interactionManager.start({
      kind: "custom",
      expectedInput: "callback",
      metadata: { flow: "session-search", stage: "results", token: Symbol(), query: "Session", messageId: 456, chatId: 111, ids: ["previous"], rowRevision: "previous-page" },
    });
    const first = deferred<{ data: SessionStub[] }>();
    mocked.sessionListMock.mockReturnValueOnce(first.promise).mockResolvedValueOnce({ data: [createSession(1)] });
    const older = createCallbackContext("session:search:page:1", 456);
    const newer = createCallbackContext("session:search:page:0", 456);
    await handleSessionSearchCallback(older, createDeps());
    await handleSessionSearchCallback(newer, createDeps());
    await vi.waitFor(() => expect(container.interactionManager.getSnapshot()?.metadata.ids).toEqual(["session-2"]));
    first.resolve({ data: [createSession(0)] });
    await vi.waitFor(() => expect(older.answerCallbackQuery).toHaveBeenCalledWith());
    expect(older.editMessageText).not.toHaveBeenCalled();
    expect(container.interactionManager.getSnapshot()?.metadata.sessionDirectories).toEqual(
      new Map([["session-2", "/repo"]]),
    );
    const stale = createCallbackContext("session:search:result:previous-page:0", 456);
    await handleSessionSearchCallback(stale, createDeps());
    expect(stale.answerCallbackQuery).toHaveBeenCalledWith({ text: t("inline.inactive_callback"), show_alert: true });
    expect(mocked.sessionGetMock).not.toHaveBeenCalled();
  });

  it("starts a session page after filtered rows instead of counting them towards its size", async () => {
    config.projectFolders.exclude = ["/repo/private"];
    const hidden = Array.from({ length: 11 }, (_, i) => ({ ...createSession(i), directory: "/repo/private/sub" }));
    mocked.sessionListMock
      .mockResolvedValueOnce({ data: hidden })
      .mockResolvedValueOnce({ data: [...hidden, createSession(11)] });
    const ctx = createCommandContext();
    await sessionsCommand(ctx as never, createDeps());

    expect(mocked.sessionListMock).toHaveBeenLastCalledWith({ directory: "/repo", limit: 22, roots: true });
    expect(getKeyboardButtons(ctx).flat().map((button) => button.callback_data)).toEqual([
      "session:search", "session:session-12", "inline:cancel:session",
    ]);
  });

  it.each([false, true])("shows the right empty session hint (filtered: %s)", async (filtered) => {
    if (filtered) config.projectFolders.exclude = ["/repo"];
    mocked.sessionListMock.mockResolvedValue({
      data: filtered ? [createSession(0)] : [],
    });
    const ctx = createCommandContext();
    await sessionsCommand(ctx as never, createDeps());

    expect(ctx.reply).toHaveBeenCalledExactlyOnceWith(
      filtered
        ? "📭 No sessions found.\n\nChoose another project in /projects."
        : t("sessions.empty"),
    );
    expect(container.interactionManager.getSnapshot()).toBeNull();
  });

  it.each([false, true])("opens a global root in its own directory (search: %s)", async (search) => {
    mocked.currentProject = { id: "global", worktree: "/" };
    config.projectFolders.include = ["/permitted"];
    const session = { ...createSession(0), directory: "/permitted/sub", projectID: "global" };
    mocked.listProjectRootsMock.mockResolvedValue({
      data: { sessions: [
        { ...createSession(1), projectID: "global" },
        { ...createSession(2), directory: "/permitted", projectID: "git-project" },
        session,
      ] },
    });
    mocked.sessionGetMock.mockResolvedValue({ data: session });
    const deps = createDeps();
    const command = createCommandContext();
    await sessionsCommand(command as never, deps);
    expect(getKeyboardButtons(command).flat().map((button) => button.callback_data)).toEqual([
      "session:search", "session:session-1", "inline:cancel:session",
    ]);
    if (search) {
      await handleSessionSearchCallback(createCallbackContext("session:search", 456), deps);
      const text = { ...createCommandContext(), message: { text: "Session" } } as unknown as Context;
      await handleSessionSearchTextInput(text, deps);
      const rowRevision = defined(container.interactionManager.getSnapshot()?.metadata.rowRevision);
      await handleSessionSearchCallback(createCallbackContext(`session:search:result:${String(rowRevision)}:0`, 456), deps);
    } else {
      await handleSessionSelect(createCallbackContext("session:session-1", 456), deps);
    }

    expect(mocked.sessionListMock).not.toHaveBeenCalled();
    expect(mocked.sessionGetMock).toHaveBeenCalledExactlyOnceWith({ sessionID: session.id, directory: session.directory });
    expect(mocked.currentProject?.worktree).toBe(session.directory);
    expect(mocked.attachToSessionMock).toHaveBeenCalledWith(
      expect.objectContaining({ session: expect.objectContaining({ directory: session.directory }) }),
    );
  });

  it.each(["session:session-1", "background-session:a:session-1", "background-session:session-1"])(
    "refuses an older button for a newly filtered folder: %s",
    async (callback) => {
      config.projectFolders.exclude = ["/repo"];
      mocked.sessionGetMock.mockResolvedValue({ data: createSession(0) });
      const ctx = createCallbackContext(callback, 456);
      const deps = createDeps();
      if (callback.startsWith("session:")) {
        container.interactionManager.start({ kind: "inline", expectedInput: "callback", metadata: { menuKind: "session", messageId: 456 } });
        await handleSessionSelect(ctx, deps);
      } else {
        await handleBackgroundSessionOpen(ctx, deps);
      }

      expect(ctx.answerCallbackQuery).toHaveBeenCalledWith({ text: t("projects.folder_filtered"), show_alert: true });
      expect(mocked.switchToProjectMock).not.toHaveBeenCalled();
      expect(mocked.setCurrentSessionMock).not.toHaveBeenCalled();
      expect(mocked.attachToSessionMock).not.toHaveBeenCalled();
    },
  );

  it("opens the session behind the tapped search result", async () => {
    const sessions = Array.from({ length: 3 }, (_, index) => createSession(index));
    mocked.sessionListMock.mockResolvedValue({ data: sessions, error: null });
    mocked.sessionGetMock.mockResolvedValue({ data: createSession(1), error: null });
    startInteractionForTest(container.interactionManager, {
      kind: "custom",
      expectedInput: "text",
      metadata: { flow: "session-search", stage: "input", token: "test" },
    });

    const text = { ...createCommandContext(), message: { text: "Session" } } as unknown as Context;
    await handleSessionSearchTextInput(text, createDeps());
    const options = vi.mocked(text.api.editMessageReplyMarkup).mock.calls[0]?.[2];
    const resultButton = options?.reply_markup?.inline_keyboard[1]?.[0];

    const ctx = createCallbackContext(
      defined(resultButton && "callback_data" in resultButton ? resultButton.callback_data : undefined),
      456,
    );
    await handleSessionSearchCallback(ctx, createDeps());

    expect(mocked.sessionGetMock).toHaveBeenCalledWith({
      sessionID: "session-2",
      directory: "/repo",
    });
    expect(mocked.attachToSessionMock).toHaveBeenCalledWith(
      expect.objectContaining({ session: expect.objectContaining({ id: "session-2" }) }),
    );
  });

  it("ignores a search result tap once another interaction holds the slot", async () => {
    startInteractionForTest(container.interactionManager, {
      kind: "custom",
      expectedInput: "text",
      metadata: { flow: "session-search", stage: "input", token: "test" },
    });
    mocked.sessionListMock.mockResolvedValue({ data: [createSession(0)], error: null });
    const text = { ...createCommandContext(), message: { text: "Session" } } as unknown as Context;
    await handleSessionSearchTextInput(text, createDeps());
    const rowRevision = defined(container.interactionManager.getSnapshot()?.metadata.rowRevision);

    startInteractionForTest(container.interactionManager, {
      kind: "custom",
      expectedInput: "callback",
      metadata: { flow: "model-search", stage: "results", messageId: 456 },
    });

    const ctx = createCallbackContext(`session:search:result:${String(rowRevision)}:0`, 456);
    await handleSessionSearchCallback(ctx, createDeps());

    expect(ctx.answerCallbackQuery).toHaveBeenCalledWith(
      expect.objectContaining({ text: t("inline.inactive_callback") }),
    );
    expect(mocked.sessionGetMock).not.toHaveBeenCalled();
  });

  it("caps the query at 100 characters in both the search and the heading", async () => {
    const longQuery = "x".repeat(140);
    mocked.sessionListMock.mockResolvedValue({ data: [], error: null });
    startInteractionForTest(container.interactionManager, {
      kind: "custom",
      expectedInput: "text",
      metadata: { flow: "session-search", stage: "input", token: "test" },
    });

    const ctx = { ...createCommandContext(), message: { text: longQuery } } as unknown as Context;
    await handleSessionSearchTextInput(ctx, createDeps());

    const capped = "x".repeat(100);
    expect(ctx.reply).toHaveBeenCalledWith(t("sessions.search.no_results", { query: capped }));
    const state = container.interactionManager.getSnapshot();
    expect(state?.metadata.query).toBe(capped);
  });

  it("keeps a blank query waiting and clears the search on fetch failure", async () => {
    startInteractionForTest(container.interactionManager, {
      kind: "custom",
      expectedInput: "text",
      metadata: { flow: "session-search", stage: "input", token: "test" },
    });
    const blank = { ...createCommandContext(), message: { text: "   " } } as unknown as Context;
    await handleSessionSearchTextInput(blank, createDeps());
    expect(mocked.sessionListMock).not.toHaveBeenCalled();
    mocked.sessionListMock.mockResolvedValue({ error: new Error("offline") });
    const text = { ...createCommandContext(), message: { text: "hello" } } as unknown as Context;
    await handleSessionSearchTextInput(text, createDeps());
    expect(text.reply).toHaveBeenCalledWith(t("sessions.fetch_error"));
    expect(container.interactionManager.getSnapshot()).toBeNull();
  });

  it("leaves out sessions whose folder is gone without letting them take places on the page", async () => {
    const sessions = Array.from({ length: 13 }, (_, index) => ({
      ...createSession(index),
      directory: index < 2 ? "/gone" : "/repo",
    }));
    mocked.sessionListMock.mockImplementation(async ({ limit }: { limit: number }) => ({
      data: sessions.slice(0, limit),
      error: null,
    }));
    mocked.fileListMock.mockImplementation(async ({ path }: { path: string }) =>
      path === "/gone"
        ? {
            data: undefined,
            error: Object.assign(new Error("500"), {
              name: "ClientError",
              reason: "UnexpectedStatus",
              cause: { status: 500 },
            }),
          }
        : { data: path === "/" ? ["repo/"] : [], error: undefined },
    );

    const ctx = createCommandContext();
    await sessionsCommand(ctx as never, createDeps());

    const keyboardRows = getKeyboardButtons(ctx);
    expect(keyboardRows[1]?.[0]?.callback_data).toBe("session:session-3");
    expect(keyboardRows[10]?.[0]?.callback_data).toBe("session:session-12");
    expect(keyboardRows[11]?.[0]?.callback_data).toBe("session:page:1");
  });

  it("lists a session OpenCode has not named yet as a new session", async () => {
    mocked.sessionListMock.mockResolvedValueOnce({
      data: [{ ...createSession(0), title: "" }],
      error: null,
    });

    const ctx = createCommandContext();
    await sessionsCommand(ctx as never, createDeps());

    const label = getKeyboardButtons(ctx)[1]?.[0]?.text;
    expect(label).toMatch(new RegExp(`^1\\. ${t("pinned.default_session_title")} \\(`));
  });

  it("confirms the selection of an unnamed session as a new session and keeps its title empty", async () => {
    mocked.sessionGetMock.mockResolvedValueOnce({
      data: { ...createSession(0), title: "" },
      error: null,
    });

    startInteractionForTest(container.interactionManager, {
      kind: "inline",
      expectedInput: "callback",
      metadata: {
        menuKind: "session",
        messageId: 456,
      },
    });

    const ctx = createCallbackContext("session:session-1", 456);
    await handleSessionSelect(ctx, createDeps());

    expect(mocked.attachToSessionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        session: { id: "session-1", title: "", directory: "/repo" },
      }),
    );
    expect((ctx.api.sendMessage as ReturnType<typeof vi.fn>).mock.calls[1]?.[1]).toBe(
      t("sessions.selected", { title: t("pinned.default_session_title") }),
    );
  });

  it("blocks sessions command while foreground session is busy", async () => {
    container.foregroundSessionState.markBusy("session-1", "D:\\Projects\\Repo");

    const ctx = createCommandContext();
    await sessionsCommand(ctx as never, createDeps());

    expect(mocked.sessionListMock).not.toHaveBeenCalled();
    expect(ctx.reply).toHaveBeenCalledWith(t("bot.session_busy"));
  });

  it("handles next-page callback and renders second page with prev button", async () => {
    const pageTwoData = Array.from({ length: 12 }, (_, index) => createSession(index));
    mocked.sessionListMock.mockResolvedValueOnce({ data: pageTwoData, error: null });

    startInteractionForTest(container.interactionManager, {
      kind: "inline",
      expectedInput: "callback",
      metadata: {
        menuKind: "session",
        messageId: 456,
      },
    });

    const ctx = createCallbackContext("session:page:1", 456);
    const handled = await handleSessionSelect(ctx, createDeps());

    expect(handled).toBe(true);
    expect(mocked.sessionListMock).toHaveBeenCalledWith({
      directory: "/repo",
      limit: 21,
      roots: true,
    });
    expect(ctx.editMessageText).toHaveBeenCalledTimes(1);

    const [text, options] = defined(
      (ctx.editMessageText as ReturnType<typeof vi.fn>).mock.calls[0],
    ) as [string, { reply_markup: { inline_keyboard: Array<Array<{ callback_data?: string }>> } }];

    expect(text).toBe(t("sessions.select_page", { page: 2 }));
    const inlineRows = options.reply_markup.inline_keyboard;
    expect(inlineRows[1]?.[0]?.callback_data).toBe("session:session-11");
    expect(inlineRows[2]?.[0]?.callback_data).toBe("session:session-12");
    expect(inlineRows[3]?.[0]?.callback_data).toBe("session:page:0");
    expect(inlineRows[4]?.[0]?.callback_data).toBe("inline:cancel:session");
  });

  it("returns page-empty callback message when requested page has no sessions", async () => {
    mocked.sessionListMock.mockResolvedValueOnce({ data: [], error: null });

    startInteractionForTest(container.interactionManager, {
      kind: "inline",
      expectedInput: "callback",
      metadata: {
        menuKind: "session",
        messageId: 456,
      },
    });

    const ctx = createCallbackContext("session:page:2", 456);
    const handled = await handleSessionSelect(ctx, createDeps());

    expect(handled).toBe(true);
    expect(ctx.answerCallbackQuery).toHaveBeenCalledWith({
      text: t("sessions.page_empty_callback"),
    });
    expect(ctx.editMessageText).not.toHaveBeenCalled();
  });

  it("keeps active menu and interaction state when page load fails", async () => {
    mocked.sessionListMock.mockResolvedValueOnce({
      data: null,
      error: new Error("session list failed"),
    });

    startInteractionForTest(container.interactionManager, {
      kind: "inline",
      expectedInput: "callback",
      metadata: {
        menuKind: "session",
        messageId: 456,
      },
    });

    const ctx = createCallbackContext("session:page:1", 456);
    const handled = await handleSessionSelect(ctx, createDeps());

    expect(handled).toBe(true);
    expect(ctx.answerCallbackQuery).toHaveBeenCalledWith({
      text: t("sessions.page_load_error_callback"),
    });
    expect((ctx.api.deleteMessage as ReturnType<typeof vi.fn>).mock.calls).toEqual([]);
    expect(ctx.deleteMessage).not.toHaveBeenCalled();
    expect(mocked.clearInteractionMock).not.toHaveBeenCalled();
  });

  it("keeps generic selection error flow when session details fetch fails", async () => {
    mocked.sessionGetMock.mockResolvedValueOnce({
      data: null,
      error: new Error("session get failed"),
    });

    startInteractionForTest(container.interactionManager, {
      kind: "inline",
      expectedInput: "callback",
      metadata: {
        menuKind: "session",
        messageId: 456,
      },
    });

    const ctx = createCallbackContext("session:session-1", 456);
    const handled = await handleSessionSelect(ctx, createDeps());

    expect(handled).toBe(true);
    expect(mocked.clearInteractionMock).toHaveBeenCalledWith("session_select_error");
    expect(ctx.answerCallbackQuery).toHaveBeenCalledWith({ text: t("sessions.select_error") });
    expect(ctx.reply).not.toHaveBeenCalled();
  });

  it("resolves the project agent before sending the keyboard for an existing session", async () => {
    mocked.sessionGetMock.mockResolvedValueOnce({
      data: createSession(0),
      error: null,
    });
    mocked.resolveProjectAgentMock.mockResolvedValueOnce("plan");

    startInteractionForTest(container.interactionManager, {
      kind: "inline",
      expectedInput: "callback",
      metadata: {
        menuKind: "session",
        messageId: 456,
      },
    });

    const ctx = createCallbackContext("session:session-1", 456);
    const handled = await handleSessionSelect(ctx, createDeps());

    expect(handled).toBe(true);
    expect(mocked.resolveProjectAgentMock).toHaveBeenCalledOnce();
    expect(mocked.keyboardUpdateAgentMock).toHaveBeenCalledWith("plan");
    expect(mocked.attachToSessionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        bot: expect.any(Object),
        chatId: 111,
        session: {
          id: "session-1",
          title: "Session 1",
          directory: "/repo",
        },
        ensureEventSubscription: mocked.ensureEventSubscriptionMock,
      }),
    );
    expect(ctx.api.sendMessage).toHaveBeenNthCalledWith(1, 111, t("sessions.loading_context"), {
      disable_notification: true,
    });
    expect((ctx.api.sendMessage as ReturnType<typeof vi.fn>).mock.calls[1]).toEqual([
      111,
      t("sessions.selected", { title: "Session 1" }),
      { reply_markup: { inline_keyboard: [] } },
    ]);
    expect(safeBackgroundTaskMock).toHaveBeenCalledWith(
      expect.objectContaining({ taskName: "sessions.releasePickOutbound" }),
    );
    expect((ctx.api.sendMessage as ReturnType<typeof vi.fn>).mock.calls[2]?.[1]).toBe(
      t("sessions.preview.empty"),
    );
  });

  it("pages past a newer prompt and shows the finished reply it answers plus the waiting prompt", async () => {
    mocked.sessionGetMock.mockResolvedValueOnce({
      data: createSession(0),
      error: null,
    });
    const firstPage = Array.from({ length: 20 }, (_, index) => ({
      info: {
        id: `page1-${index}`,
        role: index === 19 ? ("user" as const) : ("assistant" as const),
        time: { created: 2000 + index, completed: 2000 + index },
      },
      parts: index === 19 ? [{ type: "text", text: "newer prompt" }] : [{ type: "tool" }],
    }));
    mocked.sessionMessagesMock.mockReset();
    mocked.sessionMessagesMock
      .mockResolvedValueOnce({ data: firstPage, error: null })
      .mockResolvedValueOnce({
        data: [
          {
            info: {
              id: "user-old",
              role: "user",
              time: { created: 100 },
            },
            parts: [{ type: "text", text: "older prompt" }],
          },
          {
            info: {
              id: "assistant-old",
              role: "assistant",
              parentID: "user-old",
              time: { created: 150, completed: 180 },
            },
            parts: [{ type: "text", text: "finished reply" }],
          },
        ],
        error: null,
      });

    startInteractionForTest(container.interactionManager, {
      kind: "inline",
      expectedInput: "callback",
      metadata: {
        menuKind: "session",
        messageId: 456,
      },
    });

    const ctx = createCallbackContext("session:session-1", 456);
    await handleSessionSelect(ctx, createDeps());

    expect(mocked.sessionMessagesMock).toHaveBeenNthCalledWith(2, {
      sessionID: "session-1",
      directory: "/repo",
      limit: 20,
      before: "page1-0",
    });
    const sent = (ctx.api.sendMessage as ReturnType<typeof vi.fn>).mock.calls.map((call) =>
      String(call[1]),
    );
    expect(sent.some((text) => text.includes("older prompt"))).toBe(true);
    expect(sent.some((text) => text.includes("finished reply"))).toBe(true);
    expect(sent.some((text) => text.includes("Recent messages:"))).toBe(false);
    const replyIndex = sent.findIndex((text) => text.includes("finished reply"));
    const waitingIndex = sent.findIndex((text) => text.includes("newer prompt"));
    expect(waitingIndex).toBeGreaterThan(replyIndex);
    expect(safeBackgroundTaskMock).toHaveBeenCalledWith(
      expect.objectContaining({ taskName: "sessions.releasePickOutbound" }),
    );

    const sendCalls = (ctx.api.sendMessage as ReturnType<typeof vi.fn>).mock.calls;
    const replyCall = sendCalls.find((call) => String(call[1]).includes("finished reply"));
    const quoteCall = sendCalls.find((call) => String(call[1]).includes("older prompt"));
    expect(replyCall?.[2]).toMatchObject({ link_preview_options: { is_disabled: false } });
    expect(replyCall?.[2]).not.toHaveProperty("disable_notification");
    expect(quoteCall?.[2]).not.toHaveProperty("link_preview_options");
    expect(quoteCall?.[2]).not.toHaveProperty("disable_notification");
  });

  it("does not wait for the deferred outbound drain when picking a session", async () => {
    mocked.sessionGetMock.mockResolvedValueOnce({
      data: createSession(0),
      error: null,
    });
    mocked.sessionMessagesMock.mockReset();
    mocked.sessionMessagesMock.mockResolvedValueOnce({
      data: [
        {
          info: {
            id: "user-1",
            role: "user",
            time: { created: 1 },
          },
          parts: [{ type: "text", text: "the prompt" }],
        },
        {
          info: {
            id: "assistant-1",
            role: "assistant",
            parentID: "user-1",
            time: { created: 2, completed: 3 },
          },
          parts: [{ type: "text", text: "the reply" }],
        },
      ],
      error: null,
    });

    startInteractionForTest(container.interactionManager, {
      kind: "inline",
      expectedInput: "callback",
      metadata: {
        menuKind: "session",
        messageId: 456,
      },
    });

    const actualSafeBackgroundTask = await vi.importActual<
      typeof import("../../../src/utils/safe-background-task.js")
    >("../../../src/utils/safe-background-task.js");
    safeBackgroundTaskMock.mockImplementation(actualSafeBackgroundTask.safeBackgroundTask);

    const deps = createDeps();
    const holdSpy = vi.spyOn(deps.summaryAggregator, "holdOutbound").mockReturnValue(42);
    const drainSpy = vi
      .spyOn(deps.summaryAggregator, "drainOutbound")
      .mockImplementation(() => new Promise<void>(() => {}));

    const ctx = createCallbackContext("session:session-1", 456);
    await handleSessionSelect(ctx, deps);

    expect(safeBackgroundTaskMock).toHaveBeenCalledWith(
      expect.objectContaining({ taskName: "sessions.releasePickOutbound" }),
    );
    expect(holdSpy).toHaveBeenCalledTimes(1);
    await Promise.resolve();
    expect(drainSpy).toHaveBeenCalledTimes(1);
    expect(drainSpy.mock.calls[0]?.[1]).toBe(42);
  });

  it("drains the pick hold even when the pre-drain check throws", async () => {
    mocked.sessionGetMock.mockResolvedValueOnce({
      data: createSession(0),
      error: null,
    });
    mocked.sessionMessagesMock.mockReset();
    mocked.sessionMessagesMock.mockResolvedValueOnce({
      data: [
        {
          info: {
            id: "user-1",
            role: "user",
            time: { created: 1 },
          },
          parts: [{ type: "text", text: "the prompt" }],
        },
        {
          info: {
            id: "assistant-1",
            role: "assistant",
            parentID: "user-1",
            time: { created: 2, completed: 3 },
          },
          parts: [{ type: "text", text: "the reply" }],
        },
      ],
      error: null,
    });

    startInteractionForTest(container.interactionManager, {
      kind: "inline",
      expectedInput: "callback",
      metadata: {
        menuKind: "session",
        messageId: 456,
      },
    });

    const actualSafeBackgroundTask = await vi.importActual<
      typeof import("../../../src/utils/safe-background-task.js")
    >("../../../src/utils/safe-background-task.js");
    safeBackgroundTaskMock.mockImplementation(actualSafeBackgroundTask.safeBackgroundTask);

    const deps = createDeps();
    vi.spyOn(deps.summaryAggregator, "holdOutbound").mockReturnValue(7);
    vi.spyOn(deps.summaryAggregator, "hasDeferredOutbound").mockImplementation(() => {
      throw new Error("check failed");
    });
    const drainSpy = vi
      .spyOn(deps.summaryAggregator, "drainOutbound")
      .mockImplementation(() => new Promise<void>(() => {}));

    const ctx = createCallbackContext("session:session-1", 456);
    await handleSessionSelect(ctx, deps);
    await Promise.resolve();

    expect(drainSpy).toHaveBeenCalledWith(expect.any(Number), 7);
  });

  it("drains a deferred task in the background after a pick", async () => {
    mocked.sessionGetMock.mockResolvedValueOnce({
      data: createSession(0),
      error: null,
    });
    mocked.sessionMessagesMock.mockReset();
    mocked.sessionMessagesMock.mockResolvedValueOnce({
      data: [
        {
          info: {
            id: "user-1",
            role: "user",
            time: { created: 1 },
          },
          parts: [{ type: "text", text: "the prompt" }],
        },
        {
          info: {
            id: "assistant-1",
            role: "assistant",
            parentID: "user-1",
            time: { created: 2, completed: 3 },
          },
          parts: [{ type: "text", text: "the reply" }],
        },
      ],
      error: null,
    });

    startInteractionForTest(container.interactionManager, {
      kind: "inline",
      expectedInput: "callback",
      metadata: {
        menuKind: "session",
        messageId: 456,
      },
    });

    const actualSafeBackgroundTask = await vi.importActual<
      typeof import("../../../src/utils/safe-background-task.js")
    >("../../../src/utils/safe-background-task.js");
    safeBackgroundTaskMock.mockImplementation(actualSafeBackgroundTask.safeBackgroundTask);

    const deps = createDeps();
    const task = vi.fn();
    deps.summaryAggregator.holdOutbound();
    await deps.summaryAggregator.runOutbound(task);
    expect(task).not.toHaveBeenCalled();

    const ctx = createCallbackContext("session:session-1", 456);
    await handleSessionSelect(ctx, deps);

    await vi.waitFor(() => {
      expect(task).toHaveBeenCalledTimes(1);
    });
    expect(deps.summaryAggregator.hasDeferredOutbound()).toBe(false);
  });

  it("still sends the empty notice when the first history page fails", async () => {
    mocked.sessionGetMock.mockResolvedValueOnce({
      data: createSession(0),
      error: null,
    });
    mocked.sessionMessagesMock.mockReset();
    mocked.sessionMessagesMock.mockResolvedValueOnce({
      data: null,
      error: { message: "page failed" },
    });

    startInteractionForTest(container.interactionManager, {
      kind: "inline",
      expectedInput: "callback",
      metadata: {
        menuKind: "session",
        messageId: 456,
      },
    });

    const ctx = createCallbackContext("session:session-1", 456);
    await handleSessionSelect(ctx, createDeps());

    const sent = (ctx.api.sendMessage as ReturnType<typeof vi.fn>).mock.calls.map((call) =>
      String(call[1]),
    );
    expect(sent).toContain(t("sessions.preview.empty"));
  });

  it("does not show an in-flight reply when session status cannot be read", async () => {
    mocked.sessionGetMock.mockResolvedValueOnce({
      data: createSession(0),
      error: null,
    });
    mocked.sessionStatusMock.mockResolvedValueOnce({ error: { message: "down" } });
    mocked.sessionMessagesMock.mockReset();
    mocked.sessionMessagesMock.mockResolvedValueOnce({
      data: [
        {
          info: {
            id: "user-1",
            role: "user",
            time: { created: 1 },
          },
          parts: [{ type: "text", text: "the prompt" }],
        },
        {
          info: {
            id: "assistant-1",
            role: "assistant",
            parentID: "user-1",
            time: { created: 2 },
          },
          parts: [{ type: "text", text: "partial reply" }],
        },
      ],
      error: null,
    });

    startInteractionForTest(container.interactionManager, {
      kind: "inline",
      expectedInput: "callback",
      metadata: {
        menuKind: "session",
        messageId: 456,
      },
    });

    const ctx = createCallbackContext("session:session-1", 456);
    await handleSessionSelect(ctx, createDeps());

    const sent = (ctx.api.sendMessage as ReturnType<typeof vi.fn>).mock.calls.map((call) =>
      String(call[1]),
    );
    expect(sent.some((text) => text.includes("partial reply"))).toBe(false);
    expect(sent.some((text) => text.includes("the prompt"))).toBe(true);
  });

  it("keeps the loaded page when a later history page fails", async () => {
    mocked.sessionGetMock.mockResolvedValueOnce({
      data: createSession(0),
      error: null,
    });
    const firstPage = Array.from({ length: 20 }, (_, index) => ({
      info: {
        id: `page1-${index}`,
        role: "user" as const,
        time: { created: 2000 + index },
      },
      parts: [{ type: "text", text: "only a prompt" }],
    }));
    mocked.sessionMessagesMock.mockReset();
    mocked.sessionMessagesMock
      .mockResolvedValueOnce({ data: firstPage, error: null })
      .mockResolvedValueOnce({ error: { message: "page failed" } });

    startInteractionForTest(container.interactionManager, {
      kind: "inline",
      expectedInput: "callback",
      metadata: {
        menuKind: "session",
        messageId: 456,
      },
    });

    const ctx = createCallbackContext("session:session-1", 456);
    await handleSessionSelect(ctx, createDeps());

    const sent = (ctx.api.sendMessage as ReturnType<typeof vi.fn>).mock.calls.map((call) =>
      String(call[1]),
    );
    expect(sent.some((text) => text.includes("only a prompt"))).toBe(true);
    expect(sent).not.toContain(t("sessions.preview.empty"));
  });

  it("pulls the settings of the selected session before attaching to it", async () => {
    const session = createSession(0);
    mocked.sessionGetMock.mockResolvedValueOnce({ data: session, error: null });

    startInteractionForTest(container.interactionManager, {
      kind: "inline",
      expectedInput: "callback",
      metadata: {
        menuKind: "session",
        messageId: 456,
      },
    });

    await handleSessionSelect(createCallbackContext("session:session-1", 456), createDeps());

    expect(mocked.applySessionSettingsMock).toHaveBeenCalledWith(session);
    expect(defined(mocked.applySessionSettingsMock.mock.invocationCallOrder[0])).toBeLessThan(
      defined(mocked.attachToSessionMock.mock.invocationCallOrder[0]),
    );
  });

  it("puts the pulled model on the keyboard sent with the selection message", async () => {
    mocked.sessionGetMock.mockResolvedValueOnce({ data: createSession(0), error: null });

    startInteractionForTest(container.interactionManager, {
      kind: "inline",
      expectedInput: "callback",
      metadata: {
        menuKind: "session",
        messageId: 456,
      },
    });

    await handleSessionSelect(createCallbackContext("session:session-1", 456), createDeps());

    expect(mocked.keyboardUpdateModelMock).toHaveBeenCalledWith({
      providerID: "opencode-go",
      modelID: "deepseek-v4-flash",
      variant: "default",
    });
    expect(defined(mocked.keyboardUpdateModelMock.mock.invocationCallOrder[0])).toBeLessThan(
      defined(mocked.keyboardGetKeyboardMock.mock.invocationCallOrder[0]),
    );
  });

  describe("refreshing keyboard context after the pull", () => {
    async function selectSessionOne(): Promise<void> {
      mocked.sessionGetMock.mockResolvedValueOnce({ data: createSession(0), error: null });
      startInteractionForTest(container.interactionManager, {
        kind: "inline",
        expectedInput: "callback",
        metadata: { menuKind: "session", messageId: 456 },
      });

      await handleSessionSelect(createCallbackContext("session:session-1", 456), createDeps());
    }

    it("refreshes the limit of the re-selected session when the pull changed the model", async () => {
      mocked.currentSession = { id: "session-1", title: "Session 1", directory: "/test" };
      mocked.applySessionSettingsMock.mockResolvedValue(true);

      await selectSessionOne();

      expect(mocked.pinnedOnModelChangeMock).toHaveBeenCalledOnce();
      expect(defined(mocked.attachToSessionMock.mock.invocationCallOrder[0])).toBeLessThan(
        defined(mocked.pinnedOnModelChangeMock.mock.invocationCallOrder[0]),
      );
    });

    it("does not refresh the limit of the re-selected session when the model did not change", async () => {
      mocked.currentSession = { id: "session-1", title: "Session 1", directory: "/test" };

      await selectSessionOne();

      expect(mocked.pinnedOnModelChangeMock).not.toHaveBeenCalled();
    });

    it("leaves a switch to another session to the attach", async () => {
      mocked.currentSession = { id: "session-other", title: "Other", directory: "/test" };
      mocked.applySessionSettingsMock.mockResolvedValue(true);

      await selectSessionOne();

      expect(mocked.pinnedOnModelChangeMock).not.toHaveBeenCalled();
    });
  });

  it("pulls the settings when a background session notification is opened", async () => {
    const session = createSession(0);
    mocked.sessionGetMock.mockResolvedValue({ data: session, error: null });

    const handled = await handleBackgroundSessionOpen(
      createCallbackContext("background-session:session-1", 456),
      createDeps(),
    );

    expect(handled).toBe(true);
    expect(mocked.applySessionSettingsMock).toHaveBeenCalledWith(session);
  });

  it("blocks session selection callback while foreground session is busy", async () => {
    container.foregroundSessionState.markBusy("session-1", "D:\\Projects\\Repo");

    startInteractionForTest(container.interactionManager, {
      kind: "inline",
      expectedInput: "callback",
      metadata: {
        menuKind: "session",
        messageId: 456,
      },
    });

    const ctx = createCallbackContext("session:session-1", 456);
    const handled = await handleSessionSelect(ctx, createDeps());

    expect(handled).toBe(true);
    expect(mocked.sessionGetMock).not.toHaveBeenCalled();
    expect(mocked.setCurrentSessionMock).not.toHaveBeenCalled();
    expect(ctx.answerCallbackQuery).toHaveBeenCalledWith({
      text: t("bot.session_busy"),
    });
  });

  it("builds a persistent background session open button", () => {
    const keyboard = buildBackgroundSessionOpenKeyboard("session-1", "assistant_response");

    expect(keyboard.inline_keyboard[0]?.[0]).toEqual({
      text: t("background.open_session_button"),
      callback_data: "background-session:a:session-1",
    });
  });

  it("selects a background session without an active sessions menu", async () => {
    mocked.sessionGetMock.mockResolvedValue({
      data: createSession(0),
      error: null,
    });

    const ctx = createCallbackContext("background-session:session-1", 456);
    const handled = await handleBackgroundSessionOpen(ctx, createDeps());

    expect(handled).toBe(true);
    expect(mocked.sessionGetMock).toHaveBeenCalledExactlyOnceWith({ sessionID: "session-1" });
    expect(mocked.setCurrentSessionMock).toHaveBeenCalledWith({
      id: "session-1",
      title: "Session 1",
      directory: "/repo",
    });
    expect(mocked.attachToSessionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        bot: expect.any(Object),
        chatId: 111,
        session: {
          id: "session-1",
          title: "Session 1",
          directory: "/repo",
        },
        ensureEventSubscription: mocked.ensureEventSubscriptionMock,
      }),
    );
    expect(ctx.editMessageReplyMarkup).toHaveBeenCalledOnce();
    expect(ctx.deleteMessage).not.toHaveBeenCalled();
    expect((ctx.api.sendMessage as ReturnType<typeof vi.fn>).mock.calls[1]).toEqual([
      111,
      t("sessions.selected", { title: "Session 1" }),
      expect.objectContaining({
        reply_markup: { inline_keyboard: [] },
      }),
    ]);
    expect(safeBackgroundTaskMock).not.toHaveBeenCalled();
  });

  it("sends the full latest assistant response after opening an assistant background notification", async () => {
    mocked.sessionGetMock.mockResolvedValue({
      data: createSession(0),
      error: null,
    });
    const latestResponse = `Final assistant response. ${"More details. ".repeat(380)}`.trimEnd();
    mocked.sessionMessagesMock.mockResolvedValueOnce({
      data: [
        createSessionMessage("assistant", "Old assistant response", 100),
        createSessionMessage("user", "User prompt should not be forwarded", 200),
        createSessionMessage("assistant", "Summary should be ignored", 300, true),
        createSessionMessage("assistant", latestResponse, 400),
      ],
      error: null,
    });

    const ctx = createCallbackContext("background-session:a:session-1", 456);
    const handled = await handleBackgroundSessionOpen(ctx, createDeps());

    expect(handled).toBe(true);
    expect(safeBackgroundTaskMock).toHaveBeenCalledWith(
      expect.objectContaining({
        taskName: "sessions.sendLatestAssistantResponse",
      }),
    );

    const taskOptions = safeBackgroundTaskMock.mock.calls[0]?.[0];
    if (!taskOptions) {
      throw new Error("Expected latest assistant response background task");
    }

    const sendMessageMock = ctx.api.sendMessage as ReturnType<typeof vi.fn>;
    const previousSendCount = sendMessageMock.mock.calls.length;
    await taskOptions.task();

    expect(mocked.sessionMessagesMock).toHaveBeenCalledWith({
      sessionID: "session-1",
      directory: "/repo",
      limit: 20,
    });

    const assistantResponseCalls = sendMessageMock.mock.calls.slice(previousSendCount);
    expect(assistantResponseCalls.length).toBeGreaterThan(1);
    expect(assistantResponseCalls.map((call) => call[1]).join("")).toBe(latestResponse);
    expect(assistantResponseCalls.map((call) => call[1]).join("")).not.toContain(
      "User prompt should not be forwarded",
    );
    for (const call of assistantResponseCalls) {
      expect(call[2]).toMatchObject({ link_preview_options: { is_disabled: false } });
    }
  });

  it("does not send preview or latest assistant response for background question notifications", async () => {
    mocked.sessionGetMock.mockResolvedValue({
      data: createSession(0),
      error: null,
    });

    const ctx = createCallbackContext("background-session:q:session-1", 456);
    const handled = await handleBackgroundSessionOpen(ctx, createDeps());

    expect(handled).toBe(true);
    expect(mocked.sessionMessagesMock).not.toHaveBeenCalled();
    expect(safeBackgroundTaskMock).not.toHaveBeenCalled();
  });

  it("switches to the project of the notification session when another project is selected", async () => {
    mocked.currentProject = { id: "project-b", worktree: "/repo-b" };
    mocked.sessionGetMock.mockResolvedValue({
      data: { ...createSession(0), directory: "/repo-a", projectID: "project-a" },
      error: null,
    });

    const ctx = createCallbackContext("background-session:a:session-1", 456);
    const handled = await handleBackgroundSessionOpen(ctx, createDeps());

    expect(handled).toBe(true);
    expect(mocked.switchToProjectMock).toHaveBeenCalledWith(
      ctx,
      { id: "project-a", worktree: "/repo-a", name: "/repo-a" },
      "background_session_project_switched",
      expect.objectContaining({ ensureEventSubscription: mocked.ensureEventSubscriptionMock }),
    );
    expect(mocked.setCurrentSessionMock).toHaveBeenCalledWith({
      id: "session-1",
      title: "Session 1",
      directory: "/repo-a",
    });
    expect(mocked.attachToSessionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        session: { id: "session-1", title: "Session 1", directory: "/repo-a" },
        ensureEventSubscription: mocked.ensureEventSubscriptionMock,
      }),
    );
  });

  it("selects the linked worktree a notification session lives in, not the repository root", async () => {
    mocked.currentProject = { id: "project-b", worktree: "/repo-b" };
    mocked.sessionGetMock.mockResolvedValue({
      data: { ...createSession(0), directory: "/repo/.worktrees/feature", projectID: "project-a" },
      error: null,
    });

    const handled = await handleBackgroundSessionOpen(
      createCallbackContext("background-session:q:session-1", 456),
      createDeps(),
    );

    expect(handled).toBe(true);
    expect(mocked.switchToProjectMock).toHaveBeenCalledWith(
      expect.any(Object),
      { id: "project-a", worktree: "/repo/.worktrees/feature", name: "/repo/.worktrees/feature" },
      "background_session_project_switched",
      expect.objectContaining({}),
    );
    expect(mocked.attachToSessionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        session: expect.objectContaining({ directory: "/repo/.worktrees/feature" }),
      }),
    );
  });

  it("keeps the project when the notification session belongs to the selected one", async () => {
    mocked.sessionGetMock.mockResolvedValue({ data: createSession(0), error: null });

    const handled = await handleBackgroundSessionOpen(
      createCallbackContext("background-session:a:session-1", 456),
      createDeps(),
    );

    expect(handled).toBe(true);
    expect(mocked.switchToProjectMock).not.toHaveBeenCalled();
    expect(mocked.setCurrentSessionMock).toHaveBeenCalledWith({
      id: "session-1",
      title: "Session 1",
      directory: "/repo",
    });
  });

  it("leaves the project and the session alone when the notification session cannot be read", async () => {
    mocked.currentProject = { id: "project-b", worktree: "/repo-b" };
    mocked.currentSession = { id: "session-b", title: "Session B", directory: "/repo-b" };
    mocked.sessionGetMock.mockResolvedValue({ data: null, error: new Error("not found") });

    const ctx = createCallbackContext("background-session:a:session-1", 456);
    const handled = await handleBackgroundSessionOpen(ctx, createDeps());

    expect(handled).toBe(true);
    expect(mocked.switchToProjectMock).not.toHaveBeenCalled();
    expect(mocked.setCurrentSessionMock).not.toHaveBeenCalled();
    expect(ctx.editMessageReplyMarkup).not.toHaveBeenCalled();
    expect(ctx.answerCallbackQuery).toHaveBeenCalledWith({
      text: t("sessions.select_error"),
      show_alert: true,
    });
  });

  it("restores the previous project, session and settings when the open fails after switching", async () => {
    mocked.currentProject = { id: "project-b", worktree: "/repo-b" };
    mocked.currentSession = { id: "session-b", title: "Session B", directory: "/repo-b" };
    mocked.sessionGetMock.mockResolvedValue({
      data: { ...createSession(0), directory: "/repo-a", projectID: "project-a" },
      error: null,
    });
    mocked.attachToSessionMock.mockRejectedValueOnce(new Error("follow failed"));

    const ctx = createCallbackContext("background-session:a:session-1", 456);
    const handled = await handleBackgroundSessionOpen(ctx, createDeps());

    expect(handled).toBe(true);
    expect(mocked.switchToProjectMock.mock.calls[1]?.[1]).toEqual({
      id: "project-b",
      worktree: "/repo-b",
    });
    expect(mocked.selectAgentMock).toHaveBeenCalledWith("build");
    expect(mocked.selectModelMock).toHaveBeenCalledWith({
      providerID: "opencode-go",
      modelID: "deepseek-v4-flash",
      variant: "default",
    });
    expect(mocked.setCurrentSessionMock).toHaveBeenLastCalledWith({
      id: "session-b",
      title: "Session B",
      directory: "/repo-b",
    });
    expect(mocked.attachToSessionMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        session: { id: "session-b", title: "Session B", directory: "/repo-b" },
      }),
    );
    expect(ctx.editMessageReplyMarkup).not.toHaveBeenCalled();
    expect(ctx.answerCallbackQuery).toHaveBeenCalledWith({
      text: t("sessions.select_error"),
      show_alert: true,
    });
  });

  it("opens an old notification in the source worktree when no project is selected", async () => {
    mocked.currentProject = null;
    mocked.sessionGetMock.mockResolvedValue({
      data: { ...createSession(0), directory: "/trees/feature", projectID: "project-a" },
    });

    const ctx = createCallbackContext("background-session:session-1", 456);
    const handled = await handleBackgroundSessionOpen(ctx, createDeps());

    expect(handled).toBe(true);
    expect(mocked.sessionGetMock).toHaveBeenNthCalledWith(1, { sessionID: "session-1" });
    expect(mocked.currentProject).toEqual({
      id: "project-a",
      name: "/trees/feature",
      worktree: "/trees/feature",
    });
    expect(mocked.setCurrentSessionMock).toHaveBeenCalledWith({
      id: "session-1", title: "Session 1", directory: "/trees/feature",
    });
    expect(ctx.editMessageReplyMarkup).toHaveBeenCalledOnce();
  });

  it.each([null, { id: "project-1", worktree: "/repo", name: "Repo" }])(
    "restores the previous project-only or empty selection on a failed open: %j",
    async (project) => {
      mocked.currentProject = project;
      mocked.currentSession = null;
      mocked.sessionGetMock.mockResolvedValue({ data: { ...createSession(0), projectID: "project-1" } });
      mocked.attachToSessionMock.mockRejectedValueOnce(new Error("follow failed"));
      const ctx = createCallbackContext("background-session:q:session-1", 456);

      await handleBackgroundSessionOpen(ctx, createDeps());

      expect(mocked.currentProject).toEqual(project);
      expect(mocked.switchToProjectMock).toHaveBeenLastCalledWith(
        ctx, project ?? undefined, "background_session_open_rollback", expect.any(Object),
      );
      expect(mocked.keyboardUpdateAgentMock).toHaveBeenLastCalledWith("build");
      expect(ctx.editMessageReplyMarkup).not.toHaveBeenCalled();
    },
  );

  it("keeps background session button usable when another inline menu is active", async () => {
    mocked.sessionGetMock.mockResolvedValue({
      data: createSession(0),
      error: null,
    });
    startInteractionForTest(container.interactionManager, {
      kind: "inline",
      expectedInput: "callback",
      metadata: {
        menuKind: "model",
        messageId: 999,
      },
    });

    const ctx = createCallbackContext("background-session:session-1", 456);
    const handled = await handleBackgroundSessionOpen(ctx, createDeps());

    expect(handled).toBe(true);
    expect(mocked.sessionGetMock).toHaveBeenCalledExactlyOnceWith({ sessionID: "session-1" });
    expect(mocked.setCurrentSessionMock).toHaveBeenCalledWith({
      id: "session-1",
      title: "Session 1",
      directory: "/repo",
    });
    expect(ctx.editMessageReplyMarkup).toHaveBeenCalledOnce();
  });

  it.each(["busy", "interaction"] as const)(
    "keeps the current selection if a %s guard becomes active during the notice lookup",
    async (guard) => {
      const deps = createDeps();
      mocked.sessionGetMock.mockImplementationOnce(async () => {
        if (guard === "busy") {
          deps.foregroundSessionState.markBusy("previous-session", "/repo");
        } else {
          startInteractionForTest(deps.interactionManager, {
            kind: "rename", expectedInput: "text", metadata: {},
          });
        }
        return { data: { ...createSession(0), directory: "/other", projectID: "project-b" } };
      });
      const ctx = createCallbackContext("background-session:q:session-1", 456);

      await handleBackgroundSessionOpen(ctx, deps);

      expect(mocked.switchToProjectMock).not.toHaveBeenCalled();
      expect(mocked.setCurrentSessionMock).not.toHaveBeenCalled();
      expect(ctx.editMessageReplyMarkup).not.toHaveBeenCalled();
      expect(ctx.answerCallbackQuery).toHaveBeenCalledWith({
        text: t(guard === "busy" ? "bot.session_busy" : "interaction.blocked.finish_current"),
      });
    },
  );

  it("keeps successful background selection when removing the button fails", async () => {
    mocked.sessionGetMock.mockResolvedValue({
      data: createSession(0),
      error: null,
    });

    const ctx = createCallbackContext("background-session:session-1", 456);
    (ctx.editMessageReplyMarkup as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error("edit failed"),
    );
    const handled = await handleBackgroundSessionOpen(ctx, createDeps());

    expect(handled).toBe(true);
    expect(mocked.setCurrentSessionMock).toHaveBeenCalledWith({
      id: "session-1",
      title: "Session 1",
      directory: "/repo",
    });
    expect(mocked.attachToSessionMock).toHaveBeenCalledOnce();
    expect(ctx.editMessageReplyMarkup).toHaveBeenCalledOnce();
    expect(ctx.answerCallbackQuery).toHaveBeenCalledWith();
  });

  it("blocks background session open while foreground session is busy", async () => {
    container.foregroundSessionState.markBusy("session-1", "D:\\Projects\\Repo");

    const ctx = createCallbackContext("background-session:session-2", 456);
    const handled = await handleBackgroundSessionOpen(ctx, createDeps());

    expect(handled).toBe(true);
    expect(mocked.sessionGetMock).not.toHaveBeenCalled();
    expect(mocked.setCurrentSessionMock).not.toHaveBeenCalled();
    expect(ctx.editMessageReplyMarkup).not.toHaveBeenCalled();
    expect(ctx.answerCallbackQuery).toHaveBeenCalledWith({
      text: t("bot.session_busy"),
    });
  });

  it("blocks background session open during non-inline interactions", async () => {
    startInteractionForTest(container.interactionManager, {
      kind: "question",
      expectedInput: "callback",
    });

    const ctx = createCallbackContext("background-session:session-1", 456);
    const handled = await handleBackgroundSessionOpen(ctx, createDeps());

    expect(handled).toBe(true);
    expect(mocked.sessionGetMock).not.toHaveBeenCalled();
    expect(mocked.setCurrentSessionMock).not.toHaveBeenCalled();
    expect(ctx.editMessageReplyMarkup).not.toHaveBeenCalled();
    expect(ctx.answerCallbackQuery).toHaveBeenCalledWith({
      text: t("interaction.blocked.finish_current"),
    });
  });

  it("ignores unrelated callbacks in background session handler", async () => {
    const ctx = createCallbackContext("model:openai/gpt", 456);
    const handled = await handleBackgroundSessionOpen(ctx, createDeps());

    expect(handled).toBe(false);
    expect(mocked.sessionGetMock).not.toHaveBeenCalled();
    expect(ctx.answerCallbackQuery).not.toHaveBeenCalled();
  });
});
