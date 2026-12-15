import { beforeEach, describe, expect, it, vi } from "vitest";
import { Bot, type Context } from "grammy";
import type { RichBlock, Update, UserFromGetMe } from "grammy/types";
import { config } from "../../src/config.js";
import { t } from "../../src/i18n/index.js";
import { promptQueue } from "../../src/app/managers/prompt-queue-manager.js";
import { promptHandover } from "../../src/app/managers/prompt-handover-manager.js";
import { createIncomingPrompt } from "../../src/app/types/prompt.js";
import type { AppContainer } from "../../src/app/bootstrap/app-container.js";

const mocked = vi.hoisted(() => ({
  queuePromptForMerging: vi.fn(),
  handleQuestionTextAnswer: vi.fn(),
  handleTaskTextInput: vi.fn(),
  handleModelSearchTextInput: vi.fn(),
  handleRenameTextAnswer: vi.fn(),
  handleCatalogTextArguments: vi.fn(),
  statusCommand: vi.fn(),
  getPromptQueueMode: vi.fn(),
  getCurrentSession: vi.fn(),
}));

vi.mock("../../src/bot/handlers/message-merger.js", () => ({
  queuePromptForMerging: mocked.queuePromptForMerging,
  flushPendingPrompt: vi.fn(),
  __resetMessageMergerForTests: vi.fn(),
}));

vi.mock("../../src/bot/callbacks/question-callback-handler.js", () => ({
  handleQuestionTextAnswer: mocked.handleQuestionTextAnswer,
}));

vi.mock("../../src/bot/commands/task-command.js", () => ({
  handleTaskTextInput: mocked.handleTaskTextInput,
  taskCommand: vi.fn(),
}));

vi.mock("../../src/bot/callbacks/model-selection-callback-handler.js", () => ({
  handleModelSearchTextInput: mocked.handleModelSearchTextInput,
}));

vi.mock("../../src/bot/callbacks/rename-callback-handler.js", () => ({
  handleRenameTextAnswer: mocked.handleRenameTextAnswer,
}));

vi.mock("../../src/bot/handlers/text-message-handler.js", () => ({
  handleCatalogTextArguments: mocked.handleCatalogTextArguments,
}));

vi.mock("../../src/bot/commands/status-command.js", () => ({
  statusCommand: mocked.statusCommand,
}));

vi.mock("../../src/app/stores/settings-store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/app/stores/settings-store.js")>();
  return {
    ...actual,
    getPromptQueueMode: mocked.getPromptQueueMode,
    getCurrentSession: mocked.getCurrentSession,
  };
});

import { initializePromptQueueDispatch } from "../../src/bot/handlers/prompt-queue-dispatch.js";
import { normalizeRichMessage } from "../../src/bot/handlers/rich-message-handler.js";
import { interactionGuardMiddleware } from "../../src/bot/middleware/interaction-guard.js";
import { registerCommandRouter } from "../../src/bot/routers/command-router.js";
import { registerMessageRouter } from "../../src/bot/routers/message-router.js";
import { createTestAppContainer } from "../helpers/app-container.js";

const BOT_INFO: UserFromGetMe = {
  id: 1,
  is_bot: true,
  first_name: "Test",
  username: "test_bot",
  can_join_groups: false,
  can_read_all_group_messages: false,
  supports_inline_queries: false,
  can_connect_to_business: false,
  has_main_web_app: false,
  has_topics_enabled: false,
  allows_users_to_create_topics: false,
  can_manage_bots: false,
  supports_join_request_queries: false,
};

interface RoutingBot {
  bot: Bot<Context>;
  replies: string[];
}

function createRoutingBot(): RoutingBot {
  const replies: string[] = [];
  const bot = new Bot<Context>("test-token", {
    botInfo: BOT_INFO,
  });
  bot.api.config.use(async (_prev, method, payload) => {
    if (method === "sendMessage" && payload && typeof payload === "object" && "text" in payload) {
      replies.push(String(payload.text));
    }
    const stubResponse = { ok: true as const, result: { message_id: 1 } };
    return stubResponse as never;
  });
  bot.on("message:rich_message", normalizeRichMessage);
  const routedContainer: AppContainer = {
    ...container,
    ensureEventSubscription: vi.fn(),
    setTelegramContext: vi.fn(),
    resetRuntimeStreams: vi.fn(),
  };
  initializePromptQueueDispatch({ ...routedContainer, bot });
  bot.use((ctx, next) => interactionGuardMiddleware(ctx, next, routedContainer));
  registerCommandRouter(bot, { container: routedContainer });
  registerMessageRouter(bot, { container: routedContainer });
  return { bot, replies };
}

function richUpdate(blocks: RichBlock[]): Update {
  return {
    update_id: 1,
    message: {
      message_id: 10,
      date: 1,
      chat: { id: config.telegram.allowedUserId, type: "private" as const },
      from: {
        id: config.telegram.allowedUserId,
        is_bot: false,
        first_name: "User",
      },
      rich_message: { blocks },
    },
  } as Update;
}

let container: AppContainer;

