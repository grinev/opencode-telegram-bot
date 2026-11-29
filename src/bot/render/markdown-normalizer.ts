import type { PhrasingContent, Root, RootContent } from "mdast";
import { unified } from "unified";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";

interface NormalizeMarkdownOptions {
  preserveBlockMarkup: boolean;
}

const markdownProcessor = unified().use(remarkParse).use(remarkGfm);

type CodeLine = "block" | "inline-start" | "inline-continuation";

interface CodeFence {
  start: number;
  end: number;
  bareBackticks: boolean;
  closed: boolean;
}

interface CodeLayout {
  lines: Map<number, CodeLine>;
  fences: Map<number, CodeFence>;
}

/** Zero-based source lines occupied by literal code and actual code fences. */
function collectCodeLines(sourceLines: string[]): CodeLayout {
  const lines = new Map<number, CodeLine>();
  const fences = new Map<number, CodeFence>();
  const visit = (node: Root | RootContent | PhrasingContent): void => {
    if (node.type === "code" || node.type === "inlineCode") {
      if (node.position) {
        const start = node.position.start.line;
        const end = node.position.end.line;

        if (node.type === "code") {
          const openingLine = sourceLines[start - 1];
          // remark starts fenced code at the delimiter and indented code at its indentation.
          const opening = openingLine
            ?.slice(node.position.start.column - 1)
            .match(/^(?:`{3,}|~{3,})/)?.[0];
          if (opening) {
            const closing = sourceLines[end - 1]?.trim() ?? "";
            const hasClosingLine =
              end > start &&
              closing.length >= opening.length &&
              closing[0] === opening[0] &&
              /^(?:`+|~+)$/.test(closing);
            fences.set(start - 1, {
              start: start - 1,
              end: end - 1,
              bareBackticks: opening.startsWith("`") && openingLine?.trim() === opening,
              // A backtick line can be part of the body when it is too deeply indented.
              closed:
                hasClosingLine &&
                (node.value === "" || node.value.split(/\r?\n/).length < end - start),
            });
          }
        }

        for (let line = start; line <= end; line++) {
          const kind =
            node.type === "code"
              ? "block"
              : line === start
                ? "inline-start"
                : "inline-continuation";
          if (kind !== "inline-start" || !lines.has(line - 1)) {
            lines.set(line - 1, kind);
          }
        }
      }
      return;
    }

    if ("children" in node) {
      for (const child of node.children) {
        visit(child);
      }
    }
  };

  visit(markdownProcessor.parse(sourceLines.join("\n")) as Root);
  return { lines, fences };
}

/** Drops the opening fence indentation so the formula keeps its own layout. */
function stripIndent(line: string, indent: string): string {
  if (!indent) {
    return line;
  }

  return line.startsWith(indent) ? line.slice(indent.length) : line.trimStart();
}

function isHorizontalRuleLine(line: string): boolean {
  const normalized = line.trim();
  if (!normalized) {
    return false;
  }

  return /^([-*_])(?:\s*\1){2,}$/.test(normalized);
}

function isHeadingLine(line: string): boolean {
  return /^\s{0,3}#{1,6}\s+\S/.test(line);
}

/** `$$ formula $$` on a single line, as models often emit it. */
function extractSingleLineMath(line: string): string | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("$$") || !trimmed.endsWith("$$") || trimmed.length <= 4) {
    return null;
  }

  const expression = trimmed.slice(2, -2).trim();
  return expression ? expression : null;
}

function isMathFenceLine(line: string): boolean {
  return line.trim() === "$$";
}

