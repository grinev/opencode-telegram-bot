import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot, Context } from "grammy";
import type { FilePartInput } from "@opencode-ai/sdk/v2";
import {
  admitHandedOverPromptToInbox,
  admitPromptToInbox,
  clearPromptResponseMode,
  getPromptResponseMode,
  processUserPrompt as processIncomingPrompt,
  setPromptResponseMode,
  startInboxPromptRun,
  type ProcessPromptDeps,
} from "../../../src/bot/handlers/prompt.js";
import { promptAttachment } from "../../../src/app/managers/prompt-attachment-manager.js";
import { createIncomingPrompt } from "../../../src/app/types/prompt.js";
import { t } from "../../../src/i18n/index.js";
import { config } from "../../../src/config.js";
import { logger } from "../../../src/utils/logger.js";
import type { AppContainer } from "../../../src/app/bootstrap/app-container.js";
import { createTestAppContainer } from "../../helpers/app-container.js";
import { defined } from "../../helpers/defined.js";
import { deferred } from "../../helpers/deferred.js";

const mocked = vi.hoisted(() => ({
  resolvePendingAttachmentMock: vi.fn(),
  getMissingFolderNoticeMock: vi.fn(),
  interactionClearMock: vi.fn(),
  editMessageReplyMarkupMock: vi.fn(),
  currentProject: { id: "project-1", worktree: "D:\\Projects\\Repo" },
  currentSession: {
    id: "session-1",
    title: "Session",
    directory: "D:\\Projects\\Repo",
  } as { id: string; title: string; directory: string } | null,
  sessionStatusMock: vi.fn(),
  sessionPromptMock: vi.fn(),
  sessionPromptAsyncMock: vi.fn(),
  v2InboxPromptMock: vi.fn(),
  sessionCreateMock: vi.fn(),
  suppressionRegisterMock: vi.fn(),
  suppressionClearTextMock: vi.fn(),
  suppressionRegisterInboxMock: vi.fn(),
  suppressionClearInboxMock: vi.fn(),
  safeBackgroundTaskMock: vi.fn(),
  setSessionSummaryMock: vi.fn(),
  setBotAndChatIdMock: vi.fn(),
  attachToSessionMock: vi.fn(),
  getTtsModeMock: vi.fn(),
}));

vi.mock("../../../src/opencode/client.js", () => ({
  opencodeClient: {
    session: {
      status: mocked.sessionStatusMock,
      prompt: mocked.sessionPromptMock,
      promptAsync: mocked.sessionPromptAsyncMock,
      create: mocked.sessionCreateMock,
    },
  },
  opencodeV2Client: { session: { promptAsync: mocked.v2InboxPromptMock } },
}));

vi.mock("../../../src/app/services/session-service.js", () => ({
  getCurrentSession: vi.fn(() => mocked.currentSession),
  setCurrentSession: vi.fn(),
  clearSession: vi.fn(),
}));

vi.mock("../../../src/app/services/session-cache-service.js", () => ({
  ingestSessionInfoForCache: vi.fn(),
  __resetSessionDirectoryCacheForTests: vi.fn(),
}));

vi.mock("../../../src/app/stores/settings-store.js", () => ({
  getCurrentProject: vi.fn(() => mocked.currentProject),
  getCurrentSession: vi.fn(() => mocked.currentSession),
  getTtsMode: mocked.getTtsModeMock,
}));

vi.mock("../../../src/app/services/agent-selection-service.js", () => ({
  getStoredAgent: vi.fn(() => "build"),
  resolveProjectAgent: vi.fn(async (agentName?: string) => agentName ?? "build"),
}));

vi.mock("../../../src/app/services/model-selection-service.js", () => ({
  getStoredModel: vi.fn(() => ({
    providerID: "openai",
    modelID: "gpt-5",
    variant: "default",
  })),
}));

vi.mock("../../../src/utils/safe-background-task.js", () => ({
  safeBackgroundTask: vi.fn((options) => {
    mocked.safeBackgroundTaskMock(options);
  }),
}));

vi.mock("../../../src/utils/error-format.js", () => ({
  formatErrorDetails: vi.fn(() => "formatted error"),
}));

vi.mock("../../../src/app/services/attach-service.js", () => ({
  attachToSession: mocked.attachToSessionMock,
  detachAttachedSession: vi.fn(),
  markAttachedSessionBusy: vi.fn().mockResolvedValue(undefined),
  markAttachedSessionIdle: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../../../src/app/services/missing-folder-notice-service.js", () => ({
  getMissingFolderNotice: mocked.getMissingFolderNoticeMock,
}));

// The resolver has its own suite; here only the wiring around it is under test.
vi.mock("../../../src/app/services/prompt-attachment-service.js", () => ({
  resolvePendingAttachment: mocked.resolvePendingAttachmentMock,
}));

function createContext(): Context {
  return {
    chat: { id: 777 },
    reply: vi.fn().mockResolvedValue({ message_id: 100 }),
    api: { editMessageReplyMarkup: mocked.editMessageReplyMarkupMock },
  } as unknown as Context;
}

function createDeps(): ProcessPromptDeps {
  return {
    ...container,
    keyboardManager: {
      initialize: vi.fn(),
      clearContext: vi.fn(),
      updateAgent: vi.fn(),
      getKeyboard: vi.fn(),
    } as unknown as AppContainer["keyboardManager"],
    summaryAggregator: {
      setSession: mocked.setSessionSummaryMock,
      setBotAndChatId: mocked.setBotAndChatIdMock,
      clear: vi.fn(),
    } as unknown as AppContainer["summaryAggregator"],
    interactionManager: {
      clear: mocked.interactionClearMock,
      getSnapshot: vi.fn(() => null),
    } as unknown as AppContainer["interactionManager"],
    resetInteractions: vi.fn(),
    resetAggregator: vi.fn(),
    foregroundSessionState: {
      markBusy: vi.fn(),
      markIdle: vi.fn(),
      clearAll: vi.fn(),
    } as unknown as AppContainer["foregroundSessionState"],
    assistantRunState: {
      startRun: vi.fn(),
      clearRun: vi.fn(),
      clearAll: vi.fn(),
    } as unknown as AppContainer["assistantRunState"],
    externalUserInputSuppressionManager: {
      register: mocked.suppressionRegisterMock,
      clearText: mocked.suppressionClearTextMock,
      registerInbox: mocked.suppressionRegisterInboxMock,
      clearInbox: mocked.suppressionClearInboxMock,
    } as unknown as AppContainer["externalUserInputSuppressionManager"],
    bot: { api: { sendMessage: vi.fn().mockResolvedValue(undefined) } } as unknown as Bot<Context>,
    ensureEventSubscription: vi.fn().mockResolvedValue(undefined),
  };
}

