import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot, Context } from "grammy";
import {
  handleBackgroundSessionOpen,
  handleSessionSelect,
  __resetArmedSessionDeletesForTests,
} from "../../../src/bot/callbacks/session-callback-handler.js";
import { sessionsCommand } from "../../../src/bot/commands/sessions-command.js";
import { buildBackgroundSessionOpenKeyboard } from "../../../src/bot/menus/session-selection-menu.js";
import { interactionManager } from "../../../src/app/managers/interaction-manager.js";
import { foregroundSessionState } from "../../../src/app/managers/foreground-session-state-manager.js";
import { t } from "../../../src/i18n/index.js";
import { defined } from "../../helpers/defined.js";
import { safeBackgroundTask } from "../../../src/utils/safe-background-task.js";

const mocked = vi.hoisted(() => ({
  currentProject: {
    id: "project-1",
    worktree: "/repo",
  } as { id: string; worktree: string; name?: string } | null,
  sessionListMock: vi.fn(),
  sessionGetMock: vi.fn(),
  sessionMessagesMock: vi.fn(),
  sessionDeleteMock: vi.fn(),
  clearSessionMock: vi.fn(),
  getCurrentSessionMock: vi.fn((): { id: string } | null => null),
  setCurrentSessionMock: vi.fn(),
  clearSummaryMock: vi.fn(),
  clearInteractionMock: vi.fn(),
  keyboardInitializeMock: vi.fn(),
  keyboardGetKeyboardMock: vi.fn(() => ({ inline_keyboard: [] })),
  keyboardUpdateAgentMock: vi.fn(),
  keyboardUpdateModelMock: vi.fn(),
  keyboardUpdateContextMock: vi.fn(),
  applySessionSettingsMock: vi.fn(),
  getStoredModelMock: vi.fn(() => ({
    providerID: "opencode-go",
    modelID: "deepseek-v4-flash",
    variant: "default",
  })),
  keyboardGetContextInfoMock: vi.fn(() => null),
  pinnedIsInitializedMock: vi.fn(() => false),
  pinnedInitializeMock: vi.fn(),
  pinnedOnSessionChangeMock: vi.fn(),
  pinnedLoadContextFromHistoryMock: vi.fn(),
  pinnedGetContextInfoMock: vi.fn(() => null),
  resolveProjectAgentMock: vi.fn(async () => "build"),
  attachToSessionMock: vi.fn(),
  ensureEventSubscriptionMock: vi.fn(),
}));

vi.mock("../../../src/opencode/client.js", () => ({
  opencodeClient: {
    session: {
      list: mocked.sessionListMock,
      get: mocked.sessionGetMock,
      messages: mocked.sessionMessagesMock,
      delete: mocked.sessionDeleteMock,
    },
  },
}));

vi.mock("../../../src/app/stores/settings-store.js", () => ({
  getCurrentProject: vi.fn(() => mocked.currentProject),
  getCurrentSession: mocked.getCurrentSessionMock,
  clearSession: mocked.clearSessionMock,
}));

vi.mock("../../../src/app/services/session-service.js", () => ({
  getCurrentSession: mocked.getCurrentSessionMock,
  setCurrentSession: mocked.setCurrentSessionMock,
}));

vi.mock("../../../src/app/managers/summary-aggregation-manager.js", () => ({
  summaryAggregator: {
    clear: mocked.clearSummaryMock,
  },
}));

vi.mock("../../../src/app/managers/interaction-manager.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../src/app/managers/interaction-manager.js")>();

  return {
    ...actual,
    clearAllInteractionState: mocked.clearInteractionMock,
  };
});

vi.mock("../../../src/bot/keyboards/keyboard-manager.js", () => ({
  keyboardManager: {
    initialize: mocked.keyboardInitializeMock,
    getKeyboard: mocked.keyboardGetKeyboardMock,
    getContextInfo: mocked.keyboardGetContextInfoMock,
    updateAgent: mocked.keyboardUpdateAgentMock,
    updateModel: mocked.keyboardUpdateModelMock,
    updateContext: mocked.keyboardUpdateContextMock,
  },
}));

