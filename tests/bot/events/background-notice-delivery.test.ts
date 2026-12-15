import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BackgroundSessionNotification } from "../../../src/app/managers/background-session-manager.js";
import { createBackgroundNoticeDelivery } from "../../../src/bot/events/background-notice-delivery.js";
import { config } from "../../../src/config.js";
import { t } from "../../../src/i18n/index.js";

const mocked = vi.hoisted(() => ({
  getShowBackgroundSessionNotifications: vi.fn(),
  getCurrentProject: vi.fn(),
  fetchSessionTitle: vi.fn(),
  loadRecentSessionDirectories: vi.fn(),
  getSession: vi.fn(),
}));

vi.mock("../../../src/opencode/client.js", () => ({
  opencodeClient: { session: { get: mocked.getSession } },
}));

vi.mock("../../../src/app/stores/settings-store.js", () => ({
  getShowBackgroundSessionNotifications: mocked.getShowBackgroundSessionNotifications,
  getCurrentProject: mocked.getCurrentProject,
}));

vi.mock("../../../src/app/services/session-service.js", () => ({
  fetchSessionTitle: mocked.fetchSessionTitle,
}));

vi.mock("../../../src/app/services/recent-sessions-service.js", () => ({
  loadRecentSessionDirectories: mocked.loadRecentSessionDirectories,
}));

const destination = { api: {}, chatId: 42 };
const kinds = ["assistant_response", "question_asked", "permission_asked"] as const;

function notice(kind: BackgroundSessionNotification["kind"]): BackgroundSessionNotification {
  return {
    kind,
    sessionId: "session-1",
    sessionTitle: "Other",
    sessionDirectory: "/alpha/other",
  };
}