/** A math fence must be longer than any backtick run that starts an expression line. */
function mathFenceLength(lines: string[]): number {
  let longest = 0;
  for (const line of lines) {
    const run = line.trimStart().match(/^`+/)?.[0];
    if (run && run.length >= 3) {
      longest = Math.max(longest, run.length);
    }
  }

  return Math.max(3, longest + 1);
}

function recoverMathFence(
  sourceLines: string[],
  originalCode: CodeLayout,
  start: number,
  fence: CodeFence,
  indent: string,
): { end: number; sourceLines: string[]; code: CodeLayout } | undefined {
  // Bare backticks in a formula can make remark mistake the rest of the reply for code.
  // A blank before a complete block separates it from the unmatched `$$`.
  if (!fence.bareBackticks || (fence.closed && !sourceLines[fence.start - 1]?.trim())) {
    return undefined;
  }

  const lastBodyLine = fence.closed ? fence.end - 1 : fence.end;
  for (let end = fence.start + 1; end <= lastBodyLine; end++) {
    const line = sourceLines[end];
    // Up to three spaces beyond the formula's own indentation are still Markdown markup.
    const extraIndent = line?.startsWith(indent) ? line.slice(indent.length) : line;
    if (extraIndent === undefined || !/^ {0,3}\$\$[ \t\r]*$/.test(extraIndent)) {
      continue;
    }

    const revisedLines = [...sourceLines];
    const mathFence = "`".repeat(mathFenceLength(sourceLines.slice(start + 1, end)));
    revisedLines[start] = `${indent}${mathFence}math`;
    revisedLines[end] = `${indent}${mathFence}`;
    const code = collectCodeLines(revisedLines);

    if (fence.closed) {
      // Reassign the apparent closer only if it belongs to a separate, complete
      // block in the new parse and no existing later block would be swallowed.
      const followingFence = [...code.fences.values()].find(
        (next) =>
          next.start > end && next.start <= fence.end && next.end >= fence.end && next.closed,
      );
      if (!followingFence) {
        return undefined;
      }
      for (let line = fence.end + 1; line <= followingFence.end; line++) {
        if (originalCode.fences.get(line)?.closed) {
          return undefined;
        }
      }
    }

    return { end, sourceLines: revisedLines, code };
  }

  return undefined;
}

function normalizeHeadingLine(line: string): string {
  const match = line.match(/^\s{0,3}#{1,6}\s+(.+?)\s*$/);
  const heading = match?.[1];
  if (!heading) {
    return line;
  }

  return `**${heading}**`;
}

function normalizeChecklistLine(line: string): string | null {
  const match = line.match(/^(\s*)(?:[-+*]|\d+\.)\s+\[( |x|X)\]\s+(.*)$/);
  const indent = match?.[1];
  const checked = match?.[2];
  const rest = match?.[3];
  if (indent === undefined || checked === undefined || rest === undefined) {
    return null;
  }

  const marker = checked.toLowerCase() === "x" ? "✅" : "🔲";
  return `${indent}${marker} ${rest}`;
}

function normalizeMarkdown(text: string, options: NormalizeMarkdownOptions): string {
  const lines = text.split("\n");
  let codeSource = lines;
  let code = collectCodeLines(codeSource);
  const output: string[] = [];
  let inQuote = false;

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (line === undefined) {
      continue;
    }

    const codeLine = code.lines.get(index);
    if (codeLine) {
      const hasQuoteMarker = line.trimStart().startsWith(">");
      if (codeLine === "block") {
        inQuote = false;
      } else if (codeLine === "inline-start" && hasQuoteMarker) {
        inQuote = true;
      }
      output.push(inQuote && !hasQuoteMarker ? `> ${line}` : line);
      continue;
    }

    if (!line.trim()) {
      inQuote = false;
      output.push(line);
      continue;
    }

    const indent = line.match(/^[ \t]*/)?.[0] ?? "";
    const singleLineMath = extractSingleLineMath(line);
    if (singleLineMath) {
      const fence = "`".repeat(mathFenceLength([singleLineMath]));
      output.push(`${indent}${fence}math`, `${indent}${singleLineMath}`, `${indent}${fence}`);
      inQuote = false;
      continue;
    }

    if (isMathFenceLine(line)) {
      let closingIndex = -1;
      for (let inner = index + 1; inner < lines.length; inner++) {
        const fence = code.fences.get(inner);
        if (fence) {
          const recovered = recoverMathFence(codeSource, code, index, fence, indent);
          if (recovered) {
            closingIndex = recovered.end;
            codeSource = recovered.sourceLines;
            code = recovered.code;
          }
          break;
        }

        // Literal inline and indented code can be part of the formula, but their
        // `$$` lines cannot close it.
        if (code.lines.has(inner)) {
          continue;
        }

        const innerLine = lines[inner];
        if (innerLine !== undefined && isMathFenceLine(innerLine)) {
          closingIndex = inner;
          break;
        }
      }

      if (closingIndex !== -1) {
        const expression = lines
          .slice(index + 1, closingIndex)
          .map((expressionLine) => stripIndent(expressionLine, indent))
          .join("\n")
          .trim();
        if (expression) {
          const emittedLines = expression.split("\n");
          const fence = "`".repeat(mathFenceLength(emittedLines));
          output.push(`${indent}${fence}math`);
          for (const expressionLine of emittedLines) {
            output.push(expressionLine ? `${indent}${expressionLine}` : "");
          }
          output.push(`${indent}${fence}`);
          index = closingIndex;
          inQuote = false;
          continue;
        }
      }
    }

    if (isHeadingLine(line)) {
      output.push(options.preserveBlockMarkup ? line : normalizeHeadingLine(line));
      inQuote = false;
      continue;
    }

    if (isHorizontalRuleLine(line)) {
      output.push(options.preserveBlockMarkup ? line : "──────────");
      inQuote = false;
      continue;
    }

    const trimmedLeft = line.trimStart();
    if (trimmedLeft.startsWith(">")) {
      inQuote = true;
      const quoteContent = trimmedLeft.replace(/^>\s?/, "");
      const normalizedChecklistInQuote = normalizeChecklistLine(quoteContent);
      output.push(
        normalizedChecklistInQuote && !options.preserveBlockMarkup
          ? `> ${normalizedChecklistInQuote.trimStart()}`
          : `> ${quoteContent.trimStart()}`,
      );
      continue;
    }

    const normalizedChecklist = normalizeChecklistLine(line);
    if (normalizedChecklist) {
      if (options.preserveBlockMarkup) {
        output.push(inQuote ? `> ${trimmedLeft}` : line);
      } else {
        output.push(inQuote ? `> ${normalizedChecklist.trimStart()}` : normalizedChecklist);
      }
      continue;
    }

    if (inQuote) {
      output.push(`> ${trimmedLeft}`);
      continue;
    }

    output.push(line);
  }

  return output.join("\n");
}

export function normalizeMarkdownForTelegramRendering(text: string): string {
  return normalizeMarkdown(text, { preserveBlockMarkup: false });
}

export function normalizeMarkdownForTelegramBlockParsing(text: string): string {
  return normalizeMarkdown(text, { preserveBlockMarkup: true });
}
