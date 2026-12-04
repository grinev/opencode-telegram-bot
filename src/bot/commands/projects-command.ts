import type { CommandContext, Context } from "grammy";
import { getProjects } from "../../app/services/project-service.js";
import { isForegroundBusy } from "../../app/services/run-control-service.js";
import { syncSessionDirectoryCache } from "../../app/services/session-cache-service.js";
import { t } from "../../i18n/index.js";
import { logger } from "../../utils/logger.js";
import { buildProjectsMenuView, filterProjects } from "../menus/project-selection-menu.js";
import { replyWithInlineMenu } from "../menus/inline-menu.js";
import { replyBusyBlocked } from "../messages/busy-blocked-renderer.js";

export async function projectsCommand(ctx: CommandContext<Context>) {
  try {
    if (isForegroundBusy()) {
      await replyBusyBlocked(ctx);
      return;
    }

    await syncSessionDirectoryCache();
    const search = ctx.match?.trim() ?? "";
    const projects = filterProjects(await getProjects(), search);

    if (projects.length === 0) {
      await ctx.reply(t("projects.empty"));
      return;
    }

    const { text, keyboard } = await buildProjectsMenuView(projects, 0);

    await replyWithInlineMenu(ctx, {
      menuKind: "project",
      text,
      keyboard,
      metadata: { search },
    });
  } catch (error) {
    logger.error("[Bot] Error fetching projects:", error);
    await ctx.reply(t("projects.fetch_error"));
  }
}
