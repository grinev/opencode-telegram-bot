import path from "node:path";
import { readFile, rm } from "node:fs/promises";
import { createTestHome } from "../../helpers/test-environment.js";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { setRuntimeMode } from "../../../src/runtime/mode.js";
import { flushSettings, loadSettings } from "../../../src/app/stores/settings-store.js";
import {
  __resetSessionDirectoryCacheForTests,
  getCachedSessionDirectories,
  syncSessionDirectoryCache,
  upsertSessionDirectory,
  warmupSessionDirectoryCache,
} from "../../../src/app/services/session-cache-service.js";

const {
  sessionListMock,
  sessionListIncludingArchivedMock,
  pathAccessMock,
  serverVersion,
  loggerWarnMock,
  loggerDebugMock,
  loggerInfoMock,
  loggerErrorMock,
} = vi.hoisted(() => ({
  sessionListMock: vi.fn(),
  sessionListIncludingArchivedMock: vi.fn(),
  pathAccessMock: vi.fn(),
  serverVersion: { value: "v1" as "v1" | "v2" },
  loggerWarnMock: vi.fn(),
  loggerDebugMock: vi.fn(),
  loggerInfoMock: vi.fn(),
  loggerErrorMock: vi.fn(),
}));

vi.mock("../../../src/opencode/client.js", () => ({
  opencodeClient: {
    session: {
      list: sessionListMock,
    },
    get path() {
      pathAccessMock();
      return undefined;
    },
  },
  opencodeV2Client: {
    session: {
      listIncludingArchived: sessionListIncludingArchivedMock,
    },
  },
  get opencodeServerVersion() {
    return serverVersion.value;
  },
}));

vi.mock("../../../src/utils/logger.js", () => ({
  logger: {
    debug: loggerDebugMock,
    info: loggerInfoMock,
    warn: loggerWarnMock,
    error: loggerErrorMock,
  },
}));

function createSession(directory: string, updated: number) {
  return {
    id: `ses_${updated}`,
    slug: `slug_${updated}`,
    projectID: "global",
    directory,
    title: "session",
    version: "1.0.0",
    time: {
      created: updated - 1000,
      updated,
    },
  };
}

