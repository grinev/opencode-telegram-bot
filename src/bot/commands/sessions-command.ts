import { CommandContext, Context } from "grammy";
import type { AppContainer } from "../../app/bootstrap/app-container.js";
import { getCurrentProject } from "../../app/stores/settings-store.js";
import { replyWithInlineMenu } from "../menus/inline-menu.js";
import { isForegroundBusy } from "../../app/services/run-control-service.js";
import { replyBusyBlocked } from "../messages/busy-blocked-renderer.js";
import { logger } from "../../utils/logger.js";
import { config } from "../../config.js";
import { t } from "../../i18n/index.js";
import {
  bindSessionDirectories,
  buildSessionSelectionMenuView,
} from "../menus/session-selection-menu.js";
import { loadSessionPage } from "../../app/services/session-list-service.js";
import { isProjectFolderAllowed } from "../../app/services/project-folder-filter.js";

export type SessionsCommandDeps = Pick<
  AppContainer,
  "attachManager" | "foregroundSessionState" | "interactionManager"
>;

export async function sessionsCommand(
  ctx: CommandContext<Context>,
  deps: SessionsCommandDeps,
) {
  try {
    if (isForegroundBusy(deps)) {
      await replyBusyBlocked(ctx);
      return;
    }

    const pageSize = config.bot.sessionsListLimit;
    const currentProject = getCurrentProject();

    if (!currentProject) {
      await ctx.reply(t("sessions.project_not_selected"));
      return;
    }

    logger.debug(`[Sessions] Fetching sessions for directory: ${currentProject.worktree}`);

    const firstPage = await loadSessionPage(currentProject, 0, pageSize);

    logger.debug(`[Sessions] Found ${firstPage.sessions.length} sessions on page 1`);
    firstPage.sessions.forEach((session) => {
      logger.debug(`[Sessions] Session: ${session.title} | ${session.directory}`);
    });

    if (firstPage.sessions.length === 0) {
      await ctx.reply(
        t(isProjectFolderAllowed(currentProject.worktree) ? "sessions.empty" : "sessions.empty_filtered"),
      );
      return;
    }

    const { text, keyboard } = buildSessionSelectionMenuView(firstPage, pageSize);

    await replyWithInlineMenu(ctx, {
      menuKind: "session",
      text,
      keyboard,
      metadata: { sessionDirectories: bindSessionDirectories(firstPage.sessions) },
    }, deps);
  } catch (error) {
    logger.error("[Sessions] Error fetching sessions:", error);
    await ctx.reply(t("sessions.fetch_error"));
  }
}
