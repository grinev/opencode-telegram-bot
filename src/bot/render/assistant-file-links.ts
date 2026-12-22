import path from "node:path";
import type { Definition, Root, RootContent, PhrasingContent } from "mdast";
import { toString } from "mdast-util-to-string";
import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";

const processor = unified().use(remarkParse).use(remarkGfm);

export interface AssistantFileLink {
  path: string;
  name: string;
  start: number;
  end: number;
  label: string;
}

export interface AssistantMarkdownSource {
  text: string;
  filePaths?: ReadonlySet<string>;
}

/**
 * Parse configured `OUTGOING_ALLOWED_PREFIXES` into normalized POSIX prefixes
 * (leading `/`, no trailing `/`, no `..`).
 */
export function parseAllowedAbsolutePrefixes(
  allowedPrefixesEnv = process.env.OUTGOING_ALLOWED_PREFIXES,
): string[] {
  if (!allowedPrefixesEnv) return [];
  return allowedPrefixesEnv
    .split(",")
    .map((entry) => entry.trim().replace(/\\/g, "/"))
    .filter((entry) => entry.startsWith("/"))
    .map((entry) => {
      const normalized = path.posix.normalize(entry);
      return normalized.endsWith("/") && normalized.length > 1
        ? normalized.slice(0, -1)
        : normalized;
    })
    .filter((entry) => entry.length > 1 && !entry.includes(".."));
}

/**
 * Opt-in absolute-path allowlist for outbound Markdown attachments and images
 * (`OUTGOING_ALLOWED_PREFIXES`). When unset (default), all leading-`/` paths
 * are rejected. When set, an absolute path matching an allowed prefix on a
 * directory boundary (with no `..` escape) is normalized without its leading `/`.
 */
export function resolveAllowedAbsolutePath(
  decoded: string,
  allowedPrefixesEnv = process.env.OUTGOING_ALLOWED_PREFIXES,
): string | undefined {
  if (!decoded.startsWith("/") || decoded.endsWith("/")) return undefined;
  const prefixes = parseAllowedAbsolutePrefixes(allowedPrefixesEnv);
  if (prefixes.length === 0) return undefined;
  const normalized = path.posix.normalize(decoded);
  if (!normalized.startsWith("/") || normalized === "/") return undefined;
  const matched = prefixes.some((prefix) => normalized.startsWith(`${prefix}/`));
  if (!matched) return undefined;
  return normalized.slice(1);
}

/**
 * Re-roots a normalized path against the active session `directory` (or against
 * its matched `OUTGOING_ALLOWED_PREFIXES` root when referencing a sibling
 * allowlisted directory).
 */
export function resolveTargetForDirectory(
  directory: string,
  relativePath: string,
  allowedPrefixesEnv = process.env.OUTGOING_ALLOWED_PREFIXES,
): { directory: string; path: string } {
  const normDir = path.posix.normalize(directory.replace(/\\/g, "/"));
  if (normDir === "/" || !normDir.startsWith("/")) {
    return { directory, path: relativePath };
  }
  const strippedDir = normDir.endsWith("/") ? normDir.slice(1, -1) : normDir.slice(1);
  if (strippedDir && relativePath.startsWith(`${strippedDir}/`)) {
    return { directory, path: relativePath.slice(strippedDir.length + 1) };
  }
  const prefixes = parseAllowedAbsolutePrefixes(allowedPrefixesEnv).sort(
    (a, b) => b.length - a.length,
  );
  for (const prefix of prefixes) {
    const strippedPrefix = prefix.slice(1);
    if (relativePath.startsWith(`${strippedPrefix}/`)) {
      return { directory: prefix, path: relativePath.slice(strippedPrefix.length + 1) };
    }
  }
  return { directory, path: relativePath };
}

