import { config } from "../../config.js";
import { isAbsoluteProjectFolder, isProjectFolderWithin } from "../../utils/project-folder-paths.js";
import { createProjectPathExclusionMatcher } from "./project-path-exclusions.js";

export function getIncludedProjectFolders(): readonly string[] {
  return config.projectFolders?.include ?? [];
}

export function hasProjectFolderFilter(): boolean {
  return getIncludedProjectFolders().length > 0 || (config.projectFolders?.exclude.length ?? 0) > 0;
}

export function isProjectFolderAllowed(directory: string | undefined): boolean {
  if (!hasProjectFolderFilter()) return true;
  if (!directory || !isAbsoluteProjectFolder(directory)) return false;
  if (config.projectFolders?.exclude.some((root) => isProjectFolderWithin(directory, root))) {
    return false;
  }
  const included = getIncludedProjectFolders();
  return included.length === 0 || included.some((root) => isProjectFolderWithin(directory, root));
}

export function getLegacyProjectFolderExclusion() {
  return createProjectPathExclusionMatcher(config.bot.excludedProjectPaths ?? []);
}
