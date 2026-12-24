import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import { mkdtemp, mkdir, rm, symlink } from "node:fs/promises";
import { config } from "../../../src/config.js";

vi.mock("../../../src/utils/logger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import {
  initBrowserRoots,
  getBrowserRoots,
  isWithinAllowedRootSafe,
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
    config.projectFolders.include = [];
    config.projectFolders.exclude = [];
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

  it("uses only inclusion roots when configured and does not replace excluded roots", async () => {
    initBrowserRoots(path.resolve("legacy-root"));
    config.projectFolders.include = [path.resolve("primary"), path.resolve("secondary")];
    config.projectFolders.exclude = [path.resolve("primary")];

    expect(getBrowserRoots()).toEqual([path.resolve("secondary")]);
    expect(await isWithinAllowedRootSafe(path.resolve("legacy-root", "subfolder"))).toBe(false);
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

  describe("isWithinAllowedRootSafe", () => {
    let tempDir: string;
    let primary: string;
    let secondary: string;
    let child: string;

    beforeEach(async () => {
      tempDir = await mkdtemp(path.join(os.tmpdir(), "open-root-test-"));
      primary = path.join(tempDir, "Primary");
      secondary = path.join(tempDir, "Primary-backup");
      child = path.join(primary, "app", "src");
      await Promise.all([mkdir(child, { recursive: true }), mkdir(secondary)]);
    });

    afterEach(async () => {
      await rm(tempDir, { recursive: true, force: true });
    });

    it("allows the root and its descendants but not parents or siblings with the same prefix", async () => {
      initBrowserRoots(primary);

      expect(await isWithinAllowedRootSafe(primary)).toBe(true);
      expect(await isWithinAllowedRootSafe(child)).toBe(true);
      expect(await isWithinAllowedRootSafe(tempDir)).toBe(false);
      expect(await isWithinAllowedRootSafe(secondary)).toBe(false);
    });

    it("allows each configured root even when another root is missing", async () => {
      const missing = path.join(tempDir, "missing");
      config.projectFolders.include = [missing, primary, secondary];

      expect(await isWithinAllowedRootSafe(child)).toBe(true);
      expect(await isWithinAllowedRootSafe(secondary)).toBe(true);
      expect(await isWithinAllowedRootSafe(missing)).toBe(false);
    });

    it("requires the original and canonical path to qualify under one root", async () => {
      const link = path.join(primary, "linked");
      await symlink(secondary, link, process.platform === "win32" ? "junction" : "dir");
      config.projectFolders.include = [primary, secondary];

      expect(await isWithinAllowedRootSafe(link)).toBe(false);

      config.projectFolders.include.push(link);
      expect(await isWithinAllowedRootSafe(link)).toBe(true);
    });

    it("compares the original path using the host's case rules", async () => {
      initBrowserRoots(primary);
      const alternateCase = path.join(tempDir, "primary");

      expect(await isWithinAllowedRootSafe(alternateCase)).toBe(process.platform === "win32");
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
