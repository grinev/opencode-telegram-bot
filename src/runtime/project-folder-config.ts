import os from "node:os";
import path from "node:path";
import { getLocale, t, type Locale } from "../i18n/index.js";
import { isAbsoluteProjectFolder } from "../utils/project-folder-paths.js";

export const PROJECT_FOLDER_ENV_KEYS = [
  "PROJECT_FOLDERS_INCLUDE",
  "PROJECT_FOLDERS_EXCLUDE",
] as const;

function parseFolders(
  env: Record<string, string | undefined>,
  variable: (typeof PROJECT_FOLDER_ENV_KEYS)[number],
  locale: Locale,
): string[] {
  return (env[variable] ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      if (entry === "~") return os.homedir();
      if (entry.startsWith("~/") || entry.startsWith("~\\")) {
        return path.join(os.homedir(), entry.slice(2));
      }
      if (isAbsoluteProjectFolder(entry)) return entry;
      throw new Error(t("config.project_folder_invalid_path", { variable, path: entry }, locale));
    });
}

export function readProjectFolderConfig(
  env: Record<string, string | undefined>,
  locale = getLocale(),
) {
  return {
    include: parseFolders(env, "PROJECT_FOLDERS_INCLUDE", locale),
    exclude: parseFolders(env, "PROJECT_FOLDERS_EXCLUDE", locale),
    usesLegacyExclusions: env.PROJECT_FOLDERS_EXCLUDE === undefined,
  };
}