function processUserPrompt(
  ctx: Context,
  text: string,
  deps: ProcessPromptDeps,
  fileParts: FilePartInput[] = [],
  options: { responseMode?: "text_only" | "text_and_tts" } = {},
): Promise<boolean> {
  return processIncomingPrompt(ctx, createIncomingPrompt(text, { fileParts }), deps, options);
}

function getScheduledBackgroundTask(): {
  task: () => Promise<unknown>;
  onSuccess?: (value: { error: unknown | null }) => void;
  onError?: (error: unknown) => void;
} {
  const [[options]] = mocked.safeBackgroundTaskMock.mock.calls as [
    [
      {
        task: () => Promise<unknown>;
        onSuccess?: (value: { error: unknown | null }) => void;
        onError?: (error: unknown) => void;
      },
    ],
  ];

  return options;
}

let container: AppContainer;

beforeEach(() => {
  container = createTestAppContainer();
});

describe("bot/handlers/prompt", () => {
  beforeEach(() => {
    config.projectFolders.exclude = [];
    container.attachManager.attach("session-1", "D:\\Projects\\Repo");
    mocked.currentProject = { id: "project-1", worktree: "D:\\Projects\\Repo" };
    mocked.currentSession = {
      id: "session-1",
      title: "Session",
      directory: "D:\\Projects\\Repo",
    };
    mocked.sessionStatusMock.mockReset();
    mocked.sessionPromptMock.mockReset();
    mocked.sessionPromptAsyncMock.mockReset();
    mocked.v2InboxPromptMock.mockReset();
    mocked.sessionCreateMock.mockReset();
    mocked.suppressionRegisterMock.mockReset();
    mocked.suppressionClearTextMock.mockReset();
    mocked.suppressionRegisterInboxMock.mockReset();
    mocked.suppressionClearInboxMock.mockReset();
    mocked.safeBackgroundTaskMock.mockReset();
    mocked.setSessionSummaryMock.mockReset();
    mocked.setBotAndChatIdMock.mockReset();
    mocked.attachToSessionMock.mockReset();
    mocked.getTtsModeMock.mockReset();
    mocked.getTtsModeMock.mockReturnValue("off");
    mocked.attachToSessionMock.mockResolvedValue({
      busy: false,
      alreadyAttached: false,
      restoredQuestion: false,
      restoredPermissions: 0,
    });

    mocked.sessionStatusMock.mockResolvedValue({
      data: {
        "session-1": { type: "idle" },
      },
      error: null,
    });
    mocked.sessionPromptMock.mockResolvedValue({ data: {}, error: null });
    mocked.sessionPromptAsyncMock.mockResolvedValue({ data: {}, error: null });
    mocked.resolvePendingAttachmentMock.mockReset();
    mocked.resolvePendingAttachmentMock.mockResolvedValue(null);
    mocked.editMessageReplyMarkupMock.mockReset();
    mocked.editMessageReplyMarkupMock.mockResolvedValue(undefined);
    mocked.getMissingFolderNoticeMock.mockReset().mockResolvedValue(null);
  });

  it.each([false, true])("blocks implicit session creation in a filtered folder (skills: %s)", async (skill) => {
    config.projectFolders.exclude = ["D:/Projects"];
    mocked.currentSession = null;
    const ctx = createContext();
    expect(await processIncomingPrompt(ctx, createIncomingPrompt("Review"), createDeps(), {
      skipProjectFolderCheck: skill,
    })).toBe(false);
    expect(ctx.reply).toHaveBeenCalledExactlyOnceWith(t("projects.folder_filtered"));
    expect(mocked.sessionCreateMock).not.toHaveBeenCalled();
    expect(mocked.attachToSessionMock).not.toHaveBeenCalled();
  });

  it("continues sending to an already followed session in a filtered folder", async () => {
    config.projectFolders.exclude = ["D:/Projects"];
    const ctx = createContext();
    expect(await processUserPrompt(ctx, "Review", createDeps())).toBe(true);
    expect(mocked.safeBackgroundTaskMock).toHaveBeenCalled();
    expect(mocked.sessionCreateMock).not.toHaveBeenCalled();
    expect(ctx.reply).not.toHaveBeenCalledWith(t("projects.folder_filtered"));
  });

  describe("project folder gone", () => {
    beforeEach(() => {
      mocked.getMissingFolderNoticeMock.mockResolvedValue("folder gone notice");
    });

    it("answers with the notice and sends nothing", async () => {
      const ctx = createContext();

      const handled = await processUserPrompt(ctx, "Review README", createDeps());

      expect(handled).toBe(false);
      expect(mocked.getMissingFolderNoticeMock).toHaveBeenCalledWith("D:\\Projects\\Repo");
      expect(ctx.reply).toHaveBeenCalledWith("folder gone notice");
      expect(mocked.safeBackgroundTaskMock).not.toHaveBeenCalled();
      expect(mocked.attachToSessionMock).not.toHaveBeenCalled();
    });

    it("creates no session when none is selected", async () => {
      mocked.currentSession = null;
      const ctx = createContext();

      await processUserPrompt(ctx, "Review README", createDeps());

      expect(mocked.sessionCreateMock).not.toHaveBeenCalled();
      expect(ctx.reply).toHaveBeenCalledExactlyOnceWith("folder gone notice");
    });

    it("drops a pending /ls attachment as a failed send does", async () => {
      promptAttachment.set("D:\\Projects\\Repo\\src\\index.ts", "D:\\Projects\\Repo");
      promptAttachment.setConfirmationMessageId(555);

      await processUserPrompt(createContext(), "Explain this file", createDeps());

      expect(promptAttachment.get()).toBeNull();
      expect(mocked.interactionClearMock).toHaveBeenCalledWith("attachment_consumed");
      expect(mocked.editMessageReplyMarkupMock).toHaveBeenCalledWith(777, 555);
      expect(mocked.resolvePendingAttachmentMock).not.toHaveBeenCalled();
    });

    it("leaves a prompt started from the skills catalog to the send itself", async () => {
      await processIncomingPrompt(createContext(), createIncomingPrompt("/review"), createDeps(), {
        skipProjectFolderCheck: true,
      });

      expect(mocked.getMissingFolderNoticeMock).not.toHaveBeenCalled();
      expect(mocked.safeBackgroundTaskMock).toHaveBeenCalled();
    });

    it("keeps a prompt for a busy session out of its inbox", async () => {
      const ctx = createContext();

      const admitted = await admitPromptToInbox(
        ctx,
        createIncomingPrompt("Also check tests"),
        createDeps(),
        "queue",
      );

      expect(admitted).toBeNull();
      expect(ctx.reply).toHaveBeenCalledWith("folder gone notice");
      expect(mocked.sessionPromptAsyncMock).not.toHaveBeenCalled();
    });
  });

  it("registers suppression entry for text prompts", async () => {
    const handled = await processUserPrompt(createContext(), "Review README", createDeps());

    expect(handled).toBe(true);
    expect(mocked.attachToSessionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        bot: expect.any(Object),
        chatId: 777,
        session: {
          id: "session-1",
          title: "Session",
          directory: "D:\\Projects\\Repo",
        },
        ensureEventSubscription: expect.any(Function),
      }),
    );
    expect(mocked.suppressionRegisterMock).toHaveBeenCalledWith("session-1", "Review README");
  });

  it("clears the suppression entry when prompt start reports an error", async () => {
    const deps = createDeps();
    const handled = await processUserPrompt(createContext(), "Review README", deps);

    expect(handled).toBe(true);
    getScheduledBackgroundTask().onSuccess?.({ error: new Error("request start failed") });

    expect(mocked.suppressionClearTextMock).toHaveBeenCalledWith("session-1", "Review README");
  });

  it("names a session it had to create as a new session while OpenCode has not named it", async () => {
    mocked.currentSession = null;
    mocked.sessionCreateMock.mockResolvedValueOnce({
      data: { id: "session-2", title: "" },
      error: null,
    });
    const ctx = createContext();
    const baseDeps = createDeps();
    const deps: ProcessPromptDeps = {
      ...baseDeps,
      keyboardManager: {
        ...baseDeps.keyboardManager,
        getContextInfo: vi.fn(() => null),
      } as unknown as AppContainer["keyboardManager"],
    };

    await processUserPrompt(ctx, "Review README", deps);

    expect(mocked.attachToSessionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        session: { id: "session-2", title: "", directory: "D:\\Projects\\Repo" },
      }),
    );
    expect(ctx.reply).toHaveBeenCalledWith(t("bot.creating_session"), {
      disable_notification: true,
    });
    expect(ctx.reply).toHaveBeenCalledWith(
      t("bot.session_created", { title: t("pinned.default_session_title") }),
      expect.not.objectContaining({ disable_notification: true }),
    );
  });

  it("starts prompts through promptAsync instead of the streaming prompt endpoint", async () => {
    const handled = await processUserPrompt(createContext(), "Review README", createDeps());

    expect(handled).toBe(true);

    const backgroundTask = getScheduledBackgroundTask();
    await backgroundTask.task();

    expect(mocked.sessionPromptAsyncMock).toHaveBeenCalledWith({
      sessionID: "session-1",
      directory: "D:\\Projects\\Repo",
      parts: [{ type: "text", text: "Review README" }],
      agent: "build",
      model: {
        providerID: "openai",
        modelID: "gpt-5",
      },
      variant: "default",
    });
    expect(mocked.sessionPromptMock).not.toHaveBeenCalled();
  });

  it("clears the temporary suppression text when inbox admission fails", async () => {
    mocked.v2InboxPromptMock.mockResolvedValue({ data: undefined, error: new Error("offline") });

    const admitted = await admitPromptToInbox(
      createContext(),
      createIncomingPrompt("Next task"),
      createDeps(),
      "queue",
    );

    expect(admitted).toBeNull();
    expect(mocked.suppressionRegisterMock).toHaveBeenCalledWith("session-1", "Next task");
    expect(mocked.suppressionClearTextMock).toHaveBeenCalledWith("session-1", "Next task");
    expect(mocked.suppressionRegisterInboxMock).not.toHaveBeenCalled();
  });

  it("clears the temporary suppression text when inbox admission rejects", async () => {
    mocked.v2InboxPromptMock.mockRejectedValue(new Error("offline"));

    const admitted = await admitPromptToInbox(
      createContext(),
      createIncomingPrompt("Next task"),
      createDeps(),
      "queue",
    );

    expect(admitted).toBeNull();
    expect(mocked.suppressionClearTextMock).toHaveBeenCalledWith("session-1", "Next task");
    expect(mocked.suppressionRegisterInboxMock).not.toHaveBeenCalled();
  });

  it("registers inbox suppression after a successful inbox admission", async () => {
    mocked.v2InboxPromptMock.mockResolvedValue({
      data: { inboxID: "inbox-1" },
      error: null,
    });

    const admitted = await admitPromptToInbox(
      createContext(),
      createIncomingPrompt("Next task"),
      createDeps(),
      "queue",
    );

    expect(admitted).toEqual({ sessionId: "session-1", inboxId: "inbox-1" });
    expect(mocked.suppressionClearTextMock).toHaveBeenCalledWith("session-1", "Next task");
    expect(mocked.suppressionRegisterInboxMock).toHaveBeenCalledWith("session-1", "inbox-1");
  });

  it("clears the temporary suppression text when a handed-over inbox admission fails", async () => {
    mocked.v2InboxPromptMock.mockResolvedValue({ data: undefined, error: new Error("offline") });

    const inboxId = await admitHandedOverPromptToInbox(
      createContext().api,
      createIncomingPrompt("Handed over"),
      { id: "session-1", directory: "D:\\Projects\\Repo" },
      { agent: "build", providerID: "openai", modelID: "gpt-5" },
      "queue",
      createDeps(),
    );

    expect(inboxId).toBeNull();
    expect(mocked.suppressionClearTextMock).toHaveBeenCalledWith("session-1", "Handed over");
    expect(mocked.suppressionRegisterInboxMock).not.toHaveBeenCalled();
  });

  it("still notifies the user when promptAsync reports a real start error", async () => {
    const ctx = createContext();
    const deps = createDeps();

    const handled = await processUserPrompt(ctx, "Review README", deps);

    expect(handled).toBe(true);

    const backgroundTask = getScheduledBackgroundTask();
    backgroundTask.onSuccess?.({ error: new Error("request start failed") });

    expect(deps.bot.api.sendMessage).toHaveBeenCalledWith(
      777,
      "Failed to send request to OpenCode.",
    );
  });

  it("still notifies the user when promptAsync rejects before the run starts", async () => {
    const ctx = createContext();
    const deps = createDeps();

    const handled = await processUserPrompt(ctx, "Review README", deps);

    expect(handled).toBe(true);

    const backgroundTask = getScheduledBackgroundTask();
    const startError = new Error("network down");
    mocked.sessionPromptAsyncMock.mockRejectedValueOnce(startError);

    await backgroundTask.task().catch((error) => {
      backgroundTask.onError?.(error);
    });

    expect(mocked.suppressionClearTextMock).toHaveBeenCalledWith("session-1", "Review README");
    expect(deps.bot.api.sendMessage).toHaveBeenCalledWith(
      777,
      "Failed to send request to OpenCode.",
    );
  });

  it("does not notify the user when promptAsync reports an error after detach", async () => {
    const ctx = createContext();
    const deps = createDeps();
    const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {});

    const handled = await processUserPrompt(ctx, "Review README", deps);

    expect(handled).toBe(true);

    container.attachManager.clear("test_detach");

    const backgroundTask = getScheduledBackgroundTask();
    backgroundTask.onSuccess?.({ error: new Error("request start failed") });

    expect(deps.bot.api.sendMessage).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it("does not notify the user when promptAsync rejects after detach", async () => {
    const ctx = createContext();
    const deps = createDeps();
    const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {});

    const handled = await processUserPrompt(ctx, "Review README", deps);

    expect(handled).toBe(true);

    container.attachManager.clear("test_detach");

    const backgroundTask = getScheduledBackgroundTask();
    const startError = new Error("network down");
    mocked.sessionPromptAsyncMock.mockRejectedValueOnce(startError);

    await backgroundTask.task().catch((error) => {
      backgroundTask.onError?.(error);
    });

    expect(deps.bot.api.sendMessage).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it("does not notify the user when promptAsync fails while attached to another session", async () => {
    const ctx = createContext();
    const deps = createDeps();

    const handled = await processUserPrompt(ctx, "Review README", deps);

    expect(handled).toBe(true);

    container.attachManager.attach("session-2", "D:\\Projects\\Repo");

    const backgroundTask = getScheduledBackgroundTask();
    backgroundTask.onSuccess?.({ error: new Error("request start failed") });

    expect(deps.bot.api.sendMessage).not.toHaveBeenCalled();
  });

  it("still notifies the user when promptAsync fails after re-attach to the same session", async () => {
    const ctx = createContext();
    const deps = createDeps();

    const handled = await processUserPrompt(ctx, "Review README", deps);

    expect(handled).toBe(true);

    container.attachManager.clear("test_detach");
    container.attachManager.attach("session-1", "D:\\Projects\\Repo");

    const backgroundTask = getScheduledBackgroundTask();
    backgroundTask.onSuccess?.({ error: new Error("request start failed") });

    expect(deps.bot.api.sendMessage).toHaveBeenCalledWith(
      777,
      "Failed to send request to OpenCode.",
    );
  });

  it("registers the fallback wire text for file-only prompts", async () => {
    const handled = await processUserPrompt(createContext(), "", createDeps(), [
      {
        type: "file",
        mime: "text/plain",
        url: "data:text/plain;base64,SGVsbG8=",
      } as never,
    ]);

    expect(handled).toBe(true);
    expect(mocked.suppressionRegisterMock).toHaveBeenCalledWith("session-1", "See attached file");
  });

  it("keeps text prompts text-only when TTS mode is auto", async () => {
    mocked.getTtsModeMock.mockReturnValue("auto");

    const handled = await processUserPrompt(createContext(), "Review README", createDeps());

    expect(handled).toBe(true);
    expect(getPromptResponseMode("session-1")).toBe("text_only");
  });

  describe("TTS note prompt", () => {
    const note = "Your reply will be converted to speech.";
    const originalTts = { ...config.tts };

    beforeEach(() => {
      config.tts.provider = "openai";
      config.tts.apiUrl = "https://api.openai.com/v1";
      config.tts.apiKey = "sk-test-key";
      config.tts.notePrompt = note;
    });

    afterEach(() => {
      Object.assign(config.tts, originalTts);
    });

    it("appends the note when TTS mode is all", async () => {
      mocked.getTtsModeMock.mockReturnValue("all");
      const deps = createDeps();

      const handled = await processUserPrompt(createContext(), "Review README", deps);
      await getScheduledBackgroundTask().task();

      expect(handled).toBe(true);
      expect(mocked.sessionPromptAsyncMock).toHaveBeenCalledWith(
        expect.objectContaining({
          parts: [{ type: "text", text: `Review README\n[Note: ${note}]` }],
        }),
      );
      expect(mocked.suppressionRegisterMock).toHaveBeenCalledWith(
        "session-1",
        `Review README\n[Note: ${note}]`,
      );
    });

    it("does not append the note to text prompts when TTS mode is auto", async () => {
      mocked.getTtsModeMock.mockReturnValue("auto");

      await processUserPrompt(createContext(), "Review README", createDeps());
      await getScheduledBackgroundTask().task();

      expect(mocked.sessionPromptAsyncMock).toHaveBeenCalledWith(
        expect.objectContaining({
          parts: [{ type: "text", text: "Review README" }],
        }),
      );
    });

    it("does not append the note when TTS mode is off", async () => {
      mocked.getTtsModeMock.mockReturnValue("off");

      await processUserPrompt(createContext(), "Review README", createDeps());
      await getScheduledBackgroundTask().task();

      expect(mocked.sessionPromptAsyncMock).toHaveBeenCalledWith(
        expect.objectContaining({
          parts: [{ type: "text", text: "Review README" }],
        }),
      );
    });

    it("does not append the note when TTS is not configured", async () => {
      mocked.getTtsModeMock.mockReturnValue("all");
      config.tts.apiUrl = "";
      config.tts.apiKey = "";

      await processUserPrompt(createContext(), "Review README", createDeps());
      await getScheduledBackgroundTask().task();

      expect(mocked.sessionPromptAsyncMock).toHaveBeenCalledWith(
        expect.objectContaining({
          parts: [{ type: "text", text: "Review README" }],
        }),
      );
    });

    it("appends the note for an explicit text_and_tts response mode", async () => {
      mocked.getTtsModeMock.mockReturnValue("auto");

      await processUserPrompt(createContext(), "run tests", createDeps(), [], {
        responseMode: "text_and_tts",
      });
      await getScheduledBackgroundTask().task();

      expect(getPromptResponseMode("session-1")).toBe("text_and_tts");
      expect(mocked.sessionPromptAsyncMock).toHaveBeenCalledWith(
        expect.objectContaining({
          parts: [{ type: "text", text: `run tests\n[Note: ${note}]` }],
        }),
      );
    });

    it("does not append the note for an explicit text_only response mode in all mode", async () => {
      mocked.getTtsModeMock.mockReturnValue("all");

      await processUserPrompt(createContext(), "run tests", createDeps(), [], {
        responseMode: "text_only",
      });
      await getScheduledBackgroundTask().task();

      expect(mocked.sessionPromptAsyncMock).toHaveBeenCalledWith(
        expect.objectContaining({
          parts: [{ type: "text", text: "run tests" }],
        }),
      );
    });

    it.each(["", "false", "0", "   "])(
      "does not append the note when TTS_NOTE_PROMPT is %j",
      async (notePrompt) => {
        mocked.getTtsModeMock.mockReturnValue("all");
        config.tts.notePrompt = notePrompt;

        await processUserPrompt(createContext(), "Review README", createDeps());
        await getScheduledBackgroundTask().task();

        expect(mocked.sessionPromptAsyncMock).toHaveBeenCalledWith(
          expect.objectContaining({
            parts: [{ type: "text", text: "Review README" }],
          }),
        );
      },
    );

    it("keeps STT and TTS notes around the prompt text", async () => {
      mocked.getTtsModeMock.mockReturnValue("off");

      await processUserPrompt(
        createContext(),
        "[Note: transcribed from voice]\nrun tests",
        createDeps(),
        [],
        {
          responseMode: "text_and_tts",
        },
      );
      await getScheduledBackgroundTask().task();

      expect(mocked.sessionPromptAsyncMock).toHaveBeenCalledWith(
        expect.objectContaining({
          parts: [
            {
              type: "text",
              text: `[Note: transcribed from voice]\nrun tests\n[Note: ${note}]`,
            },
          ],
        }),
      );
    });

    it("appends the note to an inbox prompt with its response mode", async () => {
      mocked.getTtsModeMock.mockReturnValue("off");
      mocked.v2InboxPromptMock.mockResolvedValue({
        data: { inboxID: "inbox-1" },
        error: null,
      });

      const admitted = await admitPromptToInbox(
        createContext(),
        { ...createIncomingPrompt("Next task"), responseMode: "text_and_tts" },
        createDeps(),
        "queue",
      );

      expect(admitted).toEqual({ sessionId: "session-1", inboxId: "inbox-1" });
      expect(mocked.suppressionRegisterMock).toHaveBeenCalledWith(
        "session-1",
        `Next task\n[Note: ${note}]`,
      );
      expect(mocked.suppressionClearTextMock).toHaveBeenCalledWith(
        "session-1",
        `Next task\n[Note: ${note}]`,
      );
      expect(mocked.suppressionRegisterInboxMock).toHaveBeenCalledWith("session-1", "inbox-1");
      expect(mocked.v2InboxPromptMock).toHaveBeenCalledWith(
        expect.objectContaining({
          parts: [{ type: "text", text: `Next task\n[Note: ${note}]` }],
        }),
      );
    });

    it("registers a handed-over inbox prompt text for suppression", async () => {
      mocked.getTtsModeMock.mockReturnValue("all");
      mocked.v2InboxPromptMock.mockResolvedValue({
        data: { inboxID: "inbox-2" },
        error: null,
      });

      const inboxId = await admitHandedOverPromptToInbox(
        createContext().api,
        createIncomingPrompt("Handed over"),
        { id: "session-1", directory: "D:\\Projects\\Repo" },
        { agent: "build", providerID: "openai", modelID: "gpt-5" },
        "queue",
        createDeps(),
      );

      expect(inboxId).toBe("inbox-2");
      expect(mocked.suppressionRegisterMock).toHaveBeenCalledWith(
        "session-1",
        `Handed over\n[Note: ${note}]`,
      );
      expect(mocked.suppressionClearTextMock).toHaveBeenCalledWith(
        "session-1",
        `Handed over\n[Note: ${note}]`,
      );
      expect(mocked.suppressionRegisterInboxMock).toHaveBeenCalledWith("session-1", "inbox-2");
      expect(mocked.v2InboxPromptMock).toHaveBeenCalledWith(
        expect.objectContaining({
          parts: [{ type: "text", text: `Handed over\n[Note: ${note}]` }],
        }),
      );
    });

    it("appends the note to a file-only prompt fallback text", async () => {
      mocked.getTtsModeMock.mockReturnValue("all");

      await processUserPrompt(createContext(), "", createDeps(), [
        {
          type: "file",
          mime: "image/png",
          url: "data:image/png;base64,Zmlyc3Q=",
        } as never,
      ]);
      await getScheduledBackgroundTask().task();

      expect(mocked.sessionPromptAsyncMock).toHaveBeenCalledWith(
        expect.objectContaining({
          parts: [
            { type: "text", text: `See attached file\n[Note: ${note}]` },
            expect.objectContaining({ type: "file", mime: "image/png" }),
          ],
        }),
      );
      expect(mocked.suppressionRegisterMock).toHaveBeenCalledWith(
        "session-1",
        `See attached file\n[Note: ${note}]`,
      );
    });

    it("appends the note to a no-caption photo fallback text", async () => {
      mocked.getTtsModeMock.mockReturnValue("all");
      const deps: ProcessPromptDeps = {
        ...createDeps(),
        getModelCapabilities: vi.fn().mockResolvedValue({ input: { image: true } }),
        downloadFile: vi.fn().mockResolvedValue({
          buffer: Buffer.from("photo"),
          filePath: "photos/photo.jpg",
        }),
      };

      const handled = await processIncomingPrompt(
        createContext(),
        createIncomingPrompt("", {
          photos: [{ fileId: "photo-1", filename: "photo.jpg", source: "standalone" }],
        }),
        deps,
      );
      await getScheduledBackgroundTask().task();

      expect(handled).toBe(true);
      expect(mocked.sessionPromptAsyncMock).toHaveBeenCalledWith(
        expect.objectContaining({
          parts: [
            { type: "text", text: `See attached file\n[Note: ${note}]` },
            expect.objectContaining({ type: "file", mime: "image/jpeg" }),
          ],
        }),
      );
      expect(mocked.suppressionRegisterMock).toHaveBeenCalledWith(
        "session-1",
        `See attached file\n[Note: ${note}]`,
      );
    });

    it("appends the note to an attachment-only /ls prompt fallback text", async () => {
      mocked.getTtsModeMock.mockReturnValue("all");
      promptAttachment.set("D:\\Projects\\Repo\\src\\index.ts", "D:\\Projects\\Repo");
      mocked.resolvePendingAttachmentMock.mockResolvedValue({
        type: "file",
        mime: "text/plain",
        filename: "src\\index.ts",
        url: "file:///D:/Projects/Repo/src/index.ts",
      });

      await processUserPrompt(createContext(), "", createDeps());
      await getScheduledBackgroundTask().task();

      expect(mocked.sessionPromptAsyncMock).toHaveBeenCalledWith(
        expect.objectContaining({
          parts: [
            { type: "text", text: `See attached file\n[Note: ${note}]` },
            expect.objectContaining({ type: "file", filename: "src\\index.ts" }),
          ],
        }),
      );
    });

    it("counts photo files and /ls attachments together in the fallback text", async () => {
      mocked.getTtsModeMock.mockReturnValue("all");
      promptAttachment.set("D:\\Projects\\Repo\\src\\index.ts", "D:\\Projects\\Repo");
      mocked.resolvePendingAttachmentMock.mockResolvedValue({
        type: "file",
        mime: "text/plain",
        filename: "src\\index.ts",
        url: "file:///D:/Projects/Repo/src/index.ts",
      });

      await processUserPrompt(createContext(), "", createDeps(), [
        {
          type: "file",
          mime: "image/png",
          url: "data:image/png;base64,Zmlyc3Q=",
        } as never,
      ]);
      await getScheduledBackgroundTask().task();

      expect(mocked.sessionPromptAsyncMock).toHaveBeenCalledWith(
        expect.objectContaining({
          parts: [
            { type: "text", text: `See attached files\n[Note: ${note}]` },
            expect.objectContaining({ type: "file", mime: "image/png" }),
            expect.objectContaining({ type: "file", filename: "src\\index.ts" }),
          ],
        }),
      );
    });

    it("uses the explicit effective steer mode for a handed-over inbox prompt note", async () => {
      mocked.getTtsModeMock.mockReturnValue("all");
      setPromptResponseMode("session-1", "text_only");
      mocked.v2InboxPromptMock.mockResolvedValue({
        data: { inboxID: "inbox-3" },
        error: null,
      });

      const inboxId = await admitHandedOverPromptToInbox(
        createContext().api,
        { ...createIncomingPrompt("Handed over"), responseMode: "text_only" },
        { id: "session-1", directory: "D:\\Projects\\Repo" },
        { agent: "build", providerID: "openai", modelID: "gpt-5" },
        "steer",
        createDeps(),
      );

      expect(inboxId).toBe("inbox-3");
      expect(mocked.v2InboxPromptMock).toHaveBeenCalledWith(
        expect.objectContaining({
          parts: [{ type: "text", text: "Handed over" }],
        }),
      );
      clearPromptResponseMode("session-1");
    });

    it("falls back to the live active steer mode when a handed-over admission has none", async () => {
      mocked.getTtsModeMock.mockReturnValue("all");
      setPromptResponseMode("session-1", "text_only");
      mocked.v2InboxPromptMock.mockResolvedValue({
        data: { inboxID: "inbox-4b" },
        error: null,
      });

      const inboxId = await admitHandedOverPromptToInbox(
        createContext().api,
        createIncomingPrompt("Handed over"),
        { id: "session-1", directory: "D:\\Projects\\Repo" },
        { agent: "build", providerID: "openai", modelID: "gpt-5" },
        "steer",
        createDeps(),
      );

      expect(inboxId).toBe("inbox-4b");
      expect(mocked.v2InboxPromptMock).toHaveBeenCalledWith(
        expect.objectContaining({
          parts: [{ type: "text", text: "Handed over" }],
        }),
      );
      clearPromptResponseMode("session-1");
    });

    it("uses the admitted response mode for both the note and the audio run", async () => {
      mocked.getTtsModeMock.mockReturnValue("off");
      mocked.v2InboxPromptMock.mockResolvedValue({
        data: { inboxID: "inbox-4" },
        error: null,
      });

      const deps = createDeps();
      await admitPromptToInbox(
        createContext(),
        { ...createIncomingPrompt("Next task"), responseMode: "text_and_tts" },
        deps,
        "queue",
      );
      expect(mocked.v2InboxPromptMock).toHaveBeenCalledWith(
        expect.objectContaining({
          parts: [{ type: "text", text: `Next task\n[Note: ${note}]` }],
        }),
      );

      await startInboxPromptRun(
        { id: "session-1", directory: "D:\\Projects\\Repo" },
        deps,
        "text_and_tts",
      );
      expect(getPromptResponseMode("session-1")).toBe("text_and_tts");
      clearPromptResponseMode("session-1");
    });
  });

  it("uses plural placeholder text for multiple file-only prompts", async () => {
    const handled = await processUserPrompt(createContext(), "", createDeps(), [
      {
        type: "file",
        mime: "image/png",
        url: "data:image/png;base64,Zmlyc3Q=",
      } as never,
      {
        type: "file",
        mime: "image/png",
        url: "data:image/png;base64,c2Vjb25k",
      } as never,
    ]);

    expect(handled).toBe(true);

    const backgroundTask = getScheduledBackgroundTask();
    await backgroundTask.task();

    expect(mocked.sessionPromptAsyncMock).toHaveBeenCalledWith(
      expect.objectContaining({
        parts: [
          { type: "text", text: "See attached files" },
          expect.objectContaining({ type: "file", mime: "image/png" }),
          expect.objectContaining({ type: "file", mime: "image/png" }),
        ],
      }),
    );
  });

  it("does not call OpenCode for an empty prompt without attachments", async () => {
    const ctx = createContext();

    const handled = await processIncomingPrompt(ctx, createIncomingPrompt(""), createDeps());

    expect(handled).toBe(false);
    expect(mocked.attachToSessionMock).not.toHaveBeenCalled();
    expect(mocked.safeBackgroundTaskMock).not.toHaveBeenCalled();
    expect(ctx.reply).not.toHaveBeenCalled();
  });

  it("downloads deferred rich photos after the prompt is accepted", async () => {
    const ctx = createContext();
    const downloadFile = vi.fn().mockResolvedValue({
      buffer: Buffer.from("photo"),
      filePath: "photos/rich.jpg",
    });
    const deps: ProcessPromptDeps = {
      ...createDeps(),
      downloadFile,
      getModelCapabilities: vi.fn().mockResolvedValue({ input: { image: true } }),
    };

    const handled = await processIncomingPrompt(
      ctx,
      createIncomingPrompt("", {
        photos: [{ fileId: "rich-photo", filename: "rich.jpg", source: "rich" }],
      }),
      deps,
    );

    expect(handled).toBe(true);
    expect(ctx.reply).toHaveBeenCalledWith(t("bot.photo_downloading"), {
      disable_notification: true,
    });
    expect(downloadFile).toHaveBeenCalledWith(ctx.api, "rich-photo");

    const backgroundTask = getScheduledBackgroundTask();
    await backgroundTask.task();
    expect(mocked.sessionPromptAsyncMock).toHaveBeenCalledWith(
      expect.objectContaining({
        parts: [
          { type: "text", text: "See attached file" },
          expect.objectContaining({
            type: "file",
            mime: "image/jpeg",
            filename: "rich.jpg",
            url: expect.stringMatching(/^data:image\/jpeg;base64,/),
          }),
        ],
      }),
    );
  });

  it("keeps the standalone-photo caption fallback for models without images", async () => {
    const ctx = createContext();
    const downloadFile = vi.fn();
    const deps: ProcessPromptDeps = {
      ...createDeps(),
      downloadFile,
      getModelCapabilities: vi.fn().mockResolvedValue({ input: { image: false } }),
    };

    const handled = await processIncomingPrompt(
      ctx,
      createIncomingPrompt("Use this caption", {
        photos: [{ fileId: "photo", filename: "photo.jpg", source: "standalone" }],
      }),
      deps,
    );

    expect(handled).toBe(true);
    expect(ctx.reply).toHaveBeenCalledWith(t("bot.photo_model_no_image"));
    expect(downloadFile).not.toHaveBeenCalled();

    const backgroundTask = getScheduledBackgroundTask();
    await backgroundTask.task();
    expect(mocked.sessionPromptAsyncMock).toHaveBeenCalledWith(
      expect.objectContaining({
        parts: [{ type: "text", text: "Use this caption" }],
      }),
    );
  });

  it("rejects a rich photo envelope when the model does not support images", async () => {
    const ctx = createContext();
    const deps: ProcessPromptDeps = {
      ...createDeps(),
      downloadFile: vi.fn(),
      getModelCapabilities: vi.fn().mockResolvedValue({ input: { image: false } }),
    };

    const handled = await processIncomingPrompt(
      ctx,
      createIncomingPrompt("Describe this", {
        photos: [{ fileId: "photo", filename: "photo.jpg", source: "rich" }],
      }),
      deps,
    );

    expect(handled).toBe(false);
    expect(ctx.reply).toHaveBeenCalledWith(t("bot.photo_model_no_image"));
    expect(mocked.safeBackgroundTaskMock).not.toHaveBeenCalled();
  });

  it("aborts a rich envelope when one photo download fails", async () => {
    const ctx = createContext();
    const deps: ProcessPromptDeps = {
      ...createDeps(),
      downloadFile: vi.fn().mockRejectedValue(new Error("download failed")),
      getModelCapabilities: vi.fn().mockResolvedValue({ input: { image: true } }),
    };

    const handled = await processIncomingPrompt(
      ctx,
      createIncomingPrompt("Describe this", {
        photos: [{ fileId: "photo", filename: "photo.jpg", source: "rich" }],
      }),
      deps,
    );

    expect(handled).toBe(false);
    expect(ctx.reply).toHaveBeenLastCalledWith(t("bot.photo_download_error"));
    expect(mocked.safeBackgroundTaskMock).not.toHaveBeenCalled();
  });

  it("reads a photo's capabilities before checking whether the session is busy", async () => {
    const getModelCapabilities = vi.fn().mockResolvedValue({ input: { image: true } });
    const deps: ProcessPromptDeps = {
      ...createDeps(),
      downloadFile: vi.fn().mockResolvedValue({
        buffer: Buffer.from("photo"),
        filePath: "photos/photo.jpg",
      }),
      getModelCapabilities,
    };

    await processIncomingPrompt(
      createContext(),
      createIncomingPrompt("Describe this", {
        photos: [{ fileId: "photo", filename: "photo.jpg", source: "rich" }],
      }),
      deps,
    );

    const firstCapabilitiesRead = defined(getModelCapabilities.mock.invocationCallOrder[0]);
    const firstBusyCheck = defined(mocked.sessionStatusMock.mock.invocationCallOrder[0]);
    expect(firstCapabilitiesRead).toBeLessThan(firstBusyCheck);
  });

  it("answers busy for a photo whose session started a run while its model was being read", async () => {
    const ctx = createContext();
    const downloadFile = vi.fn();
    const deps: ProcessPromptDeps = {
      ...createDeps(),
      downloadFile,
      getModelCapabilities: vi.fn().mockImplementation(async () => {
        mocked.sessionStatusMock.mockResolvedValue({
          data: { "session-1": { type: "busy" } },
          error: null,
        });
        return { input: { image: true } };
      }),
    };

    const handled = await processIncomingPrompt(
      ctx,
      createIncomingPrompt("Describe this", {
        photos: [{ fileId: "photo", filename: "photo.jpg", source: "rich" }],
      }),
      deps,
    );

    expect(handled).toBe(false);
    expect(ctx.reply).toHaveBeenCalledWith(t("bot.session_busy"));
    expect(downloadFile).not.toHaveBeenCalled();
  });

  it("gates a photo sent into a running session's inbox by the model's capabilities", async () => {
    const ctx = createContext();
    const deps: ProcessPromptDeps = {
      ...createDeps(),
      downloadFile: vi.fn(),
      getModelCapabilities: vi.fn().mockResolvedValue({ input: { image: false } }),
    };

    const admitted = await admitPromptToInbox(
      ctx,
      createIncomingPrompt("Describe this", {
        photos: [{ fileId: "photo", filename: "photo.jpg", source: "rich" }],
      }),
      deps,
      "steer",
    );

    expect(admitted).toBeNull();
    expect(ctx.reply).toHaveBeenCalledWith(t("bot.photo_model_no_image"));
    expect(deps.getModelCapabilities).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])("reports an inbox delivery failure only if reattached (%s)", async (reattach) => {
    const ctx = createContext();
    const result = deferred<{ error: Error }>();
    mocked.v2InboxPromptMock.mockReturnValueOnce(result.promise);
    const admission = admitPromptToInbox(ctx, createIncomingPrompt("Next task"), createDeps(), "queue");
    await vi.waitFor(() => expect(mocked.v2InboxPromptMock).toHaveBeenCalledOnce());

    container.attachManager.clear("test_detach");
    if (reattach) {
      container.attachManager.attach("session-1", "D:\\Projects\\Repo");
    }
    result.resolve({ error: new Error("OpenCode refused the inbox prompt") });

    await expect(admission).resolves.toBeNull();
    if (reattach) {
      expect(ctx.reply).toHaveBeenCalledExactlyOnceWith(t("bot.prompt_send_error"));
    } else {
      expect(ctx.reply).not.toHaveBeenCalled();
    }
  });

  describe("pending /ls attachment", () => {
    const attachmentPart = {
      type: "file" as const,
      mime: "text/plain",
      filename: "src\\index.ts",
      url: "file:///D:/Projects/Repo/src/index.ts",
    };

    function startWaitingMode(): void {
      promptAttachment.set("D:\\Projects\\Repo\\src\\index.ts", "D:\\Projects\\Repo");
      promptAttachment.setConfirmationMessageId(555);
    }

    it("sends the attached file alongside the prompt", async () => {
      startWaitingMode();
      mocked.resolvePendingAttachmentMock.mockResolvedValue(attachmentPart);

      await processUserPrompt(createContext(), "Explain this file", createDeps());
      await getScheduledBackgroundTask().task();

      expect(mocked.resolvePendingAttachmentMock).toHaveBeenCalledWith("D:\\Projects\\Repo");
      expect(mocked.sessionPromptAsyncMock).toHaveBeenCalledWith(
        expect.objectContaining({
          parts: [{ type: "text", text: "Explain this file" }, attachmentPart],
        }),
      );
    });

    it("consumes the attachment and leaves the waiting mode", async () => {
      startWaitingMode();
      mocked.resolvePendingAttachmentMock.mockResolvedValue(attachmentPart);

      await processUserPrompt(createContext(), "Explain this file", createDeps());

      expect(promptAttachment.get()).toBeNull();
      expect(mocked.interactionClearMock).toHaveBeenCalledWith("attachment_consumed");
    });

    it("removes the cancel button from the confirmation once the file was sent", async () => {
      startWaitingMode();
      mocked.resolvePendingAttachmentMock.mockResolvedValue(attachmentPart);

      await processUserPrompt(createContext(), "Explain this file", createDeps());

      expect(mocked.editMessageReplyMarkupMock).toHaveBeenCalledWith(777, 555);
    });

    it("still retires the confirmation when the file went stale", async () => {
      startWaitingMode();
      mocked.resolvePendingAttachmentMock.mockResolvedValue(null);

      await processUserPrompt(createContext(), "Explain this file", createDeps());

      expect(mocked.editMessageReplyMarkupMock).toHaveBeenCalledWith(777, 555);
    });

    it("does not touch any message when no file is attached", async () => {
      await processUserPrompt(createContext(), "Plain prompt", createDeps());

      expect(mocked.editMessageReplyMarkupMock).not.toHaveBeenCalled();
    });

    it("does not reuse the attachment for the next prompt", async () => {
      startWaitingMode();
      mocked.resolvePendingAttachmentMock.mockResolvedValueOnce(attachmentPart);

      await processUserPrompt(createContext(), "First", createDeps());
      mocked.sessionPromptAsyncMock.mockClear();
      mocked.safeBackgroundTaskMock.mockClear();

      await processUserPrompt(createContext(), "Second", createDeps());
      await getScheduledBackgroundTask().task();

      expect(mocked.sessionPromptAsyncMock).toHaveBeenCalledWith(
        expect.objectContaining({ parts: [{ type: "text", text: "Second" }] }),
      );
    });

    it("warns and sends the prompt without the file when it went stale", async () => {
      startWaitingMode();
      mocked.resolvePendingAttachmentMock.mockResolvedValue(null);

      const ctx = createContext();
      const handled = await processUserPrompt(ctx, "Explain this file", createDeps());
      await getScheduledBackgroundTask().task();

      expect(handled).toBe(true);
      expect(ctx.reply).toHaveBeenCalledWith(expect.stringContaining("⚠️"));
      expect(mocked.sessionPromptAsyncMock).toHaveBeenCalledWith(
        expect.objectContaining({ parts: [{ type: "text", text: "Explain this file" }] }),
      );
      expect(promptAttachment.get()).toBeNull();
    });

    it("leaves interaction state alone when no file is attached", async () => {
      await processUserPrompt(createContext(), "Plain prompt", createDeps());

      expect(mocked.resolvePendingAttachmentMock).toHaveBeenCalled();
      expect(mocked.interactionClearMock).not.toHaveBeenCalledWith("attachment_consumed");
    });
  });
});