describe("session-cache-service", () => {
  let tempHome: string;

  beforeEach(async () => {
    tempHome = await createTestHome("opencode-telegram-cache-");
    vi.stubEnv("OPENCODE_TELEGRAM_HOME", tempHome);
    setRuntimeMode("installed");
    await loadSettings();
    sessionListMock.mockReset();
    sessionListIncludingArchivedMock.mockReset();
    pathAccessMock.mockReset();
    serverVersion.value = "v1";
    loggerWarnMock.mockReset();
    __resetSessionDirectoryCacheForTests();
  });

  afterEach(async () => {
    await flushSettings();
    __resetSessionDirectoryCacheForTests();
    vi.unstubAllEnvs();
    await rm(tempHome, { recursive: true, force: true });
  });

  it("warms up cache from latest sessions with initial limit", async () => {
    sessionListMock.mockResolvedValueOnce({
      data: [
        createSession("D:/repo-b", 1_700_000_000_200),
        createSession("D:/repo-a", 1_700_000_000_100),
      ],
      error: null,
    });

    await warmupSessionDirectoryCache();

    expect(sessionListMock).toHaveBeenCalledWith({ limit: 1000 });

    const directories = await getCachedSessionDirectories();
    expect(directories).toEqual([
      { worktree: "D:/repo-b", lastUpdated: 1_700_000_000_200 },
      { worktree: "D:/repo-a", lastUpdated: 1_700_000_000_100 },
    ]);

    const settingsPath = path.join(tempHome, "settings.json");
    const settingsFile = JSON.parse(await readFile(settingsPath, "utf-8")) as {
      sessionDirectoryCache: {
        version: number;
        lastSyncedUpdatedAt: number;
        directories: Array<{ worktree: string }>;
      };
    };
    const cacheFile = settingsFile.sessionDirectoryCache;

    expect(cacheFile).toBeDefined();
    expect(cacheFile.version).toBe(1);
    expect(cacheFile.lastSyncedUpdatedAt).toBe(1_700_000_000_200);
    expect(cacheFile.directories.map((entry) => entry.worktree)).toEqual([
      "D:/repo-b",
      "D:/repo-a",
    ]);
  });

  it("keeps directories with only archived sessions from the API on a V2 server", async () => {
    serverVersion.value = "v2";
    const archived = createSession("D:/repo-v2/archived", 1_700_000_000_300);
    await upsertSessionDirectory(archived.directory, archived.time.updated);
    sessionListIncludingArchivedMock.mockResolvedValueOnce({
      data: [{ ...archived, time: { ...archived.time, archived: 1_700_000_000_400 } }],
      error: null,
    });

    await warmupSessionDirectoryCache();

    expect(sessionListIncludingArchivedMock).toHaveBeenCalledExactlyOnceWith({ limit: 1000 });
    expect(sessionListMock).not.toHaveBeenCalled();
    expect(pathAccessMock).not.toHaveBeenCalled();
    expect(await getCachedSessionDirectories()).toEqual([
      { worktree: archived.directory, lastUpdated: archived.time.updated },
    ]);
  });

  it("runs full sync with pruning when force is set", async () => {
    sessionListMock
      .mockResolvedValueOnce({
        data: [createSession("D:/repo-a", 1_700_000_000_500)],
        error: null,
      })
      .mockResolvedValueOnce({
        data: [createSession("D:/repo-c", 1_700_000_005_000)],
        error: null,
      });

    await warmupSessionDirectoryCache();
    await syncSessionDirectoryCache({ force: true });

    expect(sessionListMock).toHaveBeenNthCalledWith(1, { limit: 1000 });
    expect(sessionListMock).toHaveBeenNthCalledWith(2, { limit: 1000 });

    const directories = await getCachedSessionDirectories();
    expect(directories.map((item) => item.worktree)).toEqual(["D:/repo-c"]);
  });

  it("logs friendly message when server is not running during warmup sync", async () => {
    sessionListMock.mockResolvedValueOnce({
      data: null,
      error: new TypeError("fetch failed"),
    });

    await warmupSessionDirectoryCache();

    expect(loggerWarnMock).toHaveBeenCalledTimes(1);
    expect(loggerWarnMock).toHaveBeenCalledWith(
      "[SessionCache] OpenCode server is not running. Start it with: opencode serve",
    );
  });

  it("prunes stale directories from cache on warmup", async () => {
    // Populate cache with directories first
    await upsertSessionDirectory("/repo/stale", 1_700_000_000_100);
    await upsertSessionDirectory("/repo/active-a", 1_700_000_000_200);
    await upsertSessionDirectory("/repo/active-b", 1_700_000_000_300);

    // Reset in-memory state; cache persists in settings.json
    __resetSessionDirectoryCacheForTests();

    // Mock lists only active directories
    sessionListMock.mockResolvedValueOnce({
      data: [
        createSession("/repo/active-b", 1_700_000_000_400),
        createSession("/repo/active-a", 1_700_000_000_350),
      ],
      error: null,
    });

    await syncSessionDirectoryCache({ force: true });

    const directories = await getCachedSessionDirectories();
    const worktrees = directories.map((d) => d.worktree);
    expect(worktrees).toEqual(["/repo/active-b", "/repo/active-a"]);
  });

  it("logs prune count when stale directories are removed", async () => {
    await upsertSessionDirectory("/repo/stale", 1_700_000_000_100);

    __resetSessionDirectoryCacheForTests();
    loggerInfoMock.mockClear();

    sessionListMock.mockResolvedValueOnce({
      data: [createSession("/repo/active", 1_700_000_000_200)],
      error: null,
    });

    await syncSessionDirectoryCache({ force: true });

    expect(loggerInfoMock).toHaveBeenCalledWith(
      "[SessionCache] Pruned 1 stale directories from cache",
    );
  });

  it("clears cache when server returns empty session list", async () => {
    await upsertSessionDirectory("/repo/stale-a", 1_700_000_000_100);
    await upsertSessionDirectory("/repo/stale-b", 1_700_000_000_200);

    __resetSessionDirectoryCacheForTests();

    sessionListMock.mockResolvedValueOnce({
      data: [],
      error: null,
    });

    await syncSessionDirectoryCache({ force: true });

    const directories = await getCachedSessionDirectories();
    expect(directories).toEqual([]);
  });

  it("updates existing directory with newer timestamp", async () => {
    await upsertSessionDirectory("D:/repo-a", 1_700_000_000_100);
    await upsertSessionDirectory("D:/repo-a", 1_700_000_000_900);

    const directories = await getCachedSessionDirectories();
    expect(directories).toEqual([{ worktree: "D:/repo-a", lastUpdated: 1_700_000_000_900 }]);
  });
});
