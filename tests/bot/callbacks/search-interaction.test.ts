import { InlineKeyboard, type Context } from "grammy";
import { describe, expect, it, vi } from "vitest";
import { InteractionManager } from "../../../src/app/managers/interaction-manager.js";
import {
  handleSearchCancel,
  observeSearchResultsTap,
  runSearchQuery,
  showSearchPrompt,
  type SearchFlow,
} from "../../../src/bot/callbacks/search-interaction.js";
import { SUPPORTED_LOCALES, t } from "../../../src/i18n/index.js";
import { deferred } from "../../helpers/deferred.js";
import { startInteractionForTest } from "../../helpers/interaction.js";

const chat = { id: 42 };
const flow = "project-search";
const action = "projects:search:cancel";

function fixture(searchFlow: SearchFlow = flow) {
  const deps = { interactionManager: new InteractionManager() };
  const reply = vi.fn().mockResolvedValue({ message_id: 10, chat });
  const api = {
    deleteMessage: vi.fn().mockResolvedValue(true),
    editMessageReplyMarkup: vi.fn().mockResolvedValue(true),
  };
  const ctx = { reply, api } as unknown as Context;
  const load = vi.fn().mockResolvedValue({
    text: "Results",
    keyboard: new InlineKeyboard().text(t("projects.search.cancel"), action),
    metadata: {},
  });
  return {
    deps,
    reply,
    api,
    load,
    start: () => showSearchPrompt(ctx, deps, searchFlow),
    search: () => runSearchQuery(ctx, deps, searchFlow, "app", "projects.fetch_error", load),
  };
}

function cancelContext(messageId: number, chatId = chat.id) {
  return {
    callbackQuery: { data: action, message: { message_id: messageId, chat: { id: chatId } } },
    answerCallbackQuery: vi.fn().mockResolvedValue(true),
    deleteMessage: vi.fn().mockResolvedValue(true),
  };
}

