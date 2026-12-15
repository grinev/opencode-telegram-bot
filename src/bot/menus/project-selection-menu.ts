import { InlineKeyboard } from "grammy";
import { getGitWorktreeContext } from "../../app/services/worktree-service.js";
import { t } from "../../i18n/index.js";
import { getCurrentProject } from "../../app/stores/settings-store.js";
import { logger } from "../../utils/logger.js";
import { config } from "../../config.js";
import type { ProjectInfo } from "../../app/types/project.js";
import { newInlineRowRevision } from "./inline-row-revision.js";
import { isFilteredGlobalProjectGroup } from "../../app/services/global-project-sessions-service.js";

const MAX_INLINE_BUTTON_LABEL_LENGTH = 64;
export const PROJECT_PAGE_CALLBACK_PREFIX = "projects:page:";
export const PROJECT_SEARCH_CALLBACK = "projects:search";
export const PROJECT_SEARCH_PAGE_PREFIX = "projects:search:page:";
export const PROJECT_SEARCH_RESULT_PREFIX = "projects:search:result:";
export const PROJECT_SEARCH_AGAIN = "projects:search:again";
export const PROJECT_SEARCH_CANCEL = "projects:search:cancel";

interface ProjectsPaginationRange {
  page: number;
  totalPages: number;
  startIndex: number;
  endIndex: number;
}

function formatProjectButtonLabel(label: string, isActive: boolean): string {
  const prefix = isActive ? "✅ " : "";
  const availableLength = MAX_INLINE_BUTTON_LABEL_LENGTH - prefix.length;

  if (label.length <= availableLength) {
    return `${prefix}${label}`;
  }

  return `${prefix}${label.slice(0, Math.max(0, availableLength - 3))}...`;
}

export function getProjectFolderName(worktree: string): string {
  const normalized = worktree.replace(/[\\/]+$/g, "");

  if (!normalized) {
    return worktree;
  }

  const segments = normalized.split(/[\\/]/).filter(Boolean);
  return segments.at(-1) ?? normalized;
}

export function buildProjectButtonLabel(index: number, worktree: string): string {
  const folderName = getProjectFolderName(worktree);
  return `${index + 1}. ${folderName} [${worktree}]`;
}

export function parseProjectPageCallback(data: string): number | null {
  if (!data.startsWith(PROJECT_PAGE_CALLBACK_PREFIX)) {
    return null;
  }

  const rawPage = data.slice(PROJECT_PAGE_CALLBACK_PREFIX.length);
  if (!/^\d+$/.test(rawPage)) {
    return null;
  }

  return Number.parseInt(rawPage, 10);
}

export function calculateProjectsPaginationRange(
  totalProjects: number,
  page: number,
  pageSize: number,
): ProjectsPaginationRange {
  const safePageSize = Math.max(1, pageSize);
  const totalPages = Math.max(1, Math.ceil(totalProjects / safePageSize));
  const normalizedPage = Math.min(Math.max(0, page), totalPages - 1);
  const startIndex = normalizedPage * safePageSize;
  const endIndex = Math.min(startIndex + safePageSize, totalProjects);

  return {
    page: normalizedPage,
    totalPages,
    startIndex,
    endIndex,
  };
}

function buildProjectsMenuText(
  currentProjectName: string | null,
  page: number,
  totalPages: number,
): string {
  const baseText = currentProjectName
    ? t("projects.select_with_current", {
        project: currentProjectName,
      })
    : t("projects.select");

  if (totalPages <= 1) {
    return baseText;
  }

  return `${baseText}\n\n${t("projects.page_indicator", {
    current: String(page + 1),
    total: String(totalPages),
  })}`;
}

function worktreeKey(worktree: string): string {
  return process.platform === "win32" ? worktree.toLowerCase() : worktree;
}

function isActiveProject(
  project: ProjectInfo,
  current: ProjectInfo,
  activeWorktree: string | null,
): boolean {
  // The global group and its concrete session folder can share an ID but are distinct rows.
  if (isFilteredGlobalProjectGroup(project) !== isFilteredGlobalProjectGroup(current)) return false;
  return (
    project.id === current.id ||
    project.worktree === current.worktree ||
    (activeWorktree !== null && worktreeKey(project.worktree) === worktreeKey(activeWorktree))
  );
}