vi.mock("../../../src/app/services/agent-selection-service.js", () => ({
  resolveProjectAgent: mocked.resolveProjectAgentMock,
}));

vi.mock("../../../src/app/services/model-selection-service.js", () => ({
  getStoredModel: mocked.getStoredModelMock,
}));

vi.mock("../../../src/app/services/session-settings-service.js", () => ({
  applySessionSettings: mocked.applySessionSettingsMock,
}));

vi.mock("../../../src/bot/pinned/pinned-message-manager.js", () => ({
  pinnedMessageManager: {
    isInitialized: mocked.pinnedIsInitializedMock,
    initialize: mocked.pinnedInitializeMock,
    onSessionChange: mocked.pinnedOnSessionChangeMock,
    loadContextFromHistory: mocked.pinnedLoadContextFromHistoryMock,
    getContextInfo: mocked.pinnedGetContextInfoMock,
  },
}));

vi.mock("../../../src/app/services/attach-service.js", () => ({
  attachToSession: mocked.attachToSessionMock,
}));

vi.mock("../../../src/utils/safe-background-task.js", () => ({
  safeBackgroundTask: vi.fn(),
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
    reply: vi.fn().mockResolvedValue({ message_id: 456 }),
    answerCallbackQuery: vi.fn().mockResolvedValue(undefined),
    deleteMessage: vi.fn().mockResolvedValue(undefined),
    api: {
      sendMessage: vi.fn().mockResolvedValue({ message_id: 999 }),
      deleteMessage: vi.fn().mockResolvedValue(true),
      editMessageText: vi.fn().mockResolvedValue(true),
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
      },
    } as Context["callbackQuery"],
    answerCallbackQuery: vi.fn().mockResolvedValue(undefined),
    deleteMessage: vi.fn().mockResolvedValue(undefined),
    editMessageText: vi.fn().mockResolvedValue(undefined),
    editMessageReplyMarkup: vi.fn().mockResolvedValue(undefined),
    reply: vi.fn().mockResolvedValue(undefined),
    api: {
      sendMessage: vi.fn().mockResolvedValue({ message_id: 888 }),
      sendRichMessage: vi
        .fn()
        .mockRejectedValue(Object.assign(new Error("Bad Request: rich message unavailable"), { error_code: 400 })),
      deleteMessage: vi.fn().mockResolvedValue(true),
      editMessageText: vi.fn().mockResolvedValue(true),
    },
  } as unknown as Context;
}

function createDeps() {
  return {
    bot: { api: {} } as Bot<Context>,
    ensureEventSubscription: mocked.ensureEventSubscriptionMock,
  };
}

function getKeyboardButtons(ctx: Context): Array<Array<{ text: string; callback_data?: string }>> {
  const calls = (ctx.reply as ReturnType<typeof vi.fn>).mock.calls;
  const options = calls[0]?.[1] as {
    reply_markup: { inline_keyboard: Array<Array<{ text: string; callback_data?: string }>> };
  };
  return options.reply_markup.inline_keyboard;
}

