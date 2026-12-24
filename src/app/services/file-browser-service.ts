import { promises as fs, realpath as fsRealpath } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { t } from "../../i18n/index.js";
import { getCurrentProject } from "../stores/settings-store.js";
import { logger } from "../../utils/logger.js";
import {
  isAbsoluteProjectFolder,
  isLocalProjectFolderPath,
  isProjectFolderWithin,
  normalizeLocalBrowserPath,
} from "../../utils/project-folder-paths.js";
import { getIncludedProjectFolders, isProjectFolderAllowed } from "./project-folder-filter.js";

export interface DirectoryEntry {
  name: string;
  fullPath: string;
}

export interface DirectoryScanResult {
  entries: DirectoryEntry[];
  totalCount: number;
  page: number;
  currentPath: string;
  displayPath: string;
  hasParent: boolean;
  parentPath: string | null;
}

export interface DirectoryScanError {
  error: string;
  code: "ENOENT" | "EACCES" | "ENOTDIR" | "UNKNOWN";
  outsideRoot?: true;
}

export interface LsEntry {
  name: string;
  fullPath: string;
  type: "file" | "directory";
}

export interface LsDirectoryScanResult {
  entries: LsEntry[];
  totalCount: number;
  currentPath: string;
  displayPath: string;
  hasParent: boolean;
  page: number;
}

export interface FileDetails {
  name: string;
  fullPath: string;
  size: number;
  modified: Date;
}

export const MAX_ENTRIES_PER_PAGE = 8;

let resolvedRoots: string[] | null = null;

// Match filesystem reads when a symlink is followed by a parent component.
const realpath = promisify(fsRealpath.native);

export function getHomeDirectory(): string {
  return os.homedir();
}

export function pathToDisplayPath(absolutePath: string): string {
  const home = getHomeDirectory();
  if (absolutePath === home) {
    return "~";
  }

  if (absolutePath.startsWith(home + path.sep)) {
    return "~" + absolutePath.slice(home.length);
  }

  return absolutePath;
}

export async function scanDirectory(
  directory: string,
  page: number = 0,
): Promise<DirectoryScanResult | DirectoryScanError> {
  const dirPath = normalizeLocalBrowserPath(directory);
  // A foreign server path must not be interpreted as a relative path on the bot.
  if (getIncludedProjectFolders().length > 0 && !isLocalProjectFolderPath(dirPath)) {
    return { error: `Directory not found: ${dirPath}`, code: "ENOENT" };
  }
  try {
    const boundary = await checkAllowedRoot(dirPath);
    if (boundary.kind === "outside") {
      return { error: t("open.access_denied"), code: "EACCES", outsideRoot: true };
    }
    if (boundary.kind === "unresolved") throw boundary.error;

    const entries = await fs.readdir(dirPath, { withFileTypes: true });
    const subdirs: DirectoryEntry[] = [];

    for (const entry of entries) {
      if (entry.isDirectory() && !entry.name.startsWith(".")) {
        const fullPath = joinPath(dirPath, entry.name);
        if (isProjectFolderAllowed(fullPath)) subdirs.push({ name: entry.name, fullPath });
      }
    }

    subdirs.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));

    const parentPath = path.dirname(dirPath);
    const hasParent = dirPath !== path.parse(dirPath).root;
    const totalPages = Math.max(1, Math.ceil(subdirs.length / MAX_ENTRIES_PER_PAGE));
    const safePage = Math.max(0, Math.min(page, totalPages - 1));
    const start = safePage * MAX_ENTRIES_PER_PAGE;

    return {
      entries: subdirs.slice(start, start + MAX_ENTRIES_PER_PAGE),
      totalCount: subdirs.length,
      page: safePage,
      currentPath: dirPath,
      displayPath: pathToDisplayPath(dirPath),
      hasParent,
      parentPath: hasParent ? parentPath : null,
    };
  } catch (error) {
    if (error instanceof Error && "code" in error) {
      const code = error.code as string;
      if (code === "ENOENT" || code === "ELOOP") {
        return { error: `Directory not found: ${dirPath}`, code: "ENOENT" };
      }
      if (code === "EACCES" || code === "EPERM") {
        return { error: `Permission denied: ${dirPath}`, code: "EACCES" };
      }
      if (code === "ENOTDIR") {
        return { error: `Not a directory: ${dirPath}`, code: "ENOTDIR" };
      }
    }

    return {
      error: error instanceof Error ? error.message : "Unknown error",
      code: "UNKNOWN",
    };
  }
}

export function buildEntryLabel(entry: DirectoryEntry): string {
  return `📁 ${entry.name}`;
}

