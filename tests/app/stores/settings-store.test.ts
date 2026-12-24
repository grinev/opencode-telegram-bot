import path from "node:path";
import { access, readFile, rm, writeFile } from "node:fs/promises";
import { createTestHome } from "../../helpers/test-environment.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { config } from "../../../src/config.js";
import { setRuntimeMode } from "../../../src/runtime/mode.js";
import type { ScheduledTask } from "../../../src/app/types/scheduled-task.js";
import {
  __resetSettingsForTests,
  clearProject,
  clearSession,
  flushSettings,
  getOutputMode,
  getLastTodoSnapshot,
  getPromptQueueMode,
  getResponseStreamingMode,
  getSendDiffFileAttachments,
  getSessionReplyReadState,
  getShowAssistantRunFooter,
  getShowBackgroundSessionNotifications,
  getShowConnectionNotices,
  getShowThinkingContent,
  getScheduledTasks,
  getScheduledTaskSessionIgnores,
  getTtsMode,
  loadSettings,
  setCurrentProject,
  setCurrentSession,
  setSelectionChangeListener,
  setOutputMode,
  setLastTodoSnapshot,
  setPromptQueueMode,
  setScheduledTasks,
  setScheduledTasksConfirmed,
  setResponseStreamingMode,
  setSendDiffFileAttachments,
  setSessionReplyReadState,
  setShowAssistantRunFooter,
  setShowBackgroundSessionNotifications,
  setShowConnectionNotices,
  setShowThinkingContent,
} from "../../../src/app/stores/settings-store.js";

