import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Context, NextFunction } from "grammy";
import { interactionGuardMiddleware } from "../../../src/bot/middleware/interaction-guard.js";
import { t } from "../../../src/i18n/index.js";
import {
  MAX_QUEUED_MEDIA_BYTES,
  MAX_QUEUED_PROMPTS,
  promptQueue,
} from "../../../src/app/managers/prompt-queue-manager.js";
import { createIncomingPrompt } from "../../../src/app/types/prompt.js";
import { setIncomingPrompt } from "../../../src/bot/handlers/rich-message-handler.js";
import * as settingsStore from "../../../src/app/stores/settings-store.js";
import { startInteractionForTest } from "../../helpers/interaction.js";
import type { Bot } from "grammy";
import { initializePromptQueueDispatch } from "../../../src/bot/handlers/prompt-queue-dispatch.js";
import { createTestAppContainer } from "../../helpers/app-container.js";
import type { AppContainer } from "../../../src/app/bootstrap/app-container.js";

let deps: AppContainer;

const mocked = vi.hoisted(() => ({
  reconcileForegroundBusyStateMock: vi.fn(),
  getPromptQueueMode: vi.fn(),
}));

vi.mock("../../../src/app/services/run-control-service.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../src/app/services/run-control-service.js")>();
  return {
    ...actual,
    reconcileForegroundBusyState: mocked.reconcileForegroundBusyStateMock,
  };
});

vi.mock("../../../src/app/stores/settings-store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../src/app/stores/settings-store.js")>();
  return {
    ...actual,
    getPromptQueueMode: mocked.getPromptQueueMode,
  };
});

function createTextContext(text: string): Context {
  return {
    chat: { id: 1 },
    message: { text } as Context["message"],
    reply: vi.fn().mockResolvedValue(undefined),
    answerCallbackQuery: vi.fn().mockResolvedValue(undefined),
  } as unknown as Context;
}

function createCallbackContext(data: string): Context {
  return {
    callbackQuery: { data } as Context["callbackQuery"],
    reply: vi.fn().mockResolvedValue(undefined),
    answerCallbackQuery: vi.fn().mockResolvedValue(undefined),
  } as unknown as Context;
}

function createVoiceContext(): Context {
  return {
    chat: { id: 1 },
    message: { voice: { file_id: "voice-file-id" } } as Context["message"],
    reply: vi.fn().mockResolvedValue(undefined),
    answerCallbackQuery: vi.fn().mockResolvedValue(undefined),
  } as unknown as Context;
}

beforeEach(() => {
  deps = createTestAppContainer();
});