export function buildTreeHeader(
  displayPath: string,
  totalCount: number,
  page: number,
  totalPages: number,
): string {
  let header = `📂 ${displayPath}`;
  if (totalPages > 1) {
    header += `  (${page + 1}/${totalPages})`;
  }
  if (totalCount === 0) {
    header += `\n${t("open.no_subfolders")}`;
  } else if (totalCount === 1) {
    header += `\n${t("open.subfolder_count", { count: String(totalCount) })}`;
  } else {
    header += `\n${t("open.subfolders_count", { count: String(totalCount) })}`;
  }
  return header;
}

export function isScanError(
  result: DirectoryScanResult | DirectoryScanError,
): result is DirectoryScanError {
  return "error" in result;
}

function isWindows(): boolean {
  return process.platform === "win32";
}

function expandTilde(p: string): string {
  if (p === "~") {
    return os.homedir();
  }
  if (p.startsWith("~/") || p.startsWith("~\\")) {
    return path.join(os.homedir(), p.slice(2));
  }
  return p;
}

function resolveConfiguredPath(p: string): string {
  return path.resolve(expandTilde(p));
}

function normalizePath(p: string): string {
  const resolved = resolveConfiguredPath(p);
  return isWindows() ? resolved.toLowerCase() : resolved;
}

export function initBrowserRoots(raw?: string): void {
  if (!raw || raw.trim() === "") {
    resolvedRoots = [resolveConfiguredPath(os.homedir())];
    logger.debug(
      `[BrowserRoots] No OPEN_BROWSER_ROOTS configured, defaulting to home: ${resolvedRoots[0]}`,
    );
    return;
  }

  const entries = raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  const roots = entries.map((entry) => resolveConfiguredPath(entry));
  if (roots.length === 0) {
    resolvedRoots = [resolveConfiguredPath(os.homedir())];
    logger.warn("[BrowserRoots] All configured roots were invalid, falling back to home directory");
  } else {
    resolvedRoots = roots;
    logger.info(`[BrowserRoots] Configured roots: ${roots.join(", ")}`);
  }
}

export function getBrowserRoots(): string[] {
  const included = getIncludedProjectFolders().map(normalizeLocalBrowserPath);
  if (included.length > 0) {
    return included.filter(
      (root, index) =>
        isProjectFolderAllowed(root) &&
        !included.slice(0, index).some((other) => sameRoot(root, other)),
    );
  }
  if (resolvedRoots === null) {
    initBrowserRoots(process.env.OPEN_BROWSER_ROOTS);
  }
  return resolvedRoots!.filter(isProjectFolderAllowed);
}

export function getBrowserRootPaths(): string[] {
  return getBrowserRoots();
}

type RootBoundary =
  | { kind: "allowed"; canonicalPath: string }
  | { kind: "outside" }
  | { kind: "unresolved"; error: unknown };

async function checkRootBoundary(targetPath: string, roots: string[]): Promise<RootBoundary> {
  if (isAbsoluteProjectFolder(targetPath) && !isLocalProjectFolderPath(targetPath)) {
    return { kind: "outside" };
  }
  const absoluteTarget = path.resolve(targetPath);
  const candidates = roots.filter(
    (root) => isLocalProjectFolderPath(root) && isProjectFolderWithin(absoluteTarget, root),
  );
  if (candidates.length === 0) return { kind: "outside" };

  let canonicalTarget: string;
  try {
    canonicalTarget = await realpath(targetPath);
  } catch (error) {
    return { kind: "unresolved", error };
  }

  let failure: RootBoundary = { kind: "outside" };
  for (const root of candidates) {
    try {
      if (isProjectFolderWithin(canonicalTarget, await realpath(root))) {
        return { kind: "allowed", canonicalPath: canonicalTarget };
      }
    } catch (error) {
      failure = { kind: "unresolved", error };
    }
  }
  return failure;
}

export async function checkAllowedRoot(targetPath: string): Promise<RootBoundary> {
  const localPath = normalizeLocalBrowserPath(targetPath);
  if (getIncludedProjectFolders().length > 0 && !isLocalProjectFolderPath(localPath)) {
    return { kind: "outside" };
  }
  return checkRootBoundary(localPath, getBrowserRoots());
}

export async function isWithinAllowedRootSafe(targetPath: string): Promise<boolean> {
  return (await checkAllowedRoot(targetPath)).kind === "allowed";
}

export function isAllowedRoot(targetPath: string): boolean {
  if (getIncludedProjectFolders().length > 0) {
    return getBrowserRoots().some((root) => sameRoot(targetPath, root));
  }
  const normalized = normalizePath(targetPath);
  return getBrowserRoots().some((root) => normalizePath(root) === normalized);
}

