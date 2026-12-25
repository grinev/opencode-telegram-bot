import { describe, expect, it } from "vitest";
import {
  renderTelegramBlocks,
  renderTelegramParts,
  toRenderedBlocks,
} from "../../../src/bot/render/pipeline.js";
import { countRichBlocks, countRichChars } from "../../../src/bot/render/rich-blocks.js";
import { defined } from "../../helpers/defined.js";

describe("bot/render/pipeline", () => {
  it("renders markdown into native blocks paired with plain projections", () => {
    expect(renderTelegramBlocks("# Title\n\nParagraph with **bold**\n\n- item")).toEqual([
      {
        block: { type: "heading", text: "Title", size: 1 },
        plainText: "Title",
      },
      {
        block: { type: "paragraph", text: ["Paragraph with ", { type: "bold", text: "bold" }] },
        plainText: "Paragraph with bold",
      },
      {
        block: { type: "list", items: [{ blocks: [{ type: "paragraph", text: "item" }] }] },
        plainText: "- item",
      },
    ]);
  });

  it("lifts a sub-list out of a numbered item and keeps the numbering running", () => {
    const markdown = ["1. one", "2. two", "   - child", "3. three"].join("\n");

    expect(renderTelegramBlocks(markdown).map((rendered) => rendered.block)).toEqual([
      { type: "paragraph", text: ["1. ", "one", "\n2. ", "two"] },
      { type: "list", items: [{ blocks: [{ type: "paragraph", text: "child" }] }] },
      { type: "paragraph", text: ["3. ", "three"] },
    ]);
  });

  it.each([
    ["a code block", "```sh\nnpm ci\n```"],
    ["a paragraph", "Then wait."],
    ["a bullet list", "- note"],
  ])("keeps the step numbers when %s stands between the steps", (_name, between) => {
    const markdown = ["1. one", between, "2. two", between, "3. three", "4. four"].join("\n\n");

    const plainText = renderTelegramBlocks(markdown).map((rendered) => rendered.plainText);

    expect(plainText.filter((text) => /^\d/.test(text))).toEqual([
      "1. one",
      "2. two",
      "3. three\n4. four",
    ]);
  });

  it("starts at 1 again when the markdown does", () => {
    const markdown = ["1. one", "2. two", "", "Next part:", "", "1. first", "2. second"].join("\n");

    expect(renderTelegramBlocks(markdown).map((rendered) => rendered.block)).toEqual([
      { type: "paragraph", text: ["1. ", "one", "\n2. ", "two"] },
      { type: "paragraph", text: "Next part:" },
      { type: "paragraph", text: ["1. ", "first", "\n2. ", "second"] },
    ]);
  });

  it("keeps the start of a numbered list nested in a numbered item", () => {
    const markdown = ["2. two", "", "   3. sub c", "   4. sub d", "", "3. three"].join("\n");

    expect(renderTelegramBlocks(markdown)).toEqual([
      {
        block: {
          type: "paragraph",
          text: ["2. ", "two", "\n   3. sub c\n   4. sub d", "\n3. ", "three"],
        },
        plainText: "2. two\n   3. sub c\n   4. sub d\n3. three",
      },
    ]);
  });

  it("continues from the markdown number after content is lifted out of an item", () => {
    const markdown = ["4. four", "   - child", "5. five"].join("\n");

    expect(renderTelegramBlocks(markdown).map((rendered) => rendered.block)).toEqual([
      { type: "paragraph", text: ["4. ", "four"] },
      { type: "list", items: [{ blocks: [{ type: "paragraph", text: "child" }] }] },
      { type: "paragraph", text: ["5. ", "five"] },
    ]);
  });

  it("keeps a sub-list that is written out as text indented inside its item", () => {
    const markdown = ["1. one", "   1. sub a", "   2. sub b", "2. two"].join("\n");

    expect(renderTelegramBlocks(markdown).map((rendered) => rendered.block)).toEqual([
      {
        type: "paragraph",
        text: ["1. ", "one", "\n   1. sub a\n   2. sub b", "\n2. ", "two"],
      },
    ]);
  });

  it("lifts a sub-list that carries native content rather than flattening it", () => {
    const markdown = ["1. one", "   1. sub a", "      - deep bullet", "   2. sub b", "2. two"].join(
      "\n",
    );

    expect(renderTelegramBlocks(markdown).map((rendered) => rendered.block)).toEqual([
      { type: "paragraph", text: ["1. ", "one"] },
      { type: "paragraph", text: ["1. ", "sub a"] },
      { type: "list", items: [{ blocks: [{ type: "paragraph", text: "deep bullet" }] }] },
      { type: "paragraph", text: ["2. ", "sub b"] },
      { type: "paragraph", text: ["2. ", "two"] },
    ]);
  });

  it("still lifts native content out of an item that also holds a text sub-list", () => {
    const markdown = [
      "1. one",
      "   1. sub a",
      "",
      "   ```ts",
      "   const a = 1;",
      "   ```",
      "",
      "2. two",
    ].join("\n");

    expect(renderTelegramBlocks(markdown).map((rendered) => rendered.block)).toEqual([
      { type: "paragraph", text: ["1. ", "one", "\n   1. sub a"] },
      { type: "pre", text: "const a = 1;", language: "ts" },
      { type: "paragraph", text: ["2. ", "two"] },
    ]);
  });

  it("keeps a sub-list inside its item when the list stays native", () => {
    const markdown = ["- one", "- two", "  - child"].join("\n");

    expect(renderTelegramBlocks(markdown).map((rendered) => rendered.block)).toEqual([
      {
        type: "list",
        items: [
          { blocks: [{ type: "paragraph", text: "one" }] },
          {
            blocks: [
              { type: "paragraph", text: "two" },
              { type: "list", items: [{ blocks: [{ type: "paragraph", text: "child" }] }] },
            ],
          },
        ],
      },
    ]);
  });

  it("renders a whole reply as a single part", () => {
    const markdown = [
      "# Title",
      "",
      "Paragraph with **bold**",
      "",
      "| a | b |",
      "| --- | --- |",
      "| 1 | 2 |",
      "",
      "> quoted",
      "",
      "- item",
    ].join("\n");

    const parts = renderTelegramParts(markdown);

    expect(parts).toHaveLength(1);
    expect(defined(parts[0]).source).toBe("blocks");
    expect(defined(parts[0]).blocks.map((block) => block.type)).toEqual([
      "heading",
      "paragraph",
      "table",
      "blockquote",
      "list",
    ]);
    expect(defined(parts[0]).fallbackText).toContain("Paragraph with bold");
  });

  it("keeps a reply longer than a plain text message in one part", () => {
    const markdown = Array.from({ length: 60 }, (_, index) => `Paragraph ${index} ${"x".repeat(100)}`).join(
      "\n\n",
    );

    const parts = renderTelegramParts(markdown);

    expect(markdown.length).toBeGreaterThan(4096);
    expect(parts).toHaveLength(1);
  });

  it("splits an oversized reply so that every part fits both budgets", () => {
    const markdown = Array.from({ length: 40 }, (_, index) => `Paragraph ${index}`).join("\n\n");

    const parts = renderTelegramParts(markdown, { maxChars: 60, maxBlocks: 5 });

    expect(parts.length).toBeGreaterThan(1);
    for (const part of parts) {
      const chars = part.blocks.reduce((total, block) => total + countRichChars(block), 0);
      const units = part.blocks.reduce((total, block) => total + countRichBlocks(block), 0);
      expect(chars).toBeLessThanOrEqual(60);
      expect(units).toBeLessThanOrEqual(5);
    }
  });

  it("splits an oversized code fence into several preformatted blocks", () => {
    const parts = renderTelegramParts(
      "```ts\nconst first = 1;\nconst second = 2;\nconst third = 3;\n```",
      { maxChars: 20 },
    );

    expect(parts.length).toBeGreaterThan(1);
    expect(
      parts.flatMap((part) => part.blocks).every((block) => block.type === "pre"),
    ).toBe(true);
  });

  it("splits an oversized table by rows and repeats the header", () => {
    const rows = Array.from({ length: 12 }, (_, index) => `| api${index}.js | +${index} |`);
    const parts = renderTelegramParts(
      ["| Name | Score |", "| --- | --- |", ...rows].join("\n"),
      { maxChars: 100_000, maxBlocks: 6 },
    );

    expect(parts.length).toBeGreaterThan(1);
    for (const part of parts) {
      for (const block of part.blocks) {
        expect(block.type).toBe("table");
        if (block.type === "table") {
          expect(defined(block.cells[0]?.[0]).text).toBe("Name");
        }
      }
    }
  });

  it("accepts pre-parsed blocks for the streaming path", () => {
    expect(toRenderedBlocks([{ type: "plain", text: "## literal" }])).toEqual([
      { block: { type: "paragraph", text: "## literal" }, plainText: "## literal" },
    ]);
  });

  it("renders math fenced blocks as native formula blocks", () => {
    expect(renderTelegramBlocks(["```math", "E = mc^2", "```"].join("\n"))).toEqual([
      {
        block: { type: "mathematical_expression", expression: "E = mc^2" },
        plainText: "E = mc^2",
      },
    ]);
  });

  it("renders inline and display formulas separately and retains the inline source in fallback", () => {
    const markdown = String.raw`The moment $h = r^2\dot\theta$ is conserved.` + "\n\n$$y^2$$";
    expect(renderTelegramBlocks(markdown, undefined, { text: markdown })).toEqual([
      {
        block: {
          type: "paragraph",
          text: [
            "The moment ",
            { type: "mathematical_expression", expression: String.raw`h = r^2\dot\theta` },
            " is conserved.",
          ],
        },
        plainText: String.raw`The moment $h = r^2\dot\theta$ is conserved.`,
      },
      { block: { type: "mathematical_expression", expression: "y^2" }, plainText: "y^2" },
    ]);
  });

  it("keeps math inside a quote and an indented numbered sublist", () => {
    const markdown = ["> 😀 given $w$.", "", "1. outer", "   1. **inner** $x_i$", "2. next"].join(
      "\r\n",
    );
    expect(renderTelegramBlocks(markdown, undefined, { text: markdown })).toEqual([
      {
        block: {
          type: "blockquote",
          blocks: [
            {
              type: "paragraph",
              text: ["😀 given ", { type: "mathematical_expression", expression: "w" }, "."],
            },
          ],
        },
        plainText: "> 😀 given $w$.",
      },
      {
        block: {
          type: "paragraph",
          text: [
            "1. ", "outer", "\n   ", "1. ", "inner", " ",
            { type: "mathematical_expression", expression: "x_i" },
            "\n2. ", "next",
          ],
        },
        plainText: "1. outer\n   1. inner $x_i$\n2. next",
      },
    ]);
  });

  it("keeps an entirely mathematical link label clickable without changing its fallback text", () => {
    const markdown = "[$x^2$](https://example.test) and [the $y^2$ label](https://example.test)";
    expect(renderTelegramBlocks(markdown, undefined, { text: markdown })).toEqual([
      {
        block: {
          type: "paragraph",
          text: [
            {
              type: "url",
              text: ["\u2060", { type: "mathematical_expression", expression: "x^2" }],
              url: "https://example.test",
            },
            " and ",
            {
              type: "url",
              text: ["the ", { type: "mathematical_expression", expression: "y^2" }, " label"],
              url: "https://example.test",
            },
          ],
        },
        plainText: "$x^2$ and the $y^2$ label",
      },
    ]);
  });

  it("keeps nested fence examples literal while rendering a following formula", () => {
    const code = ["```math", "$$x^2$$", "```"].join("\n");
    const markdown = ["````markdown", code, "````", "", "$$y^2$$"].join("\n");

    expect(renderTelegramBlocks(markdown)).toEqual([
      {
        block: { type: "pre", language: "markdown", text: code },
        plainText: code,
      },
      {
        block: { type: "mathematical_expression", expression: "y^2" },
        plainText: "y^2",
      },
    ]);
  });

  it("keeps a multiline code span as inline code instead of a formula", () => {
    const markdown = ["`begin", "$$x^2$$", "end`"].join("\n");

    expect(renderTelegramBlocks(markdown)).toEqual([
      {
        block: {
          type: "paragraph",
          text: { type: "code", text: "begin\n$$x^2$$\nend" },
        },
        plainText: "begin\n$$x^2$$\nend",
      },
    ]);
  });

  it("preserves an unmatched math delimiter and the following code and text", () => {
    const markdown = ["$$", "", "```text", "$$", "keep me", "```", "", "After"].join("\n");

    expect(renderTelegramBlocks(markdown)).toEqual([
      { block: { type: "paragraph", text: "$$" }, plainText: "$$" },
      {
        block: { type: "pre", language: "text", text: "$$\nkeep me" },
        plainText: "$$\nkeep me",
      },
      { block: { type: "paragraph", text: "After" }, plainText: "After" },
    ]);
  });
});
