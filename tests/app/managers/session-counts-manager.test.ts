import { describe, expect, it } from "vitest";
import { SessionCountsManager } from "../../../src/app/managers/session-counts-manager.js";
import type { RecentSession } from "../../../src/app/services/recent-sessions-service.js";

function row(id: string, status: RecentSession["status"]): RecentSession {
  return {
    session: {
      id,
      directory: "/repo",
      title: id,
      time: { created: 1, updated: 1 },
    } as RecentSession["session"],
    status,
  };
}

describe("SessionCountsManager", () => {
  it("counts the snapshot loaded by the Recent menu", () => {
    const manager = new SessionCountsManager();
    expect(manager.recordRows([
      row("run", "running"),
      row("idle", "idle"),
      row("perm", "permission"),
      row("question", "question"),
      row("unread", "unread"),
    ])).toEqual({ running: 1, idle: 1, permission: 1, question: 1, unread: 1 });
    expect(manager.getCounts()).toEqual({
      running: 1,
      idle: 1,
      permission: 1,
      question: 1,
      unread: 1,
    });
  });

  it("updates known sessions from the event stream without polling", () => {
    const manager = new SessionCountsManager();
    manager.recordRows([row("a", "idle"), row("b", "idle")]);

    expect(manager.applyEvent({
      id: "1",
      type: "session.status",
      properties: { sessionID: "a", status: { type: "busy" } },
    } as never)).toBe(true);
    expect(manager.getCounts()).toEqual({ running: 1, idle: 1, permission: 0, question: 0, unread: 0 });

    expect(manager.applyEvent({
      id: "2",
      type: "permission.asked",
      properties: { id: "perm", sessionID: "b" },
    } as never)).toBe(true);
    expect(manager.getCounts()).toEqual({ running: 1, idle: 0, permission: 1, question: 0, unread: 0 });

    expect(manager.applyEvent({
      id: "3",
      type: "session.idle",
      properties: { sessionID: "a" },
    } as never)).toBe(true);
    expect(manager.getCounts()).toEqual({ running: 0, idle: 1, permission: 1, question: 0, unread: 0 });
  });

  it("preserves an unread reply when the session becomes idle", () => {
    const manager = new SessionCountsManager();
    manager.recordRows([row("a", "unread")]);

    expect(manager.applyEvent({
      id: "1",
      type: "session.idle",
      properties: { sessionID: "a" },
    } as never)).toBe(false);
    expect(manager.getCounts()).toEqual({ running: 0, idle: 0, permission: 0, question: 0, unread: 1 });
  });

  it("ignores events before a snapshot and events without a session", () => {
    const manager = new SessionCountsManager();
    expect(manager.applyEvent({
      id: "1",
      type: "session.idle",
      properties: { sessionID: "a" },
    } as never)).toBe(false);
    expect(manager.getCounts()).toBeNull();

    manager.recordRows([row("a", "idle")]);
    expect(manager.applyEvent({
      id: "2",
      type: "session.status",
      properties: { sessionID: "child", status: { type: "busy" } },
    } as never)).toBe(false);
    expect(manager.getCounts()).toEqual({ running: 0, idle: 1, permission: 0, question: 0, unread: 0 });

    expect(manager.applyEvent({
      id: "3",
      type: "server.heartbeat",
      properties: {},
    } as never)).toBe(false);
  });
});