function sameRoot(left: string, right: string): boolean {
  return isProjectFolderWithin(left, right) && isProjectFolderWithin(right, left);
}

export function __resetBrowserRootsForTests(): void {
  resolvedRoots = null;
}

function usesWindowsPath(filePath: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(filePath) || filePath.startsWith("\\\\");
}

function getPathApi(filePath: string): typeof path.posix {
  return usesWindowsPath(filePath) ? path.win32 : path.posix;
}

function joinPath(parentPath: string, childName: string): string {
  const pathApi = getPathApi(parentPath);
  const hasSeparator = parentPath.endsWith("/") || parentPath.endsWith(pathApi.sep);
  // Keep parent components in the scanned path so the button reaches the same directory.
  return hasSeparator ? `${parentPath}${childName}` : `${parentPath}${pathApi.sep}${childName}`;
}

export function getBaseName(filePath: string): string {
  return getPathApi(filePath).basename(filePath);
}

export function getParentPath(filePath: string): string {
  return getPathApi(filePath).dirname(filePath);
}

function getRootPath(filePath: string): string {
  return getPathApi(filePath).parse(filePath).root;
}

function isSamePath(leftPath: string, rightPath: string): boolean {
  return getPathApi(rightPath).relative(rightPath, leftPath) === "";
}

export function isPathWithinDirectory(targetPath: string, directoryPath: string): boolean {
  const pathApi = getPathApi(directoryPath);
  const relativePath = pathApi.relative(directoryPath, targetPath);
  return relativePath === "" || (!relativePath.startsWith("..") && !pathApi.isAbsolute(relativePath));
}

export function getProjectRoot(): string | null {
  return getCurrentProject()?.worktree ?? null;
}

export async function checkProjectRoot(targetPath: string): Promise<RootBoundary> {
  const projectRoot = getProjectRoot();
  return checkRootBoundary(
    normalizeLocalBrowserPath(targetPath),
    projectRoot === null ? [] : [normalizeLocalBrowserPath(projectRoot)],
  );
}

export async function isWithinProjectRootSafe(targetPath: string): Promise<boolean> {
  return (await checkProjectRoot(targetPath)).kind === "allowed";
}

export function isProjectRoot(targetPath: string): boolean {
  const projectRoot = getProjectRoot();
  return projectRoot !== null && isSamePath(targetPath, projectRoot);
}

export async function scanLsDirectory(
  dirPath: string,
  page: number = 0,
): Promise<LsDirectoryScanResult | { error: string }> {
  try {
    const boundary = await checkProjectRoot(dirPath);
    if (boundary.kind === "outside") {
      return { error: t("ls.access_denied") };
    }
    if (boundary.kind === "unresolved") throw boundary.error;

    const dirEntries = await fs.readdir(dirPath, { withFileTypes: true });
    const entries: LsEntry[] = dirEntries
      .map((entry): LsEntry => ({
        name: entry.name,
        fullPath: joinPath(dirPath, entry.name),
        type: entry.isDirectory() ? "directory" : "file",
      }))
      .sort((left, right) => {
        if (left.type !== right.type) {
          return left.type === "directory" ? -1 : 1;
        }

        return left.name.localeCompare(right.name, undefined, { sensitivity: "base" });
      });

    const totalPages = Math.max(1, Math.ceil(entries.length / MAX_ENTRIES_PER_PAGE));
    const safePage = Math.max(0, Math.min(page, totalPages - 1));
    const startIndex = safePage * MAX_ENTRIES_PER_PAGE;

    return {
      entries: entries.slice(startIndex, startIndex + MAX_ENTRIES_PER_PAGE),
      totalCount: entries.length,
      currentPath: dirPath,
      displayPath: pathToDisplayPath(dirPath),
      hasParent: dirPath !== getRootPath(dirPath),
      page: safePage,
    };
  } catch (error) {
    return {
      error: `${t("ls.scan_error")}: ${error instanceof Error ? error.message : "Unknown error"}`,
    };
  }
}

export async function getFileDetails(filePath: string): Promise<FileDetails | { error: string }> {
  try {
    const boundary = await checkProjectRoot(filePath);
    if (boundary.kind === "outside") {
      return { error: t("ls.access_denied") };
    }
    if (boundary.kind === "unresolved") throw boundary.error;

    const stat = await fs.stat(filePath);
    if (!stat.isFile()) {
      return { error: t("commands.download.not_file") };
    }

    return {
      name: getBaseName(filePath),
      fullPath: filePath,
      size: stat.size,
      modified: stat.mtime,
    };
  } catch (error) {
    return {
      error: `${t("ls.scan_error")}: ${error instanceof Error ? error.message : "Unknown error"}`,
    };
  }
}
