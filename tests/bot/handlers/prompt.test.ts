import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot, Context } from "grammy";
import type { FilePartInput } from "@opencode-ai/sdk/v2";
import {
  consumePromptResponseMode,
  processUserPrompt as processIncomingPrompt,
  type ProcessPromptDeps,
} from "../../../src/bot/handlers/prompt.js";
import { promptAttachment } from "../../../src/app/managers/prompt-attachment-manager.js";
import { attachManager } from "../../../src/app/managers/attach-manager.js";
import { createIncomingPrompt } from "../../../src/app/types/prompt.js";
import { t } from "../../../src/i18n/index.js";
import { logger } from "../../../src/utils/logger.js";

const mocked = vi.hoisted(() => ({
  resolvePendingAttachmentMock: vi.fn(),
  interactionClearMock: vi.fn(),
  editMessageReplyMarkupMock: vi.fn(),  currentProject: { id: "project-1", worktree: "D:\\Projects\\Repo" },
  currentSession: {
    id: "session-1",
    title: "Session",
    directory: "D:\\Projects\\Repo",
  } as { id: string; title: string; directory: string } | null,
  sessionStatusMock: vi.fn(),
  sessionGetMock: vi.fn(),
  sessionPromptMock: vi.fn(),
  sessionPromptAsyncMock: vi.fn(),
  sessionCreateMock: vi.fn(),
  suppressionRegisterMock: vi.fn(),
  safeBackgroundTaskMock: vi.fn(),
  setSessionSummaryMock: vi.fn(),
  setBotAndChatIdMock: vi.fn(),
  startTypingMock: vi.fn(),
  attachToSessionMock: vi.fn(),
  getTtsModeMock: vi.fn(),
  dispatchNextQueuedPromptMock: vi.fn(),
}));

vi.mock("../../../src/opencode/client.js", () => ({
  opencodeClient: {
    session: {
      status: mocked.sessionStatusMock,
      get: mocked.sessionGetMock,
      prompt: mocked.sessionPromptMock,
      promptAsync: mocked.sessionPromptAsyncMock,
      create: mocked.sessionCreateMock,
    },
  },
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
  getTtsMode: mocked.getTtsModeMock,
  getShowBottomKeyboard: vi.fn(() => true),
}));

