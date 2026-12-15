import type { Context } from "grammy";
import type { AppContainer } from "../../app/bootstrap/app-container.js";
import { loadRecentSessions } from "../../app/services/recent-sessions-service.js";
import { getCurrentSession } from "../../app/services/session-service.js";
import { config } from "../../config.js";
import { t } from "../../i18n/index.js";
import { logger } from "../../utils/logger.js";
import { appendInlineMenuCancelButton, replyWithInlineMenu } from "../menus/inline-menu.js";
import { buildRecentMenu } from "../menus/recent-selection-menu.js";
import { recentPickerHold } from "../services/recent-picker-hold.js";

export type RecentPickerDeps = Pick<
  AppContainer,
  "interactionManager" | "keyboardManager" | "sessionCounts" | "summaryAggregator"
>;

function activeRecentMessageId(deps: RecentPickerDeps): number | null {
  const state = deps.interactionManager.getSnapshot();
  if (
    state?.kind !== "inline" ||
    state.metadata.menuKind !== "recent" ||
    typeof state.metadata.messageId !== "number"
  ) {
    return null;
  }

  return state.metadata.messageId;
}

function rememberRows(
  rows: Awaited<ReturnType<typeof loadRecentSessions>>,
  deps: RecentPickerDeps,
  messageId?: number,
): void {
  const counts = deps.sessionCounts.recordRows(rows);
  deps.keyboardManager.updateSessionCounts(counts);

  const state = deps.interactionManager.getSnapshot();
  if (state?.kind !== "inline") {
    return;
  }

  deps.interactionManager.transition({
    metadata: {
      ...state.metadata,
      ...(messageId === undefined ? {} : { messageId }),
      sessionIds: rows.map(({ session }) => session.id),
      directories: rows.map(({ session }) => session.directory),
    },
  });
}

/**
 * Opens the cross-project session picker, or refreshes the open one. It is
 * also the action behind the reply-keyboard status summary.
 */
export async function openRecentPicker(ctx: Context, deps: RecentPickerDeps): Promise<void> {
  try {
    if (ctx.chat && ctx.api) {
      deps.keyboardManager.initialize(ctx.api, ctx.chat.id);
    }

    const rows = await loadRecentSessions(config.bot.sessionsListLimit);
    if (!rows.length) {
      deps.sessionCounts.recordRows(rows);
      deps.keyboardManager.updateSessionCounts(deps.sessionCounts.getCounts());
      await ctx.reply(t("recent.empty"));
      return;
    }

    const currentSessionId = getCurrentSession()?.id;
    const { text, keyboard } = buildRecentMenu(rows, currentSessionId);
    const messageId = activeRecentMessageId(deps);

    if (messageId !== null && ctx.chat) {
      appendInlineMenuCancelButton(keyboard, "recent");
      try {
        await ctx.api.editMessageText(ctx.chat.id, messageId, text, {
          reply_markup: keyboard,
        });
        rememberRows(rows, deps, messageId);
        recentPickerHold.begin(deps.summaryAggregator, messageId);
        return;
      } catch (error) {
        logger.debug("[Recent] Could not refresh the open picker; sending a new one:", error);
      }
    }

    const sentMessageId = await replyWithInlineMenu(
      ctx,
      {
        menuKind: "recent",
        text,
        keyboard,
        metadata: {
          sessionIds: rows.map(({ session }) => session.id),
          directories: rows.map(({ session }) => session.directory),
        },
      },
      deps,
    );
    rememberRows(rows, deps, sentMessageId);
    recentPickerHold.begin(deps.summaryAggregator, sentMessageId);
  } catch (error) {
    logger.error("[Recent] Failed to load sessions:", error);
    await ctx.reply(t("sessions.fetch_error"));
  }
}

export async function recentCommand(
  ctx: Context,
  deps: RecentPickerDeps,
): Promise<void> {
  await openRecentPicker(ctx, deps);
}
