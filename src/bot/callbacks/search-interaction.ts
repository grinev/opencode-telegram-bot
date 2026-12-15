import { InlineKeyboard, type Context } from "grammy";
import type { InteractionManager } from "../../app/managers/interaction-manager.js";
import type { InteractionState } from "../../app/types/interaction.js";
import type { I18nKey } from "../../i18n/en.js";
import { t } from "../../i18n/index.js";
import { logger } from "../../utils/logger.js";
import { safeBackgroundTask } from "../../utils/safe-background-task.js";
import { alert, cancelMenu } from "./feedback.js";

const SEARCH_MENUS = {
  "project-search": ["projects:search:cancel", "projects.search.prompt", "projects.search.cancel"],
  "session-search": ["session:search:cancel", "sessions.search.prompt", "sessions.search.cancel"],
  "commands-search": [
    "commands:search:cancel",
    "commands.search.prompt",
    "commands.search.cancel",
  ],
  "skills-search": ["skills:search:cancel", "skills.search.prompt", "skills.search.cancel"],
  "model-search": ["model:search:cancel", "model.search.prompt", "inline.button.cancel"],
} as const satisfies Record<string, readonly [string, I18nKey, I18nKey]>;

export type SearchFlow = keyof typeof SEARCH_MENUS;
export type SearchDeps = { interactionManager: InteractionManager };
type SearchState = Record<string, unknown>;

const searchTextOwner = Symbol("searchTextOwner");
type SearchTextContext = Context & { [searchTextOwner]?: SearchState & { flow: SearchFlow } };

export function bindSearchText(ctx: Context, state: InteractionState | null): void {
  const flow = state?.metadata.flow;
  if (
    state?.kind === "custom" &&
    (state.metadata.stage === "input" || state.metadata.stage === "results") &&
    typeof flow === "string" &&
    Object.hasOwn(SEARCH_MENUS, flow)
  ) {
    (ctx as SearchTextContext)[searchTextOwner] = { ...state.metadata, flow: flow as SearchFlow };
  }
}

export function getSearchTextOwner(ctx: Context): SearchTextContext[typeof searchTextOwner] {
  return (ctx as SearchTextContext)[searchTextOwner];
}

function searchCancelFlow(data: string | undefined): SearchFlow | undefined {
  return (Object.keys(SEARCH_MENUS) as SearchFlow[]).find(
    (flow) => SEARCH_MENUS[flow][0] === data,
  );
}

export function isSearchCancel(data: string | undefined): boolean {
  return searchCancelFlow(data) !== undefined;
}

export function getSearchState(deps: SearchDeps, flow: SearchFlow): SearchState | null {
  const state = deps.interactionManager.getSnapshot();
  return state?.kind === "custom" && state.metadata.flow === flow ? state.metadata : null;
}

export function isSameSearch(deps: SearchDeps, search: SearchState): boolean {
  const current = deps.interactionManager.getSnapshot();
  return (
    current?.kind === "custom" &&
    current.metadata.flow === search.flow &&
    current.metadata.token === search.token &&
    current.metadata.stage === search.stage
  );
}

function markResultsObserved(state: SearchState): void {
  const publication = state.searchPublication;
  if (typeof publication === "object" && publication && "observed" in publication) {
    publication.observed = true;
  }
}

export function observeSearchResultsTap(ctx: Context, deps: SearchDeps): void {
  const state = deps.interactionManager.getSnapshot();
  const message = ctx.callbackQuery?.message;
  if (
    message &&
    state?.kind === "custom" &&
    state.metadata.stage === "results" &&
    state.metadata.messageId === message.message_id &&
    state.metadata.chatId === message.chat.id
  ) {
    markResultsObserved(state.metadata);
  }
}

export async function handleSearchCancel(ctx: Context, deps: SearchDeps): Promise<boolean> {
  const flow = searchCancelFlow(ctx.callbackQuery?.data);
  if (!flow) return false;
  const state = getSearchState(deps, flow);
  const message = ctx.callbackQuery?.message;
  if (
    !message ||
    (state?.stage !== "input" && state?.stage !== "results") ||
    state.messageId !== message.message_id ||
    state.chatId !== message.chat.id
  ) {
    await alert(ctx, "inline.inactive_callback").catch(() => {});
    return true;
  }

  markResultsObserved(state);
  deps.interactionManager.clear("search_cancelled");
  await cancelMenu(ctx);
  return true;
}

async function removeSearchKeyboard(ctx: Context, state: SearchState): Promise<void> {
  if (typeof state.chatId === "number" && typeof state.messageId === "number") {
    await ctx.api.editMessageReplyMarkup(state.chatId, state.messageId).catch((error) => {
      logger.debug("[Search] Could not remove search keyboard:", error);
    });
  }
}

async function deleteLateSearchReply(ctx: Context, chatId: number, messageId: number): Promise<void> {
  try {
    await ctx.api.deleteMessage(chatId, messageId);
  } catch (error) {
    logger.debug("[Search] Could not delete late search reply:", error);
  }
}