describe("interactionGuardMiddleware", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    deps.interactionManager.clear("test_setup");
    mocked.reconcileForegroundBusyStateMock.mockReset();
    mocked.reconcileForegroundBusyStateMock.mockResolvedValue(undefined);
    mocked.getPromptQueueMode.mockReset().mockReturnValue("off");
    promptQueue.__resetForTests();
    initializePromptQueueDispatch({ ...deps, bot: {} as Bot<Context> });
  });

  it("passes through when there is no active interaction", async () => {
    const ctx = createTextContext("hello");
    const next: NextFunction = vi.fn().mockResolvedValue(undefined);

    await interactionGuardMiddleware(ctx, next, deps);

    expect(next).toHaveBeenCalledTimes(1);
    expect(ctx.reply).not.toHaveBeenCalled();
  });

  it("lets a stale dashboard press pass work and manual compaction without queueing it", async () => {
    const session = { id: "manual", title: "Current", directory: "/project" };
    vi.spyOn(settingsStore, "getCurrentSession").mockReturnValue(session);
    deps.foregroundSessionState.markBusy(session.id, session.directory);
    mocked.getPromptQueueMode.mockReturnValue("queue");
    const next = vi.fn();
    await interactionGuardMiddleware(createTextContext("📋 [Old project] Old Agent"), next, deps);
    expect(deps.manualCompaction.reserve(session)).toBeDefined();
    await interactionGuardMiddleware(createTextContext("📋 [Old project] Old Agent"), next, deps);

    expect(next).toHaveBeenCalledTimes(2);
    expect(promptQueue.size()).toBe(0);
    expect(mocked.reconcileForegroundBusyStateMock).not.toHaveBeenCalled();
  });

  it("refuses open but lets Close through while a question is awaiting typed input", async () => {
    startInteractionForTest(deps.interactionManager, { kind: "question", expectedInput: "text" });
    const state = deps.interactionManager.getSnapshot();
    const ctx = createTextContext("📋 [Project] Session");
    const next = vi.fn();
    await interactionGuardMiddleware(ctx, next, deps);
    expect(ctx.reply).toHaveBeenCalledWith(t("question.blocked.expected_answer"));
    expect(next).not.toHaveBeenCalled();

    await interactionGuardMiddleware(createCallbackContext("dashboard:close"), next, deps);
    expect(next).toHaveBeenCalledTimes(1);
    expect(deps.interactionManager.getSnapshot()).toEqual(state);
  });

  it("blocks new text, media and catalog runs before the normal busy or queue logic", async () => {
    const session = { id: "manual", title: "Manual", directory: "/project" };
    vi.spyOn(settingsStore, "getCurrentSession").mockReturnValue(session);
    mocked.getPromptQueueMode.mockReturnValue("on");
    promptQueue.add(createIncomingPrompt("Accepted earlier"));
    expect(deps.manualCompaction.reserve(session)).toBeDefined();

    const next = vi.fn();
    for (const ctx of [
      createTextContext("New prompt"),
      createVoiceContext(),
      createTextContext("/commands"),
      createTextContext("/skills"),
      createTextContext("/reload"),
    ]) {
      await interactionGuardMiddleware(ctx, next, deps);
      expect(ctx.reply).toHaveBeenCalledWith(t("context.blocked"));
    }
    const callback = createCallbackContext("background-session:c:other");
    await interactionGuardMiddleware(callback, next, deps);
    expect(callback.answerCallbackQuery).toHaveBeenCalledWith({ text: t("context.blocked") });
    expect(next).not.toHaveBeenCalled();
    expect(promptQueue.size()).toBe(1);
    expect(mocked.reconcileForegroundBusyStateMock).not.toHaveBeenCalled();
  });

  it("allows the five utility commands and does not lock another selected session", async () => {
    const session = { id: "manual", title: "Manual", directory: "/project" };
    const selection = vi.spyOn(settingsStore, "getCurrentSession").mockReturnValue(session);
    deps.manualCompaction.reserve(session);
    const next = vi.fn();
    for (const command of ["/abort", "/detach", "/status", "/help", "/opencode_stop"]) {
      await interactionGuardMiddleware(createTextContext(command), next, deps);
    }
    selection.mockReturnValue({ ...session, id: "other" });
    await interactionGuardMiddleware(createTextContext("New prompt"), next, deps);
    expect(next).toHaveBeenCalledTimes(6);
  });

  describe.each(["commands", "skills"])("%s search", (catalog) => {
    function startSearch(stage: "input" | "results") {
      deps.interactionManager.start({
        kind: "custom",
        expectedInput: stage === "input" ? "text" : "callback",
        allowedCommands: [],
        metadata: { flow: `${catalog}-search`, stage, token: Symbol(`${catalog}-search`) },
      });
    }

    it.each(["/help", "/status", "/detach", "/opencode_stop", "/review"])(
      "blocks %s as a command rather than treating it as an idle query",
      async (command) => {
        startSearch("input");
        const before = deps.interactionManager.getSnapshot();
        const ctx = createTextContext(command);
        const next = vi.fn();
        await interactionGuardMiddleware(ctx, next, deps);
        expect(next).not.toHaveBeenCalled();
        expect(ctx.reply).toHaveBeenCalledWith(t("interaction.blocked.command_not_allowed"));
        expect(deps.interactionManager.getSnapshot()).toEqual(before);
      },
    );

    it.each(["input", "results"] as const)("passes /abort during idle %s", async (stage) => {
      startSearch(stage);
      const before = deps.interactionManager.getSnapshot();
      const ctx = createTextContext("/abort");
      const next = vi.fn();

      await interactionGuardMiddleware(ctx, next, deps);

      expect(next).toHaveBeenCalledTimes(1);
      expect(ctx.reply).not.toHaveBeenCalled();
      expect(deps.interactionManager.getSnapshot()).toEqual(before);
    });

    it("blocks results-stage text with the existing expected-callback hint", async () => {
      startSearch("results");
      const ctx = createTextContext("another query");
      const next = vi.fn();
      await interactionGuardMiddleware(ctx, next, deps);
      expect(next).not.toHaveBeenCalled();
      expect(ctx.reply).toHaveBeenCalledWith(t("interaction.blocked.expected_callback"));
    });

    it.each([
      "query",
      `${catalog}:search`,
      `${catalog}:search:page:1`,
      `${catalog}:search:result:0`,
      `${catalog}:search:again`,
    ])("blocks %s during a run and keeps the search waiting", async (input) => {
      startSearch(input === "query" ? "input" : "results");
      deps.foregroundSessionState.markBusy("session-1", "repo");
      const before = deps.interactionManager.getSnapshot();
      const ctx = input === "query" ? createTextContext("command") : createCallbackContext(input);
      const next = vi.fn();
      await interactionGuardMiddleware(ctx, next, deps);
      expect(next).not.toHaveBeenCalled();
      if (input === "query") {
        expect(ctx.reply).toHaveBeenCalledWith(t("bot.session_busy"));
      } else {
        expect(ctx.answerCallbackQuery).toHaveBeenCalledWith({ text: t("bot.session_busy") });
      }
      expect(deps.interactionManager.getSnapshot()).toEqual(before);
    });

    it.each(["input", "results"] as const)("passes only search Cancel during a run in %s", async (stage) => {
      startSearch(stage);
      deps.foregroundSessionState.markBusy("session-1", "repo");
      const before = deps.interactionManager.getSnapshot();
      const cancel = createCallbackContext(`${catalog}:search:cancel`);
      const next = vi.fn();

      await interactionGuardMiddleware(cancel, next, deps);

      expect(next).toHaveBeenCalledTimes(1);
      expect(cancel.answerCallbackQuery).not.toHaveBeenCalled();
      expect(deps.interactionManager.getSnapshot()).toEqual(before);
    });

    it.each(["/help", "/status", "/abort", "/detach", "/opencode_stop"])(
      "retains availability of %s while a run starts during search",
      async (command) => {
        startSearch("input");
        deps.foregroundSessionState.markBusy("session-1", "repo");
        const next = vi.fn();
        await interactionGuardMiddleware(createTextContext(command), next, deps);
        expect(next).toHaveBeenCalledTimes(1);
      },
    );
  });

  it("blocks text and replies when callback is expected", async () => {
    startInteractionForTest(deps.interactionManager, {
      kind: "inline",
      expectedInput: "callback",
    });

    const ctx = createTextContext("hello");
    const next: NextFunction = vi.fn().mockResolvedValue(undefined);

    await interactionGuardMiddleware(ctx, next, deps);

    expect(next).not.toHaveBeenCalled();
    expect(ctx.reply).toHaveBeenCalledWith(t("inline.blocked.expected_choice"));
  });

  it("blocks callback and answers callback query when text is expected", async () => {
    startInteractionForTest(deps.interactionManager, {
      kind: "rename",
      expectedInput: "text",
    });

    const ctx = createCallbackContext("project:123");
    const next: NextFunction = vi.fn().mockResolvedValue(undefined);

    await interactionGuardMiddleware(ctx, next, deps);

    expect(next).not.toHaveBeenCalled();
    expect(ctx.answerCallbackQuery).toHaveBeenCalledWith({
      text: t("rename.blocked.expected_name"),
    });
    expect(ctx.reply).not.toHaveBeenCalled();
  });

  it("shows a visible busy alert for inline goal deletion without reaching the action", async () => {
    deps.foregroundSessionState.markBusy("session-1", "repo");
    const ctx = createCallbackContext("goal:delete:deadbeef");
    const next = vi.fn();
    await interactionGuardMiddleware(ctx, next, deps);
    expect(next).not.toHaveBeenCalled();
    expect(ctx.answerCallbackQuery).toHaveBeenCalledExactlyOnceWith({
      text: t("bot.session_busy"),
      show_alert: true,
    });
    expect(ctx.reply).not.toHaveBeenCalled();
  });

  it("allows command from allowed list", async () => {
    startInteractionForTest(deps.interactionManager, {
      kind: "inline",
      expectedInput: "callback",
      allowedCommands: ["/status"],
    });

    const ctx = createTextContext("/status");
    const next: NextFunction = vi.fn().mockResolvedValue(undefined);

    await interactionGuardMiddleware(ctx, next, deps);

    expect(next).toHaveBeenCalledTimes(1);
    expect(ctx.reply).not.toHaveBeenCalled();
  });

  it("always allows /start even when command list is restricted", async () => {
    startInteractionForTest(deps.interactionManager, {
      kind: "inline",
      expectedInput: "callback",
      allowedCommands: ["/status"],
    });

    const ctx = createTextContext("/start");
    const next: NextFunction = vi.fn().mockResolvedValue(undefined);

    await interactionGuardMiddleware(ctx, next, deps);

    expect(next).toHaveBeenCalledTimes(1);
    expect(ctx.reply).not.toHaveBeenCalled();
  });

  it("blocks disallowed command", async () => {
    startInteractionForTest(deps.interactionManager, {
      kind: "inline",
      expectedInput: "callback",
      allowedCommands: ["/status"],
    });

    const ctx = createTextContext("/help");
    const next: NextFunction = vi.fn().mockResolvedValue(undefined);

    await interactionGuardMiddleware(ctx, next, deps);

    expect(next).not.toHaveBeenCalled();
    expect(ctx.reply).toHaveBeenCalledWith(t("inline.blocked.command_not_allowed"));
  });

  it("shows permission-specific message for blocked text", async () => {
    startInteractionForTest(deps.interactionManager, {
      kind: "permission",
      expectedInput: "callback",
    });

    const ctx = createTextContext("hello");
    const next: NextFunction = vi.fn().mockResolvedValue(undefined);

    await interactionGuardMiddleware(ctx, next, deps);

    expect(next).not.toHaveBeenCalled();
    expect(ctx.reply).toHaveBeenCalledWith(t("permission.blocked.expected_reply"));
  });

  it("shows permission-specific message for disallowed command", async () => {
    startInteractionForTest(deps.interactionManager, {
      kind: "permission",
      expectedInput: "callback",
      allowedCommands: ["/status"],
    });

    const ctx = createTextContext("/new");
    const next: NextFunction = vi.fn().mockResolvedValue(undefined);

    await interactionGuardMiddleware(ctx, next, deps);

    expect(next).not.toHaveBeenCalled();
    expect(ctx.reply).toHaveBeenCalledWith(t("permission.blocked.command_not_allowed"));
  });

  it("shows rename-specific message for disallowed command", async () => {
    startInteractionForTest(deps.interactionManager, {
      kind: "rename",
      expectedInput: "text",
      allowedCommands: ["/status"],
    });

    const ctx = createTextContext("/new");
    const next: NextFunction = vi.fn().mockResolvedValue(undefined);

    await interactionGuardMiddleware(ctx, next, deps);

    expect(next).not.toHaveBeenCalled();
    expect(ctx.reply).toHaveBeenCalledWith(t("rename.blocked.command_not_allowed"));
  });

  it("blocks voice input while rename interaction expects text", async () => {
    startInteractionForTest(deps.interactionManager, {
      kind: "rename",
      expectedInput: "text",
    });

    const ctx = createVoiceContext();
    const next: NextFunction = vi.fn().mockResolvedValue(undefined);

    await interactionGuardMiddleware(ctx, next, deps);

    expect(next).not.toHaveBeenCalled();
    expect(ctx.reply).toHaveBeenCalledWith(t("rename.blocked.expected_name"));
  });

  it("shows question-specific message for blocked text", async () => {
    startInteractionForTest(deps.interactionManager, {
      kind: "question",
      expectedInput: "callback",
    });

    const ctx = createTextContext("hello");
    const next: NextFunction = vi.fn().mockResolvedValue(undefined);

    await interactionGuardMiddleware(ctx, next, deps);

    expect(next).not.toHaveBeenCalled();
    expect(ctx.reply).toHaveBeenCalledWith(t("question.blocked.expected_answer"));
  });

  it("shows question-specific message for disallowed command", async () => {
    startInteractionForTest(deps.interactionManager, {
      kind: "question",
      expectedInput: "callback",
      allowedCommands: ["/status"],
    });

    const ctx = createTextContext("/new");
    const next: NextFunction = vi.fn().mockResolvedValue(undefined);

    await interactionGuardMiddleware(ctx, next, deps);

    expect(next).not.toHaveBeenCalled();
    expect(ctx.reply).toHaveBeenCalledWith(t("question.blocked.command_not_allowed"));
  });

  it("allows task cancel callback while text is expected", async () => {
    startInteractionForTest(deps.interactionManager, {
      kind: "task",
      expectedInput: "text",
    });

    const ctx = createCallbackContext("task:cancel");
    const next: NextFunction = vi.fn().mockResolvedValue(undefined);

    await interactionGuardMiddleware(ctx, next, deps);

    expect(next).toHaveBeenCalledTimes(1);
    expect(ctx.answerCallbackQuery).not.toHaveBeenCalled();
  });

  it("shows task-specific message for disallowed command", async () => {
    startInteractionForTest(deps.interactionManager, {
      kind: "task",
      expectedInput: "text",
      allowedCommands: ["/status"],
    });

    const ctx = createTextContext("/new");
    const next: NextFunction = vi.fn().mockResolvedValue(undefined);

    await interactionGuardMiddleware(ctx, next, deps);

    expect(next).not.toHaveBeenCalled();
    expect(ctx.reply).toHaveBeenCalledWith(t("task.blocked.command_not_allowed"));
  });

  it("blocks disallowed command while busy with generic blocked message", async () => {
    deps.foregroundSessionState.markBusy("session-1", "D:\\Projects\\Repo");

    const ctx = createTextContext("/new");
    const next: NextFunction = vi.fn().mockResolvedValue(undefined);

    await interactionGuardMiddleware(ctx, next, deps);

    expect(next).not.toHaveBeenCalled();
    expect(ctx.reply).toHaveBeenCalledWith(t("bot.session_busy"));
  });

  it("blocks plain text while busy and suggests the queue when it is disabled", async () => {
    deps.foregroundSessionState.markBusy("session-1", "D:\\Projects\\Repo");

    const ctx = createTextContext("hello");
    const next: NextFunction = vi.fn().mockResolvedValue(undefined);

    await interactionGuardMiddleware(ctx, next, deps);

    expect(next).not.toHaveBeenCalled();
    expect(ctx.reply).toHaveBeenCalledWith(
      `${t("bot.session_busy")} ${t("queue.disabled_hint")}`,
    );
  });

  it("passes queued media to its handler while busy", async () => {
    vi.spyOn(settingsStore, "getPromptQueueMode").mockReturnValue("queue");
    deps.foregroundSessionState.markBusy("session-1", "D:\\Projects\\Repo");
    const ctx = {
      chat: { id: 1 },
      message: { photo: [{ file_id: "photo-file-id" }] },
      reply: vi.fn().mockResolvedValue(undefined),
    } as unknown as Context;
    const next: NextFunction = vi.fn().mockResolvedValue(undefined);

    await interactionGuardMiddleware(ctx, next, deps);

    expect(next).toHaveBeenCalledTimes(1);
    expect(ctx.reply).not.toHaveBeenCalled();
  });

  it("does not pass media through a blocking interaction to the queue", async () => {
    vi.spyOn(settingsStore, "getPromptQueueMode").mockReturnValue("queue");
    deps.foregroundSessionState.markBusy("session-1", "D:\\Projects\\Repo");
    startInteractionForTest(deps.interactionManager, { kind: "permission", expectedInput: "callback" });
    const ctx = createVoiceContext();
    const next: NextFunction = vi.fn().mockResolvedValue(undefined);

    await interactionGuardMiddleware(ctx, next, deps);

    expect(next).not.toHaveBeenCalled();
    expect(ctx.reply).toHaveBeenCalledWith(t("permission.blocked.expected_reply"));
  });

  it("does not suggest the queue for a reply keyboard button pressed while busy", async () => {
    deps.foregroundSessionState.markBusy("session-1", "D:\\Projects\\Repo");

    const ctx = createTextContext("🧠 openrouter\nopenai/gpt-4o");
    const next: NextFunction = vi.fn().mockResolvedValue(undefined);

    await interactionGuardMiddleware(ctx, next, deps);

    expect(next).not.toHaveBeenCalled();
    expect(ctx.reply).toHaveBeenCalledWith(t("bot.session_busy"));
  });

  it("passes through after on-demand reconciliation clears stale busy state", async () => {
    deps.foregroundSessionState.markBusy("session-1", "D:\\Projects\\Repo");
    mocked.reconcileForegroundBusyStateMock.mockImplementationOnce(async () => {
      deps.foregroundSessionState.markIdle("session-1");
    });

    const ctx = createTextContext("hello");
    const next: NextFunction = vi.fn().mockResolvedValue(undefined);

    await interactionGuardMiddleware(ctx, next, deps);

    expect(mocked.reconcileForegroundBusyStateMock).toHaveBeenCalledTimes(1);
    expect(mocked.reconcileForegroundBusyStateMock).toHaveBeenCalledWith(deps);
    expect(next).toHaveBeenCalledTimes(1);
    expect(ctx.reply).not.toHaveBeenCalled();
  });

  it("keeps blocking after on-demand reconciliation leaves state busy", async () => {
    deps.foregroundSessionState.markBusy("session-1", "D:\\Projects\\Repo");

    const ctx = createTextContext("hello");
    const next: NextFunction = vi.fn().mockResolvedValue(undefined);

    await interactionGuardMiddleware(ctx, next, deps);

    expect(mocked.reconcileForegroundBusyStateMock).toHaveBeenCalledTimes(1);
    expect(next).not.toHaveBeenCalled();
    expect(ctx.reply).toHaveBeenCalledWith(expect.stringContaining(t("bot.session_busy")));
  });

  it("blocks callback while busy without active question or permission", async () => {
    deps.foregroundSessionState.markBusy("session-1", "D:\\Projects\\Repo");

    const ctx = createCallbackContext("project:123");
    const next: NextFunction = vi.fn().mockResolvedValue(undefined);

    await interactionGuardMiddleware(ctx, next, deps);

    expect(next).not.toHaveBeenCalled();
    expect(ctx.answerCallbackQuery).toHaveBeenCalledWith({
      text: t("bot.session_busy"),
    });
  });

  it("allows abort, detach, status, help, and opencode_stop while busy", async () => {
    deps.foregroundSessionState.markBusy("session-1", "D:\\Projects\\Repo");

    for (const command of ["/abort", "/detach", "/status", "/help", "/opencode_stop"]) {
      const ctx = createTextContext(command);
      const next: NextFunction = vi.fn().mockResolvedValue(undefined);

      await interactionGuardMiddleware(ctx, next, deps);

      expect(next).toHaveBeenCalledTimes(1);
      expect(ctx.reply).not.toHaveBeenCalled();
    }
  });

  it("allows active question callback while busy", async () => {
    deps.foregroundSessionState.markBusy("session-1", "D:\\Projects\\Repo");
    startInteractionForTest(deps.interactionManager, {
      kind: "question",
      expectedInput: "mixed",
    });

    const ctx = createCallbackContext("question:select:0:1");
    const next: NextFunction = vi.fn().mockResolvedValue(undefined);

    await interactionGuardMiddleware(ctx, next, deps);

    expect(next).toHaveBeenCalledTimes(1);
    expect(ctx.answerCallbackQuery).not.toHaveBeenCalled();
  });

  it("allows active permission callback while busy", async () => {
    deps.foregroundSessionState.markBusy("session-1", "D:\\Projects\\Repo");
    startInteractionForTest(deps.interactionManager, {
      kind: "permission",
      expectedInput: "callback",
    });

    const ctx = createCallbackContext("permission:allow:1");
    const next: NextFunction = vi.fn().mockResolvedValue(undefined);

    await interactionGuardMiddleware(ctx, next, deps);

    expect(next).toHaveBeenCalledTimes(1);
    expect(ctx.answerCallbackQuery).not.toHaveBeenCalled();
  });

  it("queues a photo-only rich prompt while busy without downloading", async () => {
    mocked.getPromptQueueMode.mockReturnValue("queue");
    deps.foregroundSessionState.markBusy("session-1", "D:\\Projects\\Repo");
    const ctx = createTextContext("");
    setIncomingPrompt(
      ctx,
      createIncomingPrompt("", {
        photos: [{ fileId: "photo-1", filename: "rich.jpg", source: "rich", fileSize: 512 }],
      }),
    );
    const next: NextFunction = vi.fn().mockResolvedValue(undefined);

    await interactionGuardMiddleware(ctx, next, deps);

    expect(next).not.toHaveBeenCalled();
    expect(promptQueue.list()).toEqual([
      expect.objectContaining({
        text: "",
        photos: [{ fileId: "photo-1", filename: "rich.jpg", source: "rich", fileSize: 512 }],
        mediaBytes: 512,
      }),
    ]);
    expect(ctx.reply).toHaveBeenCalledWith(
      t("queue.added", { count: "1", max: String(MAX_QUEUED_PROMPTS) }),
      expect.anything(),
    );
  });

  it("rejects a rich photo prompt with an unknown media size while busy", async () => {
    mocked.getPromptQueueMode.mockReturnValue("queue");
    deps.foregroundSessionState.markBusy("session-1", "D:\\Projects\\Repo");
    const ctx = createTextContext("");
    setIncomingPrompt(
      ctx,
      createIncomingPrompt("", {
        photos: [{ fileId: "photo-1", filename: "rich.jpg", source: "rich" }],
      }),
    );
    const next: NextFunction = vi.fn().mockResolvedValue(undefined);

    await interactionGuardMiddleware(ctx, next, deps);

    expect(next).not.toHaveBeenCalled();
    expect(promptQueue.size()).toBe(0);
    expect(ctx.reply).toHaveBeenCalledWith(
      t("queue.media_limit", { maxSizeMb: "20" }),
      expect.anything(),
    );
  });

  it("rejects a rich photo aggregate above the media limit while busy", async () => {
    mocked.getPromptQueueMode.mockReturnValue("queue");
    deps.foregroundSessionState.markBusy("session-1", "D:\\Projects\\Repo");
    const ctx = createTextContext("");
    setIncomingPrompt(
      ctx,
      createIncomingPrompt("", {
        photos: [
          {
            fileId: "photo-1",
            filename: "first.jpg",
            source: "rich",
            fileSize: MAX_QUEUED_MEDIA_BYTES,
          },
          { fileId: "photo-2", filename: "second.jpg", source: "rich", fileSize: 1 },
        ],
      }),
    );
    const next: NextFunction = vi.fn().mockResolvedValue(undefined);

    await interactionGuardMiddleware(ctx, next, deps);

    expect(next).not.toHaveBeenCalled();
    expect(promptQueue.mediaSize()).toBe(0);
    expect(ctx.reply).toHaveBeenCalledWith(
      t("queue.media_limit", { maxSizeMb: "20" }),
      expect.anything(),
    );
  });

  it("rejects a rich prompt when the queue is full", async () => {
    mocked.getPromptQueueMode.mockReturnValue("queue");
    deps.foregroundSessionState.markBusy("session-1", "D:\\Projects\\Repo");
    for (let index = 0; index < MAX_QUEUED_PROMPTS; index++) {
      promptQueue.add(createIncomingPrompt(`queued ${index}`));
    }
    const ctx = createTextContext("overflow");
    setIncomingPrompt(ctx, createIncomingPrompt("overflow"));
    const next: NextFunction = vi.fn().mockResolvedValue(undefined);

    await interactionGuardMiddleware(ctx, next, deps);

    expect(next).not.toHaveBeenCalled();
    expect(promptQueue.size()).toBe(MAX_QUEUED_PROMPTS);
    expect(ctx.reply).toHaveBeenCalledWith(
      t("queue.full", { max: String(MAX_QUEUED_PROMPTS) }),
      expect.anything(),
    );
  });
});
