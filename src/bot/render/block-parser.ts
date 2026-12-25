import { toString } from "mdast-util-to-string";
import type {
  Blockquote,
  Code,
  Heading,
  List,
  ListItem,
  Paragraph,
  PhrasingContent,
  Root,
  RootContent,
  Table,
  TableCell,
} from "mdast";
import { unified } from "unified";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { extractInlinePlainText as extractInlineNodeText } from "./block-plain-text.js";
import { normalizeMarkdownForTelegramBlockParsing } from "./markdown-normalizer.js";
import { MARKED_TEXT_PATTERN, parseAssistantInlineMath } from "./inline-math-markdown.js";
import {
  projectAssistantFileLabelNodes,
  type AssistantMarkdownSource,
} from "./assistant-file-links.js";
import type { InlineNode, TableColumnAlign, TelegramBlock, TelegramListItem } from "./types.js";

const markdownProcessor = unified().use(remarkParse).use(remarkGfm);

interface ImageContext {
  definitions: Map<string, string>;
  omit: boolean;
}

type ImageBlock = Extract<TelegramBlock, { type: "image" }>;
type ImagePiece = PhrasingContent[] | ImageBlock;

function splitImageContent(nodes: PhrasingContent[], context: ImageContext): ImagePiece[] {
  const pieces: ImagePiece[] = [];
  let text: PhrasingContent[] = [];
  const flush = (): void => {
    if (text.length) pieces.push(text);
    text = [];
  };
  for (const node of nodes) {
    if (node.type === "image" || node.type === "imageReference") {
      if (context.omit) continue;
      flush();
      const path =
        node.type === "image" ? node.url : (context.definitions.get(node.identifier) ?? "");
      pieces.push({ type: "image", path, name: (node.alt || path).slice(0, 256) });
    } else if ("children" in node) {
      for (const piece of splitImageContent(node.children, context)) {
        if (Array.isArray(piece)) {
          text.push({ ...node, children: piece } as PhrasingContent);
        } else {
          flush();
          pieces.push(piece);
        }
      }
    } else {
      text.push(node);
    }
  }
  flush();
  return pieces;
}

function parseImageText(node: Paragraph | Heading, context: ImageContext): TelegramBlock[] {
  return splitImageContent(node.children, context).flatMap((piece) => {
    if (!Array.isArray(piece)) return [piece];
    const textNode = { ...node, children: piece };
    return textNode.type === "heading"
      ? parseHeadingBlock(textNode)
      : parseParagraphBlock(textNode);
  });
}

/** Remove only actual AST image nodes; code and unrelated text stay verbatim. */
export function omitMarkdownImages(markdown: string): string {
  const tree = markdownProcessor.parse(markdown) as Root;
  const spans: Array<[number, number]> = [];
  const visit = (node: {
    type: string;
    position?: Root["position"];
    children?: unknown[];
  }): void => {
    if (node.type === "image" || node.type === "imageReference") {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (start !== undefined && end !== undefined) spans.push([start, end]);
    } else {
      for (const child of node.children ?? []) visit(child as Parameters<typeof visit>[0]);
    }
  };
  visit(tree);
  for (const [start, end] of spans.reverse()) {
    markdown = markdown.slice(0, start) + markdown.slice(end);
  }
  return markdown;
}

export function hasMarkdownImages(markdown: string): boolean {
  return omitMarkdownImages(markdown) !== markdown;
}

/** Rich messages allow 16 nesting levels; deeper quotes and lists degrade to plain text. */
const MAX_NESTING_DEPTH = 6;

function pushTextNode(nodes: InlineNode[], text: string): void {
  if (!text) {
    return;
  }

  const previous = nodes.at(-1);
  if (previous?.type === "text") {
    previous.text += text;
    return;
  }

  nodes.push({ type: "text", text });
}

function prefixLines(text: string, prefix: string): string {
  return text
    .split("\n")
    .map((line) => `${prefix}${line}`)
    .join("\n");
}

function createPlainBlock(text: string): TelegramBlock[] {
  const normalized = text.trim();
  if (!normalized) {
    return [];
  }

  return [{ type: "plain", text: normalized }];
}

function extractInlinePlainText(nodes: PhrasingContent[]): string {
  let result = "";

  for (const node of nodes) {
    switch (node.type) {
      case "text":
        result += node.value;
        break;
      case "assistantInlineMath":
        result += `$${node.value}$`;
        break;
      case "strong":
      case "emphasis":
      case "delete":
      case "link":
        result += extractInlinePlainText(node.children);
        break;
      case "inlineCode":
        result += node.value;
        break;
      case "break":
        result += "\n";
        break;
      case "image":
        result += node.alt ?? "";
        break;
      case "imageReference":
        result += node.alt ?? "";
        break;
      case "linkReference":
        result += extractInlinePlainText(node.children);
        break;
      case "html":
        result += node.value;
        break;
      case "footnoteReference":
        result += `[^${node.identifier}]`;
        break;
      default:
        result += toString(node);
        break;
    }
  }

  return result;
}