describe("bot/events/background-notice-delivery", () => {
  const sendText = vi.fn();
  const editText = vi.fn();

  beforeEach(() => {
    config.bot.excludedProjectPaths = [];
    config.projectFolders.include = [];
    config.projectFolders.exclude = [];
    sendText.mockReset();
    editText.mockReset();
    sendText.mockResolvedValue(1);
    mocked.getShowBackgroundSessionNotifications.mockReset();
    mocked.getShowBackgroundSessionNotifications.mockReturnValue(true);
    mocked.getCurrentProject.mockReset();
    mocked.getCurrentProject.mockReturnValue(undefined);
    mocked.fetchSessionTitle.mockReset();
    mocked.fetchSessionTitle.mockImplementation(async (session: { title: string }) => session.title);
    mocked.loadRecentSessionDirectories.mockReset();
    mocked.loadRecentSessionDirectories.mockResolvedValue(["/alpha/other"]);
    mocked.getSession.mockReset();
    mocked.getSession.mockResolvedValue({
      data: { id: "session-1", directory: "/alpha/other", title: "Other" },
    });
  });

  function deliver(isForegroundSession = () => false) {
    return createBackgroundNoticeDelivery(
      { getDestination: () => destination as never, isForegroundSession },
      { sendText, editText } as never,
    );
  }

  function sentText(index = 0): string {
    return sendText.mock.calls[index]?.[1] as string;
  }

  it.each([
    ["assistant_response", "a"],
    ["question_asked", "q"],
    ["permission_asked", "p"],
  ] as const)(
    "sends %s with the project and title on a second line and its existing open button",
    async (kind, callbackKind) => {
      await deliver()(notice(kind));

      expect(editText).not.toHaveBeenCalled();
      expect(sentText().split("\n").slice(1)).toEqual(["[other] Other"]);
      expect(sendText).toHaveBeenCalledExactlyOnceWith(
        destination,
        t(`background.${kind}`, { project: "other", session: "Other" }),
        expect.objectContaining({
          reply_markup: expect.objectContaining({
            inline_keyboard: [
              [
                {
                  text: t("background.open_session_button"),
                  callback_data: `background-session:${callbackKind}:session-1`,
                },
              ],
            ],
          }),
        }),
      );
    },
  );

  it.each(kinds)("suppresses %s for a child not identified by its events", async (kind) => {
    mocked.getSession.mockResolvedValue({
      data: { id: "session-1", parentID: "another-child", directory: "/alpha/other", title: "Child" },
    });

    await deliver()(notice(kind));

    expect(mocked.getSession).toHaveBeenCalledOnce();
    expect(sendText).not.toHaveBeenCalled();
    expect(mocked.loadRecentSessionDirectories).not.toHaveBeenCalled();
  });

  it.each([...kinds, "context_compacted"] as const)(
    "filters %s by the confirmed working folder, not event metadata or its lookup hint",
    async (kind) => {
      config.projectFolders.include = ["/alpha"];
      config.projectFolders.exclude = ["/alpha/private"];
      mocked.getSession
        .mockResolvedValueOnce({ data: { id: "session-1", directory: "/alpha/private/child" } })
        .mockResolvedValueOnce({ data: { id: "session-1", directory: "/alpha/private-neighbour", title: "Other" } });
      const send = deliver();
      await send({ ...notice(kind), sessionDirectory: "/alpha/other", directoryHint: "/alpha/other" });
      expect(sendText).not.toHaveBeenCalled();
      await send({ ...notice(kind), sessionDirectory: "/alpha/private/child", directoryHint: "/alpha/private/child" });
      expect(sendText).toHaveBeenCalledOnce();
    },
  );

  it("does not use a routing hint or unconfirmed directory for compaction when the new filter is active", async () => {
    config.projectFolders.exclude = ["/blocked"];
    mocked.getSession.mockResolvedValue({ data: { id: "session-1", directory: "" } });
    await deliver()({ ...notice("context_compacted"), directoryHint: "/alpha/other" });
    expect(sendText).not.toHaveBeenCalled();
  });

  it.each(kinds)("suppresses %s when the session lookup returns no record", async (kind) => {
    mocked.getSession.mockResolvedValue({ data: undefined });

    await deliver()(notice(kind));

    expect(mocked.getSession).toHaveBeenCalledOnce();
    expect(sendText).not.toHaveBeenCalled();
  });

  it("suppresses a spontaneous notice on a lookup error, rejection or mismatched record", async () => {
    mocked.getSession
      .mockResolvedValueOnce({ error: new Error("offline") })
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({ data: { id: "another-session", directory: "/alpha/other" } });
    const send = deliver();
    const notification = notice("assistant_response");

    await send(notification);
    await send(notification);
    await send(notification);

    expect(mocked.getSession).toHaveBeenCalledTimes(3);
    expect(sendText).not.toHaveBeenCalled();
  });

  it.each(["project switch", "attachment", "opt-out"] as const)(
    "rechecks an in-flight spontaneous notice after %s",
    async (change) => {
      const directoryHint = "/alpha/other";
      const isForeground = vi.fn().mockReturnValue(false);
      mocked.getCurrentProject.mockReturnValue({ worktree: directoryHint });
      let finishLookup!: (value: unknown) => void;
      mocked.getSession.mockReturnValue(new Promise((resolve) => (finishLookup = resolve)));
      const sending = deliver(isForeground)({ ...notice("question_asked"), directoryHint });

      if (change === "project switch") {
        mocked.getCurrentProject.mockReturnValue({ worktree: "/different" });
      } else if (change === "attachment") {
        isForeground.mockReturnValue(true);
      } else {
        mocked.getShowBackgroundSessionNotifications.mockReturnValue(false);
      }
      finishLookup({ data: { id: "session-1", directory: directoryHint } });
      await sending;

      expect(sendText).toHaveBeenCalledTimes(change === "project switch" ? 1 : 0);
    },
  );

  it("looks up a spontaneous notice in its source, even when a different project is selected", async () => {
    mocked.getCurrentProject.mockReturnValue({ worktree: "/different" });

    await deliver()({ ...notice("question_asked"), directoryHint: "/alpha/other" });

    expect(mocked.getSession).toHaveBeenCalledExactlyOnceWith({
      sessionID: "session-1", directory: "/alpha/other",
    });
    expect(sendText).toHaveBeenCalledOnce();
  });

  it("names a detached compaction and offers its session without an ordinary reply notice", async () => {
    mocked.getCurrentProject.mockReturnValue({ worktree: "/alpha/other" });
    await deliver()({
      ...notice("context_compacted"),
      sessionDirectory: undefined,
      directoryHint: "/alpha/other",
    });
    expect(mocked.getSession).not.toHaveBeenCalled();
    expect(sendText).toHaveBeenCalledWith(
      destination,
      t("context.background_success", { project: "other", session: "Other" }),
      expect.objectContaining({
        reply_markup: expect.objectContaining({
          inline_keyboard: [[{
            text: t("background.open_session_button"), callback_data: "background-session:c:session-1",
          }]],
        }),
      }),
    );
  });

  it("sends compaction across projects but suppresses the notice on reattachment or opt-out", async () => {
    mocked.getCurrentProject.mockReturnValue({ worktree: "/different" });
    await deliver()(notice("context_compacted"));
    mocked.getCurrentProject.mockReturnValue({ worktree: "/alpha/other" });
    const isForeground = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
    await deliver(isForeground)(notice("context_compacted"));
    mocked.getShowBackgroundSessionNotifications.mockReturnValue(false);
    await deliver()(notice("context_compacted"));
    expect(sendText).toHaveBeenCalledOnce();
  });

  it("hands a compaction result to the selected flow when its source opens during preparation", async () => {
    const isForeground = vi.fn().mockReturnValue(false);
    const onSelected = vi.fn();
    let finishLabel!: (value: string[]) => void;
    mocked.loadRecentSessionDirectories.mockReturnValue(new Promise((resolve) => (finishLabel = resolve)));
    const sending = deliver(isForeground)(notice("context_compacted"), () => true, onSelected);

    isForeground.mockReturnValue(true);
    finishLabel(["/alpha/other"]);
    await sending;

    expect(onSelected).toHaveBeenCalledOnce();
    expect(sendText).not.toHaveBeenCalled();
  });

  it("still sends detached child compaction, unless its directory is excluded", async () => {
    mocked.getCurrentProject.mockReturnValue({ worktree: "/alpha/other" });
    mocked.getSession.mockResolvedValue({
      data: { id: "session-1", parentID: "root", directory: "/alpha/other", title: "Child" },
    });
    const send = deliver();
    const notification = {
      ...notice("context_compacted"),
      sessionDirectory: undefined,
      directoryHint: "/alpha/other",
    };

    config.bot.excludedProjectPaths = ["/somewhere-else"];
    await send(notification);
    config.bot.excludedProjectPaths = ["/alpha/other"];
    await send(notification);

    expect(sendText).toHaveBeenCalledOnce();
    expect(sentText()).toBe(t("context.background_success", { project: "other", session: "Child" }));
  });

  it.each([...kinds, "context_compacted"] as const)(
    "suppresses %s for an excluded session even in the selected project",
    async (kind) => {
      config.bot.excludedProjectPaths = ["/alpha/other/"];
      mocked.getCurrentProject.mockReturnValue({ worktree: "/alpha/other" });
      const notification = notice(kind);
      if (kind === "context_compacted") {
        notification.sessionDirectory = undefined;
        notification.directoryHint = "/alpha/other";
      }

      await deliver()(notification);

      expect(sendText).not.toHaveBeenCalled();
      expect(mocked.fetchSessionTitle).not.toHaveBeenCalled();
      expect(mocked.loadRecentSessionDirectories).not.toHaveBeenCalled();
      expect(mocked.getSession).toHaveBeenCalledTimes(kind === "context_compacted" ? 1 : 0);
    },
  );

  it("uses the session lookup, not an excluded selected project, to decide an absent directory", async () => {
    config.bot.excludedProjectPaths = ["/excluded"];
    mocked.getCurrentProject.mockReturnValue({ worktree: "/excluded" });
    mocked.getSession.mockResolvedValue({
      data: { id: "session-1", directory: "/alpha/other", title: "Confirmed" },
    });

    await deliver()({
      ...notice("assistant_response"),
      sessionDirectory: undefined,
      directoryHint: "/excluded",
    });

    expect(mocked.getSession).toHaveBeenCalledExactlyOnceWith({
      sessionID: "session-1", directory: "/excluded",
    });
    expect(mocked.fetchSessionTitle).not.toHaveBeenCalled();
    expect(sentText()).toBe(
      t("background.assistant_response", { project: "other", session: "Confirmed" }),
    );
  });

  it("suppresses a request whose confirmed directory is excluded despite a visible route", async () => {
    config.bot.excludedProjectPaths = ["/excluded"];
    mocked.getCurrentProject.mockReturnValue({ worktree: "/alpha/other" });
    mocked.getSession.mockResolvedValue({
      data: { id: "session-1", directory: "/excluded", title: "Confirmed" },
    });

    await deliver()({
      ...notice("permission_asked"),
      sessionDirectory: undefined,
      directoryHint: "/alpha/other",
    });

    expect(mocked.getSession).toHaveBeenCalledExactlyOnceWith({
      sessionID: "session-1", directory: "/alpha/other",
    });
    expect(sendText).not.toHaveBeenCalled();
  });

  it("suppresses a confirmed root without an own directory when exclusions are configured", async () => {
    config.bot.excludedProjectPaths = ["/excluded"];
    mocked.getCurrentProject.mockReturnValue({ worktree: "/alpha/other" });
    mocked.getSession.mockResolvedValue({ data: { id: "session-1", directory: " " } });

    await deliver()({ ...notice("question_asked"), sessionDirectory: undefined });

    expect(mocked.getSession).toHaveBeenCalledOnce();
    expect(sendText).not.toHaveBeenCalled();
  });

  it("labels a compaction with its confirmed worktree rather than the captured hint", async () => {
    config.bot.excludedProjectPaths = ["/excluded"];
    mocked.getCurrentProject.mockReturnValue({ worktree: "/alpha/other" });
    mocked.getSession.mockResolvedValue({
      data: { id: "session-1", directory: "/alpha/other", title: "Other" },
    });
    const notification = { ...notice("context_compacted"), sessionDirectory: undefined };
    const send = deliver();

    await send({ ...notification, directoryHint: "/old" });
    mocked.getSession.mockResolvedValue({
      data: { id: "session-1", directory: "/different", title: "Other" },
    });
    await send({ ...notification, directoryHint: "/alpha/other" });

    expect(sendText).toHaveBeenCalledTimes(2);
    expect(sentText()).toBe(t("context.background_success", { project: "other", session: "Other" }));
    expect(sentText(1)).toBe(t("context.background_success", { project: "different", session: "Other" }));
  });

  it("drops every kind when the setting is off and does not edit a previous message", async () => {
    const send = deliver();
    await send(notice("assistant_response"));
    mocked.getShowBackgroundSessionNotifications.mockReturnValue(false);

    for (const kind of [...kinds, "context_compacted"] as const) {
      await send(notice(kind));
    }

    expect(sendText).toHaveBeenCalledOnce();
    expect(editText).not.toHaveBeenCalled();
  });

  it.each(kinds)(
    "names the live title and actual worktree for %s rather than the selected project",
    async (kind) => {
      mocked.getCurrentProject.mockReturnValue({ worktree: "/alpha/selected" });
      mocked.getSession.mockResolvedValue({
        data: { id: "session-1", directory: "/worktrees/linked", title: "Renamed session" },
      });

      await deliver()({
        ...notice(kind),
        sessionDirectory: "/alpha/old",
        directoryHint: "/alpha/selected",
      });

      expect(mocked.getSession).toHaveBeenCalledExactlyOnceWith({
        sessionID: "session-1",
        directory: "/alpha/selected",
      });
      expect(mocked.fetchSessionTitle).not.toHaveBeenCalled();
      expect(sentText()).toBe(
        t(`background.${kind}`, { project: "linked", session: "Renamed session" }),
      );
    },
  );

  it("lengthens the project name when another recent folder shares its folder name", async () => {
    mocked.loadRecentSessionDirectories.mockResolvedValue(["/alpha/other", "/beta/other"]);

    await deliver()(notice("assistant_response"));

    expect(sentText()).toBe(
      t("background.assistant_response", { project: "alpha/other", session: "Other" }),
    );
  });

  it.each(kinds)(
    "disambiguates the project for %s even when its folder is outside the recent list",
    async (kind) => {
      mocked.loadRecentSessionDirectories.mockResolvedValue(["/beta/other", "/gamma/unrelated"]);

      await deliver()(notice(kind));

      expect(sentText()).toBe(
        t(`background.${kind}`, { project: "alpha/other", session: "Other" }),
      );
    },
  );

  it.each([...kinds, "context_compacted"] as const)(
    "uses the folder name for %s when the recent list cannot be read",
    async (kind) => {
      config.bot.excludedProjectPaths = ["/excluded"];
      mocked.getCurrentProject.mockReturnValue({ worktree: "/alpha/other" });
      mocked.loadRecentSessionDirectories.mockRejectedValue(new Error("offline"));

      await deliver()(notice(kind));

      expect(sentText()).toBe(t(
        kind === "context_compacted" ? "context.background_success" : `background.${kind}`,
        { project: "other", session: "Other" },
      ));
    },
  );

  it.each(kinds)(
    "uses the localized unnamed label for %s when the live title is blank or no title is known",
    async (kind) => {
      mocked.getSession
        .mockResolvedValueOnce({ data: { id: "session-1", directory: "/alpha/other", title: " " } })
        .mockResolvedValueOnce({ data: { id: "session-1", directory: "/alpha/other" } });
      const send = deliver();

      await send(notice(kind));
      await send({ ...notice(kind), sessionTitle: undefined });

      const expected = t(`background.${kind}`, {
        project: "other",
        session: t("pinned.default_session_title"),
      });
      expect(sentText(0)).toBe(expected);
      expect(sentText(1)).toBe(expected);
    },
  );

  it.each(kinds)(
    "uses remembered actual directory and title for %s if the lookup only confirms root status",
    async (kind) => {
      mocked.getCurrentProject.mockReturnValue({ worktree: "/alpha/selected" });
      mocked.getSession.mockResolvedValue({ data: { id: "session-1" } });

      await deliver()({ ...notice(kind), directoryHint: "/alpha/selected" });

      expect(sentText()).toBe(t(`background.${kind}`, { project: "other", session: "Other" }));
    },
  );

  it.each(kinds)(
    "skips %s without a source directory even when a subscription hint is available",
    async (kind) => {
      mocked.getCurrentProject.mockReturnValue({ worktree: "/work/project-b" });
      mocked.getSession.mockResolvedValue({ data: { id: "session-1" } });
      const send = deliver();

      for (const directoryHint of [undefined, "/work/project-b"]) {
        await send({ ...notice(kind), sessionDirectory: undefined, directoryHint });
      }

      expect(sendText).not.toHaveBeenCalled();
      expect(mocked.getSession).toHaveBeenCalledTimes(2);
      expect(mocked.fetchSessionTitle).not.toHaveBeenCalled();
      expect(mocked.loadRecentSessionDirectories).not.toHaveBeenCalled();
    },
  );
});
