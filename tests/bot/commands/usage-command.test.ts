import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Bot } from "grammy";
import type { Update, UserFromGetMe } from "grammy/types";
import { describe, expect, it, vi } from "vitest";
import { deferred } from "../../helpers/deferred.js";
import { startInteractionForTest } from "../../helpers/interaction.js";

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

async function setup(version: "v1" | "v2" = "v2", localCommandDirectory?: string) {
  vi.stubEnv("OPENCODE_SERVER_VERSION", version);
  vi.stubEnv("BOT_LOCALE", "en");
  vi.resetModules();

  const { config } = await import("../../../src/config.js");
  const { t } = await import("../../../src/i18n/index.js");
  const { createTestAppContainer } = await import("../../helpers/app-container.js");
  const { ensureCommandsInitialized, registerCommandRouter } =
    await import("../../../src/bot/routers/command-router.js");
  const { interactionGuardMiddleware } =
    await import("../../../src/bot/middleware/interaction-guard.js");
  const { unknownCommandMiddleware } =
    await import("../../../src/bot/middleware/unknown-command.js");
  const { BUILT_IN_COMMAND_NAMES } = await import("../../../src/bot/commands/definitions.js");
  const { LocalCommandRegistry } =
    await import("../../../src/app/services/local-command-registry.js");
  const localCommandRegistry = localCommandDirectory
    ? await LocalCommandRegistry.load({
        directoryPath: localCommandDirectory,
        builtInCommands: BUILT_IN_COMMAND_NAMES,
      })
    : LocalCommandRegistry.empty();
  const container = createTestAppContainer();
  const chatId = config.telegram.allowedUserId;
  const bot = new Bot("test-token", { botInfo: BOT_INFO });
  const apiCalls = vi.fn<(method: string, payload: unknown) => void>();
  const fetchMock = vi
    .fn<typeof fetch>()
    .mockImplementation(async () => Response.json({ data: null }));
  vi.stubGlobal("fetch", fetchMock);
  bot.api.config.use(async (_prev, method, payload) => {
    apiCalls(method, payload);
    return { ok: true, result: { message_id: 1 } } as never;
  });
  bot.use((ctx, next) => ensureCommandsInitialized(ctx, next, localCommandRegistry));
  bot.use((ctx, next) =>
    interactionGuardMiddleware(ctx, next, { ...container, localCommandRegistry }),
  );
  registerCommandRouter(bot, { container, localCommandRegistry });
  bot.use(unknownCommandMiddleware);

  let updateId = 0;
  const send = async (text: string) => {
    updateId++;
    await bot.handleUpdate({
      update_id: updateId,
      message: {
        message_id: updateId,
        date: 1,
        from: { id: chatId, is_bot: false, first_name: "User" },
        chat: { id: chatId, type: "private", first_name: "User" },
        text,
        entities: [{ type: "bot_command", offset: 0, length: text.split(" ")[0]!.length }],
      },
    } satisfies Update);
  };
  const replies = () =>
    apiCalls.mock.calls
      .filter(([method]) => method === "sendMessage")
      .map(([, payload]) => payload);
  const waitForReplies = (count: number) => vi.waitFor(() => expect(replies()).toHaveLength(count));
  return {
    apiCalls,
    chatId,
    container,
    fetchMock,
    localCommandRegistry,
    replies,
    send,
    t,
    waitForReplies,
  };
}