describe("search cancellation and message ownership", () => {
  it("deletes only the results on Cancel and leaves the old prompt as inactive history", async () => {
    const { deps, reply, api, start, search } = fixture();
    await start();
    reply.mockResolvedValueOnce({ message_id: 11, chat });
    await search();
    const cancel = cancelContext(11);
    await handleSearchCancel(cancel as never, deps);

    expect(cancel.deleteMessage).toHaveBeenCalledOnce();
    expect(cancel.answerCallbackQuery).toHaveBeenCalledWith({ text: t("common.cancelled") });
    expect(api.deleteMessage).not.toHaveBeenCalled();
    expect(api.editMessageReplyMarkup).toHaveBeenLastCalledWith(chat.id, 10);
    expect(reply).toHaveBeenCalledTimes(2);
    expect(deps.interactionManager.getSnapshot()).toBeNull();
    await expect(search()).resolves.toBe(false);
  });

  it("keeps the query cancellable while bare results are in flight, then deletes the late results", async () => {
    const { deps, reply, api, start, search } = fixture();
    await start();
    const outgoing = deferred<{ message_id: number; chat: typeof chat }>();
    const sending = deferred<void>();
    reply.mockImplementationOnce(() => {
      sending.resolve();
      return outgoing.promise;
    });
    const query = search();
    await sending.promise;
    expect(reply).toHaveBeenLastCalledWith("Results");

    const cancel = cancelContext(10);
    await handleSearchCancel(cancel as never, deps);
    outgoing.resolve({ message_id: 11, chat });
    await query;

    expect(cancel.answerCallbackQuery).toHaveBeenCalledWith({ text: t("common.cancelled") });
    expect(cancel.deleteMessage).toHaveBeenCalledOnce();
    expect(api.deleteMessage).toHaveBeenCalledExactlyOnceWith(chat.id, 11);
    expect(api.editMessageReplyMarkup).not.toHaveBeenCalled();
    expect(deps.interactionManager.getSnapshot()).toBeNull();
  });

  it("rejects old or wrong-chat prompt taps and accepts results Cancel even before the keyboard edit returns", async () => {
    const { deps, reply, api, start, search } = fixture();
    await start();
    reply.mockResolvedValueOnce({ message_id: 11, chat });
    const edit = deferred<boolean>();
    const editing = deferred<void>();
    api.editMessageReplyMarkup.mockImplementationOnce(() => {
      editing.resolve();
      return edit.promise;
    });
    const query = search();
    await editing.promise;

    for (const stale of [cancelContext(10), cancelContext(11, 99)]) {
      await handleSearchCancel(stale as never, deps);
      expect(stale.answerCallbackQuery).toHaveBeenCalledWith({
        text: t("inline.inactive_callback"),
        show_alert: true,
      });
      expect(stale.deleteMessage).not.toHaveBeenCalled();
    }
    const cancel = cancelContext(11);
    cancel.deleteMessage.mockRejectedValueOnce(new Error("Cannot delete"));
    await handleSearchCancel(cancel as never, deps);
    edit.resolve(true);
    await query;
    expect(api.editMessageReplyMarkup).toHaveBeenLastCalledWith(chat.id, 10);
    expect(cancel.answerCallbackQuery).toHaveBeenCalledWith({ text: t("common.cancelled") });
    expect(deps.interactionManager.getSnapshot()).toBeNull();

    await handleSearchCancel(cancel as never, deps);
    expect(cancel.answerCallbackQuery).toHaveBeenLastCalledWith({
      text: t("inline.inactive_callback"),
      show_alert: true,
    });
    expect(cancel.deleteMessage).toHaveBeenCalledOnce();
  });

  it.each(["question", "permission", "new search"] as const)(
    "does not let an old query prompt cancel a %s",
    async (replacement) => {
      const { deps, reply, start } = fixture();
      await start();
      if (replacement === "new search") {
        reply.mockResolvedValueOnce({ message_id: 11, chat });
        await start();
      } else {
        startInteractionForTest(deps.interactionManager, {
          kind: replacement,
          expectedInput: "callback",
        });
      }
      const before = deps.interactionManager.getSnapshot();
      const cancel = cancelContext(10);
      await handleSearchCancel(cancel as never, deps);
      expect(cancel.answerCallbackQuery).toHaveBeenCalledWith({
        text: t("inline.inactive_callback"),
        show_alert: true,
      });
      expect(cancel.deleteMessage).not.toHaveBeenCalled();
      expect(deps.interactionManager.getSnapshot()).toEqual(before);
    },
  );

  it.each(["question", "permission"] as const)(
    "removes results whose keyboard finishes publishing after a %s replaces the search",
    async (kind) => {
      const { deps, reply, api, start, search } = fixture();
      await start();
      reply.mockResolvedValueOnce({ message_id: 11, chat });
      const edit = deferred<boolean>();
      const editing = deferred<void>();
      api.editMessageReplyMarkup.mockImplementationOnce(() => {
        editing.resolve();
        return edit.promise;
      });
      const query = search();
      await editing.promise;
      startInteractionForTest(deps.interactionManager, { kind, expectedInput: "callback" });
      const replacement = deps.interactionManager.getSnapshot();
      edit.resolve(true);
      await query;

      expect(api.deleteMessage).toHaveBeenCalledExactlyOnceWith(chat.id, 11);
      expect(deps.interactionManager.getSnapshot()).toEqual(replacement);
    },
  );

  it("preserves results already used for a catalog confirmation when the keyboard call returns late", async () => {
    const { deps, reply, api, start, search } = fixture("commands-search");
    await start();
    reply.mockResolvedValueOnce({ message_id: 11, chat });
    const edit = deferred<boolean>();
    const editing = deferred<void>();
    api.editMessageReplyMarkup.mockImplementationOnce(() => {
      editing.resolve();
      return edit.promise;
    });
    const query = search();
    await editing.promise;

    observeSearchResultsTap({
      callbackQuery: { data: "commands:search:result:0", message: { message_id: 11, chat } },
    } as never, deps);
    deps.interactionManager.transition({
      expectedInput: "mixed",
      metadata: { flow: "commands", stage: "confirm", messageId: 11 },
    });
    edit.resolve(true);
    await query;

    expect(api.deleteMessage).not.toHaveBeenCalled();
    expect(deps.interactionManager.getSnapshot()?.metadata.stage).toBe("confirm");
  });

  it("ends the search with the existing error if publishing the results keyboard fails", async () => {
    const { deps, reply, api, start, search } = fixture();
    await start();
    reply.mockResolvedValueOnce({ message_id: 11, chat });
    api.editMessageReplyMarkup.mockRejectedValueOnce(new Error("Cannot publish results keyboard"));

    await search();

    expect(api.deleteMessage).toHaveBeenCalledExactlyOnceWith(chat.id, 11);
    expect(reply).toHaveBeenLastCalledWith(t("projects.fetch_error"));
    expect(api.editMessageReplyMarkup).toHaveBeenLastCalledWith(chat.id, 10);
    expect(deps.interactionManager.getSnapshot()).toBeNull();
  });

  it("keeps the query cancellable before a results keyboard error notice is sent", async () => {
    const { deps, reply, api, start, search } = fixture();
    await start();
    reply.mockResolvedValueOnce({ message_id: 11, chat });
    api.editMessageReplyMarkup.mockRejectedValueOnce(new Error("Cannot publish results keyboard"));
    const deletion = deferred<boolean>();
    const deleting = deferred<void>();
    api.deleteMessage.mockImplementationOnce(() => {
      deleting.resolve();
      return deletion.promise;
    });
    const query = search();
    await deleting.promise;

    const cancel = cancelContext(10);
    await handleSearchCancel(cancel as never, deps);
    deletion.resolve(true);
    await query;

    expect(cancel.answerCallbackQuery).toHaveBeenCalledWith({ text: t("common.cancelled") });
    expect(cancel.deleteMessage).toHaveBeenCalledOnce();
    expect(api.editMessageReplyMarkup).toHaveBeenCalledTimes(1);
    expect(reply).not.toHaveBeenCalledWith(t("projects.fetch_error"));
    expect(deps.interactionManager.getSnapshot()).toBeNull();
  });

  it("uses localized Cancel for project and session fallback dictionaries", () => {
    for (const locale of SUPPORTED_LOCALES) {
      if (["en", "ru", "ja", "pl"].includes(locale)) continue;
      const cancel = t("inline.button.cancel", undefined, locale);
      expect(t("projects.search.cancel", undefined, locale)).toBe(cancel);
      expect(t("sessions.search.cancel", undefined, locale)).toBe(cancel);
      expect(cancel).not.toBe(t("inline.button.cancel", undefined, "en"));
    }
  });
});
