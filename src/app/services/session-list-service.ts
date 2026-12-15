import { opencodeClient } from "../../opencode/client.js";
import { logger } from "../../utils/logger.js";
import { formatSessionTitle } from "../formatters/session-title-formatter.js";
import type { ProjectInfo } from "../types/project.js";
import { collectFromPresentFolders, findMissingFolders } from "./folder-presence-service.js";
import {
  isFilteredGlobalProjectGroup,
  loadEligibleGlobalSessions,
} from "./global-project-sessions-service.js";
import { hasProjectFolderFilter, isProjectFolderAllowed } from "./project-folder-filter.js";

export type SessionListItem = {
  id: string;
  title: string;
  directory: string;
  time: { created: number };
};

export type SessionPage = {
  sessions: SessionListItem[];
  hasNext: boolean;
  page: number;
};

export async function loadSessionPage(
  project: ProjectInfo,
  page: number,
  pageSize: number,
): Promise<SessionPage> {
  const start = page * pageSize;
  const end = start + pageSize;
  const sessions = isFilteredGlobalProjectGroup(project)
    ? await loadEligibleGlobalSessions(end + 1)
    : await collectFromPresentFolders(
        async (limit) => {
          const { data, error } = await opencodeClient.session.list({
            directory: project.worktree,
            limit,
            roots: true,
          });
          if (error || !data) throw error || new Error("No data received from server");
          return data;
        },
        (session) => session.directory,
        end + 1,
        hasProjectFolderFilter() ? (directory) => !isProjectFolderAllowed(directory) : undefined,
      );
  const pagedSessions = sessions.slice(start, end);
  const hasNext = sessions.length > end;
  logger.debug(
    `[Sessions] Loaded page=${page + 1}, startIndex=${start}, endExclusive=${end}, pageSize=${pageSize}, items=${pagedSessions.length}, hasNext=${hasNext}`,
  );
  return { sessions: pagedSessions, hasNext, page };
}

export async function searchSessions(
  project: ProjectInfo,
  query: string,
  isCurrent: () => boolean,
): Promise<SessionListItem[]> {
  const needle = query.trim().toLowerCase();
  const matches = (session: SessionListItem) =>
    formatSessionTitle(session.title).toLowerCase().includes(needle) ||
    session.id.toLowerCase().includes(needle);
  if (isFilteredGlobalProjectGroup(project)) {
    return (await loadEligibleGlobalSessions(Infinity, isCurrent)).filter(matches);
  }

  const { data, error } = await opencodeClient.session.list({
    directory: project.worktree,
    roots: true,
  });
  if (!isCurrent()) return [];
  if (error || !data) throw error || new Error("No data received from server");
  const candidates = data.filter(
    (session) => isProjectFolderAllowed(session.directory) && matches(session),
  );
  const missing = await findMissingFolders(candidates.map((session) => session.directory));
  return candidates.filter((session) => !missing.has(session.directory));
}
