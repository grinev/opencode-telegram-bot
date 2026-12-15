import type { Session } from "@opencode-ai/sdk/v2";
import { opencodeClient, opencodeServerVersion, opencodeV2Client } from "../../opencode/client.js";
import type { ProjectInfo } from "../types/project.js";
import { findMissingFolders } from "./folder-presence-service.js";
import { hasProjectFolderFilter, isProjectFolderAllowed } from "./project-folder-filter.js";

const GLOBAL_PROJECT_ID = "global";

export function isFilteredGlobalProjectGroup(project: ProjectInfo): boolean {
  return hasProjectFolderFilter() && project.id === GLOBAL_PROJECT_ID && project.worktree === "/";
}

export function isGlobalRootSession(session: Session): boolean {
  return session.projectID === GLOBAL_PROJECT_ID && !session.parentID;
}

async function* readGlobalSessionPages(isCurrent: () => boolean): AsyncGenerator<Session[]> {
  if (opencodeServerVersion === "v2") {
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    while (isCurrent()) {
      const { data, error } = await opencodeV2Client.session.listProjectRoots({
        project: GLOBAL_PROJECT_ID,
        ...(cursor ? { cursor } : {}),
      });
      if (error || !data) {
        throw error || new Error("No global project sessions received from OpenCode");
      }
      yield data.sessions;
      cursor = data.next;
      if (!cursor || seenCursors.has(cursor) || data.sessions.length === 0) return;
      seenCursors.add(cursor);
    }
    return;
  }

  // V1's cursor is a timestamp, not a row ID. Widening the prefix avoids skipping ties.
  let limit = 50;
  while (isCurrent()) {
    const { data, error } = await opencodeClient.experimental.session.list({ roots: true, limit });
    if (error || !data) throw error || new Error("No global project sessions received from OpenCode");
    yield data;
    if (data.length < limit) return;
    limit *= 2;
  }
}

export async function loadEligibleGlobalSessions(
  wanted = Infinity,
  isCurrent = () => true,
): Promise<Session[]> {
  const found: Session[] = [];
  const seen = new Set<string>();
  const missingByFolder = new Map<string, boolean>();
  for await (const rows of readGlobalSessionPages(isCurrent)) {
    if (!isCurrent()) break;
    const candidates = rows.filter((session) => {
      if (seen.has(session.id)) return false;
      seen.add(session.id);
      return isGlobalRootSession(session) && isProjectFolderAllowed(session.directory);
    });
    const unchecked = [...new Set(candidates.map((session) => session.directory))].filter(
      (directory) => !missingByFolder.has(directory),
    );
    const missing = await findMissingFolders(unchecked);
    if (!isCurrent()) break;
    for (const directory of unchecked) missingByFolder.set(directory, missing.has(directory));
    for (const session of candidates) {
      if (!missingByFolder.get(session.directory)) found.push(session);
      if (found.length === wanted) return found;
    }
  }
  return found;
}
