import { describe, expect, it } from "vitest";
import type { ToolInfo } from "../../../src/app/managers/summary-aggregation-manager.js";
import { findLocalPageUrl } from "../../../src/bot/events/handlers/tool-activity-handler.js";
import { t } from "../../../src/i18n/index.js";

function createToolInfo(overrides: Partial<ToolInfo> = {}): ToolInfo {
  return {
    sessionId: "session-1",
    messageId: "message-1",
    callId: "call-1",
    tool: "bash",
    state: { status: "running", input: {}, time: { start: 0 } },
    ...overrides,
  };
}

describe("bot/events/local-page-hint", () => {
  it("finds a local page in the title and the arguments", () => {
    expect(findLocalPageUrl(createToolInfo({ title: "Open http://localhost:5173 to review" }))).toBe(
      "http://localhost:5173",
    );
    expect(
      findLocalPageUrl(createToolInfo({ input: { url: "http://127.0.0.1:8080/plan" } })),
    ).toBe("http://127.0.0.1:8080/plan");
  });

  it("finds a local page in the progress output of a running call", () => {
    const toolInfo = createToolInfo({
      state: {
        status: "running",
        input: {},
        metadata: { output: "VITE ready\n  Local:   http://localhost:3000/\n" },
        time: { start: 0 },
      },
    });

    expect(findLocalPageUrl(toolInfo)).toBe("http://localhost:3000/");
  });

  it("ignores public pages and localhost-looking hostnames", () => {
    expect(findLocalPageUrl(createToolInfo({ title: "See https://example.com/docs" }))).toBeNull();
    expect(
      findLocalPageUrl(createToolInfo({ title: "Open http://localhost.example.com/plan" })),
    ).toBeNull();
  });

  it("drops trailing punctuation and names the way out in the hint", () => {
    expect(findLocalPageUrl(createToolInfo({ title: "Open http://[::1]:3000/plan." }))).toBe(
      "http://[::1]:3000/plan",
    );

    const hint = t("tool.local_page.hint", { url: "http://localhost:5173/plan" });
    expect(hint).toContain("http://localhost:5173/plan");
    expect(hint).toContain("/abort");
  });
});