/** Interpret destinations in the server's project, never in the bot's filesystem. */
export function normalizeAssistantFilePath(source: string): string | undefined {
  try {
    const destination = source.split(/[?#]/u, 1)[0] ?? "";
    const decoded = decodeURIComponent(destination).replace(/\\/g, "/");
    if (!decoded || /[\u0000-\u001f\u007f:]/u.test(decoded)) return undefined;
    if (decoded.endsWith("/")) return undefined;
    if (decoded.startsWith("/")) {
      return resolveAllowedAbsolutePath(decoded);
    }
    const relative = path.posix.normalize(decoded);
    if (relative === "." || relative === ".." || relative.startsWith("../")) return undefined;
    return relative;
  } catch {
    return undefined;
  }
}

export function collectAssistantFileLinks(
  markdown: string,
  definitionSource = markdown,
): AssistantFileLink[] {
  const definitionRoot = processor.parse(definitionSource) as Root;
  const sourceDefinitions = definitionRoot.children.filter((node) => node.type === "definition");
  const tree = definitionSource === markdown
    ? definitionRoot
    : processor.parse(appendDefinitions(markdown, definitionSource, sourceDefinitions)) as Root;
  const definitions = new Map<string, string>();
  for (const node of sourceDefinitions) {
    if (!definitions.has(node.identifier))
      definitions.set(node.identifier, node.url);
  }
  const links: AssistantFileLink[] = [];
  const visit = (node: Root | RootContent | PhrasingContent): void => {
    if (
      node.type === "image" ||
      node.type === "imageReference" ||
      node.type === "code" ||
      node.type === "inlineCode"
    )
      return;
    if (node.type === "link" || node.type === "linkReference") {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      const source = node.type === "link" ? node.url : definitions.get(node.identifier);
      const relative = source === undefined ? undefined : normalizeAssistantFilePath(source);
      // Autolinks also parse as links; only bracketed Markdown is a request.
      if (
        relative &&
        start !== undefined &&
        end !== undefined &&
        end <= markdown.length &&
        markdown[start] === "["
      ) {
        const first = node.children[0]?.position?.start.offset;
        const last = node.children.at(-1)?.position?.end.offset;
        links.push({
          path: relative,
          name: toString(node),
          start,
          end,
          label: first !== undefined && last !== undefined ? markdown.slice(first, last) : "",
        });
      }
      return;
    }
    if ("children" in node)
      for (const child of node.children) visit(child as RootContent | PhrasingContent);
  };
  visit(tree);
  return links;
}

function appendDefinitions(markdown: string, source: string, definitions: Definition[]): string {
  if (!definitions.length) return markdown;
  const suffix = definitions.map((node) =>
    source.slice(node.position?.start.offset, node.position?.end.offset),
  );
  return `${markdown}\n\n${suffix.join("\n")}`;
}

export function assistantMarkdownSource(
  text: string,
  links: AssistantFileLink[],
  definitionSource = text,
): AssistantMarkdownSource {
  const filePaths = new Set(links.map((link) => link.path));
  if (filePaths.size && definitionSource !== text) {
    const tree = processor.parse(definitionSource) as Root;
    const seen = new Set<string>();
    const definitions = tree.children.filter((node): node is Definition => {
      if (node.type !== "definition" || seen.has(node.identifier)) return false;
      seen.add(node.identifier);
      const path = normalizeAssistantFilePath(node.url);
      return path !== undefined && filePaths.has(path);
    });
    text = appendDefinitions(text, definitionSource, definitions);
  }
  return { text, filePaths };
}

/** A file label loses its destination only after inline syntax has been recognized. */
export function projectAssistantFileLabelNodes(
  tree: Root,
  source: string,
  paths: ReadonlySet<string>,
): void {
  const definitions = new Map<string, string>();
  for (const node of tree.children) {
    if (node.type === "definition" && !definitions.has(node.identifier)) {
      definitions.set(node.identifier, node.url);
    }
  }

  const project = (nodes: PhrasingContent[]): PhrasingContent[] =>
    nodes.flatMap((node): PhrasingContent[] => {
      if (node.type === "link" || node.type === "linkReference") {
        const start = node.position?.start.offset;
        const url = node.type === "link" ? node.url : definitions.get(node.identifier);
        const path = url !== undefined && normalizeAssistantFilePath(url);
        if (start !== undefined && source[start] === "[" && path && paths.has(path)) {
          return project(node.children);
        }
      }
      return "children" in node ? [{ ...node, children: project(node.children) }] : [node];
    });

  const visit = (node: Root | RootContent | PhrasingContent): void => {
    if (node.type === "paragraph" || node.type === "heading" || node.type === "tableCell") {
      node.children = project(node.children);
    } else if ("children" in node) {
      for (const child of node.children) visit(child);
    }
  };
  visit(tree);
}

export function projectAssistantFileLabels(
  markdown: string,
  links = collectAssistantFileLinks(markdown),
): string {
  for (const link of [...links].reverse())
    markdown = markdown.slice(0, link.start) + link.label + markdown.slice(link.end);
  return markdown;
}
