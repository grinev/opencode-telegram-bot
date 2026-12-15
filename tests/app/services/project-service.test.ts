import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { projectListMock, fileListMock, cachedSessionProjectsMock, configMock, globalListMock, listProjectRootsMock, server } = vi.hoisted(() => ({
  projectListMock: vi.fn(),
  fileListMock: vi.fn(),
  cachedSessionProjectsMock: vi.fn(),
  globalListMock: vi.fn(),
  listProjectRootsMock: vi.fn(),
  server: { version: "v2" },
  configMock: {
    bot: {
      excludedProjectPaths: [] as string[],
    },
    projectFolders: { include: [] as string[], exclude: [] as string[] },
  },
}));

vi.mock("../../../src/opencode/client.js", () => ({
  get opencodeServerVersion() { return server.version; },
  opencodeV2Client: { file: { list: fileListMock }, session: { listProjectRoots: listProjectRootsMock } },
  opencodeClient: {
    project: {
      list: projectListMock,
    },
    experimental: { session: { list: globalListMock } },
  },
}));

vi.mock("../../../src/config.js", () => ({
  config: configMock,
}));

vi.mock("../../../src/app/services/session-cache-service.js", () => ({
  getCachedSessionProjects: cachedSessionProjectsMock,
  __resetSessionDirectoryCacheForTests: vi.fn(),
}));

import {
  getListedProjects,
  getProjects,
  getProjectByWorktree,
} from "../../../src/app/services/project-service.js";

