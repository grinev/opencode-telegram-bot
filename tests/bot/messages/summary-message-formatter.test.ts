import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  formatSummary,
  formatSummaryWithMode,
} from "../../../src/bot/messages/summary-message-formatter.js";
import {
  countDiffChangesFromText,
  formatCollapsedTodoSnapshot,
  formatCompactToolActivity,
  formatRunningTaskLine,
  formatToolInfo,
  getTodoSnapshot,
  prepareCodeFile,
} from "../../../src/app/formatters/summary-formatter.js";
import { resetRuntimeLocale, setRuntimeLocale } from "../../../src/i18n/index.js";
import { defined } from "../../helpers/defined.js";

const mocked = vi.hoisted(() => ({
  getCurrentProjectMock: vi.fn(),
}));

vi.mock("../../../src/app/stores/settings-store.js", async () => {
  const actual = await vi.importActual<typeof import("../../../src/app/stores/settings-store.js")>(
    "../../../src/app/stores/settings-store.js",
  );

  return {
    ...actual,
    getCurrentProject: mocked.getCurrentProjectMock,
  };
});

describe("bot/messages/summary-message-formatter", () => {
  beforeEach(() => {
    mocked.getCurrentProjectMock.mockReset();
    mocked.getCurrentProjectMock.mockReturnValue({ id: "p1", worktree: "D:/repo", name: "repo" });
  });

  it("formats summary text and splits long output", () => {
    expect(formatSummary("")).toEqual([]);
    expect(formatSummary("   hello world   ")).toEqual(["hello world"]);

    const longText = "a".repeat(4500);
    const parts = formatSummaryWithMode(longText, "raw");
    expect(parts.length).toBeGreaterThan(1);
    expect(defined(parts[0]).startsWith("```\n")).toBe(true);
    expect(defined(parts[0]).endsWith("\n```")).toBe(true);
  });

  it("formats markdown summaries for Telegram MarkdownV2 mode", () => {
    const text = "Check out this **amazing** library with *great* features!";
    const parts = formatSummaryWithMode(text, "markdown");

    expect(parts).toEqual(["Check out this *amazing* library with _great_ features\\!"]);
  });

  it("does not wrap long markdown summaries in code blocks", () => {
    const parts = formatSummaryWithMode("a".repeat(4500), "markdown");

    expect(parts.length).toBeGreaterThan(1);
    expect(defined(parts[0]).startsWith("```\n")).toBe(false);
    expect(defined(parts[0]).endsWith("\n```")).toBe(false);
  });

  it("supports custom message limits for streamed markdown parts", () => {
    const parts = formatSummaryWithMode("hello ".repeat(80), "markdown", 120);

    expect(parts.length).toBeGreaterThan(1);
    expect(parts.every((part) => part.length <= 120)).toBe(true);
  });

  it("does not split escaped markdown characters across parts", () => {
    const parts = formatSummaryWithMode("a+b", "markdown", 2);

    expect(parts).toEqual(["a", "\\+", "b"]);
    expect(parts.some((part) => part.endsWith("\\"))).toBe(false);
  });

  it("keeps raw code-block parts within the custom limit", () => {
    const parts = formatSummaryWithMode("a".repeat(300), "raw", 120);

    expect(parts.length).toBeGreaterThan(1);
    expect(parts.every((part) => part.length <= 120)).toBe(true);
    expect(defined(parts[0]).startsWith("```\n")).toBe(true);
    expect(defined(parts[0]).endsWith("\n```")).toBe(true);
  });

  it("adapts headings, quotes, tables and horizontal rules for Telegram", () => {
    const text = [
      "# Main heading",
      "",
      "> This is a quote.",
      "Quote continues on next line.",
      "",
      "| Header 1 | Header 2 |",
      "| --- | --- |",
      "| Cell A | Cell B |",
      "",
      "---",
    ].join("\n");

    const parts = formatSummaryWithMode(text, "markdown");

    expect(parts).toHaveLength(1);
    expect(parts[0]).toContain("*Main heading*");
    expect(parts[0]).toContain("> This is a quote\\.");
    expect(parts[0]).toContain("> Quote continues on next line\\.");
    expect(parts[0]).toContain("\\| Header 1 \\| Header 2 \\|");
    expect(parts[0]).toContain("\\| Cell A \\| Cell B \\|");
    expect(parts[0]).not.toContain("```\nHeader 1");
    expect(parts[0]).toContain("──────────");
  });

  it("escapes table pipes for MarkdownV2 outside code blocks", () => {
    const text = ["| A | B |", "", "```ts", 'const row = "| raw |";', "```"].join("\n");

    const parts = formatSummaryWithMode(text, "markdown");

    expect(parts).toHaveLength(1);
    expect(parts[0]).toContain("\\| A \\| B \\|");
    expect(parts[0]).toContain('const row = "| raw |";');
  });

  it("renders markdown checklists as visual checkboxes", () => {
    const text = ["- [ ] Open task", "- [x] Done task", "1. [ ] Numbered task"].join("\n");
    const parts = formatSummaryWithMode(text, "markdown");

    expect(parts).toHaveLength(1);
    expect(parts[0]).toContain("🔲 Open task");
    expect(parts[0]).toContain("✅ Done task");
    expect(parts[0]).toContain("🔲 Numbered task");
  });

  it("keeps malformed emphasis content when formatting markdown", () => {
    const parts = formatSummaryWithMode("*text: *value**", "markdown");

    expect(parts).toHaveLength(1);
    expect(defined(parts[0]).length).toBeGreaterThan(0);
    expect(parts[0]).toContain("text");
    expect(parts[0]).toContain("value");
  });

  it("formats todowrite tool metadata", () => {
    const text = formatToolInfo({
      sessionId: "s1",
      messageId: "m1",
      callId: "c1",
      tool: "todowrite",
      state: { status: "completed" } as never,
      metadata: {
        todos: [
          { id: "1", content: "Done item", status: "completed" },
          { id: "2", content: "In progress item", status: "in_progress" },
          { id: "3", content: "Pending item", status: "pending" },
        ],
      },
    });

    expect(text).toBe("📝 todowrite (3)\n\n✅ Done item\n🔄 In progress item\n🔲 Pending item");
  });

  it("shows a running todowrite call's list from its arguments", () => {
    const text = formatToolInfo({
      sessionId: "s1",
      messageId: "m1b",
      callId: "c1b",
      tool: "todowrite",
      state: { status: "running" } as never,
      input: {
        todos: [
          { id: "1", content: "Done item", status: "completed" },
          { id: "2", content: "Malformed item" },
          { id: "3", content: "Pending item", status: "pending" },
        ],
      },
    });

    expect(text).toBe("📝 todowrite (2)\n\n✅ Done item\n🔲 Pending item");
  });

  it("keeps a running todowrite call on the list it is running on", () => {
    const text = formatToolInfo({
      sessionId: "s1",
      messageId: "m1d",
      callId: "c1d",
      tool: "todowrite",
      state: { status: "running" } as never,
      input: { todos: [{ id: "1", content: "Running on this", status: "in_progress" }] },
      metadata: { todos: [{ id: "1", content: "Something else", status: "pending" }] },
    });

    expect(text).toBe("📝 todowrite (1)\n\n🔄 Running on this");
  });

  it("prefers a finished todowrite call's result over its arguments", () => {
    const text = formatToolInfo({
      sessionId: "s1",
      messageId: "m1c",
      callId: "c1c",
      tool: "todowrite",
      state: { status: "completed" } as never,
      input: { todos: [{ id: "1", content: "Asked for", status: "pending" }] },
      metadata: { todos: [{ id: "1", content: "Stored", status: "completed" }] },
    });

    expect(text).toBe("📝 todowrite (1)\n\n✅ Stored");
  });

  it("keeps a finished todowrite call off its arguments when no result list came", () => {
    const finished = ["completed", "error"] as const;

    for (const status of finished) {
      const text = formatToolInfo({
        sessionId: "s1",
        messageId: `m1-${status}`,
        callId: `c1-${status}`,
        tool: "todowrite",
        state: { status } as never,
        input: { todos: [{ id: "1", content: "Asked for", status: "pending" }] },
        metadata: {},
      });

      expect(text).toBe("📝 todowrite");
    }
  });

  it("shows a known empty todo list as a count without items", () => {
    const text = formatToolInfo({
      sessionId: "s1",
      messageId: "m1e",
      callId: "c1e",
      tool: "todowrite",
      state: { status: "running" } as never,
      input: { todos: [] },
    });

    expect(text).toBe("📝 todowrite (0)");
  });

  it("shortens a running todowrite list to one compact line", () => {
    const activity = formatCompactToolActivity({
      sessionId: "s1",
      messageId: "m1f",
      callId: "c1f",
      tool: "todowrite",
      state: { status: "running" } as never,
      input: {
        todos: [
          { id: "1", content: "Read the README", status: "completed" },
          { id: "2", content: "Write a summary", status: "pending" },
        ],
      },
    });

    expect(activity).toBe("📝 todowrite (2) ✅ Read the README 🔲 Write a summary");
  });

  it("reads a todo call as a snapshot with the counts its collapsed form needs", () => {
    const snapshot = getTodoSnapshot({
      sessionId: "s1",
      messageId: "m1g",
      callId: "c1g",
      tool: "todowrite",
      state: { status: "running" } as never,
      input: {
        todos: [
          { id: "1", content: "Read the README", status: "completed" },
          { id: "2", content: "Write a summary", status: "in_progress" },
          { id: "3", content: "Ship it", status: "pending" },
        ],
      },
    });

    expect(snapshot).toEqual({
      text: "📝 todowrite (3)\n\n✅ Read the README\n🔄 Write a summary\n🔲 Ship it",
      done: 1,
      total: 3,
    });
  });

  it("reads a known empty todo list as a zero snapshot", () => {
    const snapshot = getTodoSnapshot({
      sessionId: "s1",
      messageId: "m1h",
      callId: "c1h",
      tool: "todowrite",
      state: { status: "running" } as never,
      input: { todos: [] },
    });

    expect(snapshot).toEqual({ text: "📝 todowrite (0)", done: 0, total: 0 });
  });

  it("has no snapshot for a todo call whose list is not known", () => {
    const snapshot = getTodoSnapshot({
      sessionId: "s1",
      messageId: "m1i",
      callId: "c1i",
      tool: "todowrite",
      state: { status: "running" } as never,
      input: {},
    });

    expect(snapshot).toBeNull();
  });

  it("formats a collapsed snapshot as counts only", () => {
    expect(formatCollapsedTodoSnapshot(2, 5)).toBe("📝 todowrite (2/5)");
    expect(formatCollapsedTodoSnapshot(0, 0)).toBe("📝 todowrite (0/0)");
  });

  it("formats write/edit tool details with line counters", () => {
    const writeText = formatToolInfo({
      sessionId: "s1",
      messageId: "m2",
      callId: "c2",
      tool: "write",
      state: { status: "completed" } as never,
      input: {
        filePath: "src/example.ts",
        content: "line1\nline2",
      },
    });

    expect(writeText).toContain("✍️ write src/example.ts (+2)");

    const editText = formatToolInfo({
      sessionId: "s1",
      messageId: "m3",
      callId: "c3",
      tool: "edit",
      state: { status: "completed" } as never,
      input: {
        filePath: "src/example.ts",
      },
      metadata: {
        filediff: {
          additions: 3,
          deletions: 1,
        },
      },
    });

    expect(editText).toContain("✏️ edit src/example.ts (+3 -1)");
  });

  it("formats bash tool using description and command", () => {
    const text = formatToolInfo({
      sessionId: "s1",
      messageId: "m4",
      callId: "c4",
      tool: "bash",
      state: { status: "completed" } as never,
      input: {
        description: "Run tests",
        command: "npm test",
      },
    });

    expect(text).toBe("💻 Run tests\nbash npm test");
  });

  it("skips compact tool activity until details are available", () => {
    expect(
      formatCompactToolActivity({
        sessionId: "s1",
        messageId: "m4a",
        callId: "c4a",
        tool: "read",
        state: { status: "pending" } as never,
      }),
    ).toBeNull();

    expect(
      formatCompactToolActivity({
        sessionId: "s1",
        messageId: "m4b",
        callId: "c4b",
        tool: "bash",
        state: { status: "running" } as never,
      }),
    ).toBeNull();

    expect(
      formatCompactToolActivity({
        sessionId: "s1",
        messageId: "m4c",
        callId: "c4c",
        tool: "read",
        state: { status: "completed" } as never,
        input: {
          filePath: "D:/repo/.gitignore",
        },
      }),
    ).toBe("📖 read .gitignore");

    expect(
      formatCompactToolActivity({
        sessionId: "s1",
        messageId: "m4d",
        callId: "c4d",
        tool: "bash",
        state: { status: "completed" } as never,
        input: {
          command: "npm test",
        },
      }),
    ).toBe("💻 bash npm test");
  });

  it("truncates long bash commands with ellipsis", () => {
    const longCommand = `node -e "${"a".repeat(160)}"`;

    const text = formatToolInfo({
      sessionId: "s1",
      messageId: "m4b",
      callId: "c4b",
      tool: "bash",
      state: { status: "completed" } as never,
      input: {
        command: longCommand,
      },
    });

    expect(text).toMatch(/^💻 bash /);
    expect(text?.endsWith("...")).toBe(true);
    expect(text).toHaveLength("💻 bash ".length + 128);
  });

  it("truncates long execute code like a bash command, over its title", () => {
    const longCode = `const files = await tools.glob({ pattern: "**/*.ts" });\n${"a".repeat(160)}`;

    const text = formatToolInfo({
      sessionId: "s1",
      messageId: "m4e",
      callId: "c4e",
      tool: "execute",
      state: { status: "completed" } as never,
      title: "Run code",
      input: {
        code: longCode,
      },
    });

    expect(text).toBe(`🛠️ execute ${longCode.slice(0, 125)}...`);
  });

  it("shows short execute code whole with its newlines", () => {
    const text = formatToolInfo({
      sessionId: "s1",
      messageId: "m4f",
      callId: "c4f",
      tool: "execute",
      state: { status: "running" } as never,
      input: {
        code: "const a = 1;\nreturn a;",
      },
    });

    expect(text).toBe("🛠️ execute const a = 1;\nreturn a;");
  });

  it("keeps execute uncut when its code is not text", () => {
    const text = formatToolInfo({
      sessionId: "s1",
      messageId: "m4g",
      callId: "c4g",
      tool: "execute",
      state: { status: "running" } as never,
      title: "Run code",
      input: {
        code: 42,
      },
    });

    expect(text).toBe("🛠️ execute Run code");
  });

  it("cuts a compact execute line at the compact limit", () => {
    const text = formatCompactToolActivity(
      {
        sessionId: "s1",
        messageId: "m4h",
        callId: "c4h",
        tool: "execute",
        state: { status: "running" } as never,
        input: {
          code: `return 1;\n${"b".repeat(200)}`,
        },
      },
      128,
    );

    expect(text).toBe(
      `🛠️ execute return 1; ${"b".repeat(128 - "🛠️ execute return 1; ".length - 3)}...`,
    );
  });

  it("formats apply_patch tool details without dumping full patch", () => {
    const text = formatToolInfo({
      sessionId: "s1",
      messageId: "m5",
      callId: "c5",
      tool: "apply_patch",
      state: { status: "completed" } as never,
      title: "Success. Updated the following files:\nM src/one.ts",
      metadata: {
        filediff: {
          file: "src/one.ts",
          additions: 2,
          deletions: 1,
        },
      },
      input: {
        patchText: "ignored for this presentation path",
      },
    });

    expect(text).toBe("🩹 apply_patch src/one.ts (+2 -1)");
  });

  it("formats apply_patch line info from patchText fallback", () => {
    const text = formatToolInfo({
      sessionId: "s1",
      messageId: "m6",
      callId: "c6",
      tool: "apply_patch",
      state: { status: "completed" } as never,
      title: "Success. Updated the following files:\nM README.md",
      input: {
        patchText: [
          "--- a/README.md",
          "+++ b/README.md",
          "@@ -1,1 +1,4 @@",
          " old line",
          "+new line 1",
          "+new line 2",
          "+new line 3",
        ].join("\n"),
      },
    });

    expect(text).toBe("🩹 apply_patch README.md (+3)");
  });

  it("prepares file payloads for write/edit and skips oversized content", () => {
    const writeFile = prepareCodeFile("const x = 1;", "src/app.ts", "write");
    expect(writeFile).not.toBeNull();
    expect(writeFile?.filename).toBe("write_app.ts.txt");
    expect(writeFile?.buffer.toString("utf8")).toContain("Write File/Path: src/app.ts");

    const diff = [
      "--- a/src/app.ts",
      "+++ b/src/app.ts",
      "@@ -1,2 +1,2 @@",
      " line1",
      "-line2",
      "+line2-updated",
      "\\ No newline at end of file",
    ].join("\n");
    const editFile = prepareCodeFile(diff, "src/app.ts", "edit");
    const editBody = editFile?.buffer.toString("utf8") ?? "";

    expect(editFile).not.toBeNull();
    expect(editFile?.filename).toBe("edit_app.ts.txt");
    expect(editBody).not.toContain("@@");
    expect(editBody).not.toContain("--- a/src/app.ts");
    expect(editBody).toContain(" line1");
    expect(editBody).toContain("- line2");
    expect(editBody).toContain("+ line2-updated");

    const oversized = prepareCodeFile("a".repeat(101 * 1024), "src/large.ts", "write");
    expect(oversized).toBeNull();
  });

  it("keeps changed lines that start with -- or ++ in edit payloads", () => {
    const diff = [
      "Index: db/schema.sql",
      "===================================================================",
      "--- db/schema.sql",
      "+++ db/schema.sql",
      "@@ -1,3 +1,3 @@",
      "--- old comment",
      "+-- new comment",
      "---counter;",
      "+++counter;",
      " SELECT 1;",
    ].join("\n");
    const body = prepareCodeFile(diff, "db/schema.sql", "edit")?.buffer.toString("utf8") ?? "";

    expect(body.split("\n\n").pop()).toBe(
      ["- -- old comment", "+ -- new comment", "- --counter;", "+ ++counter;", " SELECT 1;"].join(
        "\n",
      ),
    );
  });

  it("drops the header of every file in a diff but no change that looks like one", () => {
    const diff = [
      "--- a/one.c",
      "+++ b/one.c",
      "@@ -1,2 +1,2 @@",
      " int counter;",
      "--- counter;",
      "+++ counter;",
      "--- a/two.c",
      "+++ b/two.c",
      "@@ -1 +1 @@",
      "--- total;",
      "+++ total;",
    ].join("\n");
    const body = prepareCodeFile(diff, "one.c", "edit")?.buffer.toString("utf8") ?? "";

    expect(body.split("\n\n").pop()).toBe(
      [" int counter;", "- -- counter;", "+ ++ counter;", "- -- total;", "+ ++ total;"].join("\n"),
    );
    expect(countDiffChangesFromText(diff)).toEqual({ additions: 2, deletions: 2 });

    const patchText = "*** Update File: one.c\n@@\n--- counter;\n+++ counter;\n*** End Patch";
    expect(countDiffChangesFromText(patchText)).toEqual({ additions: 1, deletions: 1 });
  });

  it("starts file payloads with a UTF-8 BOM so readers do not guess the system code page", () => {
    const writeFile = prepareCodeFile("const x = 1;", "src/app.ts", "write");
    expect(writeFile?.buffer.subarray(0, 3).toString("hex")).toBe("efbbbf");
    expect(writeFile?.buffer.subarray(3).toString("utf8")).toBe(
      "Write File/Path: src/app.ts\n============================================================\n\nconst x = 1;",
    );

    const editFile = prepareCodeFile("@@ -1,1 +1,1 @@\n-line1\n+line2", "src/app.ts", "edit");
    expect(editFile?.buffer.subarray(0, 3).toString("hex")).toBe("efbbbf");
    expect(editFile?.buffer.subarray(3).toString("utf8")).toContain("Edit File/Path: src/app.ts");

    const cyrillic = prepareCodeFile('const привет = "мир";', "src/app.ts", "write");
    expect(cyrillic?.buffer.subarray(0, 3).toString("hex")).toBe("efbbbf");
    expect(cyrillic?.buffer.subarray(3).toString("utf8")).toContain('const привет = "мир";');
  });

  it("normalizes absolute paths to project-relative form", () => {
    const writeText = formatToolInfo({
      sessionId: "s1",
      messageId: "m7",
      callId: "c7",
      tool: "write",
      state: { status: "completed" } as never,
      input: {
        filePath: "D:/repo/src/absolute-write.ts",
        content: "one line",
      },
    });

    expect(writeText).toContain("✍️ write src/absolute-write.ts (+1)");

    const editText = formatToolInfo({
      sessionId: "s1",
      messageId: "m8",
      callId: "c8",
      tool: "edit",
      state: { status: "completed" } as never,
      input: {
        filePath: "D:/repo/README.md",
      },
      metadata: {
        filediff: {
          file: "D:/repo/README.md",
          additions: 3,
          deletions: 0,
        },
      },
    });

    expect(editText).toContain("✏️ edit README.md (+3)");

    const writeFile = prepareCodeFile("content", "D:/repo/src/absolute-write.ts", "write");
    expect(writeFile?.buffer.toString("utf8")).toContain("Write File/Path: src/absolute-write.ts");
  });

  describe("apply_patch per file", () => {
    const patchInfo = (
      status: "running" | "completed" | "error",
      fields: {
        input?: Record<string, unknown>;
        metadata?: Record<string, unknown>;
        title?: string;
      },
    ) => ({
      sessionId: "s1",
      messageId: "m-patch",
      callId: "c-patch",
      tool: "apply_patch",
      state: { status } as never,
      ...fields,
    });

    it("keeps the V1 single-file line with relative forward-slash path and counts from its diff", () => {
      const text = formatToolInfo(
        patchInfo("completed", {
          title: "Success. Updated the following files:\nM src\\main\\ChatConfig.kt",
          metadata: {
            diff: "combined",
            files: [
              {
                filePath: "D:\\repo\\src\\main\\ChatConfig.kt",
                relativePath: "src\\main\\ChatConfig.kt",
                type: "update",
                diff: ["--- a", "+++ b", "@@ -1,2 +1,3 @@", "-old", "+new", "+more", " same"].join(
                  "\n",
                ),
                additions: 9,
                deletions: 9,
              },
            ],
          },
        }),
      );

      expect(text).toBe("🩹 apply_patch src/main/ChatConfig.kt (+2 -1)");
    });

    it("counts changed lines that start with -- or ++", () => {
      const diff = [
        "--- db/schema.sql",
        "+++ db/schema.sql",
        "@@ -1,3 +1,2 @@",
        "--- first comment",
        "--- second comment",
        "+++counter;",
        " SELECT 1;",
      ].join("\n");
      const text = formatToolInfo(
        patchInfo("completed", { metadata: { files: [{ relativePath: "db/schema.sql", diff }] } }),
      );

      expect(text).toBe("🩹 apply_patch db/schema.sql (+1 -2)");
    });

    it("lists every file of a multi-file patch on its own line", () => {
      const text = formatToolInfo(
        patchInfo("completed", {
          metadata: {
            files: [
              { filePath: "src/a.ts", relativePath: "src/a.ts", patch: "+one\n-two" },
              { filePath: "src/new.ts", relativePath: "src/new.ts", patch: "+x\n+y" },
              { filePath: "src/gone.ts", relativePath: "src/gone.ts", patch: "-x" },
              { relativePath: "src/old.ts", movePath: "D:/repo/src/moved.ts", diff: "" },
              { file: "src/v2.ts", relativePath: "src/v2.ts", additions: 4, deletions: 1 },
            ],
          },
        }),
      );

      expect(text).toBe(
        [
          "🩹 apply_patch src/a.ts (+1 -1)",
          "🩹 apply_patch src/new.ts (+2)",
          "🩹 apply_patch src/gone.ts (-1)",
          "🩹 apply_patch src/moved.ts",
          "🩹 apply_patch src/v2.ts (+4 -1)",
        ].join("\n"),
      );
    });

    it("names the first file of a running patch from its headers, never the patch text", () => {
      const patchText = [
        "*** Begin Patch",
        "*** Update File: src/first.ts",
        "@@",
        "-a",
        "+b",
        "*** Add File: src/second.ts",
        "+c",
        "*** End Patch",
      ].join("\n");

      expect(formatToolInfo(patchInfo("running", { input: { patchText } }))).toBe(
        "🩹 apply_patch src/first.ts",
      );
      expect(
        formatToolInfo(
          patchInfo("running", { input: { patchText: patchText.replace(/\n/g, "\r\n") } }),
        ),
      ).toBe("🩹 apply_patch src/first.ts");
      expect(formatToolInfo(patchInfo("running", { input: {} }))).toBe("🩹 apply_patch");
      expect(
        formatToolInfo(patchInfo("running", { input: { patchText: "*** Begin Patch\n@@" } })),
      ).toBe("🩹 apply_patch");
    });

    it("shows a failed patch as its first file without counts", () => {
      const text = formatToolInfo(
        patchInfo("error", {
          input: { patchText: "*** Begin Patch\n*** Update File: src/first.ts\n@@\n-a\n+b\n+c" },
        }),
      );

      expect(text).toBe("🩹 apply_patch src/first.ts");
    });

    it("keeps only the first file in the compact activity line", () => {
      const running = patchInfo("running", {
        input: { patchText: "*** Begin Patch\n*** Update File: src/first.ts\n@@\n-a\n+b" },
      });
      expect(formatCompactToolActivity(running, 128)).toBe("🩹 apply_patch src/first.ts");

      const finished = patchInfo("completed", {
        metadata: {
          files: [
            { relativePath: "src/a.ts", diff: "+one" },
            { relativePath: "src/b.ts", diff: "+two" },
          ],
        },
      });
      expect(formatCompactToolActivity(finished, 128)).toBe("🩹 apply_patch src/a.ts (+1)");
    });
  });

  describe("running task line", () => {
    beforeEach(() => {
      setRuntimeLocale("en");
    });

    afterEach(() => {
      resetRuntimeLocale();
    });

    it("names the task from its description, never from its prompt", () => {
      const line = formatRunningTaskLine({
        description: "Count Kotlin files",
        prompt: "Count the number of Kotlin files under src/main",
      });

      expect(line).toBe("🤖 Running Task: Count Kotlin files");
    });

    it.each([
      ["no input", undefined],
      ["a prompt only", { prompt: "Count the files" }],
      ["a blank description", { description: " \n\t " }],
      ["a description that is not text", { description: 42 }],
    ])("shows the bare line for %s", (_case, input) => {
      expect(formatRunningTaskLine(input)).toBe("🤖 Running Task");
    });

    it("shows a multi-line description on one line", () => {
      expect(formatRunningTaskLine({ description: "  Count\n  Kotlin   files\n" })).toBe(
        "🤖 Running Task: Count Kotlin files",
      );
    });

    it("cuts the whole line at the activity-line length with an ellipsis", () => {
      const line = formatRunningTaskLine({ description: "word ".repeat(60) });

      expect(line.length).toBeLessThanOrEqual(128);
      expect(line.startsWith("🤖 Running Task: word word")).toBe(true);
      expect(line.endsWith("…")).toBe(true);
    });

    it("keeps the locale's own label", () => {
      setRuntimeLocale("ru");

      expect(formatRunningTaskLine({ description: "Count Kotlin files" })).toBe(
        "🤖 Выполняю задачу: Count Kotlin files",
      );
    });
  });
});
