import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot, Context } from "grammy";
import {
  attachToSession,
  configureAttachPresentation,
  detachAttachedSession,
  restoreAttachedCurrentSession,
  restorePendingInteractionsAfterReconnect,
} from "../../../src/app/services/attach-service.js";
import { createAttachPresentation } from "../../../src/bot/services/attach-presentation.js";
import type { AppContainer } from "../../../src/app/bootstrap/app-container.js";
import { createTestAppContainer } from "../../helpers/app-container.js";
import { defined } from "../../helpers/defined.js";
import { deferred } from "../../helpers/deferred.js";

const mocked = vi.hoisted(() => ({
  currentProject: {
    id: "project-1",
    worktree: "D:\\Projects\\Repo",
  } as { id: string; worktree: string } | null,
  currentSession: {
    id: "session-1",
    title: "Session One",
    directory: "D:\\Projects\\Repo",
  } as { id: string; title: string; directory: string } | null,
  healthMock: vi.fn(),
  sessionStatusMock: vi.fn(),
  sessionGetMock: vi.fn(),
  questionListMock: vi.fn(),
  permissionListMock: vi.fn(),
  setSessionSummaryMock: vi.fn(),
  setBotAndChatIdMock: vi.fn(),
  registerRestoredPermissionChildMock: vi.fn(),
  prepareMetricsMock: vi.fn(),
  getContextInfoMock: vi.fn(),
  updateTitleMock: vi.fn(),
  clearSessionMock: vi.fn(),
  keyboardInitializeMock: vi.fn(),
  keyboardUpdateContextMock: vi.fn(),
  sendRestoredSelectionUpdateMock: vi.fn(),
  showCurrentQuestionMock: vi.fn(),
  showPermissionRequestMock: vi.fn(),
  closeQuestionSettledOutsideMock: vi.fn(),
  closeQuestionNotAnsweredMock: vi.fn(),
  getTurnEndMarkMock: vi.fn(() => 7),
  startMissedLiveTurnMock: vi.fn(),
  applyPermissionPromptChangesMock: vi.fn(),
  ensureEventSubscriptionMock: vi.fn(),
  stopEventListeningMock: vi.fn(),
}));

vi.mock("../../../src/app/stores/settings-store.js", () => ({
  getCurrentProject: vi.fn(() => mocked.currentProject),
  getCurrentSession: vi.fn(() => mocked.currentSession),
}));

vi.mock("../../../src/app/services/session-service.js", () => ({
  getCurrentSession: vi.fn(() => mocked.currentSession),
  clearSession: mocked.clearSessionMock,
  updateSelectedSessionTitle: mocked.updateTitleMock,
}));

vi.mock("../../../src/opencode/client.js", () => ({
  opencodeClient: {
    global: {
      health: mocked.healthMock,
    },
    session: {
      status: mocked.sessionStatusMock,
      get: mocked.sessionGetMock,
    },
    question: {
      list: mocked.questionListMock,
    },
    permission: {
      list: mocked.permissionListMock,
    },
  },
}));

vi.mock("../../../src/opencode/events.js", () => ({
  stopEventListening: mocked.stopEventListeningMock,
}));

vi.mock("../../../src/bot/menus/question-menu.js", () => ({
  showCurrentQuestion: mocked.showCurrentQuestionMock,
  closeQuestionSettledOutside: mocked.closeQuestionSettledOutsideMock,
  closeQuestionNotAnswered: mocked.closeQuestionNotAnsweredMock,
}));

vi.mock("../../../src/bot/menus/permission-menu.js", () => ({
  showPermissionRequest: mocked.showPermissionRequestMock,
  applyPermissionPromptChanges: mocked.applyPermissionPromptChangesMock,
}));

function createDeps(): AppContainer {
  return {
    ...container,
    summaryAggregator: {
      setSession: mocked.setSessionSummaryMock,
      setBotAndChatId: mocked.setBotAndChatIdMock,
      registerRestoredPermissionChild: mocked.registerRestoredPermissionChildMock,
      getTurnEndMark: mocked.getTurnEndMarkMock,
      startMissedLiveTurn: mocked.startMissedLiveTurnMock,
      clear: vi.fn(),
    } as unknown as AppContainer["summaryAggregator"],
    sessionMetricsManager: {
      prepare: mocked.prepareMetricsMock,
      getContextInfo: mocked.getContextInfoMock,
    } as unknown as AppContainer["sessionMetricsManager"],
    keyboardManager: {
      initialize: mocked.keyboardInitializeMock,
      updateContext: mocked.keyboardUpdateContextMock,
      sendRestoredSelectionUpdate: mocked.sendRestoredSelectionUpdateMock,
    } as unknown as AppContainer["keyboardManager"],
  };
}