describe("/usage command routing and replies", () => {
  it.each(["v1", "v2"] as const)(
    "uses the %s command registry for menu, help and dispatch",
    async (version) => {
      const { apiCalls, fetchMock, replies, send, t, waitForReplies } = await setup(version);
      await send("/help");
      await send("/usage");
      await waitForReplies(2);

      const [, menu] = apiCalls.mock.calls.find(([method]) => method === "setMyCommands")!;
      const usage = { command: "usage", description: "Show OpenCode Go usage limits" };
      if (version === "v2") {
        expect(menu).toEqual(
          expect.objectContaining({ commands: expect.arrayContaining([usage]) }),
        );
        expect(replies()[0]).toMatchObject({ text: expect.stringContaining("/usage") });
        expect(replies()[1]).toMatchObject({ text: t("usage.unavailable") });
        expect(fetchMock).toHaveBeenCalledOnce();
      } else {
        expect(menu).toEqual(
          expect.objectContaining({ commands: expect.not.arrayContaining([usage]) }),
        );
        expect(replies()[0]).toMatchObject({ text: expect.not.stringContaining("/usage") });
        expect(replies()[1]).toMatchObject({
          text: t("bot.unknown_command", { command: "/usage" }),
        });
        expect(fetchMock).not.toHaveBeenCalled();
      }
    },
  );

  it("ignores arguments and sends each fresh snapshot as one plain, normally notifying reply", async () => {
    const { chatId, fetchMock, replies, send, waitForReplies } = await setup();
    const meter = { percent: 5, limited: false, resetsAt: 0 };
    for (const percent of [5, 15]) {
      fetchMock.mockResolvedValueOnce(
        Response.json({
          data: {
            workspace: { name: "[Team]_*", usageURL: "https://example.test/usage" },
            go: { rolling: { ...meter, percent }, weekly: meter, monthly: meter },
          },
        }),
      );
    }

    await send("/usage ignored arguments");
    await waitForReplies(1);
    await send("/usage");
    await waitForReplies(2);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(replies()).toEqual(
      [5, 15].map((percent) => ({
        chat_id: chatId,
        text: `OpenCode Go\nWorkspace: [Team]_*\n5 hours: ${percent}% · resets soon\nWeekly: 5% · resets soon\nMonthly: 5% · resets soon`,
      })),
    );
  });

  it("replies with a localized error for server failure and still handles the next command", async () => {
    const { chatId, fetchMock, replies, send, t, waitForReplies } = await setup();
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 503 }));

    await send("/usage");
    await waitForReplies(1);
    await send("/usage");
    await waitForReplies(2);
    expect(replies()).toEqual([
      { chat_id: chatId, text: t("usage.error") },
      { chat_id: chatId, text: t("usage.unavailable") },
    ]);
  });

  it.each(["idle", "busy", "compacting"] as const)(
    "allows /usage during an interaction when %s and leaves the interaction active",
    async (state) => {
      const { container, fetchMock, replies, send, t, waitForReplies } = await setup();
      startInteractionForTest(container.interactionManager, {
        kind: "question",
        expectedInput: "mixed",
      });
      const before = container.interactionManager.getSnapshot();
      if (state === "busy") container.foregroundSessionState.markBusy("session-1", "repo");
      if (state === "compacting")
        vi.spyOn(container.manualCompaction, "isActive").mockReturnValue(true);

      await send("/usage");
      await waitForReplies(1);

      expect(fetchMock).toHaveBeenCalledOnce();
      expect(replies()).toEqual([expect.objectContaining({ text: t("usage.unavailable") })]);
      expect(container.interactionManager.getSnapshot()).toEqual(before);
    },
  );

  it("keeps the existing restriction for an idle search that blocks /status", async () => {
    const { container, fetchMock, replies, send, t } = await setup();
    container.interactionManager.start({
      kind: "custom",
      expectedInput: "text",
      allowedCommands: [],
      metadata: { flow: "commands-search", stage: "input", token: Symbol("search") },
    });
    const before = container.interactionManager.getSnapshot();

    await send("/usage");

    expect(fetchMock).not.toHaveBeenCalled();
    expect(replies()).toEqual([
      expect.objectContaining({
        text: t("interaction.blocked.command_not_allowed"),
      }),
    ]);
    expect(container.interactionManager.getSnapshot()).toEqual(before);
  });

  it("can process the next sequential update while a usage request is still in flight", async () => {
    const { fetchMock, replies, send, t, waitForReplies } = await setup();
    const request = deferred<Response>();
    fetchMock.mockReturnValueOnce(request.promise);
    const updateFinished = vi.fn();
    const update = send("/usage").then(updateFinished);

    try {
      await vi.waitFor(() => expect(updateFinished).toHaveBeenCalledOnce());
      await send("/help");
      expect(replies()).toEqual([
        expect.objectContaining({ text: expect.stringContaining("/help") }),
      ]);
    } finally {
      request.resolve(Response.json({ data: null }));
      await update;
    }

    await waitForReplies(2);
    expect(replies()[1]).toMatchObject({ text: t("usage.unavailable") });
  });

  it("isolates a Telegram send failure from the active interaction", async () => {
    const { apiCalls, container, send } = await setup();
    const { logger } = await import("../../../src/utils/logger.js");
    const logError = vi.spyOn(logger, "error");
    const failure = new Error("Telegram is unreachable");
    apiCalls.mockImplementation((method) => {
      if (method === "sendMessage") throw failure;
    });
    startInteractionForTest(container.interactionManager, {
      kind: "question",
      expectedInput: "mixed",
    });
    const before = container.interactionManager.getSnapshot();

    await send("/usage");

    await vi.waitFor(() => {
      expect(logError).toHaveBeenCalledWith("[safeBackgroundTask] bot.usage failed:", failure);
    });
    expect(container.interactionManager.getSnapshot()).toEqual(before);
  });

  it("does not grant the built-in allowance to a typed /usage on V1", async () => {
    const { container, fetchMock, replies, send, t } = await setup("v1");
    startInteractionForTest(container.interactionManager, {
      kind: "question",
      expectedInput: "mixed",
    });

    await send("/usage");

    expect(replies()).toEqual([
      expect.objectContaining({
        text: t("question.blocked.command_not_allowed"),
      }),
    ]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("retains a V1 local usage command without granting it the built-in allowance", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "otb-usage-local-"));
    try {
      await writeFile(
        path.join(directory, "usage.json"),
        '{"description":"Local usage","exec":"echo local"}',
      );
      const { container, fetchMock, localCommandRegistry, replies, send, t } = await setup(
        "v1",
        directory,
      );
      const execute = vi
        .spyOn(localCommandRegistry, "execute")
        .mockResolvedValue({ kind: "success", text: "local" });

      await send("/usage");
      startInteractionForTest(container.interactionManager, {
        kind: "question",
        expectedInput: "mixed",
      });
      await send("/usage");

      expect(execute).toHaveBeenCalledExactlyOnceWith("usage");
      expect(replies()).toEqual([
        expect.objectContaining({ text: "local" }),
        expect.objectContaining({ text: t("question.blocked.command_not_allowed") }),
      ]);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