beforeEach(() => {
  container = createTestAppContainer();
});

describe("bot/rich-message-routing", () => {
  beforeEach(() => {
    mocked.queuePromptForMerging.mockReset();
    mocked.handleQuestionTextAnswer.mockReset().mockResolvedValue(undefined);
    mocked.handleTaskTextInput.mockReset().mockResolvedValue(false);
    mocked.handleModelSearchTextInput.mockReset().mockResolvedValue(false);
    mocked.handleRenameTextAnswer.mockReset().mockResolvedValue(false);
    mocked.handleCatalogTextArguments.mockReset().mockResolvedValue(false);
    mocked.statusCommand.mockReset().mockResolvedValue(undefined);
    mocked.getPromptQueueMode.mockReset().mockReturnValue("off");
    mocked.getCurrentSession.mockReset().mockReturnValue(undefined);
    promptQueue.__resetForTests();
    promptHandover.__resetForTests();
  });

  it("queues a prompt behind messages handed over at /detach after re-attaching", async () => {
    const session = { id: "ses-1", title: "Session", directory: "D:/repo" };
    const selection = { agent: "build", providerID: "p", modelID: "m" };
    mocked.getPromptQueueMode.mockReturnValue("queue");
    mocked.getCurrentSession.mockReturnValue(session);
    promptHandover.recordDetach(session, selection);
    promptHandover.addPrompt("ses-1", { ...createIncomingPrompt("handed over"), selection });
    const { bot } = createRoutingBot();

    await bot.handleUpdate(richUpdate([{ type: "paragraph", text: "Sent after re-attaching" }]));

    expect(mocked.queuePromptForMerging).not.toHaveBeenCalled();
    expect(promptQueue.list().map((item) => item.text)).toEqual(["Sent after re-attaching"]);
  });

  it("opens the current dashboard, not the agent picker or prompt handler, for an old label", async () => {
    const { bot, replies } = createRoutingBot();
    await bot.handleUpdate(richUpdate([{ type: "paragraph", text: "📋 [Old project] Session Agent" }]));

    expect(replies).toEqual([`📋 ${t("keyboard.no_session")}`, t("dashboard.card.no_project")]);
    expect(mocked.queuePromptForMerging).not.toHaveBeenCalled();
  });

  it("does not refresh the keyboard for its current bracketed label as rich text", async () => {
    const { bot, replies } = createRoutingBot();
    await bot.handleUpdate(richUpdate([{ type: "paragraph", text: "📋 [No project] No session" }]));

    expect(replies).toEqual([t("dashboard.card.no_project")]);
  });

  it("routes a converted rich sentence as an ordinary prompt", async () => {
    const { bot } = createRoutingBot();

    await bot.handleUpdate(
      richUpdate([{ type: "paragraph", text: "How are you feeling today?" }]),
    );

    expect(mocked.queuePromptForMerging).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.objectContaining({ text: "How are you feeling today?" }),
      }),
      expect.objectContaining({
        text: "How are you feeling today?",
        photos: [],
      }),
      expect.anything(),
      expect.any(Number),
    );
  });

  it("routes a slash-prefixed rich message as a known command", async () => {
    const { bot } = createRoutingBot();

    await bot.handleUpdate(richUpdate([{ type: "paragraph", text: "/status" }]));

    expect(mocked.statusCommand).toHaveBeenCalledOnce();
    expect(mocked.queuePromptForMerging).not.toHaveBeenCalled();
  });

  it.each([
    ["input", false],
    ["results", false],
    ["input", true],
    ["results", true],
  ] as const)(
    "does not forward a command entity with a nonzero offset during search %s (compaction: %s)",
    async (stage, compacting) => {
      if (compacting) {
        const session = { id: "ses-1", title: "Session", directory: "/repo" };
        mocked.getCurrentSession.mockReturnValue(session);
        container.manualCompaction.reserve(session);
      }
      container.interactionManager.start({
        kind: "custom",
        expectedInput: stage === "input" ? "text" : "callback",
        allowedCommands: [],
        metadata: { flow: "model-search", stage, token: Symbol("search") },
      });
      const { bot } = createRoutingBot();
      await bot.handleUpdate({
        update_id: 1,
        message: {
          message_id: 10,
          date: 1,
          chat: { id: config.telegram.allowedUserId, type: "private", first_name: "User" },
          from: { id: config.telegram.allowedUserId, is_bot: false, first_name: "User" },
          text: "\u00a0/abort",
          entities: [{ type: "bot_command", offset: 1, length: 6 }],
        },
      });

      expect(mocked.handleModelSearchTextInput).not.toHaveBeenCalled();
      expect(mocked.queuePromptForMerging).not.toHaveBeenCalled();
      expect(container.interactionManager.getSnapshot()?.metadata.stage).toBe(stage);
    },
  );

  it("answers an unknown slash-prefixed rich message", async () => {
    const { bot, replies } = createRoutingBot();

    await bot.handleUpdate(richUpdate([{ type: "paragraph", text: "/not-a-command" }]));

    expect(replies).toContain(t("bot.unknown_command", { command: "/not-a-command" }));
    expect(mocked.queuePromptForMerging).not.toHaveBeenCalled();
  });

  it("keeps an active question from falling through to a prompt", async () => {
    container.questionManager.startQuestions(
      [{ header: "Q", question: "?", options: [] }],
      "req-1", "session-1",
    );
    // A text answer is accepted once the user picked "custom answer".
    container.interactionManager.transition({ expectedInput: "mixed" });
    const { bot } = createRoutingBot();

    await bot.handleUpdate(richUpdate([{ type: "paragraph", text: "an answer" }]));

    expect(mocked.handleQuestionTextAnswer).toHaveBeenCalledOnce();
    expect(mocked.queuePromptForMerging).not.toHaveBeenCalled();
  });

  it("sends empty rich input to rename instead of OpenCode", async () => {
    mocked.handleRenameTextAnswer.mockResolvedValue(true);
    const { bot } = createRoutingBot();

    await bot.handleUpdate(richUpdate([]));

    expect(mocked.handleRenameTextAnswer).toHaveBeenCalledOnce();
    const ctx = mocked.handleRenameTextAnswer.mock.calls[0]?.[0] as Context;
    expect(ctx.message?.text).toBe("");
    expect(mocked.queuePromptForMerging).not.toHaveBeenCalled();
  });

  it("sends empty rich input through task and catalog argument handlers", async () => {
    mocked.handleTaskTextInput.mockResolvedValueOnce(true);
    const { bot } = createRoutingBot();
    await bot.handleUpdate(richUpdate([]));
    expect(mocked.handleTaskTextInput).toHaveBeenCalledOnce();

    mocked.handleTaskTextInput.mockResolvedValueOnce(false);
    mocked.handleCatalogTextArguments.mockResolvedValueOnce(true);
    await bot.handleUpdate(richUpdate([]));
    expect(mocked.handleCatalogTextArguments).toHaveBeenCalledOnce();
    expect(mocked.queuePromptForMerging).not.toHaveBeenCalled();
  });

  it.each([true, false])("refuses rich photos during goal input without accepting their text (hasText=%s)", async (hasText) => {
    container.interactionManager.start({
      kind: "custom", expectedInput: "text", metadata: { flow: "goal", stage: "objective", sessionId: "session-1", directory: "repo" },
    });
    const command = vi.spyOn(container.goalService, "command");
    const { bot, replies } = createRoutingBot();
    await bot.handleUpdate(richUpdate([
      ...(hasText ? [{ type: "paragraph" as const, text: "Fix the tests" }] : []),
      { type: "photo", photo: [{ file_id: "photo-1", file_unique_id: "p", width: 100, height: 100 }] },
    ]));
    expect(replies).toContain(t("interaction.blocked.expected_text"));
    expect(container.interactionManager.getSnapshot()?.metadata.stage).toBe("objective");
    expect(command).not.toHaveBeenCalled();
    expect(mocked.queuePromptForMerging).not.toHaveBeenCalled();
    expect(promptQueue.size()).toBe(0);
  });

  it("sends a photo-only rich prompt through merging without downloading", async () => {
    const { bot } = createRoutingBot();

    await bot.handleUpdate(
      richUpdate([
        {
          type: "photo",
          photo: [
            {
              file_id: "photo-1",
              file_unique_id: "p",
              width: 100,
              height: 100,
              file_size: 512,
            },
          ],
        },
      ]),
    );

    expect(mocked.queuePromptForMerging).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        text: "",
        photos: [expect.objectContaining({ fileId: "photo-1", source: "rich" })],
      }),
      expect.anything(),
      expect.any(Number),
    );
  });

  it("queues a photo-only rich prompt while busy without downloading", async () => {
    mocked.getPromptQueueMode.mockReturnValue("queue");
    container.foregroundSessionState.markBusy("session-1", "D:\\Projects\\Repo");
    const { bot } = createRoutingBot();

    await bot.handleUpdate(
      richUpdate([
        {
          type: "photo",
          photo: [
            {
              file_id: "photo-1",
              file_unique_id: "p",
              width: 100,
              height: 100,
              file_size: 512,
            },
          ],
        },
      ]),
    );

    expect(promptQueue.list()).toEqual([
      expect.objectContaining({
        text: "",
        photos: [expect.objectContaining({ fileId: "photo-1", source: "rich" })],
        mediaBytes: 512,
      }),
    ]);
    expect(mocked.queuePromptForMerging).not.toHaveBeenCalled();
  });

  it("refuses a rich prompt when the queue is disabled", async () => {
    container.foregroundSessionState.markBusy("session-1", "D:\\Projects\\Repo");
    const { bot, replies } = createRoutingBot();

    await bot.handleUpdate(richUpdate([{ type: "paragraph", text: "later" }]));

    expect(promptQueue.size()).toBe(0);
    expect(mocked.queuePromptForMerging).not.toHaveBeenCalled();
    expect(replies.some((text) => text.includes(t("bot.session_busy")))).toBe(true);
  });
});
