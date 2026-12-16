import { win32 } from "node:path";
import type { MessageEntity } from "grammy/types";
import {
  countTodos,
  formatTodoCounts,
  formatTodoItemLine,
  type TodoItem,
} from "../../app/formatters/todo-progress-formatter.js";
import type { SessionMetrics } from "../../app/managers/session-metrics-manager.js";
import type { ProjectInfo } from "../../app/types/project.js";
import type { SessionInfo } from "../../app/types/session.js";
import { isProjectFolderAllowed } from "../../app/services/project-folder-filter.js";
import { t } from "../../i18n/index.js";
import { formatContextLine, formatCostLine } from "../pinned/pinned-message-format.js";
import { TELEGRAM_TEXT_MESSAGE_LIMIT } from "./limits.js";

interface DashboardProject {
  mainProjectPath: string;
  activeWorktreePath: string;
  branch: string | null;
  isLinkedWorktree: boolean;
}

function relativeFilePath(file: string, directory: string): string {
  const normalized = file.replace(/\\/g, "/");
  if (!win32.isAbsolute(normalized)) return normalized;
  const prefix = `${directory.replace(/\\/g, "/").replace(/\/+$/u, "")}/`;
  if (normalized.startsWith(prefix)) return normalized.slice(prefix.length);
  const segments = normalized.split("/");
  return segments.length <= 3 ? normalized : `.../${segments.slice(-3).join("/")}`;
}

/** Keep short headings intact and share the remaining budget between longer names. */
function fitHeadings(headings: string[], budget: number): string[] {
  let remaining = budget - (headings.length - 1);
  const byLength = headings.map((line, index) => ({ line, index }));
  byLength.sort((left, right) => left.line.length - right.line.length);
  const result = [...headings];
  for (const [position, { line, index }] of byLength.entries()) {
    const allowance = Math.floor(remaining / (headings.length - position));
    const fitted = line.length > allowance
      ? `${line.slice(0, allowance - 1).replace(/[\uD800-\uDBFF]$/u, "")}…`
      : line;
    result[index] = fitted;
    remaining -= fitted.length;
  }
  return result;
}

function formatDiff(additions: number, deletions: number): string {
  const counts = [...(additions > 0 ? [`+${additions}`] : []), ...(deletions > 0 ? [`-${deletions}`] : [])];
  return counts.length ? ` (${counts.join(" ")})` : "";
}

function getInsertedSectionLength(sectionLines: string[]): number {
  return sectionLines.reduce((length, line) => length + line.length, sectionLines.length + 1);
}

