import path from "node:path";

function isUncPath(directory: string): boolean {
  return /^[\\/]{2}[^\\/]+[\\/][^\\/]+/.test(directory);
}

/** A local Windows browser can disambiguate forward-slash UNC before matching server rules. */
export function normalizeLocalBrowserPath(directory: string): string {
  return process.platform === "win32" && isUncPath(directory)
    ? path.win32.normalize(directory)
    : directory;
}

function absolutePathStyle(directory: string): typeof path.win32 | typeof path.posix | undefined {
  if (/^[a-z]:[\\/]/i.test(directory) || (directory.startsWith("\\") && isUncPath(directory))) {
    return path.win32;
  }
  return path.posix.isAbsolute(directory) ? path.posix : undefined;
}

export function isAbsoluteProjectFolder(directory: string): boolean {
  return absolutePathStyle(directory) !== undefined;
}

export function isLocalProjectFolderPath(directory: string): boolean {
  return absolutePathStyle(directory) === path;
}

export function serverProjectFolderKey(directory: string): string {
  const style = absolutePathStyle(directory);
  if (!style) return directory;
  const normalized = style.normalize(directory);
  const root = style.parse(normalized).root;
  const key =
    normalized === root ? root : normalized.replace(style === path.win32 ? /\\+$/ : /\/+$/, "");
  return style === path.win32 ? key.toLowerCase() : key;
}

/** Match components without resolving against the bot's working directory or filesystem. */
export function isProjectFolderWithin(directory: string, root: string): boolean {
  const rootStyle = absolutePathStyle(root);
  const directoryStyle = absolutePathStyle(directory);
  // Forward-slash UNC is ambiguous on its own. Only interpret it as Windows if
  // the other operand is unambiguously Windows; a POSIX path keeps its own rules.
  const style =
    rootStyle === directoryStyle
      ? rootStyle
      : (rootStyle === path.win32 && isUncPath(directory)) ||
          (directoryStyle === path.win32 && isUncPath(root))
        ? path.win32
        : undefined;
  if (!style) return false;
  const relative = style.relative(root, directory);
  return relative !== ".." && !relative.startsWith(`..${style.sep}`) && !style.isAbsolute(relative);
}
