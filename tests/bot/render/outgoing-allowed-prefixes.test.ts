import { afterEach, describe, expect, it } from "vitest";
import {
  collectAssistantFileLinks,
  normalizeAssistantFilePath,
  resolveAllowedAbsolutePath,
  resolveTargetForDirectory,
} from "../../../src/bot/render/assistant-file-links.js";
import { normalizeAssistantImagePath } from "../../../src/app/services/assistant-image-service.js";

describe("OUTGOING_ALLOWED_PREFIXES absolute path resolution", () => {
  const prev = process.env.OUTGOING_ALLOWED_PREFIXES;

  afterEach(() => {
    if (prev === undefined) delete process.env.OUTGOING_ALLOWED_PREFIXES;
    else process.env.OUTGOING_ALLOWED_PREFIXES = prev;
  });

  it("rejects absolute paths by default when OUTGOING_ALLOWED_PREFIXES is unset", () => {
    delete process.env.OUTGOING_ALLOWED_PREFIXES;
    expect(normalizeAssistantFilePath("/workspace/project/report.pdf")).toBeUndefined();
    expect(normalizeAssistantImagePath("/workspace/exports/chart.png")).toBeUndefined();
  });

  it("allows configured prefixes, decodes spaces, and rejects escapes and non-matching prefixes", () => {
    process.env.OUTGOING_ALLOWED_PREFIXES = "/workspace/project,/workspace/exports";

    expect(normalizeAssistantFilePath("/workspace/project/report.pdf")).toBe(
      "workspace/project/report.pdf",
    );
    expect(normalizeAssistantFilePath("/workspace/project/annual%20report.pdf")).toBe(
      "workspace/project/annual report.pdf",
    );
    expect(normalizeAssistantImagePath("/workspace/exports/chart.png")).toBe(
      "workspace/exports/chart.png",
    );

    expect(normalizeAssistantFilePath("/etc/passwd")).toBeUndefined();
    expect(normalizeAssistantFilePath("/workspace/project/../../../etc/passwd")).toBeUndefined();
    expect(normalizeAssistantFilePath("/workspace/project-other/secret.pdf")).toBeUndefined();
    expect(normalizeAssistantFilePath("/tmp/a")).toBeUndefined();
    expect(resolveAllowedAbsolutePath("/workspace/project/")).toBeUndefined();
  });

  it("collects allowlisted absolute Markdown file links in replies", () => {
    process.env.OUTGOING_ALLOWED_PREFIXES = "/workspace/project,/workspace/exports";
    const reply =
      "Attached: [Report](/workspace/project/annual%20report.pdf) and [Summary](/workspace/exports/summary.pdf).";
    const links = collectAssistantFileLinks(reply);
    expect(links.map((l) => [l.name, l.path])).toEqual([
      ["Report", "workspace/project/annual report.pdf"],
      ["Summary", "workspace/exports/summary.pdf"],
    ]);
  });

  it("re-roots paths for '/', matching project directories, and sibling allowlisted directories", () => {
    process.env.OUTGOING_ALLOWED_PREFIXES = "/workspace/docs,/workspace/exports";

    expect(resolveTargetForDirectory("/", "workspace/docs/guide.pdf")).toEqual({
      directory: "/",
      path: "workspace/docs/guide.pdf",
    });
    expect(resolveTargetForDirectory("/workspace/docs", "workspace/docs/guide.pdf")).toEqual({
      directory: "/workspace/docs",
      path: "guide.pdf",
    });
    expect(resolveTargetForDirectory("/workspace/docs", "workspace/exports/chart.pdf")).toEqual({
      directory: "/workspace/exports",
      path: "chart.pdf",
    });
  });
});
