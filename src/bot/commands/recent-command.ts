import { InlineKeyboard, type CommandContext, type Context } from "grammy";
import { getCurrentSession } from "../../app/stores/settings-store.js";
import { formatSessionTitle } from "../../app/formatters/session-title-formatter.js";
import { isForegroundBusy } from "../../app/services/run-control-service.js";
import { config } from "../../config.js";
import { t } from "../../i18n/index.js";
import { opencodeClient } from "../../opencode/client.js";
import { logger } from "../../utils/logger.js";
import { replyWithInlineMenu } from "../menus/inline-menu.js";
import { replyBusyBlocked } from "../messages/busy-blocked-renderer.js";

export async function recentCommand(ctx: CommandContext<Context>) {
  if (isForegroundBusy()) {
    await replyBusyBlocked(ctx);
    return;
  }

  try {
    const limit = config.bot.sessionsListLimit;
    const { data, error } = await opencodeClient.experimental.session.list({ roots: true, limit });
    if (error || !data) throw error || new Error("No sessions received from OpenCode");
    const sessions = [...data]
      .filter((session) => !session.parentID && session.directory)
      .sort((a, b) => b.time.updated - a.time.updated)
      .slice(0, limit);
    if (sessions.length === 0) {
      await ctx.reply(t("sessions.empty"));
      return;
    }

    const statuses = new Map<string, Set<string>>();
    await Promise.all([...new Set(sessions.map((s) => s.directory))].map(async (directory) => {
      try {
        const { data: status } = await opencodeClient.session.status({ directory });
        statuses.set(directory, new Set(Object.entries(status ?? {})
          .filter(([, entry]) => entry.type === "busy" || entry.type === "retry")
          .map(([id]) => id)));
      } catch (statusError) {
        logger.debug("[Recent] Could not load folder statuses:", statusError);
      }
    }));

    const current = getCurrentSession();
    const keyboard = new InlineKeyboard();
    sessions.forEach((session, index) => {
      const marker = current?.id === session.id ? "✅ " : statuses.get(session.directory)?.has(session.id) ? "▶ " : "";
      const folder = session.directory.split(/[\\/]/).filter(Boolean).at(-1) ?? session.directory;
      const title = formatSessionTitle(session.title);
      keyboard.text(`${marker}${title} · ${folder}`.slice(0, 64), `recent:${index}`).row();
    });
    await replyWithInlineMenu(ctx, {
      menuKind: "recent",
      text: t("cmd.description.recent"),
      keyboard,
      metadata: { sessions: sessions.map(({ id, directory }) => ({ id, directory })) },
    });
  } catch (error) {
    logger.error("[Recent] Error fetching sessions:", error);
    await ctx.reply(t("sessions.fetch_error"));
  }
}