vi.mock("../../../src/app/services/agent-context-service.js", () => ({
  prepareAgentContext: (text: string) => ({ text, commit: () => {} }),
  withAgentContext: (text: string) => text,
  buildDefaultContextNote: () => "",
  stripAgentContext: (text: string) => text,
  DEFAULT_AGENT_CONTEXT_NOTE: "",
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

vi.mock("../../../src/bot/pinned/pinned-message-manager.js", () => ({
  pinnedMessageManager: {
    isInitialized: vi.fn(() => true),
    initialize: vi.fn(),
    getState: vi.fn(() => ({ messageId: 1 })),
    onSessionChange: vi.fn(),
    clear: vi.fn(),
    getContextInfo: vi.fn(() => null),
  },
}));

vi.mock("../../../src/bot/keyboards/keyboard-manager.js", () => ({
  keyboardManager: {
    initialize: vi.fn(),
    clearContext: vi.fn(),
    updateAgent: vi.fn(),
    getContextInfo: vi.fn(() => null),
  },
}));

vi.mock("../../../src/app/managers/summary-aggregation-manager.js", () => ({
  summaryAggregator: {
    setSession: mocked.setSessionSummaryMock,
    setBotAndChatId: mocked.setBotAndChatIdMock,
    clear: vi.fn(),
    startTypingIndicator: mocked.startTypingMock,
    stopTypingIndicator: vi.fn(),
  },
}));

vi.mock("../../../src/app/managers/interaction-manager.js", () => ({
  interactionManager: {
    clear: mocked.interactionClearMock,
    getSnapshot: vi.fn(() => null),
  },
  clearAllInteractionState: vi.fn(),
}));

vi.mock("../../../src/utils/safe-background-task.js", () => ({
  safeBackgroundTask: vi.fn((options) => {
    mocked.safeBackgroundTaskMock(options);
  }),
}));

vi.mock("../../../src/utils/error-format.js", () => ({
  formatErrorDetails: vi.fn(() => "formatted error"),
}));

vi.mock("../../../src/app/managers/foreground-session-state-manager.js", () => ({
  foregroundSessionState: {
    markBusy: vi.fn(),
    markIdle: vi.fn(),
    clearAll: vi.fn(),
  },
}));

vi.mock("../../../src/app/managers/assistant-run-state-manager.js", () => ({
  assistantRunState: {
    startRun: vi.fn(),
    clearRun: vi.fn(),
    clearAll: vi.fn(),
  },
}));

vi.mock("../../../src/app/services/attach-service.js", () => ({
  attachToSession: mocked.attachToSessionMock,
  detachAttachedSession: vi.fn(),
  markAttachedSessionBusy: vi.fn().mockResolvedValue(undefined),
  markAttachedSessionIdle: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../../../src/app/managers/external-input-suppression-manager.js", () => ({
  externalUserInputSuppressionManager: {
    register: mocked.suppressionRegisterMock,
  },
}));

// The resolver has its own suite; here only the wiring around it is under test.
vi.mock("../../../src/app/services/prompt-attachment-service.js", () => ({
  resolvePendingAttachment: mocked.resolvePendingAttachmentMock,
}));

vi.mock("../../../src/bot/handlers/prompt-queue-dispatch.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../src/bot/handlers/prompt-queue-dispatch.js")>();
  return {
    ...actual,
    dispatchNextQueuedPrompt: mocked.dispatchNextQueuedPromptMock,
  };
});

function createContext(): Context {
  return {
    chat: { id: 777 },
    reply: vi.fn().mockResolvedValue({ message_id: 100 }),
    api: { editMessageReplyMarkup: mocked.editMessageReplyMarkupMock },
  } as unknown as Context;
}

function createDeps(): ProcessPromptDeps {
  return {
    bot: {
      api: {
        sendMessage: vi.fn().mockResolvedValue(undefined),
        sendChatAction: vi.fn().mockResolvedValue(undefined),
      },
    } as unknown as Bot<Context>,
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

describe("bot/handlers/prompt", () => {
  beforeEach(() => {
    attachManager.__resetForTests();
    attachManager.attach("session-1", "D:\\Projects\\Repo");
    mocked.currentProject = { id: "project-1", worktree: "D:\\Projects\\Repo" };
    mocked.currentSession = {
      id: "session-1",
      title: "Session",
      directory: "D:\\Projects\\Repo",
    };
    mocked.sessionStatusMock.mockReset();
    mocked.sessionGetMock.mockReset();
    mocked.sessionPromptMock.mockReset();
    mocked.sessionPromptAsyncMock.mockReset();
    mocked.sessionCreateMock.mockReset();
    mocked.suppressionRegisterMock.mockReset();
    mocked.safeBackgroundTaskMock.mockReset();
    mocked.setSessionSummaryMock.mockReset();
    mocked.setBotAndChatIdMock.mockReset();
    mocked.attachToSessionMock.mockReset();
    mocked.getTtsModeMock.mockReset();
    mocked.getTtsModeMock.mockReturnValue("off");
    mocked.dispatchNextQueuedPromptMock.mockReset();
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
    mocked.sessionGetMock.mockResolvedValue({
      data: { id: "session-1", title: "Session" },
      error: null,
    });
    mocked.sessionPromptMock.mockResolvedValue({ data: {}, error: null });
    mocked.sessionPromptAsyncMock.mockResolvedValue({ data: {}, error: null });
    mocked.resolvePendingAttachmentMock.mockReset();
    mocked.resolvePendingAttachmentMock.mockResolvedValue(null);
    mocked.editMessageReplyMarkupMock.mockReset();
    mocked.editMessageReplyMarkupMock.mockResolvedValue(undefined);
  });

  it("registers suppression entry for text prompts", async () => {
    const deps = createDeps();
    const handled = await processUserPrompt(createContext(), "Review README", deps);

    expect(handled).toBe(true);
    expect(mocked.startTypingMock).toHaveBeenCalled();
    expect(mocked.attachToSessionMock).toHaveBeenCalledWith({
      bot: expect.any(Object),
      chatId: 777,
      session: {
        id: "session-1",
        title: "Session",
        directory: "D:\\Projects\\Repo",
      },
      ensureEventSubscription: expect.any(Function),
    });
    expect(mocked.suppressionRegisterMock).toHaveBeenCalledWith(
      "session-1",
      expect.stringContaining("Review README"),
    );
  });

  it("names a session it had to create as a new session while OpenCode has not named it", async () => {
    mocked.currentSession = null;
    mocked.sessionCreateMock.mockResolvedValueOnce({
      data: { id: "session-2", title: "" },
      error: null,
    });
    const ctx = createContext();
    await processUserPrompt(ctx, "Review README", createDeps());

    expect(mocked.attachToSessionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        session: { id: "session-2", title: "", directory: "D:\\Projects\\Repo" },
      }),
    );
    expect(ctx.reply).toHaveBeenCalledWith(
      t("bot.session_created", { title: t("pinned.default_session_title") }),
      expect.anything(),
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

  it("recreates the session when the stored one is gone server-side", async () => {
    mocked.sessionStatusMock.mockResolvedValue({ data: {}, error: null });
    mocked.sessionGetMock.mockResolvedValue({
      data: null,
      error: new Error("Session not found: session-1"),
    });
    mocked.sessionCreateMock.mockResolvedValue({
      data: { id: "session-2", title: "Fresh" },
      error: null,
    });

    const handled = await processUserPrompt(createContext(), "Review README", createDeps());

    expect(handled).toBe(true);
    expect(mocked.sessionCreateMock).toHaveBeenCalledWith({
      directory: "D:\\Projects\\Repo",
    });
    expect(mocked.attachToSessionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        session: {
          id: "session-2",
          title: "Fresh",
          directory: "D:\\Projects\\Repo",
        },
      }),
    );
  });

  it("reuses the session when status omits it but session.get succeeds (idle sessions may be absent)", async () => {
    mocked.sessionStatusMock.mockResolvedValue({ data: {}, error: null });
    mocked.sessionGetMock.mockResolvedValue({
      data: { id: "session-1", title: "Session" },
      error: null,
    });

    const handled = await processUserPrompt(createContext(), "Review README", createDeps());

    expect(handled).toBe(true);
    expect(mocked.sessionCreateMock).not.toHaveBeenCalled();
    expect(mocked.attachToSessionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        session: {
          id: "session-1",
          title: "Session",
          directory: "D:\\Projects\\Repo",
        },
      }),
    );
  });

  it("starts only one run when two prompts race for the same session", async () => {
    let releaseStatus!: (value: unknown) => void;
    const statusGate = new Promise((resolve) => {
      releaseStatus = resolve as (value: unknown) => void;
    });
    mocked.sessionStatusMock.mockImplementation(() => statusGate);
    const ctxA = createContext();
    const ctxB = createContext();

    const both = Promise.all([
      processUserPrompt(ctxA, "first", createDeps()),
      processUserPrompt(ctxB, "second", createDeps()),
    ]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    releaseStatus({ data: { "session-1": { type: "idle" } }, error: null });
    const [first, second] = await both;

    expect(first).toBe(true);
    expect(second).toBe(false);
    await getScheduledBackgroundTask().task();
    expect(mocked.sessionPromptAsyncMock).toHaveBeenCalledTimes(1);
    expect(ctxB.reply).toHaveBeenCalledWith(t("bot.session_busy"));
    expect(ctxA.reply).not.toHaveBeenCalledWith(t("bot.session_busy"));
  });

  it("keeps the session on transient session.get errors instead of recreating", async () => {
    mocked.sessionStatusMock.mockResolvedValue({ data: {}, error: null });
    mocked.sessionGetMock.mockResolvedValue({
      data: null,
      error: new Error("network down"),
    });

    const handled = await processUserPrompt(createContext(), "Review README", createDeps());

    expect(handled).toBe(true);
    expect(mocked.sessionCreateMock).not.toHaveBeenCalled();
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

    attachManager.clear("test_detach");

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

    attachManager.clear("test_detach");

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

  it("drains the queue when promptAsync reports a start error", async () => {
    const ctx = createContext();
    const deps = createDeps();

    const handled = await processUserPrompt(ctx, "Review README", deps);

    expect(handled).toBe(true);

    const backgroundTask = getScheduledBackgroundTask();
    backgroundTask.onSuccess?.({ error: new Error("request start failed") });

    expect(mocked.dispatchNextQueuedPromptMock).toHaveBeenCalledTimes(1);
  });

  it("drains the queue when promptAsync rejects before the run starts", async () => {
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

    expect(mocked.dispatchNextQueuedPromptMock).toHaveBeenCalledTimes(1);
  });

  it("does not drain the queue on failure when the session is gone", async () => {
    const ctx = createContext();
    const deps = createDeps();

    const handled = await processUserPrompt(ctx, "Review README", deps);

    expect(handled).toBe(true);

    mocked.currentSession = null;

    const backgroundTask = getScheduledBackgroundTask();
    backgroundTask.onError?.(new Error("network down"));

    expect(mocked.dispatchNextQueuedPromptMock).not.toHaveBeenCalled();
  });

  it("drains the queue when the prompt handler itself throws", async () => {
    mocked.resolvePendingAttachmentMock.mockRejectedValueOnce(new Error("resolver blew up"));
    const ctx = createContext();

    const handled = await processUserPrompt(ctx, "Review README", createDeps());

    expect(handled).toBe(false);
    expect(ctx.reply).toHaveBeenCalledWith(t("error.generic"));
    expect(mocked.dispatchNextQueuedPromptMock).toHaveBeenCalledTimes(1);
  });

  it("does not notify the user when promptAsync fails while attached to another session", async () => {    const ctx = createContext();
    const deps = createDeps();

    const handled = await processUserPrompt(ctx, "Review README", deps);

    expect(handled).toBe(true);

    attachManager.attach("session-2", "D:\\Projects\\Repo");

    const backgroundTask = getScheduledBackgroundTask();
    backgroundTask.onSuccess?.({ error: new Error("request start failed") });

    expect(deps.bot.api.sendMessage).not.toHaveBeenCalled();
  });

  it("still notifies the user when promptAsync fails after re-attach to the same session", async () => {
    const ctx = createContext();
    const deps = createDeps();

    const handled = await processUserPrompt(ctx, "Review README", deps);

    expect(handled).toBe(true);

    attachManager.clear("test_detach");
    attachManager.attach("session-1", "D:\\Projects\\Repo");

    const backgroundTask = getScheduledBackgroundTask();
    backgroundTask.onSuccess?.({ error: new Error("request start failed") });

    expect(deps.bot.api.sendMessage).toHaveBeenCalledWith(
      777,
      "Failed to send request to OpenCode.",
    );
  });

  it("registers suppression entry with placeholder text for file-only prompts", async () => {
    const handled = await processUserPrompt(createContext(), "", createDeps(), [
      {
        type: "file",
        mime: "text/plain",
        url: "data:text/plain;base64,SGVsbG8=",
      } as never,
    ]);

    expect(handled).toBe(true);
    // The "See attached file" placeholder is sent as the prompt text and echoes
    // back over SSE, so it must be suppressed like any other sent text.
    expect(mocked.suppressionRegisterMock).toHaveBeenCalledWith("session-1", "See attached file");
  });

  it("keeps text prompts text-only when TTS mode is auto", async () => {
    mocked.getTtsModeMock.mockReturnValue("auto");

    const handled = await processUserPrompt(createContext(), "Review README", createDeps());

    expect(handled).toBe(true);
    expect(consumePromptResponseMode("session-1")).toBe("text_only");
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
          { type: "text", text: expect.stringContaining("See attached files") },
          expect.objectContaining({ type: "file", mime: "image/png" }),
          expect.objectContaining({ type: "file", mime: "image/png" }),
        ],
      }),
    );
  });

  it("does not call OpenCode for an empty prompt without attachments", async () => {    const ctx = createContext();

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
    expect(ctx.reply).toHaveBeenCalledWith(t("bot.photo_downloading"));
    expect(downloadFile).toHaveBeenCalledWith(ctx.api, "rich-photo");

    const backgroundTask = getScheduledBackgroundTask();
    await backgroundTask.task();
    expect(mocked.sessionPromptAsyncMock).toHaveBeenCalledWith(
      expect.objectContaining({
        parts: [
          { type: "text", text: expect.stringContaining("See attached file") },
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