export async function showSearchPrompt(
  ctx: Context,
  deps: SearchDeps,
  flow: SearchFlow,
): Promise<void> {
  const [action, promptKey, cancelKey] = SEARCH_MENUS[flow];
  const search = { flow, stage: "input", token: Symbol(flow) };
  deps.interactionManager.start({
    kind: "custom",
    expectedInput: "text",
    ...(flow === "model-search" ? {} : { allowedCommands: [] }),
    metadata: search,
  });

  try {
    const sent = await ctx.reply(t(promptKey), {
      reply_markup: new InlineKeyboard().text(t(cancelKey), action),
    });
    const registered = { ...search, chatId: sent.chat.id, messageId: sent.message_id };
    if (isSameSearch(deps, search)) {
      deps.interactionManager.transition({ metadata: registered });
    } else {
      await removeSearchKeyboard(ctx, registered);
    }
  } catch (error) {
    if (isSameSearch(deps, search)) deps.interactionManager.clear("search_prompt_error");
    logger.error(`[Search] Could not send prompt for ${flow}:`, error);
  }
}

interface SearchResults {
  text: string;
  keyboard: InlineKeyboard;
  metadata: SearchState;
}

export function isPublishingSearchPage(state: SearchState): boolean {
  const refresh = state.pageRefresh;
  return (
    typeof refresh === "object" &&
    refresh !== null &&
    "publishing" in refresh &&
    refresh.publishing === true
  );
}

export async function refreshSearchPage(
  ctx: Context,
  deps: SearchDeps,
  state: SearchState,
  errorKey: I18nKey,
  load: (isCurrent: () => boolean) => Promise<SearchResults>,
): Promise<void> {
  // A new load can supersede an older lookup, but not a Telegram edit already in flight.
  if (isPublishingSearchPage(state)) {
    await ctx.answerCallbackQuery().catch(() => {});
    return;
  }
  const refresh = { publishing: false };
  deps.interactionManager.transition({ metadata: { ...state, pageRefresh: refresh } });
  const isCurrent = () =>
    isSameSearch(deps, state) &&
    deps.interactionManager.getSnapshot()?.metadata.pageRefresh === refresh;
  safeBackgroundTask({
    taskName: `search.page.${String(state.flow)}`,
    task: async () => {
      let answered = false;
      try {
        const view = await load(isCurrent);
        if (!isCurrent()) return;
        refresh.publishing = true;
        await ctx.answerCallbackQuery().catch(() => {});
        answered = true;
        if (!isCurrent()) return;
        await ctx.editMessageText(view.text, { reply_markup: view.keyboard });
        if (isCurrent()) {
          deps.interactionManager.transition({
            metadata: { ...state, ...view.metadata, pageRefresh: undefined },
          });
        }
      } catch (error) {
        logger.error(`[Search] Page refresh failed for ${String(state.flow)}:`, error);
        if (isCurrent() && !answered) {
          await ctx.answerCallbackQuery({ text: t(errorKey) }).catch(() => {});
          answered = true;
        }
      } finally {
        if (isCurrent()) {
          deps.interactionManager.transition({ metadata: { ...state, pageRefresh: undefined } });
        }
        if (!answered) await ctx.answerCallbackQuery().catch(() => {});
      }
    },
  });
}

export async function runSearchQuery(
  ctx: Context,
  deps: SearchDeps,
  flow: SearchFlow,
  query: string | undefined,
  errorKey: I18nKey,
  load: (query: string, isCurrent: () => boolean) => Promise<SearchResults | null>,
): Promise<boolean> {
  const prompt = getSearchState(deps, flow);
  if (prompt?.stage !== "input" || query === undefined) return false;
  if (!query.trim() || prompt.lookupPending) return true;

  const pending = { ...prompt, lookupPending: true };
  deps.interactionManager.transition({ metadata: pending });
  let owner = prompt;
  const isCurrent = () => isSameSearch(deps, owner);
  try {
    const results = await load(query, isCurrent);
    if (!results || !isCurrent()) return true;

    // Polling continues during this send. Do not expose buttons until their message is registered.
    const sent = await ctx.reply(results.text);
    if (!isCurrent()) {
      await deleteLateSearchReply(ctx, sent.chat.id, sent.message_id);
      return true;
    }

    const publication = { observed: false };
    owner = {
      ...results.metadata,
      flow,
      token: prompt.token,
      stage: "results",
      query,
      messageId: sent.message_id,
      chatId: sent.chat.id,
      searchPublication: publication,
    };
    deps.interactionManager.transition({ expectedInput: "callback", metadata: owner });
    try {
      await ctx.api.editMessageReplyMarkup(sent.chat.id, sent.message_id, {
        reply_markup: results.keyboard,
      });
    } catch (error) {
      if (!publication.observed) {
        if (isCurrent()) {
          owner = prompt;
          deps.interactionManager.transition({ expectedInput: "text", metadata: pending });
        }
        await deleteLateSearchReply(ctx, sent.chat.id, sent.message_id);
        throw error;
      }
    }
    // A real tap proves the keyboard reached Telegram, even if the API call is still pending.
    // Do not delete a message that may already have turned into a catalog confirmation.
    if (!isCurrent() && !publication.observed) {
      await deleteLateSearchReply(ctx, sent.chat.id, sent.message_id);
    }
    await removeSearchKeyboard(ctx, prompt);
  } catch (error) {
    logger.error(`[Search] Lookup or delivery failed for ${flow}:`, error);
    if (!isCurrent()) return true;
    try {
      const notice = await ctx.reply(t(errorKey));
      if (!isCurrent()) {
        await deleteLateSearchReply(ctx, notice.chat.id, notice.message_id);
      }
    } finally {
      if (isCurrent()) {
        deps.interactionManager.clear("search_error");
        await removeSearchKeyboard(ctx, prompt);
      }
    }
  } finally {
    if (owner === prompt && isCurrent()) {
      deps.interactionManager.transition({ metadata: prompt });
    }
  }
  return true;
}