describe("app/stores/settings-store", () => {
  let tempHome: string;

  beforeEach(async () => {
    delete process.env.INITIAL_SETTINGS_PRESET;
    tempHome = await createTestHome("opencode-telegram-settings-store-");
    vi.stubEnv("OPENCODE_TELEGRAM_HOME", tempHome);
    setRuntimeMode("installed");
    __resetSettingsForTests();
  });

  afterEach(async () => {
    await flushSettings();
    __resetSettingsForTests();
    vi.unstubAllEnvs();
    await rm(tempHome, { recursive: true, force: true });
  });

  it.each([
    { oldValue: true, expectedMode: "all" },
    { oldValue: false, expectedMode: "off" },
  ] as const)(
    "migrates ttsEnabled=$oldValue to $expectedMode mode",
    async ({ oldValue, expectedMode }) => {
      await writeFile(
        path.join(tempHome, "settings.json"),
        JSON.stringify({ ttsEnabled: oldValue }, null, 2),
      );

      await loadSettings();

      expect(getTtsMode()).toBe(expectedMode);
      await flushSettings();
    },
  );

  it("uses full output mode by default", async () => {
    await loadSettings();

    expect(getOutputMode()).toBe("full");
  });

  it("loads legacy compact output mode from settings.json", async () => {
    await writeFile(path.join(tempHome, "settings.json"), JSON.stringify({ compactOutputMode: true }));

    await loadSettings();

    expect(getOutputMode()).toBe("compact");
  });

  it("shows thinking content by default", async () => {
    await loadSettings();

    expect(getShowThinkingContent()).toBe(true);
  });

  it("shows assistant run footer by default", async () => {
    await loadSettings();

    expect(getShowAssistantRunFooter()).toBe(true);
  });

  it("shows background session notifications by default", async () => {
    await loadSettings();

    expect(getShowBackgroundSessionNotifications()).toBe(true);
  });

  it("shows startup and connection notices by default", async () => {
    await loadSettings();

    expect(getShowConnectionNotices()).toBe(true);
  });

  it("loads the connection notices setting from settings.json", async () => {
    await writeFile(
      path.join(tempHome, "settings.json"),
      JSON.stringify({ showConnectionNotices: false }),
    );

    await loadSettings();

    expect(getShowConnectionNotices()).toBe(false);
  });

  it("loads the background session notifications setting from settings.json", async () => {
    await writeFile(
      path.join(tempHome, "settings.json"),
      JSON.stringify({ showBackgroundSessionNotifications: false }),
    );

    await loadSettings();

    expect(getShowBackgroundSessionNotifications()).toBe(false);
  });

  it("does not migrate legacy dashboard settings", async () => {
    const settingsPath = path.join(tempHome, "settings.json");
    const settings = JSON.stringify({ pinnedDashboardEnabled: false, pinnedMessageId: 99 });
    await writeFile(settingsPath, settings);

    await loadSettings();

    await flushSettings();
    expect(JSON.parse(await readFile(settingsPath, "utf-8"))).toMatchObject(JSON.parse(settings));
  });

  describe("prompt queue mode", () => {
    const originalServerVersion = config.opencode.serverVersion;

    afterEach(() => {
      config.opencode.serverVersion = originalServerVersion;
    });

    it("is off by default on a V1 server", async () => {
      config.opencode.serverVersion = "v1";
      await loadSettings();

      expect(getPromptQueueMode()).toBe("off");
    });

    it("is steer by default on a V2 server", async () => {
      config.opencode.serverVersion = "v2";
      await loadSettings();

      expect(getPromptQueueMode()).toBe("steer");
    });

    it("reads the released promptQueueEnabled=true as the bot queue on a V1 server", async () => {
      config.opencode.serverVersion = "v1";
      await writeFile(
        path.join(tempHome, "settings.json"),
        JSON.stringify({ promptQueueEnabled: true }),
      );

      await loadSettings();

      expect(getPromptQueueMode()).toBe("queue");
    });

    it.each([true, false])(
      "starts in steer on a V2 server with promptQueueEnabled=%s and writes no queue mode",
      async (oldValue) => {
        config.opencode.serverVersion = "v2";
        const settingsPath = path.join(tempHome, "settings.json");
        await writeFile(settingsPath, JSON.stringify({ promptQueueEnabled: oldValue }));

        await loadSettings();
        await flushSettings();

        expect(getPromptQueueMode()).toBe("steer");
        const stored = JSON.parse(await readFile(settingsPath, "utf-8"));
        expect(stored.promptQueueEnabled).toBe(oldValue);
        expect(stored).not.toHaveProperty("promptQueueMode");
      },
    );

    it("keeps the V1 and V2 choices apart across version switches", async () => {
      const readSettings = async () =>
        JSON.parse(await readFile(path.join(tempHome, "settings.json"), "utf-8"));

      config.opencode.serverVersion = "v1";
      await loadSettings();
      setPromptQueueMode("queue");
      await flushSettings();

      config.opencode.serverVersion = "v2";
      await loadSettings();
      expect(getPromptQueueMode()).toBe("steer");
      setPromptQueueMode("off");
      await flushSettings();
      expect(await readSettings()).toMatchObject({
        promptQueueEnabled: true,
        promptQueueMode: "off",
      });

      config.opencode.serverVersion = "v1";
      await loadSettings();
      expect(getPromptQueueMode()).toBe("queue");
      setPromptQueueMode("off");
      await flushSettings();

      config.opencode.serverVersion = "v2";
      await loadSettings();
      expect(getPromptQueueMode()).toBe("off");
      expect(await readSettings()).toMatchObject({
        promptQueueEnabled: false,
        promptQueueMode: "off",
      });
    });
  });

  it("applies INITIAL_SETTINGS_PRESET for settings not yet persisted", async () => {
    vi.resetModules();
    vi.stubEnv(
      "INITIAL_SETTINGS_PRESET",
      '{"showAssistantRunFooter":false,"compactOutputMode":true,"deleteCompactProgressOnFinish":true,"ttsMode":"auto","responseStreamingMode":"draft","sendDiffFileAttachments":false,"showThinkingContent":false,"promptQueueEnabled":true,"pinnedDashboardEnabled":false,"showBackgroundSessionNotifications":false}',
    );

    const store = await import("../../../src/app/stores/settings-store.js");
    await store.loadSettings();

    expect(store.getShowAssistantRunFooter()).toBe(false);
    expect(store.getOutputMode()).toBe("compact");
    expect(store.getDeleteCompactProgressOnFinish()).toBe(true);
    expect(store.getTtsMode()).toBe("auto");
    expect(store.getResponseStreamingMode()).toBe("draft");
    expect(store.getSendDiffFileAttachments()).toBe(false);
    expect(store.getShowThinkingContent()).toBe(false);
    expect(store.getPromptQueueMode()).toBe("queue");
    expect(store.getShowBackgroundSessionNotifications()).toBe(false);

    store.setShowAssistantRunFooter(false);
    await store.flushSettings();
    const persisted = JSON.parse(await readFile(path.join(tempHome, "settings.json"), "utf-8"));
    expect(persisted).not.toHaveProperty("pinnedDashboardEnabled");
    expect(persisted).not.toHaveProperty("pinnedMessageId");
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("does not overwrite a persisted setting with INITIAL_SETTINGS_PRESET", async () => {
    await writeFile(
      path.join(tempHome, "settings.json"),
      JSON.stringify({ showAssistantRunFooter: true }),
    );
    vi.resetModules();
    vi.stubEnv("INITIAL_SETTINGS_PRESET", '{"showAssistantRunFooter":false}');
    vi.stubEnv("OPENCODE_TELEGRAM_HOME", tempHome);

    const store = await import("../../../src/app/stores/settings-store.js");
    await store.loadSettings();

    expect(store.getShowAssistantRunFooter()).toBe(true);

    await store.flushSettings();
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("notifies on selection identity changes and empty resets, but not a rename", () => {
    const changed = vi.fn();
    setSelectionChangeListener(changed);
    const project = { id: "project", worktree: "/repo" };
    const session = { id: "session", directory: project.worktree, title: "Initial" };
    setCurrentProject(project);
    setCurrentSession(session);
    setCurrentSession({ ...session, title: "Renamed" });
    expect(changed).toHaveBeenCalledTimes(2);

    clearSession();
    clearProject();
    clearProject();
    expect(changed).toHaveBeenCalledTimes(5);
  });

  it.each([
    [{ outputMode: "full", compactOutputMode: true }, { outputMode: "minimal" }, "full"],
    [{ outputMode: "minimal", compactOutputMode: false }, { outputMode: "compact" }, "minimal"],
    [{ compactOutputMode: false }, { outputMode: "minimal" }, "full"],
    [{ compactOutputMode: true }, { outputMode: "minimal" }, "compact"],
    [{}, { compactOutputMode: true, outputMode: "minimal" }, "minimal"],
    [{}, { outputMode: "minimal", compactOutputMode: false }, "minimal"],
    [{}, { compactOutputMode: false }, "full"],
  ])("resolves saved %j and preset %j as %s", async (saved, preset, expected) => {
    await writeFile(path.join(tempHome, "settings.json"), JSON.stringify(saved));
    vi.resetModules();
    vi.stubEnv("INITIAL_SETTINGS_PRESET", JSON.stringify(preset));
    const store = await import("../../../src/app/stores/settings-store.js");

    await store.loadSettings();
    expect(store.getOutputMode()).toBe(expected);
    await store.flushSettings();
  });

  it("rejects an invalid output mode preset even when a saved choice exists", async () => {
    await writeFile(path.join(tempHome, "settings.json"), '{"outputMode":"full"}');
    vi.resetModules();
    vi.stubEnv("INITIAL_SETTINGS_PRESET", '{"outputMode":"quiet"}');
    const store = await import("../../../src/app/stores/settings-store.js");

    await expect(store.loadSettings()).rejects.toThrow(/invalid value for "outputMode"/);
  });

  it.each([undefined, "edit", "draft"] as const)(
    "accepts the off preset without overwriting stored mode %s",
    async (storedMode) => {
      await writeFile(
        path.join(tempHome, "settings.json"),
        JSON.stringify({ responseStreamingMode: storedMode }),
      );
      vi.resetModules();
      vi.stubEnv("INITIAL_SETTINGS_PRESET", '{"responseStreamingMode":"off"}');
      vi.stubEnv("OPENCODE_TELEGRAM_HOME", tempHome);

      const store = await import("../../../src/app/stores/settings-store.js");
      await store.loadSettings();

      expect(store.getResponseStreamingMode()).toBe(storedMode ?? "off");
      await store.flushSettings();
      vi.unstubAllEnvs();
      vi.resetModules();
    },
  );

  it("does not overwrite a persisted background notifications setting with INITIAL_SETTINGS_PRESET", async () => {
    await writeFile(
      path.join(tempHome, "settings.json"),
      JSON.stringify({ showBackgroundSessionNotifications: true }),
    );
    vi.resetModules();
    vi.stubEnv("INITIAL_SETTINGS_PRESET", '{"showBackgroundSessionNotifications":false}');
    vi.stubEnv("OPENCODE_TELEGRAM_HOME", tempHome);

    const store = await import("../../../src/app/stores/settings-store.js");
    await store.loadSettings();

    expect(store.getShowBackgroundSessionNotifications()).toBe(true);

    await store.flushSettings();
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("throws when the background notifications preset value is not a boolean", async () => {
    vi.resetModules();
    vi.stubEnv("INITIAL_SETTINGS_PRESET", '{"showBackgroundSessionNotifications":"off"}');

    await expect(async () => {
      const store = await import("../../../src/app/stores/settings-store.js");
      await store.loadSettings();
    }).rejects.toThrow(/"showBackgroundSessionNotifications" must be a boolean/);

    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("seeds the connection notices setting from INITIAL_SETTINGS_PRESET", async () => {
    vi.resetModules();
    vi.stubEnv("INITIAL_SETTINGS_PRESET", '{"showConnectionNotices":false}');
    vi.stubEnv("OPENCODE_TELEGRAM_HOME", tempHome);

    const store = await import("../../../src/app/stores/settings-store.js");
    await store.loadSettings();

    expect(store.getShowConnectionNotices()).toBe(false);

    await store.flushSettings();
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("throws when the connection notices preset value is not a boolean", async () => {
    vi.resetModules();
    vi.stubEnv("INITIAL_SETTINGS_PRESET", '{"showConnectionNotices":"off"}');

    await expect(async () => {
      const store = await import("../../../src/app/stores/settings-store.js");
      await store.loadSettings();
    }).rejects.toThrow(/"showConnectionNotices" must be a boolean/);

    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("throws on unknown keys in INITIAL_SETTINGS_PRESET", async () => {
    vi.resetModules();
    vi.stubEnv("INITIAL_SETTINGS_PRESET", '{"unknownKey":true,"compactOutputMode":true}');

    await expect((async () => {
      const store = await import("../../../src/app/stores/settings-store.js");
      await store.loadSettings();
    })()).rejects.toThrow(/unknown key "unknownKey"/);

    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("throws when a preset key has the wrong type", async () => {
    vi.resetModules();
    vi.stubEnv("INITIAL_SETTINGS_PRESET", '{"compactOutputMode":"yes"}');

    await expect((async () => {
      const store = await import("../../../src/app/stores/settings-store.js");
      await store.loadSettings();
    })()).rejects.toThrow(/"compactOutputMode" must be a boolean/);

    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("loads thinking content setting from settings.json", async () => {
    await writeFile(path.join(tempHome, "settings.json"), JSON.stringify({ showThinkingContent: false }));

    await loadSettings();

    expect(getShowThinkingContent()).toBe(false);
  });

  it("sends diff file attachments by default", async () => {
    await loadSettings();

    expect(getSendDiffFileAttachments()).toBe(true);
  });

  it("uses edit response streaming mode by default", async () => {
    await loadSettings();

    expect(getResponseStreamingMode()).toBe("edit");
  });

  it.each(["draft", "off"] as const)("loads response streaming mode %s from settings.json", async (mode) => {
    await writeFile(path.join(tempHome, "settings.json"), JSON.stringify({ responseStreamingMode: mode }));

    await loadSettings();

    expect(getResponseStreamingMode()).toBe(mode);
  });

  it("loads diff file attachment setting from settings.json", async () => {
    await writeFile(
      path.join(tempHome, "settings.json"),
      JSON.stringify({ sendDiffFileAttachments: false }),
    );

    await loadSettings();

    expect(getSendDiffFileAttachments()).toBe(false);
  });

  it("loads assistant run footer setting from settings.json", async () => {
    await writeFile(
      path.join(tempHome, "settings.json"),
      JSON.stringify({ showAssistantRunFooter: false }),
    );

    await loadSettings();

    expect(getShowAssistantRunFooter()).toBe(false);
  });

  it("starts the unread reply state at the upgrade for a settings file without one", async () => {
    await writeFile(path.join(tempHome, "settings.json"), JSON.stringify({ compactOutputMode: true }));

    const before = Date.now();
    await loadSettings();

    const state = getSessionReplyReadState();
    expect(state?.sessions).toEqual({});
    expect(state?.baselineAt).toBeGreaterThanOrEqual(before);
  });

  it("drops legacy unread marks on upgrade but keeps read positions and new tracking", async () => {
    await writeFile(
      path.join(tempHome, "settings.json"),
      JSON.stringify({
        sessionReplyReadState: {
          baselineAt: 1000,
          sessions: {
            legacy: { readAt: 2000, unreadAt: 3000 },
            tracked: { subscriptions: [{ after: null }], unreadAt: 3500, inbox: { waiting: null } },
          },
        },
      }),
    );

    await loadSettings();

    expect(getSessionReplyReadState()).toEqual({
      baselineAt: 1000,
      sessions: {
        legacy: { readAt: 2000 },
        tracked: { subscriptions: [{ after: null }], unreadAt: 3500, inbox: { waiting: null } },
      },
    });
    await flushSettings();
    expect(JSON.parse(await readFile(path.join(tempHome, "settings.json"), "utf-8")).sessionReplyReadState)
      .toEqual(getSessionReplyReadState());
  });

  it("migrates still-known scheduled IDs without re-retaining a confirmed-deleted one", async () => {
    const createdAt = "2026-03-16T10:00:00.000Z";
    await writeFile(path.join(tempHome, "settings.json"), JSON.stringify({
      scheduledTaskSessionIgnores: [
        { sessionId: "legacy", createdAt },
        { sessionId: "deleted", createdAt, retainedForReplyBell: false },
      ],
    }));

    await loadSettings();

    expect(getScheduledTaskSessionIgnores()).toEqual([
      { sessionId: "legacy", createdAt, retainedForReplyBell: true },
      { sessionId: "deleted", createdAt, retainedForReplyBell: false },
    ]);
  });

  it("persists the unread reply state to settings.json", async () => {
    await loadSettings();

    await setSessionReplyReadState({ baselineAt: 10, sessions: { s: { readAt: 20 } } });

    await vi.waitFor(async () => {
      const settings = JSON.parse(await readFile(path.join(tempHome, "settings.json"), "utf-8"));
      expect(settings.sessionReplyReadState).toEqual({ baselineAt: 10, sessions: { s: { readAt: 20 } } });
    });
  });

  it("has no tracked todo snapshot in a settings file without one", async () => {
    await writeFile(path.join(tempHome, "settings.json"), JSON.stringify({ compactOutputMode: true }));

    await loadSettings();

    expect(getLastTodoSnapshot()).toBeUndefined();
  });

  it("keeps the tracked todo snapshot across a restart", async () => {
    await writeFile(
      path.join(tempHome, "settings.json"),
      JSON.stringify({ lastTodoSnapshot: { chatId: 42, messageId: 77, done: 2, total: 5 } }),
    );

    await loadSettings();

    expect(getLastTodoSnapshot()).toEqual({ chatId: 42, messageId: 77, done: 2, total: 5 });
  });

  it("persists the tracked todo snapshot to settings.json", async () => {
    await loadSettings();

    await setLastTodoSnapshot({ chatId: 42, messageId: 78, done: 1, total: 3 });

    await vi.waitFor(async () => {
      const settings = JSON.parse(await readFile(path.join(tempHome, "settings.json"), "utf-8"));
      expect(settings.lastTodoSnapshot).toEqual({
        chatId: 42,
        messageId: 78,
        done: 1,
        total: 3,
      });
    });
  });

  it("saves output mode without changing other settings", async () => {
    await writeFile(
      path.join(tempHome, "settings.json"),
      '{"compactOutputMode":true,"responseStreamingMode":"draft"}',
    );
    await loadSettings();

    setOutputMode("minimal");
    expect(getOutputMode()).toBe("minimal");
    await flushSettings();
    const settings = JSON.parse(await readFile(path.join(tempHome, "settings.json"), "utf-8"));
    expect(settings).toMatchObject({ outputMode: "minimal", responseStreamingMode: "draft" });
    expect(settings).not.toHaveProperty("compactOutputMode");

    await loadSettings();
    expect(getOutputMode()).toBe("minimal");
  });

  it("persists thinking content setting to settings.json", async () => {
    await loadSettings();

    setShowThinkingContent(false);

    expect(getShowThinkingContent()).toBe(false);
    await vi.waitFor(async () => {
      const settings = JSON.parse(await readFile(path.join(tempHome, "settings.json"), "utf-8"));
      expect(settings.showThinkingContent).toBe(false);
    });
  });

  it("persists diff file attachment setting to settings.json", async () => {
    await loadSettings();

    setSendDiffFileAttachments(false);

    expect(getSendDiffFileAttachments()).toBe(false);
    await vi.waitFor(async () => {
      const settings = JSON.parse(await readFile(path.join(tempHome, "settings.json"), "utf-8"));
      expect(settings.sendDiffFileAttachments).toBe(false);
    });
  });

  it("does not let INITIAL_SETTINGS_PRESET override a stored promptQueueEnabled", async () => {
    vi.resetModules();
    vi.stubEnv("INITIAL_SETTINGS_PRESET", '{"promptQueueEnabled":false}');
    await writeFile(
      path.join(tempHome, "settings.json"),
      JSON.stringify({ promptQueueEnabled: true }),
    );

    const store = await import("../../../src/app/stores/settings-store.js");
    await store.loadSettings();

    expect(store.getPromptQueueMode()).toBe("queue");

    await store.flushSettings();
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("seeds only the V1 queue from INITIAL_SETTINGS_PRESET promptQueueEnabled", async () => {
    vi.resetModules();
    vi.stubEnv("INITIAL_SETTINGS_PRESET", '{"promptQueueEnabled":true}');
    vi.stubEnv("OPENCODE_SERVER_VERSION", "v2");

    const store = await import("../../../src/app/stores/settings-store.js");
    await store.loadSettings();

    expect(store.getPromptQueueMode()).toBe("steer");

    await store.flushSettings();
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("persists background session notifications setting to settings.json", async () => {
    await loadSettings();

    setShowBackgroundSessionNotifications(false);

    expect(getShowBackgroundSessionNotifications()).toBe(false);
    await vi.waitFor(async () => {
      const settings = JSON.parse(await readFile(path.join(tempHome, "settings.json"), "utf-8"));
      expect(settings.showBackgroundSessionNotifications).toBe(false);
    });
  });

  it("persists the connection notices setting to settings.json", async () => {
    await loadSettings();

    setShowConnectionNotices(false);

    expect(getShowConnectionNotices()).toBe(false);
    await vi.waitFor(async () => {
      const settings = JSON.parse(await readFile(path.join(tempHome, "settings.json"), "utf-8"));
      expect(settings.showConnectionNotices).toBe(false);
    });
  });

  it("persists assistant run footer setting to settings.json", async () => {
    await loadSettings();

    setShowAssistantRunFooter(false);

    expect(getShowAssistantRunFooter()).toBe(false);
    await vi.waitFor(async () => {
      const settings = JSON.parse(await readFile(path.join(tempHome, "settings.json"), "utf-8"));
      expect(settings.showAssistantRunFooter).toBe(false);
    });
  });

  it("flushes a write queued by a fire-and-forget setter", async () => {
    await loadSettings();

    setOutputMode("compact");
    await flushSettings();

    const settings = JSON.parse(await readFile(path.join(tempHome, "settings.json"), "utf-8"));
    expect(settings.outputMode).toBe("compact");
  });

  it("flushes the whole queue of pending writes", async () => {
    await loadSettings();

    setOutputMode("compact");
    setShowThinkingContent(false);
    await flushSettings();

    const settings = JSON.parse(await readFile(path.join(tempHome, "settings.json"), "utf-8"));
    expect(settings.outputMode).toBe("compact");
    expect(settings.showThinkingContent).toBe(false);
  });

  it.each(["setter", "confirmed tasks"])(
    "keeps a queued %s write in its original home after environment restoration and reset",
    async (kind) => {
      const otherHome = await createTestHome("opencode-settings-other-");
      const sentinel = '{"currentAgent":"keep-me"}';
      await writeFile(path.join(otherHome, "settings.json"), sentinel);
      await writeFile(path.join(otherHome, "settings.json.bak"), sentinel);
      try {
        await loadSettings();
        if (kind === "setter") {
          setOutputMode("compact");
        } else {
          void setScheduledTasksConfirmed([]);
        }
        vi.stubEnv("OPENCODE_TELEGRAM_HOME", otherHome);
        __resetSettingsForTests();
        await flushSettings();

        expect(await readFile(path.join(otherHome, "settings.json"), "utf8")).toBe(sentinel);
        expect(await readFile(path.join(otherHome, "settings.json.bak"), "utf8")).toBe(sentinel);
        await expect(access(path.join(otherHome, "settings.json.tmp"))).rejects.toThrow();
        await expect(access(path.join(tempHome, "settings.json"))).resolves.toBeUndefined();
      } finally {
        await flushSettings();
        await rm(otherHome, { recursive: true, force: true });
      }
    },
  );

  it("keeps backup rotation beside the primary when the environment changes during a write", async () => {
    const otherHome = await createTestHome("opencode-settings-rotation-");
    const original = '{"compactOutputMode":false}';
    const sentinel = '{"currentAgent":"backup-must-stay"}';
    await writeFile(path.join(tempHome, "settings.json"), original);
    await writeFile(path.join(otherHome, "settings.json.bak"), sentinel);
    const originalFs = await vi.importActual<typeof import("fs/promises")>("fs/promises");
    vi.doMock("fs/promises", () => ({
      ...originalFs,
      writeFile: async (...args: Parameters<typeof originalFs.writeFile>) => {
        await originalFs.writeFile(...args);
        if (args[0] === path.join(tempHome, "settings.json.tmp")) {
          vi.stubEnv("OPENCODE_TELEGRAM_HOME", otherHome);
        }
      },
    }));
    try {
      await loadSettings();
      setOutputMode("compact");
      await flushSettings();
      expect(process.env.OPENCODE_TELEGRAM_HOME).toBe(otherHome);
      const rotated = JSON.parse(await readFile(path.join(tempHome, "settings.json.bak"), "utf8"));
      expect(rotated).not.toHaveProperty("currentAgent");
      expect(await readFile(path.join(otherHome, "settings.json.bak"), "utf8")).toBe(sentinel);
      expect(
        JSON.parse(await readFile(path.join(tempHome, "settings.json"), "utf8")),
      ).toMatchObject({ outputMode: "compact" });
    } finally {
      await flushSettings();
      vi.doUnmock("fs/promises");
      await rm(otherHome, { recursive: true, force: true });
    }
  });

  describe("atomic writes and backup recovery", () => {
    const settingsPath = (): string => path.join(tempHome, "settings.json");
    const backupPath = (): string => path.join(tempHome, "settings.json.bak");
    const tempPath = (): string => path.join(tempHome, "settings.json.tmp");

    const exists = async (filePath: string): Promise<boolean> => {
      try {
        await access(filePath);
        return true;
      } catch {
        return false;
      }
    };

    const scheduledTask = (id: string): ScheduledTask => ({
      kind: "cron",
      id,
      projectId: "project-1",
      projectWorktree: "D:/work/project-1",
      agent: "build",
      model: { providerID: "anthropic", modelID: "claude-opus-5", variant: null },
      scheduleText: "every day at 9",
      scheduleSummary: "Every day at 09:00",
      timezone: "UTC",
      prompt: "Run the daily check",
      createdAt: "2026-01-01T00:00:00.000Z",
      nextRunAt: "2026-01-02T09:00:00.000Z",
      lastRunAt: null,
      runCount: 0,
      lastStatus: "idle",
      lastError: null,
      cron: "0 9 * * *",
    });

    it("leaves no backup and no temporary file after the first write", async () => {
      await loadSettings();
      await flushSettings();

      expect(await exists(settingsPath())).toBe(true);
      expect(await exists(backupPath())).toBe(false);
      expect(await exists(tempPath())).toBe(false);

      setOutputMode("compact");
      await flushSettings();

      expect(JSON.parse(await readFile(settingsPath(), "utf8"))).toMatchObject({
        outputMode: "compact",
      });
      expect(await exists(tempPath())).toBe(false);
    });

    it("keeps the previous version in settings.json.bak on the next write", async () => {
      await loadSettings();

      setOutputMode("compact");
      await flushSettings();
      setOutputMode("full");
      await flushSettings();

      const settings = JSON.parse(await readFile(settingsPath(), "utf-8"));
      const backup = JSON.parse(await readFile(backupPath(), "utf-8"));
      expect(settings.outputMode).toBe("full");
      expect(backup.outputMode).toBe("compact");
      expect(await exists(tempPath())).toBe(false);
    });

    it("recovers settings from the backup when settings.json is corrupted", async () => {
      await writeFile(settingsPath(), '{"compactOutputMode": tr');
      await writeFile(backupPath(), JSON.stringify({ compactOutputMode: true }));

      await loadSettings();

      expect(getOutputMode()).toBe("compact");
    });

    it("recovers settings from the backup when settings.json is missing", async () => {
      await writeFile(backupPath(), JSON.stringify({ showThinkingContent: false }));

      await loadSettings();

      expect(getShowThinkingContent()).toBe(false);
    });

    it("keeps the valid backup on the first write after a recovery", async () => {
      await writeFile(settingsPath(), '{"compactOutputMode": tr');
      await writeFile(backupPath(), JSON.stringify({ compactOutputMode: true }));

      await loadSettings();
      setShowThinkingContent(false);
      await flushSettings();

      const settings = JSON.parse(await readFile(settingsPath(), "utf-8"));
      const backup = JSON.parse(await readFile(backupPath(), "utf-8"));
      expect(settings.compactOutputMode).toBe(true);
      expect(settings.showThinkingContent).toBe(false);
      expect(backup.compactOutputMode).toBe(true);
    });

    it("rotates the backup again on the write after a recovery", async () => {
      await writeFile(settingsPath(), '{"compactOutputMode": tr');
      await writeFile(backupPath(), JSON.stringify({ compactOutputMode: true }));

      await loadSettings();
      setShowThinkingContent(false);
      await flushSettings();
      setShowAssistantRunFooter(false);
      await flushSettings();

      const backup = JSON.parse(await readFile(backupPath(), "utf-8"));
      expect(backup.showThinkingContent).toBe(false);
      expect(backup.showAssistantRunFooter).toBeUndefined();
    });

    it("refuses to start when both settings.json and its backup are corrupted", async () => {
      const corruptedSettings = '{"compactOutputMode": tr';
      const corruptedBackup = '{"compactOutputMode":';
      await writeFile(settingsPath(), corruptedSettings);
      await writeFile(backupPath(), corruptedBackup);

      await expect(loadSettings()).rejects.toThrow(/settings\.json/);

      expect(await readFile(settingsPath(), "utf-8")).toBe(corruptedSettings);
      expect(await readFile(backupPath(), "utf-8")).toBe(corruptedBackup);
    });

    it("refuses to start when settings.json is missing and its backup is unreadable", async () => {
      const corruptedBackup = '{"compactOutputMode":';
      await writeFile(backupPath(), corruptedBackup);

      await expect(loadSettings()).rejects.toThrow(/settings\.json.*\.bak/s);

      expect(await exists(settingsPath())).toBe(false);
      expect(await readFile(backupPath(), "utf-8")).toBe(corruptedBackup);
    });

    it("starts with empty settings when neither file exists", async () => {
      await expect(loadSettings()).resolves.toBeUndefined();

      expect(getOutputMode()).toBe("full");
    });

    it("ignores a corrupted backup when settings.json is readable", async () => {
      await writeFile(settingsPath(), JSON.stringify({ compactOutputMode: true }));
      await writeFile(backupPath(), '{"compactOutputMode": tr');

      await loadSettings();

      expect(getOutputMode()).toBe("compact");
    });

    it("keeps scheduled tasks when settings.json is corrupted after a write", async () => {
      await loadSettings();
      await setScheduledTasks([scheduledTask("task-1")]);
      await setScheduledTasks([scheduledTask("task-1"), scheduledTask("task-2")]);

      await writeFile(settingsPath(), '{"scheduledTasks": [');
      __resetSettingsForTests();
      await loadSettings();

      expect(getScheduledTasks().map((task) => task.id)).toEqual(["task-1"]);
    });
  });

  it("persists response streaming mode to settings.json", async () => {
    await loadSettings();

    setResponseStreamingMode("off");

    expect(getResponseStreamingMode()).toBe("off");
    await vi.waitFor(async () => {
      const settings = JSON.parse(await readFile(path.join(tempHome, "settings.json"), "utf-8"));
      expect(settings.responseStreamingMode).toBe("off");
    });
  });
});