async function getActiveProjectWorktree(): Promise<string | null> {
  const currentProject = getCurrentProject();
  if (!currentProject) {
    return null;
  }

  try {
    const worktreeContext = await getGitWorktreeContext(currentProject.worktree);
    if (worktreeContext) {
      return worktreeContext.mainProjectPath;
    }
  } catch (error) {
    logger.debug("[Projects] Could not resolve active git worktree metadata:", error);
  }

  return currentProject.worktree;
}

async function buildProjectsKeyboard(
  projects: ProjectInfo[],
  page: number,
  searchRevision?: string,
): Promise<InlineKeyboard> {
  const keyboard = new InlineKeyboard();
  if (!searchRevision) keyboard.text(t("projects.search.button"), PROJECT_SEARCH_CALLBACK).row();
  const currentProject = getCurrentProject();
  const activeProjectWorktree = await getActiveProjectWorktree();
  const pageSize = config.bot.projectsListLimit;
  const {
    page: normalizedPage,
    totalPages,
    startIndex,
    endIndex,
  } = calculateProjectsPaginationRange(projects.length, page, pageSize);

  projects.slice(startIndex, endIndex).forEach((project, index) => {
    const isActive = currentProject && isActiveProject(project, currentProject, activeProjectWorktree);
    const label = buildProjectButtonLabel(startIndex + index, project.worktree);
    const labelWithCheck = formatProjectButtonLabel(label, Boolean(isActive));
    keyboard
      .text(
        labelWithCheck,
        searchRevision
          ? `${PROJECT_SEARCH_RESULT_PREFIX}${searchRevision}:${startIndex + index}`
          : `project:${project.id}`,
      )
      .row();
  });

  if (totalPages > 1) {
    if (normalizedPage > 0) {
      keyboard.text(
        t("projects.prev_page"),
        `${searchRevision ? PROJECT_SEARCH_PAGE_PREFIX : PROJECT_PAGE_CALLBACK_PREFIX}${normalizedPage - 1}`,
      );
    }

    if (normalizedPage < totalPages - 1) {
      keyboard.text(
        t("projects.next_page"),
        `${searchRevision ? PROJECT_SEARCH_PAGE_PREFIX : PROJECT_PAGE_CALLBACK_PREFIX}${normalizedPage + 1}`,
      );
    }
  }

  return keyboard;
}

export async function filterProjectsForSearch(
  projects: ProjectInfo[],
  query: string,
): Promise<ProjectInfo[]> {
  const needle = query.trim().toLowerCase();
  const current = getCurrentProject();
  const activeWorktree = await getActiveProjectWorktree();
  return projects.filter((project) => {
    const active = current && isActiveProject(project, current, activeWorktree);
    return (
      getProjectFolderName(project.worktree).toLowerCase().includes(needle) ||
      Boolean(
        active &&
        current?.name &&
        current.name !== current.worktree &&
        current.name.toLowerCase().includes(needle),
      )
    );
  });
}

export async function buildProjectSearchView(
  projects: ProjectInfo[],
  query: string,
  page: number,
) {
  const { page: normalizedPage, totalPages } = calculateProjectsPaginationRange(
    projects.length,
    page,
    config.bot.projectsListLimit,
  );
  let text = projects.length
    ? t("projects.search.results", { query })
    : t("projects.search.no_results", { query });
  if (totalPages > 1)
    text += `\n\n${t("projects.page_indicator", { current: String(normalizedPage + 1), total: String(totalPages) })}`;
  const rowRevision = newInlineRowRevision();
  const keyboard = await buildProjectsKeyboard(projects, normalizedPage, rowRevision);
  keyboard
    .row()
    .text(t("projects.search.again"), PROJECT_SEARCH_AGAIN)
    .text(t("projects.search.cancel"), PROJECT_SEARCH_CANCEL);
  return { text, keyboard, rowRevision };
}

export async function buildProjectsMenuView(
  projects: ProjectInfo[],
  page: number,
): Promise<{ text: string; keyboard: InlineKeyboard }> {
  const currentProject = getCurrentProject();
  const pageSize = config.bot.projectsListLimit;
  const { page: normalizedPage, totalPages } = calculateProjectsPaginationRange(
    projects.length,
    page,
    pageSize,
  );
  const currentProjectName = currentProject?.name || currentProject?.worktree || null;

  return {
    text: buildProjectsMenuText(currentProjectName, normalizedPage, totalPages),
    keyboard: await buildProjectsKeyboard(projects, normalizedPage),
  };
}
