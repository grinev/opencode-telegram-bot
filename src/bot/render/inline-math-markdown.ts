import type { Heading, ListItem, Literal, Paragraph, PhrasingContent, Root, RootContent } from "mdast";
import type { Tokenizer } from "micromark-util-types";
import type { Processor } from "unified";

interface InlineMath extends Literal {
  type: "assistantInlineMath";
  value: string;
}

declare module "mdast" {
  interface PhrasingContentMap {
    assistantInlineMath: InlineMath;
  }
  interface RootContentMap {
    assistantInlineMath: InlineMath;
  }
}

declare module "micromark-util-types" {
  interface TokenTypeMap {
    assistantInlineMath: "assistantInlineMath";
  }
}

/** Telegram recognizes this mark in decoded text; remark has no node for it. */
export const MARKED_TEXT_PATTERN = /==(?=\S)([\s\S]*?\S)==/g;

interface TextScope {
  text: string;
  scope: symbol | undefined;
}

function isEscaped(source: string, offset: number): boolean {
  let backslashes = 0;
  while (source[offset - 1 - backslashes] === "\\") backslashes++;
  return backslashes % 2 === 1;
}

/**
 * Markdown only decodes dollars, never creates source delimiter positions for
 * them. Match their order in the raw and decoded runs. This also recovers the
 * text positions lost when GFM turns part of a decoded run into an autolink.
 */