function extractTableCellPlainText(cell: TableCell): string {
  return extractInlinePlainText(cell.children);
}

function extractListItemPlainText(
  item: ListItem,
  index: number,
  ordered: boolean,
  start: number,
): string {
  const prefix = item.checked === true ? "✅ " : item.checked === false ? "🔲 " : "";
  const marker = ordered ? `${start + index}. ` : "- ";
  const body = item.children.map(extractBlockPlainText).filter(Boolean).join("\n");

  return `${marker}${prefix}${body}`.trimEnd();
}

function extractBlockPlainText(node: RootContent | ListItem): string {
  switch (node.type) {
    case "paragraph":
    case "heading":
      return extractInlinePlainText(node.children);
    case "blockquote":
      return node.children
        .map(extractBlockPlainText)
        .filter(Boolean)
        .map((text) => prefixLines(text, "> "))
        .join("\n");
    case "list":
      return node.children
        .map((item, index) =>
          extractListItemPlainText(item, index, Boolean(node.ordered), node.start ?? 1),
        )
        .filter(Boolean)
        .join("\n");
    case "listItem":
      return node.children.map(extractBlockPlainText).filter(Boolean).join("\n");
    case "code":
      return node.value;
    case "table":
      return node.children
        .map((row) => row.children.map(extractTableCellPlainText).join(" | "))
        .join("\n");
    case "thematicBreak":
      return "──────────";
    case "html":
      return node.value;
    default:
      return toString(node);
  }
}

type InlineHtmlWrapper = Exclude<InlineNode["type"], "text" | "link" | "math">;

/**
 * Inline HTML tags Telegram can express, mapped to the node that carries them.
 * A tag outside this table stays visible as written: the markup may carry
 * meaning of its own, and dropping it would hide that from the reader.
 */
const INLINE_HTML_WRAPPERS = new Map<string, InlineHtmlWrapper>([
  ["b", "bold"],
  ["strong", "bold"],
  ["i", "italic"],
  ["em", "italic"],
  ["s", "strike"],
  ["del", "strike"],
  ["strike", "strike"],
  ["u", "underline"],
  ["ins", "underline"],
  ["tg-spoiler", "spoiler"],
  ["sub", "subscript"],
  ["sup", "superscript"],
  ["mark", "marked"],
  // Telegram has no keyboard tag; monowidth is the closest thing it draws.
  ["kbd", "code"],
  ["code", "code"],
]);

const INLINE_HTML_TAG_PATTERN = /^<(\/?)([a-z][a-z0-9-]*)(?:\s[^>]*?)?\/?>$/i;

function parseInlineHtmlTag(value: string): { name: string; closing: boolean } | null {
  const match = INLINE_HTML_TAG_PATTERN.exec(value.trim());
  const name = match?.[2];
  if (!name) {
    return null;
  }
  return { name: name.toLowerCase(), closing: match[1] === "/" };
}

/** An opened tag and the nodes it collects until its closing tag arrives. */
interface InlineHtmlFrame {
  name: string;
  wrapper: InlineHtmlWrapper;
  /** The tag as written, shown verbatim when it turns out never to close. */
  raw: string;
  nodes: InlineNode[];
}

function closeInlineHtmlFrame(frame: InlineHtmlFrame, closed: boolean): InlineNode[] {
  if (!closed) {
    return [{ type: "text", text: frame.raw }, ...frame.nodes];
  }

  return frame.wrapper === "code"
    ? [{ type: "code", text: extractInlineNodeText(frame.nodes) }]
    : [{ type: frame.wrapper, children: frame.nodes }];
}

/** Appends parsed nodes, merging text across the seam so runs stay in one node. */
function pushInlineNodes(target: InlineNode[], nodes: InlineNode[]): void {
  for (const node of nodes) {
    if (node.type === "text") {
      pushTextNode(target, node.text);
      continue;
    }

    target.push(node);
  }
}

type TextRun = Extract<PhrasingContent, { type: "text" | "assistantInlineMath" }>;

function isTextRun(node: PhrasingContent): node is TextRun {
  return node.type === "text" || node.type === "assistantInlineMath";
}

