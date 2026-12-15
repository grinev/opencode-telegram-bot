import type { Context } from "grammy";
import type { AppContainer } from "../../app/bootstrap/app-container.js";
import { getProjectByWorktree } from "../../app/services/project-service.js";
import { isProjectFolderAllowed } from "../../app/services/project-folder-filter.js";
import {
  isForegroundBusy,
  type ForegroundBusyDeps,
} from "../../app/services/run-control-service.js";
import {
  switchToProject,
  type ProjectSwitchDeps,
} from "../../app/services/project-switch-service.js";
import {
  getCurrentFolderWorktreeContext,
  listPresentWorktrees,
} from "../../app/services/worktree-service.js";
import { upsertSessionDirectory } from "../../app/services/session-cache-service.js";
import { getCurrentProject } from "../../app/stores/settings-store.js";
import { t } from "../../i18n/index.js";
import { logger } from "../../utils/logger.js";
import { alert, failure } from "./feedback.js";
import {
  appendInlineMenuCancelButton,
  ensureActiveInlineMenu,
  type InlineMenuDeps,
} from "../menus/inline-menu.js";
import {
  buildWorktreeMenuView,
  parseWorktreePageCallback,
  WORKTREE_CALLBACK_PREFIX,
} from "../menus/worktree-selection-menu.js";
import { readInlineRowIndex } from "../menus/inline-row-revision.js";
import { replyBusyBlocked } from "../messages/busy-blocked-renderer.js";
import {
  createProjectSwitchPresentation,
  type ProjectSwitchPresentationDeps,
} from "../services/project-switch-presentation.js";

export type WorktreeCallbackDeps = Pick<AppContainer, "ensureEventSubscription"> &
  ForegroundBusyDeps &
  InlineMenuDeps &
  ProjectSwitchDeps &
  ProjectSwitchPresentationDeps;

async function loadCurrentWorktreeContext() {
  const currentProject = getCurrentProject();
  if (!currentProject) {
    return { currentProject: null, context: null };
  }

  const context = await getCurrentFolderWorktreeContext(currentProject.worktree);
  return { currentProject, context };
}

export async function handleWorktreeCallback(
  ctx: Context,
  deps: WorktreeCallbackDeps,
): Promise<boolean> {
  const callbackQuery = ctx.callbackQuery;
  if (!callbackQuery?.data || !callbackQuery.data.startsWith(WORKTREE_CALLBACK_PREFIX)) {
    return false;
  }

  if (isForegroundBusy(deps)) {
    await replyBusyBlocked(ctx);
    return true;
  }

  const page = parseWorktreePageCallback(callbackQuery.data);
  const isActiveMenu = await ensureActiveInlineMenu(ctx, "worktree", deps);
  if (!isActiveMenu) {
    return true;
  }

  try {
    const { currentProject, context } = await loadCurrentWorktreeContext();

    if (!currentProject) {
      deps.resetInteractions("worktree_project_missing");
      await alert(ctx, "worktree.project_not_selected");
      return true;
    }

    if (!context) {
      deps.resetInteractions("worktree_git_context_missing");
      await ctx.answerCallbackQuery({ text: t("worktree.not_git_repo_callback") });
      return true;
    }

    if (page !== null) {
      const worktrees = await listPresentWorktrees(context.worktrees);
      if (worktrees.length === 0) {
        await ctx.answerCallbackQuery({ text: t("worktree.page_empty_callback") });
        return true;
      }

      const { text, keyboard, worktreePaths, rowRevision } = buildWorktreeMenuView(worktrees, page);
      await ctx.answerCallbackQuery();
      await ctx.editMessageText(text, {
        reply_markup: appendInlineMenuCancelButton(keyboard, "worktree"),
      });
      const active = deps.interactionManager.getSnapshot();
      if (active?.kind === "inline" && active.metadata.messageId === callbackQuery.message?.message_id) {
        deps.interactionManager.transition({ metadata: { ...active.metadata, worktreePaths, rowRevision } });
      }
      return true;
    }

    const metadata = deps.interactionManager.getSnapshot()?.metadata;
    const index = readInlineRowIndex(
      callbackQuery.data.slice(WORKTREE_CALLBACK_PREFIX.length), metadata?.rowRevision,
    );
    const paths = metadata?.worktreePaths;
    const listedPath: unknown = index !== undefined && paths instanceof Map ? paths.get(index) : undefined;
    if (typeof listedPath !== "string") {
      await alert(ctx, "inline.inactive_callback");
      return true;
    }

    if (!isProjectFolderAllowed(listedPath)) {
      await alert(ctx, "projects.folder_filtered");
      return true;
    }
    const selectedWorktree = context.worktrees.find((entry) => entry.path === listedPath);
    if (!selectedWorktree) {
      await alert(ctx, "worktree.selection_missing_callback");
      return true;
    }

    if (selectedWorktree.isCurrent) {
      await alert(ctx, "worktree.already_selected_callback");
      return true;
    }

    logger.info(`[Bot] Worktree selected: ${selectedWorktree.path}`);

    await upsertSessionDirectory(selectedWorktree.path, Date.now());
    const projectInfo = await getProjectByWorktree(selectedWorktree.path);
    const selectedProjectInfo = { ...projectInfo, name: selectedWorktree.path };
    const replyKeyboard = await switchToProject(ctx, selectedProjectInfo, "worktree_switched", {
      ...deps,
      presentation: createProjectSwitchPresentation(deps),
    });

    await ctx.answerCallbackQuery();
    await ctx.reply(t("worktree.selected", { worktree: selectedWorktree.path }), {
      reply_markup: replyKeyboard,
    });
    await ctx.deleteMessage();
    return true;
  } catch (error) {
    logger.error("[Bot] Error handling worktree callback:", error);
    deps.resetInteractions("worktree_select_error");
    await failure(ctx, "worktree.select_error");
    return true;
  }
}