function collectTextDollars(
  source: string,
  start: number,
  end: number,
  runs: TextScope[],
  offsets: Map<number, symbol>,
): void {
  const rawDollars = [...source.slice(start, end).matchAll(/\$|&(?:dollar|#0{0,5}36|#[xX]0{0,4}24);/g)]
    .filter((match) => match[0] === "$" || !isEscaped(source, start + match.index));
  const decodedScopes = runs.flatMap(({ text, scope }) => {
    const marks = text.matchAll(MARKED_TEXT_PATTERN);
    let mark = marks.next().value;
    let markedScope = Symbol();
    return [...text.matchAll(/\$/g)].map(({ index }) => {
      while (mark && index >= mark.index + mark[0].length) {
        mark = marks.next().value;
        markedScope = Symbol();
      }
      return scope && mark && index >= mark.index ? markedScope : scope;
    });
  });

  if (rawDollars.length !== decodedScopes.length) return;
  rawDollars.forEach((match, index) => {
    const scope = decodedScopes[index];
    if (scope && match[0] === "$") offsets.set(start + match.index, scope);
  });
}

type InlineContainer = Pick<Paragraph | Heading, "children" | "position">;

function hasOffsets(node: PhrasingContent): boolean {
  return node.position?.start.offset !== undefined && node.position.end.offset !== undefined;
}

function collectInlineDollars(
  source: string,
  container: InlineContainer,
  offsets: Map<number, symbol>,
): void {
  let previousEnd = container.position?.start.offset;
  let scope = Symbol();
  const codeTags: string[] = [];
  const nodes = container.children;

  for (let index = 0; ; index++) {
    const node = nodes[index];
    if (!node) break;
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start === undefined || end === undefined) {
      const runs: TextScope[] = [];
      for (let fragment: PhrasingContent | undefined = node; fragment && !hasOffsets(fragment); fragment = nodes[++index]) {
        if (fragment.type === "text") {
          runs.push({ text: fragment.value, scope: codeTags.length ? undefined : scope });
        } else if (fragment.type === "link") {
          // GFM's compiler also creates links from decoded text (e.g. http&#58;//).
          runs.push({ text: fragment.children.map((child) => child.type === "text" ? child.value : "").join(""), scope: undefined });
          scope = Symbol();
        }
      }
      const groupEnd = nodes[index]?.position?.start.offset ?? container.position?.end.offset;
      if (previousEnd !== undefined && groupEnd !== undefined) {
        collectTextDollars(source, previousEnd, groupEnd, runs, offsets);
      }
      index--;
      continue;
    }

    previousEnd = end;
    if (node.type === "html") {
      const tag = /^<(\/?)(code|kbd)\b/i.exec(node.value);
      if (tag?.[2]) {
        const name = tag[2].toLowerCase();
        if (!tag[1]) codeTags.push(name);
        else if (codeTags.includes(name)) codeTags.length = codeTags.lastIndexOf(name);
      }
      scope = Symbol();
      continue;
    }
    if (codeTags.length) continue;

    switch (node.type) {
      case "text":
        if (node.value.includes("$")) {
          collectTextDollars(source, start, end, [{ text: node.value, scope }], offsets);
        }
        break;
      case "emphasis":
      case "strong":
      case "delete":
        collectInlineDollars(source, node, offsets);
        break;
      case "link":
      case "linkReference":
        if (source[start] === "[") collectInlineDollars(source, node, offsets);
        scope = Symbol();
        break;
      default:
        // Code, images, and non-text inlines keep their own syntax.
        scope = Symbol();
    }
  }
}

function approvedMathRanges(source: string, tree: Root): Map<number, number> {
  const scopes = new Map<number, symbol>();
  const visit = (node: RootContent | ListItem): void => {
    if (node.type === "paragraph" || node.type === "heading") {
      collectInlineDollars(source, node, scopes);
    } else if (node.type === "blockquote" || node.type === "list" || node.type === "listItem") {
      node.children.forEach(visit);
    }
  };
  tree.children.forEach(visit);

  const ranges = new Map<number, number>();
  for (let start = source.indexOf("$"); start !== -1; ) {
    const end = source.indexOf("$", start + 1);
    if (end === -1) break;
    const scope = scopes.get(start);
    if (
      scope &&
      scope === scopes.get(end) &&
      end > start + 1 &&
      source[start - 1] !== "$" &&
      source[end + 1] !== "$" &&
      !isEscaped(source, start) &&
      !isEscaped(source, end) &&
      !/\s/.test(source.charAt(start + 1)) &&
      !/\s/.test(source.charAt(end - 1)) &&
      !/^[\p{L}\p{Nd}_]/u.test(source.slice(end + 1, end + 3)) &&
      !/[\r\n]/.test(source.slice(start + 1, end))
    ) {
      ranges.set(start, end + 1);
      start = source.indexOf("$", end + 1);
    } else {
      start = end;
    }
  }
  return ranges;
}

/**
 * Reuse the regular tree to decide precedence, then let Markdown decode all
 * surrounding syntax. Only approved ranges bypass decoding.
 */
export function parseAssistantInlineMath(
  processor: Processor<Root>,
  source: string,
  tree: Root,
): Root | undefined {
  if (!source.includes("$")) return undefined;
  const ranges = approvedMathRanges(source, tree);
  if (!ranges.size) return undefined;

  const tokenize: Tokenizer = function (effects, ok, nok) {
    const end = ranges.get(this.now().offset);
    if (end === undefined) return nok;
    const consume: ReturnType<Tokenizer> = (code) => {
      if (this.now().offset === end) {
        effects.exit("assistantInlineMath");
        return ok(code);
      }
      if (code === null || code === -3 || code === -4 || code === -5) return nok(code);
      effects.consume(code);
      return consume;
    };
    effects.enter("assistantInlineMath");
    return consume;
  };

  let compiledMath = false;
  const result = processor()
    .use(function () {
      const data = this.data();
      (data.micromarkExtensions ??= []).push({ text: { 36: { tokenize } } });
      (data.fromMarkdownExtensions ??= []).push({
        enter: {
          assistantInlineMath(token) {
            compiledMath = true;
            this.enter({
              type: "assistantInlineMath",
              value: source.slice(token.start.offset + 1, token.end.offset - 1),
            }, token);
          },
        },
        exit: {
          assistantInlineMath(token) {
            this.exit(token);
          },
        },
      });
    })
    .parse(source);
  return compiledMath ? result : undefined;
}