function pushTextRun(nodes: InlineNode[], run: TextRun[]): void {
  const formulas: Array<{ offset: number; expression: string }> = [];
  let value = "";
  for (const node of run) {
    if (node.type === "text") {
      value += node.value;
    } else {
      formulas.push({ offset: value.length, expression: node.value });
      // Only for finding our ==mark== ranges. Math is indivisible in this pass.
      value += "\uFFFC";
    }
  }

  let formulaIndex = 0;
  const appendRange = (target: InlineNode[], start: number, end: number): void => {
    for (
      let formula = formulas[formulaIndex];
      formula && formula.offset < end;
      formula = formulas[++formulaIndex]
    ) {
      const { offset, expression } = formula;
      pushTextNode(target, value.slice(start, offset));
      target.push({ type: "math", expression });
      start = offset + 1;
    }
    pushTextNode(target, value.slice(start, end));
  };

  let lastIndex = 0;
  for (const match of value.matchAll(MARKED_TEXT_PATTERN)) {
    appendRange(nodes, lastIndex, match.index);
    const children: InlineNode[] = [];
    lastIndex = match.index + match[0].length;
    appendRange(children, match.index + 2, lastIndex - 2);
    nodes.push({ type: "marked", children });
  }
  appendRange(nodes, lastIndex, value.length);
}

function parseInlineNodes(nodes: PhrasingContent[]): InlineNode[] | null {
  const result: InlineNode[] = [];
  /** Tags opened but not yet closed; the innermost one collects what follows. */
  const open: InlineHtmlFrame[] = [];
  const target = (): InlineNode[] => open.at(-1)?.nodes ?? result;

  for (let index = 0; ; index++) {
    const node = nodes[index];
    if (!node) break;
    if (isTextRun(node)) {
      const run = [node];
      while (index + 1 < nodes.length) {
        const next = nodes[index + 1];
        if (!next || !isTextRun(next) || (run.at(-1)?.type === "text" && next.type === "text")) break;
        run.push(next);
        index++;
      }
      pushTextRun(target(), run);
      continue;
    }
    switch (node.type) {
      case "strong": {
        const children = parseInlineNodes(node.children);
        if (!children) {
          return null;
        }

        target().push({ type: "bold", children });
        break;
      }
      case "emphasis": {
        const children = parseInlineNodes(node.children);
        if (!children) {
          return null;
        }

        target().push({ type: "italic", children });
        break;
      }
      case "delete": {
        const children = parseInlineNodes(node.children);
        if (!children) {
          return null;
        }

        target().push({ type: "strike", children });
        break;
      }
      case "inlineCode":
        target().push({ type: "code", text: node.value });
        break;
      case "link": {
        const children = parseInlineNodes(node.children);
        if (!children) {
          return null;
        }

        target().push({ type: "link", text: children, url: node.url });
        break;
      }
      case "break":
        pushTextNode(target(), "\n");
        break;
      case "html": {
        const tag = parseInlineHtmlTag(node.value);
        if (!tag) {
          return null;
        }

        if (tag.name === "br") {
          pushTextNode(target(), "\n");
          break;
        }

        if (!tag.closing) {
          const wrapper = INLINE_HTML_WRAPPERS.get(tag.name);
          if (wrapper) {
            open.push({ name: tag.name, wrapper, raw: node.value, nodes: [] });
          } else {
            pushTextNode(target(), node.value);
          }

          break;
        }

        const index = open.map((frame) => frame.name).lastIndexOf(tag.name);
        if (index === -1) {
          pushTextNode(target(), node.value);
          break;
        }

        // Tags opened inside the one being closed never closed themselves:
        // they keep their markup visible along with their content.
        while (open.length > index) {
          const frame = open.pop();
          if (!frame) {
            break;
          }
          pushInlineNodes(target(), closeInlineHtmlFrame(frame, open.length === index));
        }

        break;
      }
      default:
        return null;
    }
  }

  while (open.length > 0) {
    const frame = open.pop();
    if (!frame) {
      break;
    }
    pushInlineNodes(target(), closeInlineHtmlFrame(frame, false));
  }

  return result;
}

function parseParagraphBlock(node: Paragraph): TelegramBlock[] {
  const inlines = parseInlineNodes(node.children);
  if (!inlines) {
    return createPlainBlock(extractBlockPlainText(node));
  }

  return [{ type: "paragraph", inlines }];
}

function parseHeadingBlock(node: Heading): TelegramBlock[] {
  const inlines = parseInlineNodes(node.children);
  if (!inlines) {
    return createPlainBlock(extractBlockPlainText(node));
  }

  return [
    {
      type: "heading",
      level: Math.min(6, Math.max(1, Math.floor(node.depth))),
      inlines,
    },
  ];
}

function parseBlockquoteBlock(
  node: Blockquote,
  depth: number,
  context?: ImageContext,
): TelegramBlock[] {
  if (depth >= MAX_NESTING_DEPTH) {
    return createPlainBlock(extractBlockPlainText(node));
  }

  const blocks = node.children.flatMap((child) => parseRootContent(child, depth + 1, context));
  if (blocks.length === 0) {
    return [];
  }

  return [{ type: "blockquote", blocks }];
}