describe("bot/commands/sessions", () => {
  beforeEach(() => {
    interactionManager.clear("test_setup");
    foregroundSessionState.__resetForTests();
    __resetArmedSessionDeletesForTests();
    mocked.currentProject = {
      id: "project-1",
      worktree: "/repo",
    };

    mocked.sessionListMock.mockReset();
    mocked.sessionGetMock.mockReset();
    mocked.sessionMessagesMock.mockReset();
    mocked.sessionDeleteMock.mockReset();
    mocked.sessionDeleteMock.mockResolvedValue({ data: {}, error: null });
    mocked.clearSessionMock.mockReset();
    mocked.getCurrentSessionMock.mockReset();
    mocked.getCurrentSessionMock.mockReturnValue(null);
    mocked.setCurrentSessionMock.mockReset();
    mocked.clearSummaryMock.mockReset();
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
    mocked.pinnedIsInitializedMock.mockReset();
    mocked.pinnedIsInitializedMock.mockReturnValue(false);
    mocked.pinnedInitializeMock.mockReset();
    mocked.pinnedOnSessionChangeMock.mockReset();
    mocked.pinnedOnSessionChangeMock.mockResolvedValue(undefined);
    mocked.pinnedLoadContextFromHistoryMock.mockReset();
    mocked.pinnedLoadContextFromHistoryMock.mockResolvedValue(undefined);
    mocked.pinnedGetContextInfoMock.mockReset();
    mocked.pinnedGetContextInfoMock.mockReturnValue(null);
    mocked.resolveProjectAgentMock.mockReset();
    mocked.resolveProjectAgentMock.mockResolvedValue("build");
    mocked.attachToSessionMock.mockReset();
    mocked.attachToSessionMock.mockResolvedValue({
      busy: false,
      alreadyAttached: false,
      restoredQuestion: false,
      restoredPermissions: 0,
    });
    mocked.ensureEventSubscriptionMock.mockReset();
    safeBackgroundTaskMock.mockReset();
  });

  it("shows next-page button when sessions exceed page size", async () => {
    const sessions = Array.from({ length: 11 }, (_, index) => createSession(index));
    mocked.sessionListMock.mockResolvedValueOnce({ data: sessions, error: null });

    const ctx = createCommandContext();
    await sessionsCommand(ctx as never);

    expect(mocked.sessionListMock).toHaveBeenCalledWith({
      directory: "/repo",
      limit: 11,
      roots: true,
    });

    const keyboardRows = getKeyboardButtons(ctx);
    expect(keyboardRows[0]?.[0]?.callback_data).toBe("session:session-1");
    expect(keyboardRows[9]?.[0]?.callback_data).toBe("session:session-10");
    expect(keyboardRows[10]?.[0]?.callback_data).toBe("session:page:1");
    expect(keyboardRows[11]?.[0]?.callback_data).toBe("inline:cancel:session");
  });

  it("lists a session OpenCode has not named yet as a new session", async () => {
    mocked.sessionListMock.mockResolvedValueOnce({
      data: [{ ...createSession(0), title: "" }],
      error: null,
    });

    const ctx = createCommandContext();
    await sessionsCommand(ctx as never);

    const label = getKeyboardButtons(ctx)[0]?.[0]?.text;
    expect(label).toMatch(new RegExp(`^1\\. ${t("pinned.default_session_title")} \\(`));
  });

  it("confirms the selection of an unnamed session as a new session and keeps its title empty", async () => {
    mocked.sessionGetMock.mockResolvedValueOnce({
      data: { ...createSession(0), title: "" },
      error: null,
    });

    interactionManager.start({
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
    foregroundSessionState.markBusy("session-1", "D:\\Projects\\Repo");

    const ctx = createCommandContext();
    await sessionsCommand(ctx as never);

    expect(mocked.sessionListMock).not.toHaveBeenCalled();
    expect(ctx.reply).toHaveBeenCalledWith(t("bot.session_busy"));
  });

  it("handles next-page callback and renders second page with prev button", async () => {
    const pageTwoData = Array.from({ length: 12 }, (_, index) => createSession(index));
    mocked.sessionListMock.mockResolvedValueOnce({ data: pageTwoData, error: null });

    interactionManager.start({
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

    const [text, options] = defined((ctx.editMessageText as ReturnType<typeof vi.fn>).mock.calls[0]) as [
      string,
      { reply_markup: { inline_keyboard: Array<Array<{ callback_data?: string }>> } },
    ];

    expect(text).toBe(t("sessions.select_page", { page: 2 }));
    const inlineRows = options.reply_markup.inline_keyboard;
    expect(inlineRows[0]?.[0]?.callback_data).toBe("session:session-11");
    expect(inlineRows[1]?.[0]?.callback_data).toBe("session:session-12");
    expect(inlineRows[2]?.[0]?.callback_data).toBe("session:page:0");
    expect(inlineRows[3]?.[0]?.callback_data).toBe("inline:cancel:session");
  });

  it("returns page-empty callback message when requested page has no sessions", async () => {
    mocked.sessionListMock.mockResolvedValueOnce({ data: [], error: null });

    interactionManager.start({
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

    interactionManager.start({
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

    interactionManager.start({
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

    interactionManager.start({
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
    expect(mocked.attachToSessionMock).toHaveBeenCalledWith({
      bot: expect.any(Object),
      chatId: 111,
      session: {
        id: "session-1",
        title: "Session 1",
        directory: "/repo",
      },
      ensureEventSubscription: mocked.ensureEventSubscriptionMock,
    });
    expect((ctx.api.sendMessage as ReturnType<typeof vi.fn>).mock.calls[1]).toEqual([
      111,
      t("sessions.selected", { title: "Session 1" }),
      expect.objectContaining({
        reply_markup: { inline_keyboard: [] },
      }),
    ]);
    expect(safeBackgroundTaskMock).toHaveBeenCalledWith(
      expect.objectContaining({
        taskName: "sessions.sendPreview",
      }),
    );
  });

  it("pulls the settings of the selected session before attaching to it", async () => {
    const session = createSession(0);
    mocked.sessionGetMock.mockResolvedValueOnce({ data: session, error: null });

    interactionManager.start({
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

    interactionManager.start({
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

  it("pulls the settings when a background session notification is opened", async () => {
    const session = createSession(0);
    mocked.sessionGetMock.mockResolvedValueOnce({ data: session, error: null });

    const handled = await handleBackgroundSessionOpen(
      createCallbackContext("background-session:session-1", 456),
      createDeps(),
    );

    expect(handled).toBe(true);
    expect(mocked.applySessionSettingsMock).toHaveBeenCalledWith(session);
  });

  it("blocks session selection callback while foreground session is busy", async () => {
    foregroundSessionState.markBusy("session-1", "D:\\Projects\\Repo");

    interactionManager.start({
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
    mocked.sessionGetMock.mockResolvedValueOnce({
      data: createSession(0),
      error: null,
    });

    const ctx = createCallbackContext("background-session:session-1", 456);
    const handled = await handleBackgroundSessionOpen(ctx, createDeps());

    expect(handled).toBe(true);
    expect(mocked.sessionGetMock).toHaveBeenCalledWith({
      sessionID: "session-1",
      directory: "/repo",
    });
    expect(mocked.setCurrentSessionMock).toHaveBeenCalledWith({
      id: "session-1",
      title: "Session 1",
      directory: "/repo",
    });
    expect(mocked.attachToSessionMock).toHaveBeenCalledWith({
      bot: expect.any(Object),
      chatId: 111,
      session: {
        id: "session-1",
        title: "Session 1",
        directory: "/repo",
      },
      ensureEventSubscription: mocked.ensureEventSubscriptionMock,
    });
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
    mocked.sessionGetMock.mockResolvedValueOnce({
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
  });

  it("does not send preview or latest assistant response for background question notifications", async () => {
    mocked.sessionGetMock.mockResolvedValueOnce({
      data: createSession(0),
      error: null,
    });

    const ctx = createCallbackContext("background-session:q:session-1", 456);
    const handled = await handleBackgroundSessionOpen(ctx, createDeps());

    expect(handled).toBe(true);
    expect(mocked.sessionMessagesMock).not.toHaveBeenCalled();
    expect(safeBackgroundTaskMock).not.toHaveBeenCalled();
  });

  it("keeps background session button usable when another inline menu is active", async () => {
    mocked.sessionGetMock.mockResolvedValueOnce({
      data: createSession(0),
      error: null,
    });
    interactionManager.start({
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
    expect(mocked.sessionGetMock).toHaveBeenCalledWith({
      sessionID: "session-1",
      directory: "/repo",
    });
    expect(mocked.setCurrentSessionMock).toHaveBeenCalledWith({
      id: "session-1",
      title: "Session 1",
      directory: "/repo",
    });
    expect(ctx.editMessageReplyMarkup).toHaveBeenCalledOnce();
  });

  it("keeps successful background selection when removing the button fails", async () => {
    mocked.sessionGetMock.mockResolvedValueOnce({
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
    foregroundSessionState.markBusy("session-1", "D:\\Projects\\Repo");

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
    interactionManager.start({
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

  it("arms a single session delete on first tap without deleting", async () => {
    interactionManager.start({
      kind: "inline",
      expectedInput: "callback",
      metadata: {
        menuKind: "session",
        messageId: 456,
      },
    });

    const ctx = createCallbackContext("session:delete:session-1", 456);
    const handled = await handleSessionSelect(ctx, createDeps());

    expect(handled).toBe(true);
    expect(mocked.sessionDeleteMock).not.toHaveBeenCalled();
    expect(ctx.answerCallbackQuery).toHaveBeenCalledWith({
      text: t("sessions.delete_confirm"),
      show_alert: true,
    });
  });

  it("deletes the session on second tap and clears it when current", async () => {
    mocked.getCurrentSessionMock.mockReturnValue({ id: "session-1" });
    interactionManager.start({
      kind: "inline",
      expectedInput: "callback",
      metadata: {
        menuKind: "session",
        messageId: 456,
      },
    });

    expect(await handleSessionSelect(createCallbackContext("session:delete:session-1", 456), createDeps())).toBe(true);
    const ctx = createCallbackContext("session:delete:session-1", 456);
    expect(await handleSessionSelect(ctx, createDeps())).toBe(true);

    expect(mocked.sessionDeleteMock).toHaveBeenCalledWith({
      sessionID: "session-1",
      directory: "/repo",
    });
    expect(mocked.clearSessionMock).toHaveBeenCalledTimes(1);
    expect(ctx.answerCallbackQuery).toHaveBeenCalledWith({ text: t("sessions.deleted_callback") });
    expect(ctx.deleteMessage).toHaveBeenCalled();
  });

  it("does not clear other sessions when deleting", async () => {
    mocked.getCurrentSessionMock.mockReturnValue({ id: "session-9" });
    interactionManager.start({
      kind: "inline",
      expectedInput: "callback",
      metadata: {
        menuKind: "session",
        messageId: 456,
      },
    });

    await handleSessionSelect(createCallbackContext("session:delete:session-1", 456), createDeps());
    await handleSessionSelect(createCallbackContext("session:delete:session-1", 456), createDeps());

    expect(mocked.sessionDeleteMock).toHaveBeenCalledTimes(1);
    expect(mocked.clearSessionMock).not.toHaveBeenCalled();
  });

  it("reports delete failures without crashing", async () => {
    mocked.sessionDeleteMock.mockResolvedValueOnce({ data: null, error: new Error("gone") });
    interactionManager.start({
      kind: "inline",
      expectedInput: "callback",
      metadata: {
        menuKind: "session",
        messageId: 456,
      },
    });

    await handleSessionSelect(createCallbackContext("session:delete:session-1", 456), createDeps());
    const ctx = createCallbackContext("session:delete:session-1", 456);
    expect(await handleSessionSelect(ctx, createDeps())).toBe(true);

    expect(ctx.answerCallbackQuery).toHaveBeenCalledWith({ text: t("callback.processing_error") });
    expect(ctx.deleteMessage).not.toHaveBeenCalled();
  });
});
