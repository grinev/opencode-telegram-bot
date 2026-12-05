import type { Event } from "@opencode-ai/sdk/v2";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BackgroundSessionTracker } from "../../../src/app/managers/background-session-manager.js";

const mocked = vi.hoisted(() => ({
  isScheduledTaskSessionIgnoredMock: vi.fn((_sessionId: string) => false),
}));

vi.mock("../../../src/app/services/scheduled-task-session-ignore-service.js", () => ({
  isScheduledTaskSessionIgnored: mocked.isScheduledTaskSessionIgnoredMock,
}));

function event(value: unknown): Event {
  return value as Event;
}

async function flushNotifications(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
  await Promise.resolve();
}

describe("BackgroundSessionTracker", () => {
  beforeEach(() => {
    mocked.isScheduledTaskSessionIgnoredMock.mockReturnValue(false);
  });

  it("notifies once when a background session becomes idle after an assistant message completes", async () => {
    const tracker = new BackgroundSessionTracker();
    const onNotification = vi.fn();
    tracker.setOnNotification(onNotification);

    tracker.processEvent(
      event({
        type: "session.updated",
        properties: { info: { id: "session-2", title: "Background Task" } },
      }),
      "session-1",
    );
    tracker.processEvent(
      event({
        type: "message.updated",
        properties: {
          info: {
            id: "message-1",
            sessionID: "session-2",
            role: "assistant",
            time: { completed: 123 },
          },
        },
      }),
      "session-1",
    );

    await flushNotifications();

    expect(onNotification).not.toHaveBeenCalled();

    tracker.processEvent(
      event({
        type: "session.idle",
        properties: { sessionID: "session-2" },
      }),
      "session-1",
    );

    await flushNotifications();

    expect(onNotification.mock.calls[0]?.[0]).toEqual({
      kind: "assistant_response",
      sessionId: "session-2",
      sessionTitle: "Background Task",
      sessionDirectory: undefined,
      messageId: "message-1",
      completedAt: 123,
      wasForeground: false,
    });
  });

  it("carries the session's own directory into the notification", async () => {
    const tracker = new BackgroundSessionTracker();
    const onNotification = vi.fn();
    tracker.setOnNotification(onNotification);

    tracker.processEvent(
      event({
        type: "session.updated",
        properties: {
          info: { id: "session-2", title: "Background Task", directory: "D:/worktrees/feature-x" },
        },
      }),
      "session-1",
    );
    tracker.processEvent(
      event({
        type: "message.updated",
        properties: {
          info: { id: "message-1", sessionID: "session-2", role: "assistant", time: { completed: 1 } },
        },
      }),
      "session-1",
    );
    tracker.processEvent(
      event({ type: "session.idle", properties: { sessionID: "session-2" } }),
      "session-1",
      "D:/repo-a",
    );

    await flushNotifications();

    expect(onNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionDirectory: "D:/worktrees/feature-x",
        directoryHint: "D:/repo-a",
      }),
      expect.any(Function),
    );
  });

  it("keeps the completion's source hint when idle has no location", async () => {
    const tracker = new BackgroundSessionTracker();
    const onNotification = vi.fn();
    tracker.setOnNotification(onNotification);

    tracker.processEvent(
      event({
        type: "message.updated",
        properties: {
          info: { id: "message-1", sessionID: "session-2", role: "assistant", time: { completed: 1 } },
        },
      }),
      "session-1",
      "D:/repo-a",
    );
    tracker.processEvent(
      event({ type: "session.idle", properties: { sessionID: "session-2" } }),
      "session-1",
    );

    await flushNotifications();

    expect(onNotification).toHaveBeenCalledWith(
      expect.objectContaining({ sessionDirectory: undefined, directoryHint: "D:/repo-a" }),
      expect.any(Function),
    );
  });

  it("does not notify for the current session", async () => {
    const tracker = new BackgroundSessionTracker();
    const onNotification = vi.fn();
    tracker.setOnNotification(onNotification);

    tracker.processEvent(
      event({
        type: "message.updated",
        properties: {
          info: {
            id: "message-1",
            sessionID: "session-1",
            role: "assistant",
            time: { completed: 123 },
          },
        },
      }),
      "session-1",
    );
    tracker.processEvent(
      event({
        type: "session.idle",
        properties: { sessionID: "session-1" },
      }),
      "session-1",
    );

    await flushNotifications();

    expect(onNotification).not.toHaveBeenCalled();
  });

  it("coalesces multiple completed assistant messages into one idle notification", async () => {
    const tracker = new BackgroundSessionTracker();
    const onNotification = vi.fn();
    tracker.setOnNotification(onNotification);
    const firstCompletedEvent = event({
      type: "message.updated",
      properties: {
        info: {
          id: "message-1",
          sessionID: "session-2",
          role: "assistant",
          time: { completed: 123 },
        },
      },
    });
    const secondCompletedEvent = event({
      type: "message.updated",
      properties: {
        info: {
          id: "message-2",
          sessionID: "session-2",
          role: "assistant",
          time: { completed: 456 },
        },
      },
    });

    tracker.processEvent(firstCompletedEvent, "session-1");
    tracker.processEvent(firstCompletedEvent, "session-1");
    tracker.processEvent(secondCompletedEvent, "session-1");
    tracker.processEvent(
      event({
        type: "session.idle",
        properties: { sessionID: "session-2" },
      }),
      "session-1",
    );

    await flushNotifications();

    expect(onNotification).toHaveBeenCalledTimes(1);
    expect(onNotification).toHaveBeenCalledWith(
      expect.objectContaining({ messageId: "message-2" }),
      expect.any(Function),
    );
  });

  it("notifies about background questions and permissions", async () => {
    const tracker = new BackgroundSessionTracker();
    const onNotification = vi.fn();
    tracker.setOnNotification(onNotification);

    tracker.processEvent(
      event({
        type: "question.asked",
        properties: { id: "question-1", sessionID: "session-2", questions: [] },
      }),
      "session-1",
      "D:/repo-a",
    );
    tracker.processEvent(
      event({
        type: "permission.asked",
        properties: { id: "permission-1", sessionID: "session-2", permission: "bash" },
      }),
      "session-1",
      "D:/repo-b",
    );

    await flushNotifications();

    expect(onNotification.mock.calls[0]?.[0]).toEqual({
      kind: "question_asked",
      sessionId: "session-2",
      sessionTitle: undefined,
      sessionDirectory: undefined,
      directoryHint: "D:/repo-a",
      requestId: "question-1",
    });
    expect(onNotification.mock.calls[1]?.[0]).toEqual({
      kind: "permission_asked",
      sessionId: "session-2",
      sessionTitle: undefined,
      sessionDirectory: undefined,
      directoryHint: "D:/repo-b",
      requestId: "permission-1",
    });
  });

  it("deduplicates question and permission request ids", async () => {
    const tracker = new BackgroundSessionTracker();
    const onNotification = vi.fn();
    tracker.setOnNotification(onNotification);
    const questionEvent = event({
      type: "question.asked",
      properties: { id: "request-1", sessionID: "session-2", questions: [] },
    });
    const permissionEvent = event({
      type: "permission.asked",
      properties: { id: "request-1", sessionID: "session-2", permission: "bash" },
    });

    tracker.processEvent(questionEvent, "session-1");
    tracker.processEvent(questionEvent, "session-1");
    tracker.processEvent(permissionEvent, "session-1");
    tracker.processEvent(permissionEvent, "session-1");

    await flushNotifications();

    expect(onNotification).toHaveBeenCalledTimes(2);
  });

  it("expires seen request IDs without replacing a followed reply still waiting for idle", async () => {
    const time = vi.spyOn(performance, "now").mockReturnValue(0);
    const tracker = new BackgroundSessionTracker();
    const onNotification = vi.fn();
    tracker.setOnNotification(onNotification);
    const question = event({
      type: "question.asked",
      properties: { id: "question-1", sessionID: "session-2", questions: [] },
    });
    const beforeExpiry = 24 * 60 * 60 * 1000 - 1;
    const completion = (id: string, completed: number) => event({
      type: "message.updated",
      properties: { info: { id, sessionID: "session-3", role: "assistant", time: { completed } } },
    });
    tracker.processEvent(question, null);
    tracker.processEvent(completion("message-1", 1), "session-3");
    tracker.processEvent(completion("message-2", 2), "session-3");

    time.mockReturnValue(beforeExpiry);
    tracker.processEvent(question, null);
    time.mockReturnValue(beforeExpiry + 1);
    tracker.processEvent(question, null);
    tracker.processEvent(completion("message-2", 2), null);
    tracker.processEvent(completion("message-1", 1), null);
    tracker.processEvent(event({ type: "session.idle", properties: { sessionID: "session-3" } }), null);
    await flushNotifications();

    expect(onNotification.mock.calls.map(([notice]) => notice.kind)).toEqual([
      "question_asked",
      "question_asked",
      "assistant_response",
    ]);
    expect(onNotification).toHaveBeenLastCalledWith(
      expect.objectContaining({ messageId: "message-2", wasForeground: true }),
      expect.any(Function),
    );
  });

  it("evicts the oldest seen ID when the deduplication limit is exceeded", async () => {
    const tracker = new BackgroundSessionTracker();
    const onNotification = vi.fn();
    tracker.setOnNotification(onNotification);
    const question = event({
      type: "question.asked",
      properties: { id: "oldest-request", sessionID: "session-2", questions: [] },
    });
    tracker.processEvent(question, null);

    for (let index = 0; index < 10_000; index++) {
      tracker.processEvent(
        event({
          type: "message.updated",
          properties: {
            info: {
              id: `message-${index}`,
              sessionID: "session-3",
              role: "assistant",
              time: { completed: 1 },
            },
          },
        }),
        null,
      );
    }

    tracker.processEvent(question, null);
    tracker.processEvent(question, null);
    await flushNotifications();

    expect(onNotification).toHaveBeenCalledTimes(2);
  });

  it("does not replay a candidate after later session metadata arrives", async () => {
    const tracker = new BackgroundSessionTracker();
    const onNotification = vi.fn();
    const questionEvent = event({
      type: "question.asked",
      properties: { id: "question-1", sessionID: "session-2", questions: [] },
    });
    tracker.setOnNotification(onNotification);

    tracker.processEvent(questionEvent, "session-1");
    await flushNotifications();
    tracker.processEvent(
      event({
        type: "session.updated",
        properties: { info: { id: "session-2", title: "Now named", directory: "/repo" } },
      }),
      "session-1",
    );
    tracker.processEvent(questionEvent, "session-1");
    await flushNotifications();

    expect(onNotification).toHaveBeenCalledOnce();
  });

  it("ignores child sessions to avoid duplicate subagent notifications", async () => {
    const tracker = new BackgroundSessionTracker();
    const onNotification = vi.fn();
    tracker.setOnNotification(onNotification);

    tracker.processEvent(
      event({
        type: "session.created",
        properties: { info: { id: "child-1", parentID: "session-1", title: "Subagent" } },
      }),
      "session-1",
    );
    tracker.processEvent(
      event({
        type: "message.updated",
        properties: {
          info: {
            id: "message-1",
            sessionID: "child-1",
            role: "assistant",
            time: { completed: 123 },
          },
        },
      }),
      "session-1",
    );
    tracker.processEvent(
      event({
        type: "session.idle",
        properties: { sessionID: "child-1" },
      }),
      "session-1",
    );

    await flushNotifications();

    expect(onNotification).not.toHaveBeenCalled();
  });

  it("ignores scheduled task sessions", async () => {
    const tracker = new BackgroundSessionTracker();
    const onNotification = vi.fn();
    tracker.setOnNotification(onNotification);
    mocked.isScheduledTaskSessionIgnoredMock.mockImplementation(
      (sessionId: string) => sessionId === "scheduled-session",
    );

    tracker.processEvent(
      event({
        type: "message.updated",
        properties: {
          info: {
            id: "message-1",
            sessionID: "scheduled-session",
            role: "assistant",
            time: { completed: 123 },
          },
        },
      }),
      "session-1",
    );
    tracker.processEvent(
      event({
        type: "session.idle",
        properties: { sessionID: "scheduled-session" },
      }),
      "session-1",
    );
    for (const type of ["question.asked", "permission.asked"]) {
      tracker.processEvent(event({ type, properties: { id: type, sessionID: "scheduled-session" } }), null);
    }

    await flushNotifications();

    expect(onNotification).not.toHaveBeenCalled();
  });

  it("keeps the same pending reply and deduplication across selection changes", async () => {
    const tracker = new BackgroundSessionTracker();
    const onNotification = vi.fn();
    tracker.setOnNotification(onNotification);
    const completedEvent = event({
      type: "message.updated",
      properties: {
        info: {
          id: "message-1",
          sessionID: "session-2",
          role: "assistant",
          time: { completed: 123 },
        },
      },
    });

    const idle = event({ type: "session.idle", properties: { sessionID: "session-2" } });
    tracker.processEvent(completedEvent, "session-2", "D:/repo-a");
    tracker.processEvent(idle, "session-3");
    tracker.processEvent(completedEvent, null, "D:/repo-a");
    tracker.processEvent(idle, null);

    await flushNotifications();

    expect(onNotification).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        sessionId: "session-2", directoryHint: "D:/repo-a", completedAt: 123, wasForeground: true,
      }),
      expect.any(Function),
    );
  });

  it("consumes a pending reply when its source becomes followed before idle", async () => {
    const tracker = new BackgroundSessionTracker();
    const onNotification = vi.fn();
    tracker.setOnNotification(onNotification);
    tracker.processEvent(
      event({
        type: "message.updated",
        properties: {
          info: {
            id: "message-1",
            sessionID: "session-2",
            role: "assistant",
            time: { completed: 123 },
          },
        },
      }),
      "session-1",
    );
    const idle = event({ type: "session.idle", properties: { sessionID: "session-2" } });
    tracker.processEvent(idle, "session-2");
    tracker.processEvent(idle, null);

    await flushNotifications();

    expect(onNotification).not.toHaveBeenCalled();
  });

  it("drops queued notices from before a real tracker reset", async () => {
    const tracker = new BackgroundSessionTracker();
    const onNotification = vi.fn();
    tracker.setOnNotification(onNotification);
    tracker.processEvent(
      event({
        type: "question.asked",
        properties: { id: "question-1", sessionID: "session-2", questions: [] },
      }),
      "session-1",
    );
    tracker.clear();

    await flushNotifications();

    expect(onNotification).not.toHaveBeenCalled();
  });
});