describe("project/manager", () => {
  let tempRoot = "";

  beforeEach(() => {
    projectListMock.mockReset();
    cachedSessionProjectsMock.mockReset();
    configMock.bot.excludedProjectPaths = [];
    configMock.projectFolders = { include: [], exclude: [] };
    server.version = "v2";
    globalListMock.mockReset();
    listProjectRootsMock.mockReset();
  });

  afterEach(async () => {
    if (!tempRoot) {
      return;
    }

    await rm(tempRoot, { recursive: true, force: true });
    tempRoot = "";
  });

  it("merges API projects with cached session directories", async () => {
    projectListMock.mockResolvedValueOnce({
      data: [
        { id: "p1", worktree: "D:/repo-a", name: "Repo A" },
        { id: "p2", worktree: "D:/repo-b", name: "" },
      ],
      error: null,
    });
    cachedSessionProjectsMock.mockResolvedValueOnce([
      { id: "dir_1", worktree: "D:/repo-c", name: "D:/repo-c" },
      { id: "dir_2", worktree: "D:/repo-b", name: "D:/repo-b" },
    ]);

    const projects = await getProjects();

    expect(projects).toEqual([
      { id: "p1", worktree: "D:/repo-a", name: "Repo A" },
      { id: "p2", worktree: "D:/repo-b", name: "D:/repo-b" },
      { id: "dir_1", worktree: "D:/repo-c", name: "D:/repo-c" },
    ]);
  });

  it("lists only projects whose folder the server has not confirmed gone", async () => {
    projectListMock.mockResolvedValueOnce({
      data: [
        { id: "global", worktree: "/", name: "" },
        { id: "p1", worktree: "/srv/live", name: "Live" },
        { id: "p2", worktree: "/srv/gone", name: "Gone" },
      ],
      error: null,
    });
    cachedSessionProjectsMock.mockResolvedValueOnce([]);
    fileListMock.mockImplementation(async ({ path }: { path: string }) =>
      path === "/srv/gone"
        ? {
            data: undefined,
            error: Object.assign(new Error("500"), {
              name: "ClientError",
              reason: "UnexpectedStatus",
              cause: { status: 500 },
            }),
          }
        : { data: path === "/srv" ? ["live/"] : [], error: undefined },
    );

    const projects = await getListedProjects();

    expect(projects.map((project) => project.id)).toEqual(["global", "p1"]);
  });

  it("admits a global group only when a visible root session in it is found", async () => {
    configMock.projectFolders = { include: ["/srv"], exclude: ["/srv/private"] };
    projectListMock.mockResolvedValue({
      data: [
        { id: "global", worktree: "/" },
        { id: "live", worktree: "/srv/live" },
        { id: "hidden", worktree: "/srv/private" },
        { id: "other", worktree: "/srv-other" },
      ],
    });
    cachedSessionProjectsMock.mockResolvedValue([]);
    fileListMock.mockResolvedValue({ data: [] });
    listProjectRootsMock.mockResolvedValueOnce({
      data: { sessions: [
        { id: "excluded", projectID: "global", directory: "/srv/private/sub" },
        { id: "child", projectID: "global", directory: "/srv/live", parentID: "excluded" },
        { id: "git", projectID: "live", directory: "/srv/live" },
      ] },
    });
    expect((await getListedProjects()).map(({ id }) => id)).toEqual(["live"]);

    listProjectRootsMock.mockReset()
      .mockResolvedValueOnce({ data: { sessions: [
        { id: "excluded", projectID: "global", directory: "/srv/private/sub" },
      ], next: "global-next" } })
      .mockResolvedValueOnce({ data: { sessions: [
        { id: "included", projectID: "global", directory: "/srv/live/session-dir" },
      ] } });
    expect((await getListedProjects()).map(({ id }) => id)).toEqual(["global", "live"]);
    expect(listProjectRootsMock).toHaveBeenNthCalledWith(2, { project: "global", cursor: "global-next" });
    expect((await getProjects()).map(({ id }) => id)).toEqual(["global", "live", "hidden", "other"]);
  });

  it("looks beyond the first batch of unrelated V1 sessions to admit the global group", async () => {
    server.version = "v1";
    configMock.projectFolders.include = ["/srv"];
    projectListMock.mockResolvedValue({ data: [{ id: "global", worktree: "/" }] });
    cachedSessionProjectsMock.mockResolvedValue([]);
    const unrelated = Array.from({ length: 50 }, (_, index) => ({
      id: `git-${index}`, projectID: "git", directory: "/srv",
    }));
    globalListMock.mockResolvedValueOnce({ data: unrelated }).mockResolvedValueOnce({
      data: [...unrelated, { id: "candidate", projectID: "global", directory: "/srv/non-git" }],
    });
    expect((await getListedProjects()).map(({ id }) => id)).toEqual(["global"]);
    expect(globalListMock.mock.calls).toEqual([[{ roots: true, limit: 50 }], [{ roots: true, limit: 100 }]]);
    expect(listProjectRootsMock).not.toHaveBeenCalled();
  });

  it("throws when API returns error", async () => {
    projectListMock.mockResolvedValueOnce({
      data: null,
      error: new Error("boom"),
    });

    await expect(getProjects()).rejects.toThrow("boom");
  });

  it("hides linked git worktrees and keeps primary worktree", async () => {
    tempRoot = await mkdtemp(path.join(os.tmpdir(), "opencode-projects-"));

    const mainWorktree = path.join(tempRoot, "repo-main");
    const linkedWorktree = path.join(tempRoot, "repo-feature");

    await mkdir(path.join(mainWorktree, ".git"), { recursive: true });
    await mkdir(linkedWorktree, { recursive: true });
    await writeFile(
      path.join(linkedWorktree, ".git"),
      `gitdir: ${path.join(mainWorktree, ".git", "worktrees", "feature")}`,
      "utf-8",
    );

    projectListMock.mockResolvedValueOnce({
      data: [
        { id: "main", worktree: mainWorktree, name: "Main" },
        { id: "feature", worktree: linkedWorktree, name: "Feature" },
      ],
      error: null,
    });
    cachedSessionProjectsMock.mockResolvedValueOnce([]);

    const projects = await getProjects();

    expect(projects).toEqual([{ id: "main", worktree: mainWorktree, name: "Main" }]);
  });

  it("keeps all projects when no excluded paths are configured", async () => {
    projectListMock.mockResolvedValueOnce({
      data: [
        { id: "p1", worktree: "/home/user/repo-a", name: "Repo A" },
        { id: "p2", worktree: "/home/user/repo-b", name: "Repo B" },
      ],
      error: null,
    });
    cachedSessionProjectsMock.mockResolvedValueOnce([]);

    const projects = await getProjects();

    expect(projects).toEqual([
      { id: "p1", worktree: "/home/user/repo-a", name: "Repo A" },
      { id: "p2", worktree: "/home/user/repo-b", name: "Repo B" },
    ]);
  });

  it("filters out projects whose worktree matches an excluded path", async () => {
    configMock.bot.excludedProjectPaths = ["/home/user/repo-b"];

    projectListMock.mockResolvedValueOnce({
      data: [
        { id: "p1", worktree: "/home/user/repo-a", name: "Repo A" },
        { id: "p2", worktree: "/home/user/repo-b", name: "Repo B" },
      ],
      error: null,
    });
    cachedSessionProjectsMock.mockResolvedValueOnce([]);

    const projects = await getProjects();

    expect(projects).toEqual([{ id: "p1", worktree: "/home/user/repo-a", name: "Repo A" }]);
  });

  it("filters out projects matching any of multiple excluded paths", async () => {
    configMock.bot.excludedProjectPaths = ["/home/user/repo-a", "/home/user/repo-b"];

    projectListMock.mockResolvedValueOnce({
      data: [
        { id: "p1", worktree: "/home/user/repo-a", name: "Repo A" },
        { id: "p2", worktree: "/home/user/repo-b", name: "Repo B" },
        { id: "p3", worktree: "/home/user/repo-c", name: "Repo C" },
      ],
      error: null,
    });
    cachedSessionProjectsMock.mockResolvedValueOnce([]);

    const projects = await getProjects();

    expect(projects).toEqual([{ id: "p3", worktree: "/home/user/repo-c", name: "Repo C" }]);
  });

  it("applies exclusion after hiding linked git worktrees", async () => {
    tempRoot = await mkdtemp(path.join(os.tmpdir(), "opencode-excluded-worktrees-"));

    const mainWorktree = path.join(tempRoot, "repo-main");
    const linkedWorktree = path.join(tempRoot, "repo-feature");
    const excludedWorktree = path.join(tempRoot, "repo-excluded");

    await mkdir(path.join(mainWorktree, ".git"), { recursive: true });
    await mkdir(linkedWorktree, { recursive: true });
    await mkdir(excludedWorktree, { recursive: true });
    await writeFile(
      path.join(linkedWorktree, ".git"),
      `gitdir: ${path.join(mainWorktree, ".git", "worktrees", "feature")}`,
      "utf-8",
    );

    configMock.bot.excludedProjectPaths = [excludedWorktree];

    projectListMock.mockResolvedValueOnce({
      data: [
        { id: "main", worktree: mainWorktree, name: "Main" },
        { id: "feature", worktree: linkedWorktree, name: "Feature" },
        { id: "excluded", worktree: excludedWorktree, name: "Excluded" },
      ],
      error: null,
    });
    cachedSessionProjectsMock.mockResolvedValueOnce([]);

    const projects = await getProjects();

    expect(projects).toEqual([{ id: "main", worktree: mainWorktree, name: "Main" }]);
  });

  it("filters out projects when excluded path has trailing separator", async () => {
    configMock.bot.excludedProjectPaths = ["/home/user/repo-b/"];

    projectListMock.mockResolvedValueOnce({
      data: [
        { id: "p1", worktree: "/home/user/repo-a", name: "Repo A" },
        { id: "p2", worktree: "/home/user/repo-b", name: "Repo B" },
      ],
      error: null,
    });
    cachedSessionProjectsMock.mockResolvedValueOnce([]);

    const projects = await getProjects();

    expect(projects).toEqual([{ id: "p1", worktree: "/home/user/repo-a", name: "Repo A" }]);
  });

  it("filters out projects when worktree has trailing separator but excluded does not", async () => {
    configMock.bot.excludedProjectPaths = ["/home/user/repo-b"];

    projectListMock.mockResolvedValueOnce({
      data: [
        { id: "p1", worktree: "/home/user/repo-a/", name: "Repo A" },
        { id: "p2", worktree: "/home/user/repo-b/", name: "Repo B" },
      ],
      error: null,
    });
    cachedSessionProjectsMock.mockResolvedValueOnce([]);

    const projects = await getProjects();

    expect(projects).toEqual([{ id: "p1", worktree: "/home/user/repo-a/", name: "Repo A" }]);
  });

  it("filters out projects with Windows casing differences", async () => {
    configMock.bot.excludedProjectPaths = ["c:\\users\\dev\\repo"];

    projectListMock.mockResolvedValueOnce({
      data: [
        { id: "p1", worktree: "C:\\Users\\Dev\\Repo", name: "Repo A" },
        { id: "p2", worktree: "C:\\Users\\Dev\\Other", name: "Other" },
      ],
      error: null,
    });
    cachedSessionProjectsMock.mockResolvedValueOnce([]);

    const projects = await getProjects();

    expect(projects).toEqual([{ id: "p2", worktree: "C:\\Users\\Dev\\Other", name: "Other" }]);
  });

  it("filters out projects with Windows mixed separators", async () => {
    configMock.bot.excludedProjectPaths = ["C:/Users/Dev/Repo"];

    projectListMock.mockResolvedValueOnce({
      data: [
        { id: "p1", worktree: "C:\\Users\\Dev\\Repo", name: "Repo A" },
        { id: "p2", worktree: "C:\\Users\\Dev\\Other", name: "Other" },
      ],
      error: null,
    });
    cachedSessionProjectsMock.mockResolvedValueOnce([]);

    const projects = await getProjects();

    expect(projects).toEqual([{ id: "p2", worktree: "C:\\Users\\Dev\\Other", name: "Other" }]);
  });

  it("filters out projects with Windows trailing separator and casing", async () => {
    configMock.bot.excludedProjectPaths = ["C:\\Users\\Dev\\Repo\\"];

    projectListMock.mockResolvedValueOnce({
      data: [
        { id: "p1", worktree: "c:/users/dev/repo", name: "Repo A" },
        { id: "p2", worktree: "C:/Users/Dev/Other/", name: "Other" },
      ],
      error: null,
    });
    cachedSessionProjectsMock.mockResolvedValueOnce([]);

    const projects = await getProjects();

    expect(projects).toEqual([{ id: "p2", worktree: "C:/Users/Dev/Other/", name: "Other" }]);
  });

  describe("getProjectByWorktree", () => {
    it("should find project by exact worktree path", async () => {
      projectListMock.mockResolvedValueOnce({
        data: [{ id: "p1", worktree: "/home/user/repo", name: "Repo" }],
        error: null,
      });
      cachedSessionProjectsMock.mockResolvedValueOnce([]);

      const project = await getProjectByWorktree("/home/user/repo");
      expect(project).toEqual({ id: "p1", worktree: "/home/user/repo", name: "Repo" });
    });

    it("should throw when worktree is not found", async () => {
      projectListMock.mockResolvedValueOnce({
        data: [{ id: "p1", worktree: "/home/user/repo", name: "Repo" }],
        error: null,
      });
      cachedSessionProjectsMock.mockResolvedValueOnce([]);

      await expect(getProjectByWorktree("/home/user/other")).rejects.toThrow(
        "Project with worktree /home/user/other not found",
      );
    });

    it("returns linked git worktrees even when they are hidden from /projects", async () => {
      tempRoot = await mkdtemp(path.join(os.tmpdir(), "opencode-project-by-worktree-"));

      const mainWorktree = path.join(tempRoot, "repo-main");
      const linkedWorktree = path.join(tempRoot, "repo-feature");

      await mkdir(path.join(mainWorktree, ".git"), { recursive: true });
      await mkdir(linkedWorktree, { recursive: true });
      await writeFile(
        path.join(linkedWorktree, ".git"),
        `gitdir: ${path.join(mainWorktree, ".git", "worktrees", "feature")}`,
        "utf-8",
      );

      projectListMock.mockResolvedValueOnce({
        data: [
          { id: "main", worktree: mainWorktree, name: "Main" },
          { id: "feature", worktree: linkedWorktree, name: "Feature" },
        ],
        error: null,
      });
      cachedSessionProjectsMock.mockResolvedValueOnce([]);

      const project = await getProjectByWorktree(linkedWorktree);

      expect(project).toEqual({ id: "feature", worktree: linkedWorktree, name: "Feature" });
    });

    it("should match case-insensitively on Windows", async () => {
      const originalPlatform = process.platform;
      Object.defineProperty(process, "platform", { value: "win32" });

      try {
        projectListMock.mockResolvedValueOnce({
          data: [{ id: "p1", worktree: "C:\\Users\\Dev\\Repo", name: "Repo" }],
          error: null,
        });
        cachedSessionProjectsMock.mockResolvedValueOnce([]);

        const project = await getProjectByWorktree("c:\\users\\dev\\repo");
        expect(project).toEqual({
          id: "p1",
          worktree: "C:\\Users\\Dev\\Repo",
          name: "Repo",
        });
      } finally {
        Object.defineProperty(process, "platform", { value: originalPlatform });
      }
    });

    it("should match Windows worktree paths with mixed separators", async () => {
      const originalPlatform = process.platform;
      Object.defineProperty(process, "platform", { value: "win32" });

      try {
        projectListMock.mockResolvedValueOnce({
          data: [{ id: "p1", worktree: "C:\\Users\\Dev\\Repo", name: "Repo" }],
          error: null,
        });
        cachedSessionProjectsMock.mockResolvedValueOnce([]);

        const project = await getProjectByWorktree("C:/Users/Dev/Repo/");
        expect(project).toEqual({
          id: "p1",
          worktree: "C:\\Users\\Dev\\Repo",
          name: "Repo",
        });
      } finally {
        Object.defineProperty(process, "platform", { value: originalPlatform });
      }
    });
  });
});
