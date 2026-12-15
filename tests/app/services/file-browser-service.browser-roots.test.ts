import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { config } from "../../../src/config.js";

vi.mock("../../../src/utils/logger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import {
  initBrowserRoots,
  getBrowserRoots,
  isWithinAllowedRoot,
  isAllowedRoot,
  scanDirectory,
  __resetBrowserRootsForTests,
} from "../../../src/app/services/file-browser-service.js";

describe("browser-roots", () => {
  const originalPlatform = process.platform;

  beforeEach(() => {
    config.projectFolders.include = [];
    config.projectFolders.exclude = [];
    __resetBrowserRootsForTests();
  });

  afterEach(() => {
    Object.defineProperty(process, "platform", { value: originalPlatform });
    __resetBrowserRootsForTests();
  });

  describe("initBrowserRoots", () => {
    it("should default to home directory when no env value is provided", () => {
      initBrowserRoots(undefined);
      const roots = getBrowserRoots();
      expect(roots).toHaveLength(1);
      expect(roots[0]).toBe(path.resolve(os.homedir()));
    });

    it("should default to home directory for empty string", () => {
      initBrowserRoots("");
      const roots = getBrowserRoots();
      expect(roots).toHaveLength(1);
    });

    it("should parse comma-separated paths", () => {
      initBrowserRoots("/home/user/projects,/opt/repos");
      const roots = getBrowserRoots();
      expect(roots).toHaveLength(2);
      expect(roots[0]).toBe(path.resolve("/home/user/projects"));
      expect(roots[1]).toBe(path.resolve("/opt/repos"));
    });

    it("should trim whitespace from entries", () => {
      initBrowserRoots("  /home/user/projects , /opt/repos  ");
      const roots = getBrowserRoots();
      expect(roots).toHaveLength(2);
    });

    it("should skip empty entries after splitting", () => {
      initBrowserRoots("/home/user/projects,,/opt/repos,");
      const roots = getBrowserRoots();
      expect(roots).toHaveLength(2);
    });

    it("should resolve relative paths", () => {
      initBrowserRoots("./relative-dir");
      const roots = getBrowserRoots();
      expect(roots[0]).toBe(path.resolve("./relative-dir"));
    });

    it("should expand ~ to home directory", () => {
      initBrowserRoots("~/projects");
      const roots = getBrowserRoots();
      expect(roots[0]).toBe(path.resolve(path.join(os.homedir(), "projects")));
    });

    it("should expand bare ~ to home directory", () => {
      initBrowserRoots("~");
      const roots = getBrowserRoots();
      expect(roots[0]).toBe(path.resolve(os.homedir()));
    });

    it("should expand ~ in multiple comma-separated entries", () => {
      initBrowserRoots("~/projects,~/work,/opt/repos");
      const roots = getBrowserRoots();
      expect(roots).toHaveLength(3);
      expect(roots[0]).toBe(path.resolve(path.join(os.homedir(), "projects")));
      expect(roots[1]).toBe(path.resolve(path.join(os.homedir(), "work")));
      expect(roots[2]).toBe(path.resolve("/opt/repos"));
    });

    it("should not expand ~ in the middle of a path", () => {
      initBrowserRoots("/home/~user/projects");
      const roots = getBrowserRoots();
      expect(roots[0]).toBe(path.resolve("/home/~user/projects"));
    });
  });

  describe("getBrowserRoots (lazy init)", () => {
    it("should lazily initialize from env when never explicitly called", () => {
      // Set env before calling getBrowserRoots
      process.env.OPEN_BROWSER_ROOTS = "/tmp/test-root";
      const roots = getBrowserRoots();
      expect(roots).toHaveLength(1);
      expect(roots[0]).toBe(path.resolve("/tmp/test-root"));
      delete process.env.OPEN_BROWSER_ROOTS;
    });
  });

  it("uses only inclusion roots when configured and does not replace excluded roots", () => {
    initBrowserRoots(path.resolve("legacy-root"));
    config.projectFolders.include = [path.resolve("primary"), path.resolve("secondary")];
    config.projectFolders.exclude = [path.resolve("primary")];

    expect(getBrowserRoots()).toEqual([path.resolve("secondary")]);
    expect(isWithinAllowedRoot(path.resolve("legacy-root", "subfolder"))).toBe(false);
    config.projectFolders.exclude.push(path.resolve("secondary"));
    expect(getBrowserRoots()).toEqual([]);
  });

  it("applies exclusions to legacy roots without letting those roots filter other paths", () => {
    const root = path.resolve("legacy-root");
    initBrowserRoots(root);
    config.projectFolders.exclude = [root];
    expect(getBrowserRoots()).toEqual([]);
  });

  it("reports a scan error for a configured root in a foreign path format", async () => {
    const root = process.platform === "win32" ? "/srv/repo" : "D:\\repo";
    config.projectFolders.include = [root];
    expect(getBrowserRoots()).toEqual([root]);
    expect(await scanDirectory(root)).toMatchObject({ code: "ENOENT" });
  });

  it("uses Windows UNC semantics for local browser roots written with forward slashes", () => {
    Object.defineProperty(process, "platform", { value: "win32" });
    config.projectFolders.include = ["//Server/Share/Private", "//Server/Share/Public"];
    config.projectFolders.exclude = ["//server/share/private"];

    expect(getBrowserRoots()).toEqual(["\\\\Server\\Share\\Public"]);
    config.projectFolders.exclude = [];
    expect(getBrowserRoots()).toContain("\\\\Server\\Share\\Private");
  });

  it("counts and pages only eligible browser children", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "opencode-open-filter-"));
    try {
      const hidden = Array.from({ length: 10 }, (_, i) => path.join(root, `hidden-${i}`));
      const visible = path.join(root, "visible");
      await Promise.all([...hidden, visible].map((directory) => mkdir(directory)));
      config.projectFolders.include = [root];
      config.projectFolders.exclude = hidden;

      expect(await scanDirectory(root, 1)).toMatchObject({
        entries: [{ name: "visible", fullPath: visible }],
        totalCount: 1,
        page: 0,
      });
      config.projectFolders.exclude.push(visible);
      expect(await scanDirectory(root)).toMatchObject({ entries: [], totalCount: 0 });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  describe("isWithinAllowedRoot", () => {
    it("should return true for exact root path", () => {
      initBrowserRoots("/home/user/projects");
      expect(isWithinAllowedRoot("/home/user/projects")).toBe(true);
    });

    it("should return true for path inside root", () => {
      initBrowserRoots("/home/user/projects");
      expect(isWithinAllowedRoot("/home/user/projects/my-app")).toBe(true);
    });

    it("should return true for deeply nested path inside root", () => {
      initBrowserRoots("/home/user/projects");
      expect(isWithinAllowedRoot("/home/user/projects/a/b/c/d")).toBe(true);
    });

    it("should return false for path outside root", () => {
      initBrowserRoots("/home/user/projects");
      expect(isWithinAllowedRoot("/home/user/documents")).toBe(false);
    });

    it("should return false for parent of root", () => {
      initBrowserRoots("/home/user/projects");
      expect(isWithinAllowedRoot("/home/user")).toBe(false);
    });

    it("should return false for path that shares a prefix but is not a descendant", () => {
      initBrowserRoots("/home/user/projects");
      // /home/user/projects-backup is NOT inside /home/user/projects
      expect(isWithinAllowedRoot("/home/user/projects-backup")).toBe(false);
    });

    it("should work with multiple roots", () => {
      initBrowserRoots("/home/user/projects,/opt/repos");
      expect(isWithinAllowedRoot("/home/user/projects/app")).toBe(true);
      expect(isWithinAllowedRoot("/opt/repos/lib")).toBe(true);
      expect(isWithinAllowedRoot("/etc/config")).toBe(false);
    });

    it("should match case-insensitively on Windows", () => {
      Object.defineProperty(process, "platform", { value: "win32" });
      __resetBrowserRootsForTests();
      // Use forward-slash paths so path.resolve works on all test platforms
      initBrowserRoots("/home/User/Projects");
      expect(isWithinAllowedRoot("/home/user/projects/my-app")).toBe(true);
      expect(isWithinAllowedRoot("/HOME/USER/PROJECTS")).toBe(true);
    });

    it("should match case-sensitively on non-Windows", () => {
      Object.defineProperty(process, "platform", { value: "linux" });
      __resetBrowserRootsForTests();
      initBrowserRoots("/home/User/Projects");
      expect(isWithinAllowedRoot("/home/User/Projects/app")).toBe(true);
      expect(isWithinAllowedRoot("/home/user/projects/app")).toBe(false);
    });
  });

  describe("isAllowedRoot", () => {
    it("should return true for exact root match", () => {
      initBrowserRoots("/home/user/projects,/opt/repos");
      expect(isAllowedRoot("/home/user/projects")).toBe(true);
      expect(isAllowedRoot("/opt/repos")).toBe(true);
    });

    it("should return false for child of root", () => {
      initBrowserRoots("/home/user/projects");
      expect(isAllowedRoot("/home/user/projects/child")).toBe(false);
    });

    it("should return false for parent of root", () => {
      initBrowserRoots("/home/user/projects");
      expect(isAllowedRoot("/home/user")).toBe(false);
    });
  });
});
