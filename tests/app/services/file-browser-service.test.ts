import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import { promises as fs } from "node:fs";
import { mkdtemp, rm, mkdir, symlink, writeFile } from "node:fs/promises";
import { config } from "../../../src/config.js";
import {
  getFileDetails,
  getHomeDirectory,
  pathToDisplayPath,
  scanDirectory,
  scanLsDirectory,
  buildEntryLabel,
  buildTreeHeader,
  isScanError,
  isWithinAllowedRootSafe,
  isWithinProjectRootSafe,
  MAX_ENTRIES_PER_PAGE,
} from "../../../src/app/services/file-browser-service.js";
import { t } from "../../../src/i18n/index.js";
import { defined } from "../../helpers/defined.js";

const mocked = vi.hoisted(() => ({ worktree: "" }));

vi.mock("../../../src/app/stores/settings-store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../src/app/stores/settings-store.js")>()),
  getCurrentProject: () => ({ worktree: mocked.worktree }),
}));

vi.mock("../../../src/utils/logger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

describe("file-tree", () => {
  describe("getHomeDirectory", () => {
    it("should return os.homedir()", () => {
      expect(getHomeDirectory()).toBe(os.homedir());
    });
  });

  describe("pathToDisplayPath", () => {
    it("should replace home directory with ~", () => {
      const home = os.homedir();
      expect(pathToDisplayPath(home)).toBe("~");
    });

    it("should replace home prefix with ~", () => {
      const home = os.homedir();
      const subdir = path.join(home, "projects", "my-app");
      const result = pathToDisplayPath(subdir);
      expect(result).toBe(`~${path.sep}projects${path.sep}my-app`);
    });

    it("should return absolute path unchanged if not under home", () => {
      expect(pathToDisplayPath("/tmp/something")).toBe("/tmp/something");
    });
  });

  describe("scanDirectory", () => {
    let tempDir: string;

    beforeEach(async () => {
      tempDir = await mkdtemp(path.join(os.tmpdir(), "file-tree-test-"));
      config.projectFolders.include = [tempDir];
    });

    afterEach(async () => {
      config.projectFolders.include = [];
      await rm(tempDir, { recursive: true, force: true });
    });

    it("should list subdirectories sorted alphabetically", async () => {
      await mkdir(path.join(tempDir, "charlie"));
      await mkdir(path.join(tempDir, "alpha"));
      await mkdir(path.join(tempDir, "bravo"));

      const result = await scanDirectory(tempDir);
      expect(isScanError(result)).toBe(false);
      if (isScanError(result)) return;

      expect(result.entries).toHaveLength(3);
      expect(defined(result.entries[0]).name).toBe("alpha");
      expect(defined(result.entries[1]).name).toBe("bravo");
      expect(defined(result.entries[2]).name).toBe("charlie");
      expect(result.totalCount).toBe(3);
    });

    it("should skip hidden directories", async () => {
      await mkdir(path.join(tempDir, ".hidden"));
      await mkdir(path.join(tempDir, "visible"));

      const result = await scanDirectory(tempDir);
      expect(isScanError(result)).toBe(false);
      if (isScanError(result)) return;

      expect(result.entries).toHaveLength(1);
      expect(defined(result.entries[0]).name).toBe("visible");
    });

    it("should skip files (only list directories)", async () => {
      await mkdir(path.join(tempDir, "subdir"));
      await fs.writeFile(path.join(tempDir, "file.txt"), "content");

      const result = await scanDirectory(tempDir);
      expect(isScanError(result)).toBe(false);
      if (isScanError(result)) return;

      expect(result.entries).toHaveLength(1);
      expect(defined(result.entries[0]).name).toBe("subdir");
    });

    it("should paginate entries", async () => {
      // Create more entries than one page
      for (let i = 0; i < MAX_ENTRIES_PER_PAGE + 3; i++) {
        await mkdir(path.join(tempDir, `dir-${String(i).padStart(2, "0")}`));
      }

      const page0 = await scanDirectory(tempDir, 0);
      expect(isScanError(page0)).toBe(false);
      if (isScanError(page0)) return;

      expect(page0.entries).toHaveLength(MAX_ENTRIES_PER_PAGE);
      expect(page0.totalCount).toBe(MAX_ENTRIES_PER_PAGE + 3);

      const page1 = await scanDirectory(tempDir, 1);
      expect(isScanError(page1)).toBe(false);
      if (isScanError(page1)) return;

      expect(page1.entries).toHaveLength(3);
    });

    it("should clamp page number to last valid page when page exceeds total", async () => {
      await mkdir(path.join(tempDir, "alpha"));
      await mkdir(path.join(tempDir, "bravo"));

      const result = await scanDirectory(tempDir, 99);
      expect(isScanError(result)).toBe(false);
      if (isScanError(result)) return;

      // Only 2 entries → 1 page → page should be clamped to 0
      expect(result.page).toBe(0);
      expect(result.entries).toHaveLength(2);
    });

    it("should clamp negative page number to 0", async () => {
      await mkdir(path.join(tempDir, "alpha"));

      const result = await scanDirectory(tempDir, -5);
      expect(isScanError(result)).toBe(false);
      if (isScanError(result)) return;

      expect(result.page).toBe(0);
      expect(result.entries).toHaveLength(1);
    });

    it("should return clamped page in result for valid pagination", async () => {
      for (let i = 0; i < MAX_ENTRIES_PER_PAGE + 3; i++) {
        await mkdir(path.join(tempDir, `dir-${String(i).padStart(2, "0")}`));
      }

      const result = await scanDirectory(tempDir, 1);
      expect(isScanError(result)).toBe(false);
      if (isScanError(result)) return;

      expect(result.page).toBe(1);
      expect(result.entries).toHaveLength(3);
    });

    it("should return hasParent=true for non-root directories", async () => {
      const result = await scanDirectory(tempDir);
      expect(isScanError(result)).toBe(false);
      if (isScanError(result)) return;

      expect(result.hasParent).toBe(true);
      expect(result.parentPath).toBe(path.dirname(tempDir));
    });

    it("should return error for non-existent directory", async () => {
      const result = await scanDirectory(path.join(tempDir, "nonexistent"));
      expect(isScanError(result)).toBe(true);
      if (!isScanError(result)) return;

      expect(result.code).toBe("ENOENT");
    });

    it("should return empty entries for empty directory", async () => {
      const result = await scanDirectory(tempDir);
      expect(isScanError(result)).toBe(false);
      if (isScanError(result)) return;

      expect(result.entries).toHaveLength(0);
      expect(result.totalCount).toBe(0);
    });
  });

  describe("canonical browser boundaries", () => {
    let tempDir: string;
    let root: string;
    let insideLink: string;
    let outsideLink: string;
    let brokenLink: string;

    beforeEach(async () => {
      tempDir = await mkdtemp(path.join(os.tmpdir(), "browser-boundary-test-"));
      const actualRoot = path.join(tempDir, "project");
      const subdirectory = path.join(actualRoot, "docs");
      const outside = path.join(tempDir, "other");
      const missing = path.join(tempDir, "to-be-removed");
      await Promise.all([
        mkdir(subdirectory, { recursive: true }),
        mkdir(outside),
        mkdir(missing),
      ]);
      await Promise.all([
        writeFile(path.join(subdirectory, "notes.txt"), "inside"),
        writeFile(path.join(outside, "notes.txt"), "outside"),
      ]);

      root = path.join(tempDir, "aliased-project");
      insideLink = path.join(root, "docs-alias");
      outsideLink = path.join(root, "outside-alias");
      brokenLink = path.join(root, "broken-alias");
      const directoryLink = process.platform === "win32" ? "junction" : "dir";
      await symlink(actualRoot, root, directoryLink);
      await Promise.all([
        symlink(subdirectory, insideLink, directoryLink),
        symlink(outside, outsideLink, directoryLink),
        symlink(missing, brokenLink, directoryLink),
      ]);
      await rm(missing, { recursive: true });

      config.projectFolders.include = [root];
      mocked.worktree = root;
    });

    afterEach(async () => {
      config.projectFolders.include = [];
      mocked.worktree = "";
      await rm(tempDir, { recursive: true, force: true });
    });

    it("lists an aliased root and allows links that stay inside it", async () => {
      expect(await scanDirectory(root)).toMatchObject({ currentPath: root });
      expect(await scanDirectory(insideLink)).toMatchObject({ currentPath: insideLink });
      expect(await scanLsDirectory(insideLink)).toMatchObject({
        entries: [{ name: "notes.txt", type: "file" }],
      });
      expect(await getFileDetails(path.join(insideLink, "notes.txt"))).toMatchObject({
        name: "notes.txt",
        size: 6,
      });
    });

    it("denies scans and details when an in-root link points outside", async () => {
      expect(await scanDirectory(outsideLink)).toEqual({
        error: t("open.access_denied"),
        code: "EACCES",
        outsideRoot: true,
      });
      expect(await scanLsDirectory(outsideLink)).toEqual({ error: t("ls.access_denied") });
      expect(await getFileDetails(path.join(outsideLink, "notes.txt"))).toEqual({
        error: t("ls.access_denied"),
      });
    });

    it("fails closed on a broken link without calling it an escape", async () => {
      expect(await isWithinAllowedRootSafe(brokenLink)).toBe(false);
      expect(await isWithinProjectRootSafe(brokenLink)).toBe(false);
      expect(await scanDirectory(brokenLink)).toMatchObject({ code: "ENOENT" });
      expect(await scanLsDirectory(brokenLink)).toMatchObject({
        error: expect.stringContaining(t("ls.scan_error")),
      });
    });

    it.skipIf(process.platform === "win32")(
      "opens the file listed through a parent component after a symlink",
      async () => {
        await mkdir(path.join(root, "docs", "sibling"));
        await mkdir(path.join(root, "docs", "nested"));
        const link = path.join(root, "nested-alias");
        await symlink(path.join(root, "docs", "nested"), link, "dir");
        await writeFile(path.join(root, "docs", "sibling", "notes.txt"), "from the scanned directory");
        const target = `${link}${path.sep}..${path.sep}sibling`;

        const listing = await scanLsDirectory(target);

        expect(listing).toMatchObject({
          currentPath: target,
          entries: [{ fullPath: `${target}${path.sep}notes.txt` }],
        });
        if ("error" in listing) return;
        const file = defined(listing.entries[0]);
        expect(await getFileDetails(file.fullPath)).toMatchObject({
          name: "notes.txt",
          size: Buffer.byteLength("from the scanned directory"),
        });
      },
    );
  });

  describe("buildEntryLabel", () => {
    it("should format entry with folder emoji", () => {
      const entry = { name: "my-project", fullPath: "/home/user/my-project" };
      expect(buildEntryLabel(entry)).toBe("📁 my-project");
    });
  });

  describe("buildTreeHeader", () => {
    it("should show path and count for single page", () => {
      const header = buildTreeHeader("~/projects", 3, 0, 1);
      expect(header).toContain("~/projects");
      expect(header).toContain("3");
      expect(header).not.toContain("(");
    });

    it("should show page indicator for multiple pages", () => {
      const header = buildTreeHeader("~/projects", 15, 1, 2);
      expect(header).toContain("(2/2)");
    });

    it("should show empty message when no subfolders", () => {
      const header = buildTreeHeader("~/empty", 0, 0, 1);
      // Localized — English default contains the "No subfolders" emoji indicator
      expect(header).toContain("📭");
    });

    it("should use singular form for 1 subfolder", () => {
      const header = buildTreeHeader("~/one", 1, 0, 1);
      expect(header).toContain("1 subfolder");
    });

    it("should use plural form for multiple subfolders", () => {
      const header = buildTreeHeader("~/many", 5, 0, 1);
      expect(header).toContain("5 subfolders");
    });
  });

  describe("isScanError", () => {
    it("should return true for error results", () => {
      expect(isScanError({ error: "test", code: "ENOENT" })).toBe(true);
    });

    it("should return false for success results", () => {
      const result = {
        entries: [],
        totalCount: 0,
        page: 0,
        currentPath: "/tmp",
        displayPath: "/tmp",
        hasParent: true,
        parentPath: "/",
      };
      expect(isScanError(result)).toBe(false);
    });
  });
});