export function renderDashboard({
  project,
  session,
  git,
  goal,
  metrics,
  todos,
}: {
  project: ProjectInfo | undefined;
  session: SessionInfo | undefined;
  git: DashboardProject | null;
  goal: string | null;
  metrics: (SessionMetrics & { tokensLimit: number }) | null;
  todos: TodoItem[] | null;
}): { text: string; entities: MessageEntity[] } {
  if (!project) return { text: t("dashboard.card.no_project"), entities: [] };
  const projectPath = git?.mainProjectPath ?? project.worktree;
  const projectName =
    project.name && project.name !== projectPath && project.name !== project.worktree
      ? `${project.name} (${projectPath})`
      : projectPath;
  const projectLine = t("pinned.line.project", {
    project: git?.branch ? `${projectName}: ${git.branch}` : projectName,
  });
  const headings = session
    ? [session.title.trim() || t("dashboard.button.unnamed_session"), ...(goal ? [goal] : []), projectLine]
    : [projectLine];
  if (git?.isLinkedWorktree) {
    headings.push(t("pinned.line.worktree", { worktree: git.activeWorktreePath }));
  }
  const details: string[] = [];
  if (!session) {
    details.push(
      t(isProjectFolderAllowed(project.worktree) ? "dashboard.card.no_session" : "projects.folder_filtered"),
    );
  }
  if (metrics?.tokensUsed != null) {
    details.push(formatContextLine(metrics.tokensUsed, metrics.tokensLimit));
  }
  if (metrics?.cost != null) details.push(formatCostLine(metrics.cost));
  const files = session ? metrics?.changedFiles : null;
  const moreFiles = (count: number) => t("pinned.files.more", { count });
  if (files?.length) {
    const additions = files.reduce((sum, file) => sum + file.additions, 0);
    const deletions = files.reduce((sum, file) => sum + file.deletions, 0);
    details.push("", t("pinned.files.title", { count: files.length, diff: formatDiff(additions, deletions) }));
  }
  const detailsLength = details.reduce((length, line) => length + line.length + 1, 0);
  const moreLength = files?.length ? moreFiles(files.length).length + 1 : 0;
  const headingBudget = TELEGRAM_TEXT_MESSAGE_LIMIT - detailsLength - moreLength;
  const headingLines = fitHeadings(headings, headingBudget);
  const todoInsertionIndex = headingLines.length + (files?.length ? details.length - 2 : details.length);
  const fileLines: string[] = [];

  if (files?.length) {
    let shown = 0;
    let totalLength = [...headingLines, ...details].join("\n").length;
    for (const file of files.slice(0, 10)) {
      const path = relativeFilePath(file.file, project.worktree);
      const line = t("pinned.files.item", { path, diff: formatDiff(file.additions, file.deletions) });
      const remainingFiles = files.length - shown - 1;
      const tailLength = remainingFiles ? moreFiles(remainingFiles).length + 1 : 0;
      if (totalLength + line.length + 1 + tailLength > TELEGRAM_TEXT_MESSAGE_LIMIT) break;
      fileLines.push(line);
      totalLength += line.length + 1;
      shown++;
    }
    if (shown < files.length) fileLines.push(moreFiles(files.length - shown));
  }

  const filesBlockLength = files?.length ? [details.at(-1)!, ...fileLines].join("\n").length : 0;
  const withFilesEntity = (text: string, entities: MessageEntity[]) => ({
    text,
    entities: filesBlockLength
      ? [
          ...entities,
          {
            type: "expandable_blockquote" as const,
            offset: text.length - filesBlockLength,
            length: filesBlockLength,
          },
        ]
      : entities,
  });

  let fittedHeadings = headingLines;
  let lines = [...fittedHeadings, ...details, ...fileLines];
  let text = lines.join("\n");
  if (!todos?.length) return withFilesEntity(text, []);

  const overviewLine = t("dashboard.todo.title", {
    counts: formatTodoCounts(countTodos(todos)),
  });
  const allTodoLines = [overviewLine, ...todos.map(formatTodoItemLine)];
  let availableSpace = TELEGRAM_TEXT_MESSAGE_LIMIT - text.length;
  let todoLines = allTodoLines;

  if (getInsertedSectionLength(allTodoLines) > availableSpace) {
    const minimumTodoLines = [overviewLine, moreFiles(todos.length)];
    const minimumSectionLength = getInsertedSectionLength(minimumTodoLines);
    if (minimumSectionLength > availableSpace) {
      const headingLength = fittedHeadings.reduce((length, line) => length + line.length, 0);
      const deficit = minimumSectionLength - availableSpace;
      const targetHeadingLength = Math.max(fittedHeadings.length, headingLength - deficit);
      fittedHeadings = fitHeadings(headings, targetHeadingLength + fittedHeadings.length - 1);
      lines = [...fittedHeadings, ...details, ...fileLines];
      text = lines.join("\n");
      availableSpace = TELEGRAM_TEXT_MESSAGE_LIMIT - text.length;
    }

    if (getInsertedSectionLength(allTodoLines) > availableSpace) {
      const openTodos = todos.filter((todo) => todo.status !== "completed");
      const openTodoLines = openTodos.map(formatTodoItemLine);
      let fittedTodoLines: string[] | null = null;

      for (let shown = openTodos.length; shown >= 0; shown--) {
        const hidden = todos.length - shown;
        const candidate = [
          overviewLine,
          ...openTodoLines.slice(0, shown),
          ...(hidden > 0 ? [moreFiles(hidden)] : []),
        ];
        if (getInsertedSectionLength(candidate) <= availableSpace) {
          fittedTodoLines = candidate;
          break;
        }
      }

      if (!fittedTodoLines) return withFilesEntity(text, []);
      todoLines = fittedTodoLines;
    }
  }

  const blockquoteText = todoLines.join("\n");
  const blockquoteOffset = lines.slice(0, todoInsertionIndex).join("\n").length + 2;
  lines.splice(todoInsertionIndex, 0, "", ...todoLines);
  text = lines.join("\n");

  return withFilesEntity(text, [
    {
      type: "expandable_blockquote",
      offset: blockquoteOffset,
      length: blockquoteText.length,
    },
  ]);
}