function createBot(): Bot<Context> {
  return {
    api: {
      sendMessage: vi.fn().mockResolvedValue({ message_id: 1001 }),
    },
  } as unknown as Bot<Context>;
}

let container: AppContainer;

beforeEach(() => {
  container = createTestAppContainer();
});

describe("attach/service", () => {
  let deps: AppContainer;

  beforeEach(async () => {
    const { __resetStreamThrottleForTests } = await import(
      "../../../src/bot/streaming/stream-throttle.js"
    );
    __resetStreamThrottleForTests();
    deps = createDeps();
    configureAttachPresentation(createAttachPresentation(deps));
    container.questionManager.clear();
    container.permissionManager.clear();

    mocked.currentProject = {
      id: "project-1",
      worktree: "D:\\Projects\\Repo",
    };
    mocked.currentSession = {
      id: "session-1",
      title: "Session One",
      directory: "D:\\Projects\\Repo",
    };

    mocked.sessionStatusMock.mockReset();
    mocked.healthMock.mockReset();
    mocked.healthMock.mockResolvedValue({ data: { healthy: true }, error: null });
    mocked.sessionStatusMock.mockReset();
    mocked.sessionStatusMock.mockResolvedValue({
      data: {
        "session-1": { type: "idle" },
      },
      error: null,
    });
    mocked.sessionGetMock.mockReset();
    mocked.sessionGetMock.mockResolvedValue({ data: { id: "session-1" }, error: undefined });
    mocked.clearSessionMock.mockReset();
    mocked.sendRestoredSelectionUpdateMock.mockReset();
    mocked.updateTitleMock.mockReset();
    mocked.registerRestoredPermissionChildMock.mockReset();
    mocked.questionListMock.mockReset();
    mocked.questionListMock.mockResolvedValue({ data: [], error: null });
    mocked.permissionListMock.mockReset();
    mocked.permissionListMock.mockResolvedValue({ data: [], error: null });
    mocked.setSessionSummaryMock.mockReset();
    mocked.setBotAndChatIdMock.mockReset();
    mocked.prepareMetricsMock.mockReset().mockResolvedValue(undefined);
    mocked.getContextInfoMock.mockReset().mockReturnValue(null);
    mocked.keyboardInitializeMock.mockReset();
    mocked.keyboardUpdateContextMock.mockReset();
    mocked.showCurrentQuestionMock.mockReset();
    mocked.showCurrentQuestionMock.mockResolvedValue(undefined);
    mocked.showPermissionRequestMock.mockReset();
    mocked.showPermissionRequestMock.mockResolvedValue(undefined);
    mocked.closeQuestionSettledOutsideMock.mockReset();
    mocked.closeQuestionSettledOutsideMock.mockResolvedValue(undefined);
    mocked.closeQuestionNotAnsweredMock.mockReset();
    mocked.closeQuestionNotAnsweredMock.mockResolvedValue(undefined);
    mocked.startMissedLiveTurnMock.mockReset();
    mocked.applyPermissionPromptChangesMock.mockReset();
    mocked.applyPermissionPromptChangesMock.mockResolvedValue(undefined);
    mocked.ensureEventSubscriptionMock.mockReset();
    mocked.ensureEventSubscriptionMock.mockResolvedValue(undefined);
    mocked.stopEventListeningMock.mockReset();
  });

  it("loads keyboard context before following updates without sending a dashboard", async () => {
    mocked.getContextInfoMock.mockReturnValue({ tokensUsed: 20, tokensLimit: 100 });
    const bot = createBot();

    await attachToSession({
      ...deps,
      bot,
      chatId: 777,
      session: mocked.currentSession!,
      ensureEventSubscription: mocked.ensureEventSubscriptionMock,
    });

    const prepared = defined(mocked.prepareMetricsMock.mock.invocationCallOrder[0]);
    const followed = defined(mocked.setSessionSummaryMock.mock.invocationCallOrder[0]);
    expect(prepared).toBeLessThan(followed);
    expect(mocked.keyboardUpdateContextMock).toHaveBeenCalledWith(20, 100);
    expect(bot.api.sendMessage).not.toHaveBeenCalled();
  });

  it("keeps the new keyboard context when following the session fails", async () => {
    mocked.ensureEventSubscriptionMock.mockRejectedValueOnce(new Error("subscribe failed"));
    mocked.getContextInfoMock.mockReturnValue({ tokensUsed: 20, tokensLimit: 100 });

    await expect(
      attachToSession({
        ...deps,
        bot: createBot(),
        chatId: 777,
        session: mocked.currentSession!,
        ensureEventSubscription: mocked.ensureEventSubscriptionMock,
      }),
    ).rejects.toThrow("subscribe failed");

    expect(mocked.keyboardUpdateContextMock).toHaveBeenCalledWith(20, 100);
  });

  it("follows an idle session and updates attach state", async () => {
    const result = await attachToSession({
      ...deps,
      bot: createBot(),
      chatId: 777,
      session: mocked.currentSession!,
      ensureEventSubscription: mocked.ensureEventSubscriptionMock,
    });

    expect(result).toEqual({
      busy: false,
      alreadyAttached: false,
      restoredQuestion: false,
      restoredPermissions: 0,
    });
    expect(mocked.ensureEventSubscriptionMock).toHaveBeenCalledWith("D:\\Projects\\Repo");
    expect(mocked.setSessionSummaryMock).toHaveBeenCalledWith("session-1");
    expect(mocked.setBotAndChatIdMock).toHaveBeenCalled();
    expect(container.attachManager.getSnapshot()).toMatchObject({
      sessionId: "session-1",
      directory: "D:\\Projects\\Repo",
      busy: false,
    });
  });

  it("does not resubscribe when already following the same session", async () => {
    const bot = createBot();

    await attachToSession({
      ...deps,
      bot,
      chatId: 777,
      session: mocked.currentSession!,
      ensureEventSubscription: mocked.ensureEventSubscriptionMock,
    });

    const result = await attachToSession({
      ...deps,
      bot,
      chatId: 777,
      session: mocked.currentSession!,
      ensureEventSubscription: mocked.ensureEventSubscriptionMock,
    });

    expect(result.alreadyAttached).toBe(true);
    expect(mocked.ensureEventSubscriptionMock).toHaveBeenCalledTimes(1);
  });

  it("restores a pending question when first following a session", async () => {
    mocked.questionListMock.mockResolvedValueOnce({
      data: [
        {
          id: "question-1",
          sessionID: "session-1",
          questions: [
            {
              header: "Q1",
              question: "Continue?",
              options: [{ label: "Yes", description: "continue" }],
            },
          ],
        },
      ],
      error: null,
    });

    const result = await attachToSession({
      ...deps,
      bot: createBot(),
      chatId: 777,
      session: mocked.currentSession!,
      ensureEventSubscription: mocked.ensureEventSubscriptionMock,
    });

    expect(result.restoredQuestion).toBe(true);
    expect(mocked.showCurrentQuestionMock).toHaveBeenCalledOnce();
  });

  it("restores a detached child permission and attributes it to the followed root", async () => {
    const request = { id: "permission-child", sessionID: "child", permission: "edit", patterns: ["*"], metadata: {}, always: [] };
    mocked.permissionListMock.mockResolvedValue({ data: [request], error: null });
    mocked.sessionGetMock.mockResolvedValue({ data: { parentID: "session-1" }, error: null });

    const result = await attachToSession({
      ...deps, bot: createBot(), chatId: 777, session: mocked.currentSession!,
      ensureEventSubscription: mocked.ensureEventSubscriptionMock,
    });

    expect(result.restoredPermissions).toBe(1);
    expect(mocked.registerRestoredPermissionChildMock).toHaveBeenCalledWith("child", "session-1");
    expect(mocked.showPermissionRequestMock).toHaveBeenCalledWith(expect.anything(), 777, request, expect.anything());
  });

  it("queues a child permission behind a restored question", async () => {
    mocked.questionListMock.mockResolvedValue({ data: [{ id: "question-1", sessionID: "session-1", questions: [] }], error: null });
    mocked.permissionListMock.mockResolvedValue({ data: [{ id: "permission-child", sessionID: "child", permission: "edit", patterns: ["*"], metadata: {}, always: [] }], error: null });
    mocked.sessionGetMock.mockResolvedValue({ data: { parentID: "session-1" }, error: null });

    await attachToSession({
      ...deps, bot: createBot(), chatId: 777, session: mocked.currentSession!,
      ensureEventSubscription: mocked.ensureEventSubscriptionMock,
    });

    expect(mocked.showCurrentQuestionMock).toHaveBeenCalledOnce();
    expect(deps.interactionManager.getWaitingKind()).toBe("permission");
    expect(mocked.showPermissionRequestMock).not.toHaveBeenCalled();
  });

  it("restores a subagent's pending question through its parent chain", async () => {
    mocked.questionListMock.mockResolvedValue({
      data: [{ id: "question-child", sessionID: "child", questions: [] }],
      error: null,
    });
    mocked.sessionGetMock.mockResolvedValue({ data: { parentID: "session-1" }, error: null });

    const result = await attachToSession({
      ...deps, bot: createBot(), chatId: 777, session: mocked.currentSession!,
      ensureEventSubscription: mocked.ensureEventSubscriptionMock,
    });

    expect(result.restoredQuestion).toBe(true);
    expect(mocked.registerRestoredPermissionChildMock).toHaveBeenCalledWith("child", "session-1");
    expect(mocked.showCurrentQuestionMock).toHaveBeenCalledOnce();
    expect(deps.questionManager.getRequestID()).toBe("question-child");
    expect(deps.questionManager.getSessionId()).toBe("child");
  });

  it("queues the pending questions after the first one", async () => {
    mocked.questionListMock.mockResolvedValue({
      data: [
        { id: "question-root", sessionID: "session-1", questions: [] },
        { id: "question-child", sessionID: "child", questions: [] },
      ],
      error: null,
    });
    mocked.sessionGetMock.mockResolvedValue({ data: { parentID: "session-1" }, error: null });

    await attachToSession({
      ...deps, bot: createBot(), chatId: 777, session: mocked.currentSession!,
      ensureEventSubscription: mocked.ensureEventSubscriptionMock,
    });

    expect(mocked.showCurrentQuestionMock).toHaveBeenCalledOnce();
    expect(deps.questionManager.getRequestID()).toBe("question-root");
    expect(deps.interactionManager.getWaitingQuestionRequestIds()).toEqual(["question-child"]);
  });

  it("restores the saved current session on startup", async () => {
    const restored = await restoreAttachedCurrentSession({
      ...deps,
      bot: createBot(),
      chatId: 777,
      ensureEventSubscription: mocked.ensureEventSubscriptionMock,
    });

    expect(restored).toBe(true);
    expect(mocked.ensureEventSubscriptionMock).toHaveBeenCalledWith("D:\\Projects\\Repo");
    expect(container.attachManager.getSnapshot()?.sessionId).toBe("session-1");
  });

  it("joins a restore already in progress instead of restoring the session twice", async () => {
    let releaseSubscription: () => void = () => {};
    mocked.ensureEventSubscriptionMock.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseSubscription = resolve;
        }),
    );

    const restoreDeps = {
      ...deps,
      bot: createBot(),
      chatId: 777,
      ensureEventSubscription: mocked.ensureEventSubscriptionMock,
    };

    const first = restoreAttachedCurrentSession(restoreDeps);
    await vi.waitFor(() => {
      expect(mocked.ensureEventSubscriptionMock).toHaveBeenCalledTimes(1);
    });
    const second = restoreAttachedCurrentSession(restoreDeps);

    releaseSubscription();
    const [firstResult, secondResult] = await Promise.all([first, second]);

    expect(firstResult).toBe(true);
    expect(secondResult).toBe(true);
    expect(mocked.ensureEventSubscriptionMock).toHaveBeenCalledTimes(1);
  });

  it("retries after joining a restore that failed", async () => {
    let releaseHealth: () => void = () => {};
    mocked.healthMock.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          releaseHealth = () => reject(new Error("fetch failed"));
        }),
    );

    const restoreDeps = {
      ...deps,
      bot: createBot(),
      chatId: 777,
      ensureEventSubscription: mocked.ensureEventSubscriptionMock,
    };

    const first = restoreAttachedCurrentSession(restoreDeps);
    await vi.waitFor(() => {
      expect(mocked.healthMock).toHaveBeenCalledTimes(1);
    });
    const second = restoreAttachedCurrentSession(restoreDeps);

    releaseHealth();
    const [firstResult, secondResult] = await Promise.all([first, second]);

    expect(firstResult).toBe(false);
    expect(secondResult).toBe(true);
    expect(mocked.ensureEventSubscriptionMock).toHaveBeenCalledTimes(1);
    expect(mocked.sendRestoredSelectionUpdateMock).toHaveBeenCalledExactlyOnceWith(777, mocked.currentSession);
  });

  it("corrects a restored title and reports the successful attachment", async () => {
    const bot = createBot();
    mocked.sessionGetMock.mockResolvedValue({ data: { id: "session-1", title: "Current title" } });
    mocked.updateTitleMock.mockImplementation(() => {
      const previous = mocked.currentSession!;
      mocked.currentSession = { ...previous, title: "Current title" };
      return previous;
    });

    const restored = await restoreAttachedCurrentSession({
      ...deps,
      bot,
      chatId: 777,
      ensureEventSubscription: mocked.ensureEventSubscriptionMock,
    });

    expect(restored).toBe(true);
    expect(mocked.updateTitleMock).toHaveBeenCalledWith("session-1", "Current title");
    expect(mocked.sendRestoredSelectionUpdateMock).toHaveBeenNthCalledWith(1, 777);
    expect(mocked.sendRestoredSelectionUpdateMock).toHaveBeenNthCalledWith(2, 777, mocked.currentSession);
    expect(mocked.prepareMetricsMock).toHaveBeenCalledWith(mocked.currentSession, { created: false, force: false });
    expect(bot.api.sendMessage).not.toHaveBeenCalled();
  });

  it("drops a saved session the server no longer has instead of following it", async () => {
    mocked.sessionGetMock.mockResolvedValue({
      data: undefined,
      error: { name: "NotFoundError", data: { message: "Session not found: session-1" } },
    });

    const restored = await restoreAttachedCurrentSession({
      ...deps,
      bot: createBot(),
      chatId: 777,
      ensureEventSubscription: mocked.ensureEventSubscriptionMock,
    });

    expect(restored).toBe(false);
    expect(mocked.clearSessionMock).toHaveBeenCalledOnce();
    expect(mocked.sendRestoredSelectionUpdateMock).toHaveBeenCalledExactlyOnceWith(777);
    expect(mocked.ensureEventSubscriptionMock).not.toHaveBeenCalled();
    expect(container.attachManager.getSnapshot()).toBeNull();
  });

  it("does not clear a newer selection when an old startup lookup returns not found", async () => {
    const pending = deferred<{ error: { name: string; data: { message: string } } }>();
    mocked.sessionGetMock.mockReturnValueOnce(pending.promise);
    const restoring = restoreAttachedCurrentSession({
      ...deps, bot: createBot(), chatId: 777, ensureEventSubscription: mocked.ensureEventSubscriptionMock,
    });
    await vi.waitFor(() => expect(mocked.sessionGetMock).toHaveBeenCalledOnce());
    mocked.currentSession = { ...mocked.currentSession!, id: "newer" };
    pending.resolve({ error: { name: "NotFoundError", data: { message: "Session not found" } } });

    expect(await restoring).toBe(false);
    expect(mocked.clearSessionMock).not.toHaveBeenCalled();
    expect(mocked.sendRestoredSelectionUpdateMock).not.toHaveBeenCalled();
  });

  it("still clears a missing saved session if only its title changed during the lookup", async () => {
    const pending = deferred<{ error: { name: string; data: { message: string } } }>();
    mocked.sessionGetMock.mockReturnValueOnce(pending.promise);
    const restoring = restoreAttachedCurrentSession({
      ...deps, bot: createBot(), chatId: 777, ensureEventSubscription: mocked.ensureEventSubscriptionMock,
    });
    await vi.waitFor(() => expect(mocked.sessionGetMock).toHaveBeenCalledOnce());
    mocked.currentSession = { ...mocked.currentSession!, title: "External title" };
    pending.resolve({ error: { name: "NotFoundError", data: { message: "Session not found" } } });

    expect(await restoring).toBe(false);
    expect(mocked.clearSessionMock).toHaveBeenCalledOnce();
    expect(mocked.ensureEventSubscriptionMock).not.toHaveBeenCalled();
  });

  it("keeps the saved session when its lookup fails for another reason", async () => {
    mocked.sessionGetMock.mockResolvedValue({ data: undefined, error: new Error("boom") });

    const restored = await restoreAttachedCurrentSession({
      ...deps,
      bot: createBot(),
      chatId: 777,
      ensureEventSubscription: mocked.ensureEventSubscriptionMock,
    });

    expect(restored).toBe(true);
    expect(mocked.clearSessionMock).not.toHaveBeenCalled();
  });

  it("restores requests that arrived while the event stream was down", async () => {
    container.attachManager.attach("session-1", "D:\Projects\Repo");
    mocked.questionListMock.mockResolvedValue({
      data: [{ id: "question-1", sessionID: "session-1", questions: [] }],
      error: null,
    });

    await restorePendingInteractionsAfterReconnect({ ...deps, bot: createBot(), chatId: 777 });

    expect(mocked.questionListMock).toHaveBeenCalledWith({ directory: "D:\Projects\Repo" });
    expect(mocked.showCurrentQuestionMock).toHaveBeenCalledOnce();
  });

  it("does not show again a request that is already on screen after a reconnect", async () => {
    container.attachManager.attach("session-1", "D:\Projects\Repo");
    const request = {
      id: "permission-1",
      sessionID: "session-1",
      permission: "edit",
      patterns: ["*"],
      metadata: {},
      always: [],
    };
    container.permissionManager.startPermission(request, 501);
    mocked.permissionListMock.mockResolvedValue({ data: [request], error: null });

    await restorePendingInteractionsAfterReconnect({ ...deps, bot: createBot(), chatId: 777 });

    expect(mocked.showPermissionRequestMock).not.toHaveBeenCalled();
  });

  describe("prompts settled while the event stream was down", () => {
    const permission = {
      id: "permission-1",
      sessionID: "session-1",
      permission: "edit",
      patterns: ["*"],
      metadata: {},
      always: [],
    };

    beforeEach(() => {
      container.attachManager.attach("session-1", "D:\\Projects\\Repo");
    });

    it("ends a permission prompt OpenCode no longer lists as answered outside Telegram", async () => {
      container.permissionManager.startPermission(permission, 501);

      await restorePendingInteractionsAfterReconnect({ ...deps, bot: createBot(), chatId: 777 });

      expect(mocked.applyPermissionPromptChangesMock).toHaveBeenCalledWith(
        expect.anything(),
        777,
        [expect.objectContaining({ messageId: 501, outcome: { kind: "settled_outside" } })],
        expect.anything(),
      );
      expect(container.permissionManager.isActive()).toBe(false);
    });

    it("closes a poll OpenCode no longer lists", async () => {
      container.questionManager.startQuestions([], "question-1", "session-1");

      await restorePendingInteractionsAfterReconnect({ ...deps, bot: createBot(), chatId: 777 });

      expect(mocked.closeQuestionSettledOutsideMock).toHaveBeenCalledWith(
        expect.anything(),
        777,
        "answered",
        expect.anything(),
      );
    });

    it("leaves answers being sent from Telegram to that send", async () => {
      container.permissionManager.startPermission(permission, 501);
      container.permissionManager.markSending(501, "once", false);

      await restorePendingInteractionsAfterReconnect({ ...deps, bot: createBot(), chatId: 777 });

      expect(mocked.applyPermissionPromptChangesMock).not.toHaveBeenCalled();
      expect(container.permissionManager.isActiveMessage(501)).toBe(true);

      container.permissionManager.clear();
      container.questionManager.startQuestions([], "question-1", "session-1");
      container.questionManager.startAnswer();

      await restorePendingInteractionsAfterReconnect({ ...deps, bot: createBot(), chatId: 777 });

      expect(mocked.closeQuestionSettledOutsideMock).not.toHaveBeenCalled();

      container.questionManager.startQuestions([], "question-2", "session-1");
      container.questionManager.startDismissal();

      await restorePendingInteractionsAfterReconnect({ ...deps, bot: createBot(), chatId: 777 });

      expect(mocked.closeQuestionSettledOutsideMock).not.toHaveBeenCalled();
    });

    it("drops waiting requests OpenCode no longer lists", async () => {
      container.questionManager.startQuestions([], "question-1", "session-1");
      container.interactionManager.waitPermission(permission);
      container.interactionManager.waitQuestion([], "question-2", "child");
      mocked.questionListMock.mockResolvedValue({
        data: [{ id: "question-1", sessionID: "session-1", questions: [] }],
        error: null,
      });

      await restorePendingInteractionsAfterReconnect({ ...deps, bot: createBot(), chatId: 777 });

      expect(container.interactionManager.getWaitingKind()).toBeNull();
      expect(mocked.closeQuestionSettledOutsideMock).not.toHaveBeenCalled();
    });

    it("leaves a prompt that arrived while the lists were loading", async () => {
      mocked.permissionListMock.mockImplementation(async () => {
        container.permissionManager.startPermission(permission, 502);
        return { data: [], error: null };
      });

      await restorePendingInteractionsAfterReconnect({ ...deps, bot: createBot(), chatId: 777 });

      expect(mocked.applyPermissionPromptChangesMock).not.toHaveBeenCalled();
      expect(container.permissionManager.isActiveMessage(502)).toBe(true);
      expect(container.permissionManager.isResolved("permission-1")).toBe(false);
    });

    it("does not restore a question released from the queue that is still being shown", async () => {
      container.interactionManager.setOnWaitingRequestReady(() => new Promise<void>(() => {}));
      container.permissionManager.startPermission({ ...permission, id: "permission-2" }, 503);
      container.interactionManager.waitQuestion([], "question-2", "session-1");
      container.permissionManager.endPrompt(503, { kind: "replied", reply: "once", outside: false });
      container.interactionManager.clearKind("permission", "permission_replied");
      mocked.questionListMock.mockResolvedValue({
        data: [{ id: "question-2", sessionID: "session-1", questions: [] }],
        error: null,
      });

      await restorePendingInteractionsAfterReconnect({ ...deps, bot: createBot(), chatId: 777 });

      expect(mocked.showCurrentQuestionMock).not.toHaveBeenCalled();
      expect(container.questionManager.isActive()).toBe(false);
    });

    it("checks nothing against a list that failed to load", async () => {
      container.permissionManager.startPermission(permission, 501);
      mocked.permissionListMock.mockResolvedValue({ data: undefined, error: new Error("boom") });

      await restorePendingInteractionsAfterReconnect({ ...deps, bot: createBot(), chatId: 777 });

      expect(mocked.applyPermissionPromptChangesMock).not.toHaveBeenCalled();
      expect(container.permissionManager.isActiveMessage(501)).toBe(true);
    });

    describe("after the server restarted", () => {
      it("ends a permission prompt OpenCode no longer lists as not answered", async () => {
        container.permissionManager.startPermission(permission, 501);

        await restorePendingInteractionsAfterReconnect(
          { ...deps, bot: createBot(), chatId: 777 },
          true,
        );

        expect(mocked.applyPermissionPromptChangesMock).toHaveBeenCalledWith(
          expect.anything(),
          777,
          [expect.objectContaining({ messageId: 501, outcome: { kind: "not_answered" } })],
          expect.anything(),
        );
      });

      it("closes a poll OpenCode no longer lists as not answered", async () => {
        container.questionManager.startQuestions([], "question-1", "session-1");

        await restorePendingInteractionsAfterReconnect(
          { ...deps, bot: createBot(), chatId: 777 },
          true,
        );

        expect(mocked.closeQuestionNotAnsweredMock).toHaveBeenCalledWith(
          expect.anything(),
          777,
          expect.anything(),
        );
        expect(mocked.closeQuestionSettledOutsideMock).not.toHaveBeenCalled();
      });

      it("starts the resumed turn the stream missed when the session is busy", async () => {
        mocked.sessionStatusMock.mockResolvedValue({
          data: { "session-1": { type: "busy" } },
          error: null,
        });

        await restorePendingInteractionsAfterReconnect(
          { ...deps, bot: createBot(), chatId: 777 },
          true,
        );

        expect(mocked.startMissedLiveTurnMock).toHaveBeenCalledWith("session-1", 7);
      });

      it("starts no turn for an idle session", async () => {
        mocked.sessionStatusMock.mockResolvedValue({ data: {}, error: null });

        await restorePendingInteractionsAfterReconnect(
          { ...deps, bot: createBot(), chatId: 777 },
          true,
        );

        expect(mocked.startMissedLiveTurnMock).not.toHaveBeenCalled();
      });
    });

    it("reads no session status after a reconnect to the same server", async () => {
      mocked.sessionStatusMock.mockClear();

      await restorePendingInteractionsAfterReconnect({ ...deps, bot: createBot(), chatId: 777 });

      expect(mocked.sessionStatusMock).not.toHaveBeenCalled();
      expect(mocked.startMissedLiveTurnMock).not.toHaveBeenCalled();
    });
  });

  it("does not show again on attach a permission already settled", async () => {
    const request = {
      id: "permission-1",
      sessionID: "session-1",
      permission: "edit",
      patterns: ["*"],
      metadata: {},
      always: [],
    };
    container.permissionManager.settleRequest("permission-1", "once");
    mocked.permissionListMock.mockResolvedValue({ data: [request], error: null });

    await attachToSession({
      ...deps,
      bot: createBot(),
      chatId: 777,
      session: { id: "session-1", title: "Session One", directory: "D:\\Projects\\Repo" },
      ensureEventSubscription: mocked.ensureEventSubscriptionMock,
    });

    expect(mocked.showPermissionRequestMock).not.toHaveBeenCalled();
  });

  it("skips the reconnect restore when no session is followed", async () => {
    await restorePendingInteractionsAfterReconnect({ ...deps, bot: createBot(), chatId: 777 });

    expect(mocked.questionListMock).not.toHaveBeenCalled();
    expect(mocked.permissionListMock).not.toHaveBeenCalled();
  });

  it("skips startup restore when stored project and session do not match", async () => {
    mocked.currentProject = {
      id: "project-1",
      worktree: "D:\\Projects\\Other",
    };

    const restored = await restoreAttachedCurrentSession({
      ...deps,
      bot: createBot(),
      chatId: 777,
      ensureEventSubscription: mocked.ensureEventSubscriptionMock,
    });

    expect(restored).toBe(false);
    expect(mocked.ensureEventSubscriptionMock).not.toHaveBeenCalled();
    expect(container.attachManager.getSnapshot()).toBeNull();
  });

  it("skips guarded startup restore when OpenCode server is unavailable", async () => {
    mocked.healthMock.mockRejectedValueOnce(new Error("fetch failed"));

    const restored = await restoreAttachedCurrentSession({
      ...deps,
      bot: createBot(),
      chatId: 777,
      ensureEventSubscription: mocked.ensureEventSubscriptionMock,
    });

    expect(restored).toBe(false);
    expect(mocked.prepareMetricsMock).not.toHaveBeenCalled();
    expect(mocked.sessionStatusMock).not.toHaveBeenCalled();
    expect(mocked.questionListMock).not.toHaveBeenCalled();
    expect(mocked.permissionListMock).not.toHaveBeenCalled();
    expect(mocked.ensureEventSubscriptionMock).not.toHaveBeenCalled();
  });

  it("full restore repeats API-backed state without duplicating event subscription", async () => {
    const bot = createBot();

    await attachToSession({
      ...deps,
      bot,
      chatId: 777,
      session: mocked.currentSession!,
      ensureEventSubscription: mocked.ensureEventSubscriptionMock,
    });

    const result = await attachToSession({
      ...deps,
      bot,
      chatId: 777,
      session: mocked.currentSession!,
      ensureEventSubscription: mocked.ensureEventSubscriptionMock,
      forceFullRestore: true,
    });

    expect(result.alreadyAttached).toBe(true);
    expect(mocked.ensureEventSubscriptionMock).toHaveBeenCalledTimes(1);
    expect(mocked.prepareMetricsMock).toHaveBeenLastCalledWith(
      mocked.currentSession, { force: true, created: false },
    );
    expect(mocked.sessionStatusMock).toHaveBeenCalledTimes(2);
    expect(mocked.questionListMock).toHaveBeenCalledTimes(2);
  });

  it("drops the local goal even when already detached and rejects late results", () => {
    const goal = { id: "goal-1", objective: "Fix tests", status: "active" as const, rounds: 0, maxRounds: 50, updatedAt: 1 };
    container.goalManager.follow("session-1");
    container.goalManager.apply("session-1", goal, false);
    detachAttachedSession("already_detached", deps);
    container.goalManager.apply("session-1", goal, false);
    expect(container.goalManager.snapshot()).toEqual({ sessionId: null, goal: null });
  });

  it("detaches locally without stopping the directory event listener", async () => {
    const { noteStreamActivity, getStreamThrottleMs } = await import(
      "../../../src/bot/streaming/stream-throttle.js"
    );
    container.attachManager.attach("session-1", "D:\\Projects\\Repo");
    noteStreamActivity("session-1", Date.now() - 10 * 60_000);
    expect(getStreamThrottleMs("session-1")).toBe(5_000);

    detachAttachedSession("detach_command", deps);

    expect(mocked.stopEventListeningMock).not.toHaveBeenCalled();
    expect(container.attachManager.getSnapshot()).toBeNull();
    expect(getStreamThrottleMs("session-1")).toBe(1_000);
  });
});