function parseListItem(item: ListItem, depth: number, context?: ImageContext): TelegramListItem {
  return {
    blocks: item.children.flatMap((child) => parseRootContent(child, depth, context)),
    ...(typeof item.checked === "boolean" ? { checked: item.checked } : {}),
  };
}

function parseListBlock(node: List, depth: number, context?: ImageContext): TelegramBlock[] {
  if (depth >= MAX_NESTING_DEPTH) {
    return createPlainBlock(extractBlockPlainText(node));
  }

  const items = node.children.map((item) => parseListItem(item, depth + 1, context));
  if (items.length === 0) {
    return [];
  }

  const start = node.start ?? 1;
  return [
    { type: "list", ordered: Boolean(node.ordered), items, ...(start !== 1 ? { start } : {}) },
  ];
}

/** Fence languages that Telegram renders as a native formula instead of a code block. */
const MATH_FENCE_LANGUAGES = new Set(["math", "latex", "tex"]);

function parseCodeBlock(node: Code): TelegramBlock[] {
  const language = node.lang?.trim().toLowerCase();
  if (language && MATH_FENCE_LANGUAGES.has(language)) {
    const expression = node.value.trim();
    return expression ? [{ type: "math", expression }] : [];
  }

  return [{ type: "code", language: node.lang ?? undefined, text: node.value }];
}

/** Markdown declares column alignment in the delimiter row; unset columns stay left. */
function parseColumnAlign(align: Table["align"]): TableColumnAlign[] | undefined {
  if (!align || align.every((value) => value === null)) {
    return undefined;
  }

  return align.map((value) => value ?? "left");
}

function parseTableBlock(node: Table): TelegramBlock[] {
  const rows = node.children.map((row) => row.children.map(extractTableCellPlainText));
  if (rows.length === 0) {
    return [];
  }

  const align = parseColumnAlign(node.align);
  return [{ type: "table", rows, ...(align ? { align } : {}) }];
}

function parseRootContent(node: RootContent, depth = 0, context?: ImageContext): TelegramBlock[] {
  switch (node.type) {
    case "paragraph":
      return context ? parseImageText(node, context) : parseParagraphBlock(node);
    case "heading":
      return context ? parseImageText(node, context) : parseHeadingBlock(node);
    case "blockquote":
      return parseBlockquoteBlock(node, depth, context);
    case "list":
      return parseListBlock(node, depth, context);
    case "code":
      return parseCodeBlock(node);
    case "table": {
      if (!context) return parseTableBlock(node);
      const images: ImageBlock[] = [];
      const table = {
        ...node,
        children: node.children.map((row) => ({
          ...row,
          children: row.children.map((cell) => ({
            ...cell,
            children: splitImageContent(cell.children, context).flatMap((piece) => {
              if (Array.isArray(piece)) return piece;
              images.push(piece);
              return [];
            }),
          })),
        })),
      };
      return [...parseTableBlock(table), ...images];
    }
    case "thematicBreak":
      return [{ type: "rule" }];
    default:
      return createPlainBlock(extractBlockPlainText(node));
  }
}

export function parseTelegramBlocks(markdown: string, images = false): TelegramBlock[] {
  const normalized = normalizeMarkdownForTelegramBlockParsing(markdown).trim();
  if (!normalized) {
    return [];
  }

  return parseTree(markdownProcessor.parse(normalized) as Root, images);
}

function parseTree(tree: Root, images: boolean | "omit"): TelegramBlock[] {
  const context = images
    ? {
        definitions: new Map(
          tree.children
            .filter((node) => node.type === "definition")
            .map((node) => [node.identifier, node.url]),
        ),
        omit: images === "omit",
      }
    : undefined;
  return tree.children.flatMap((node) => parseRootContent(node, 0, context));
}

/**
 * The projected text retains the legacy file/image display when no inline math
 * is present. Math must be recognized before those projections can join text
 * from different Markdown spans.
 */
export function parseAssistantTelegramBlocks(
  text: string,
  images: boolean,
  source: AssistantMarkdownSource = { text },
): TelegramBlock[] {
  if (!source.text.includes("$")) return parseTelegramBlocks(text, images);

  const normalized = normalizeMarkdownForTelegramBlockParsing(source.text).trim();
  const originalTree = markdownProcessor.parse(normalized) as Root;
  const mathTree = parseAssistantInlineMath(markdownProcessor, normalized, originalTree);
  if (!mathTree) {
    return source.text === text
      ? parseTree(originalTree, images)
      : parseTelegramBlocks(text, images);
  }

  if (source.filePaths?.size) {
    projectAssistantFileLabelNodes(mathTree, normalized, source.filePaths);
  }
  return parseTree(mathTree, images || "omit");
}
