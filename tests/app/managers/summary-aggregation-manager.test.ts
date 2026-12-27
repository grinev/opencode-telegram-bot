import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Event } from "@opencode-ai/sdk/v2";
import { SummaryAggregator } from "../../../src/app/managers/summary-aggregation-manager.js";
import { logger } from "../../../src/utils/logger.js";
import { defined } from "../../helpers/defined.js";

const mocked = vi.hoisted(() => ({
  getCurrentProjectMock: vi.fn(),
}));

vi.mock("../../../src/app/stores/settings-store.js", async () => {
  const actual = await vi.importActual<typeof import("../../../src/app/stores/settings-store.js")>(
    "../../../src/app/stores/settings-store.js",
  );

  return {
    ...actual,
    getCurrentProject: mocked.getCurrentProjectMock,
  };
});

let summaryAggregator: SummaryAggregator;

beforeEach(() => {
  summaryAggregator = new SummaryAggregator();
});

describe("summary/aggregator", () => {
  beforeEach(() => {
    mocked.getCurrentProjectMock.mockReset();
    mocked.getCurrentProjectMock.mockReturnValue({ id: "p1", worktree: "D:/repo", name: "repo" });
    summaryAggregator.clear();
    summaryAggregator.setOnCleared(() => {});
    summaryAggregator.setOnTool(() => {});
    summaryAggregator.setOnRootToolUpdate(() => {});
    summaryAggregator.setOnToolFile(() => {});
    summaryAggregator.setOnPartial(() => {});
    summaryAggregator.setOnExternalUserInput(() => {});
    summaryAggregator.setOnThinking(() => {});
    summaryAggregator.setOnThinkingFinished(() => {});
    summaryAggregator.setOnSubagent(() => {});
    summaryAggregator.setOnSessionIdle(() => {});
    summaryAggregator.setOnSessionError(() => {});
    summaryAggregator.setOnSessionRetry(() => {});
  });

  it("invokes onCleared callback when aggregator is cleared", () => {
    const onCleared = vi.fn();
    summaryAggregator.setOnCleared(onCleared);

    summaryAggregator.clear();

    expect(onCleared).toHaveBeenCalledTimes(1);
  });

  it("logs detailed question and session events only for the followed tree", () => {
    const info = vi.spyOn(logger, "info").mockImplementation(() => {});
    const debug = vi.spyOn(logger, "debug").mockImplementation(() => {});
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    summaryAggregator.setSession("followed");
    const child = { id: "child", parentID: "followed", title: "Tracked task" };
    const unrelated = { id: "unrelated", title: "Unrelated task" };
    const followedQuestion = {
      sessionID: "child",
      id: "q-child",
      questions: [{ question: "Tracked question" }],
    };
    const unrelatedQuestion = {
      sessionID: "unrelated",
      id: "q-other",
      questions: [{ question: "Unrelated question" }],
    };

    for (const session of [child, unrelated]) {
      summaryAggregator.processEvent({
        type: "session.created",
        properties: { info: session },
      } as Event);
    }
    for (const question of [followedQuestion, unrelatedQuestion]) {
      summaryAggregator.processEvent({ type: "question.asked", properties: question } as Event);
    }
    summaryAggregator.processEvent({
      type: "session.error",
      properties: { sessionID: "unrelated", error: "Unrelated diagnostics" },
    } as unknown as Event);

    expect(
      debug.mock.calls.filter(([text]) => text === "[Aggregator] Session event: session.created"),
    ).toEqual([["[Aggregator] Session event: session.created", { info: child }]]);
    expect(
      info.mock.calls.filter(([text]) => text === "[Aggregator] Question event: question.asked"),
    ).toEqual([["[Aggregator] Question event: question.asked", followedQuestion]]);
    expect(warn).not.toHaveBeenCalled();
  });

  it("includes sessionId in tool callback payload", () => {
    const onTool = vi.fn();
    summaryAggregator.setOnTool(onTool);
    summaryAggregator.setSession("session-1");

    summaryAggregator.processEvent({
      type: "message.updated",
      properties: {
        info: {
          id: "message-1",
          sessionID: "session-1",
          role: "assistant",
          time: { created: Date.now() },
        },
      },
    } as unknown as Event);

    summaryAggregator.processEvent({
      type: "message.part.updated",
      properties: {
        part: {
          id: "part-1",
          sessionID: "session-1",
          messageID: "message-1",
          type: "tool",
          callID: "call-1",
          tool: "bash",
          state: {
            status: "completed",
            input: {
              command: "npm test",
            },
            metadata: {},
          },
        },
      },
    } as unknown as Event);

    expect(onTool).toHaveBeenCalledTimes(1);
    expect(defined(onTool.mock.calls[0]?.[0])).toEqual(
      expect.objectContaining({
        sessionId: "session-1",
        callId: "call-1",
        tool: "bash",
        hasFileAttachment: false,
      }),
    );
  });

  it("emits root tool updates before completion filtering", () => {
    const onRootToolUpdate = vi.fn();
    summaryAggregator.setOnRootToolUpdate(onRootToolUpdate);
    summaryAggregator.setSession("session-1");

    summaryAggregator.processEvent({
      type: "message.updated",
      properties: {
        info: {
          id: "message-1",
          sessionID: "session-1",
          role: "assistant",
          time: { created: Date.now() },
        },
      },
    } as unknown as Event);

    summaryAggregator.processEvent({
      type: "message.part.updated",
      properties: {
        part: {
          id: "part-1",
          sessionID: "session-1",
          messageID: "message-1",
          type: "tool",
          callID: "call-task",
          tool: "task",
          state: {
            status: "running",
            input: {
              description: "Explore repo",
            },
            metadata: {},
          },
        },
      },
    } as unknown as Event);

    expect(onRootToolUpdate).toHaveBeenCalledTimes(1);
    expect(defined(onRootToolUpdate.mock.calls[0]?.[0])).toEqual(
      expect.objectContaining({
        sessionId: "session-1",
        callId: "call-task",
        tool: "task",
        hasFileAttachment: false,
      }),
    );
  });

  it("does not emit root tool updates for unrelated child sessions", () => {
    const onRootToolUpdate = vi.fn();
    summaryAggregator.setOnRootToolUpdate(onRootToolUpdate);
    summaryAggregator.setSession("session-1");

    summaryAggregator.processEvent({
      type: "message.part.updated",
      properties: {
        part: {
          id: "part-1",
          sessionID: "child-session",
          messageID: "message-1",
          type: "tool",
          callID: "child-call",
          tool: "bash",
          state: {
            status: "running",
            input: {
              command: "npm test",
            },
            metadata: {},
          },
        },
      },
    } as unknown as Event);

    expect(onRootToolUpdate).not.toHaveBeenCalled();
  });

  it("emits live subagent updates with per-session model, context, cost, and current tool", () => {
    const onSubagent = vi.fn();
    summaryAggregator.setOnSubagent(onSubagent);
    summaryAggregator.setSession("root-session");

    summaryAggregator.processEvent({
      type: "message.part.updated",
      properties: {
        part: {
          id: "subtask-1",
          sessionID: "root-session",
          messageID: "root-message",
          type: "subtask",
          prompt: "Inspect pinned manager",
          description: "task description",
          agent: "explore",
          command: "inspect",
        },
      },
    } as unknown as Event);

    summaryAggregator.processEvent({
      type: "message.part.updated",
      properties: {
        part: {
          id: "task-tool-1",
          sessionID: "root-session",
          messageID: "root-message",
          type: "tool",
          callID: "task-call-1",
          tool: "task",
          state: {
            status: "running",
            input: {
              description: "Explore project architecture",
              subagent_type: "explore",
              prompt: "Inspect architecture",
            },
            title: "Launching subagent",
            metadata: {},
            time: { start: Date.now() },
          },
        },
      },
    } as unknown as Event);

    summaryAggregator.processEvent({
      type: "session.created",
      properties: {
        info: {
          id: "child-session-1",
          parentID: "root-session",
          title: "Explore project architecture (@explore subagent)",
          slug: "child",
          directory: "D:/repo",
          projectID: "p1",
          version: "1",
          time: { created: Date.now(), updated: Date.now() },
        },
      },
    } as unknown as Event);

    summaryAggregator.processEvent({
      type: "message.updated",
      properties: {
        info: {
          id: "child-message-1",
          sessionID: "child-session-1",
          role: "assistant",
          parentID: "root-message",
          providerID: "openai",
          modelID: "gpt-5.4",
          agent: "explore",
          path: { cwd: "D:/repo", root: "D:/repo" },
          mode: "all",
          cost: 0.18,
          tokens: {
            input: 54000,
            output: 1200,
            reasoning: 0,
            cache: { read: 1000, write: 0 },
          },
          time: { created: Date.now() },
        },
      },
    } as unknown as Event);

    summaryAggregator.processEvent({
      type: "message.part.updated",
      properties: {
        part: {
          id: "child-tool-1",
          sessionID: "child-session-1",
          messageID: "child-message-1",
          type: "tool",
          callID: "call-child-1",
          tool: "read",
          state: {
            status: "running",
            input: {
              filePath: "src/bot/pinned/pinned-message-manager.ts",
              offset: 1,
              limit: 280,
            },
            title: "Reading pinned manager",
            metadata: {},
            time: { start: Date.now() },
          },
        },
      },
    } as unknown as Event);

    expect(onSubagent).toHaveBeenCalled();
    expect(onSubagent.mock.lastCall?.[0]).toBe("root-session");
    expect(onSubagent.mock.lastCall?.[1]).toEqual([
      expect.objectContaining({
        sessionId: "child-session-1",
        parentSessionId: "root-session",
        agent: "explore",
        description: "Explore project architecture",
        status: "running",
        providerID: "openai",
        modelID: "gpt-5.4",
        cost: 0.18,
        currentTool: "read",
        currentToolTitle: "Reading pinned manager",
        currentToolInput: expect.objectContaining({
          filePath: "src/bot/pinned/pinned-message-manager.ts",
          offset: 1,
          limit: 280,
        }),
        tokens: expect.objectContaining({
          input: 54000,
          cacheRead: 1000,
        }),
      }),
    ]);
  });

  describe("subagent variant from assistant message", () => {
    function createChildSession(): void {
      summaryAggregator.processEvent({
        type: "session.created",
        properties: {
          info: {
            id: "child-session-1",
            parentID: "root-session",
            title: "Explore architecture (@explore subagent)",
            slug: "child",
            directory: "D:/repo",
            projectID: "p1",
            version: "1",
            time: { created: Date.now(), updated: Date.now() },
          },
        },
      } as unknown as Event);
    }

    function sendAssistantMessage(fields: { variant?: string }): void {
      summaryAggregator.processEvent({
        type: "message.updated",
        properties: {
          info: {
            id: "child-message-1",
            sessionID: "child-session-1",
            role: "assistant",
            parentID: "root-message",
            providerID: "openai",
            modelID: "gpt-5.4",
            agent: "explore",
            ...fields,
            path: { cwd: "D:/repo", root: "D:/repo" },
            mode: "all",
            cost: 0,
            tokens: {
              input: 1,
              output: 1,
              reasoning: 0,
              cache: { read: 0, write: 0 },
            },
            time: { created: Date.now() },
          },
        },
      } as unknown as Event);
    }

    it("emits a variant from the child assistant message", () => {
      const onSubagent = vi.fn();
      summaryAggregator.setOnSubagent(onSubagent);
      summaryAggregator.setSession("root-session");
      createChildSession();
      sendAssistantMessage({ variant: "high" });

      expect(onSubagent.mock.lastCall?.[1]).toEqual([
        expect.objectContaining({
          sessionId: "child-session-1",
          providerID: "openai",
          modelID: "gpt-5.4",
          variant: "high",
        }),
      ]);
    });

    it("emits again when a later message adds only a variant", () => {
      const onSubagent = vi.fn();
      summaryAggregator.setOnSubagent(onSubagent);
      summaryAggregator.setSession("root-session");
      createChildSession();
      sendAssistantMessage({});
      const callsAfterModel = onSubagent.mock.calls.length;

      sendAssistantMessage({ variant: "high" });

      expect(onSubagent.mock.calls.length).toBeGreaterThan(callsAfterModel);
      expect(onSubagent.mock.lastCall?.[1]).toEqual([
        expect.objectContaining({
          providerID: "openai",
          modelID: "gpt-5.4",
          variant: "high",
        }),
      ]);
    });

    it("keeps the last variant when a later message omits it", () => {
      const onSubagent = vi.fn();
      summaryAggregator.setOnSubagent(onSubagent);
      summaryAggregator.setSession("root-session");
      createChildSession();
      sendAssistantMessage({ variant: "high" });
      sendAssistantMessage({});

      expect(onSubagent.mock.lastCall?.[1]).toEqual([
        expect.objectContaining({ variant: "high" }),
      ]);
    });

    it("does not store an empty variant", () => {
      const onSubagent = vi.fn();
      summaryAggregator.setOnSubagent(onSubagent);
      summaryAggregator.setSession("root-session");
      createChildSession();
      sendAssistantMessage({ variant: "" });

      expect(onSubagent.mock.lastCall?.[1]).toEqual([
        expect.objectContaining({
          sessionId: "child-session-1",
        }),
      ]);
      expect(onSubagent.mock.lastCall?.[1][0].variant).toBeUndefined();
    });
  });

  describe("task call input reaches its own card", () => {
    function createChild(id: string): void {
      summaryAggregator.processEvent({
        type: "session.created",
        properties: {
          info: {
            id,
            parentID: "root-session",
            title: "",
            slug: id,
            directory: "D:/repo",
            projectID: "p1",
            version: "1",
            time: { created: Date.now(), updated: Date.now() },
          },
        },
      } as unknown as Event);
    }

    function emitTaskCall(
      callID: string,
      description: string,
      fields: { status?: string; sessionId?: string } = {},
    ): void {
      summaryAggregator.processEvent({
        type: "message.part.updated",
        properties: {
          part: {
            id: `part-${callID}`,
            sessionID: "root-session",
            messageID: "root-message",
            type: "tool",
            callID,
            tool: "task",
            state: {
              status: fields.status ?? "running",
              input: { description, subagent_type: "explore", prompt: description },
              metadata: fields.sessionId ? { sessionId: fields.sessionId } : {},
              time: { start: Date.now() },
            },
          },
        },
      } as unknown as Event);
    }

    function endChild(id: string): void {
      summaryAggregator.processEvent({
        type: "session.idle",
        properties: { sessionID: id },
      } as unknown as Event);
    }

    function descriptions(onSubagent: ReturnType<typeof vi.fn>): Record<string, string> {
      const cards = (onSubagent.mock.lastCall?.[1] ?? []) as Array<{
        sessionId: string;
        description: string;
      }>;
      return Object.fromEntries(cards.map((card) => [card.sessionId, card.description]));
    }

    it("gives a call's input to the card of the child session it names", () => {
      const onSubagent = vi.fn();
      summaryAggregator.setOnSubagent(onSubagent);
      summaryAggregator.setSession("root-session");
      emitTaskCall("call-1", "first task");
      emitTaskCall("call-2", "second task");
      createChild("child-1");
      createChild("child-2");

      emitTaskCall("call-2", "second task", { sessionId: "child-2" });

      expect(descriptions(onSubagent)).toEqual({ "child-1": "", "child-2": "second task" });
    });

    it("applies nothing while two open calls name no child", () => {
      const onSubagent = vi.fn();
      summaryAggregator.setOnSubagent(onSubagent);
      summaryAggregator.setSession("root-session");
      emitTaskCall("call-1", "first task");
      emitTaskCall("call-2", "second task");
      createChild("child-1");

      emitTaskCall("call-2", "second task");
      emitTaskCall("call-1", "first task");

      expect(descriptions(onSubagent)).toEqual({ "child-1": "" });
    });

    it("pairs the only open call with the only waiting card", () => {
      const onSubagent = vi.fn();
      summaryAggregator.setOnSubagent(onSubagent);
      summaryAggregator.setSession("root-session");
      emitTaskCall("call-1", "first task");
      createChild("child-1");

      emitTaskCall("call-1", "first task");

      expect(onSubagent.mock.lastCall?.[1]).toEqual([
        expect.objectContaining({
          sessionId: "child-1",
          description: "first task",
          agent: "explore",
        }),
      ]);
    });

    it("never pairs a card that ended without its input", () => {
      const onSubagent = vi.fn();
      summaryAggregator.setOnSubagent(onSubagent);
      summaryAggregator.setSession("root-session");
      emitTaskCall("call-1", "first task");
      emitTaskCall("call-2", "second task");
      createChild("child-2");
      emitTaskCall("call-2", "second task", { status: "completed" });
      endChild("child-2");
      const ended = onSubagent.mock.lastCall?.[1][0];

      emitTaskCall("call-1", "first task");
      createChild("child-1");

      expect(ended).toMatchObject({ sessionId: "child-2", description: "", status: "completed" });
      expect(descriptions(onSubagent)).toEqual({ "child-1": "" });
    });

    it("forgets a call that never ended once the parent's turn ends", () => {
      const onSubagent = vi.fn();
      summaryAggregator.setOnSubagent(onSubagent);
      summaryAggregator.setSession("root-session");
      emitTaskCall("call-stale", "lost task");
      endChild("root-session");
      summaryAggregator.processEvent({
        type: "message.updated",
        properties: {
          info: {
            id: "root-user-2",
            sessionID: "root-session",
            role: "user",
            time: { created: Date.now() },
          },
        },
      } as unknown as Event);

      emitTaskCall("call-1", "first task");
      createChild("child-1");
      emitTaskCall("call-1", "first task");

      expect(descriptions(onSubagent)).toEqual({ "child-1": "first task" });
    });

    it("keeps updating only the card a call was paired with", () => {
      const onSubagent = vi.fn();
      summaryAggregator.setOnSubagent(onSubagent);
      summaryAggregator.setSession("root-session");
      emitTaskCall("call-1", "first task");
      createChild("child-1");
      emitTaskCall("call-1", "first task");
      emitTaskCall("call-2", "second task");
      createChild("child-2");

      emitTaskCall("call-1", "first task, refined");

      expect(descriptions(onSubagent)).toEqual({
        "child-1": "first task, refined",
        "child-2": "",
      });
    });
  });

  describe("subagent current tool timing", () => {
    function startSubagent(): void {
      summaryAggregator.setSession("root-session");

      summaryAggregator.processEvent({
        type: "message.part.updated",
        properties: {
          part: {
            id: "subtask-1",
            sessionID: "root-session",
            messageID: "root-message",
            type: "subtask",
            prompt: "Inspect pinned manager",
            description: "task description",
            agent: "explore",
            command: "inspect",
          },
        },
      } as unknown as Event);

      summaryAggregator.processEvent({
        type: "session.created",
        properties: {
          info: {
            id: "child-session-1",
            parentID: "root-session",
            title: "task description (@explore subagent)",
            slug: "child",
            directory: "D:/repo",
            projectID: "p1",
            version: "1",
            time: { created: Date.now(), updated: Date.now() },
          },
        },
      } as unknown as Event);
    }

    function emitChildTool(callID: string): void {
      summaryAggregator.processEvent({
        type: "message.part.updated",
        properties: {
          part: {
            id: `child-tool-${callID}`,
            sessionID: "child-session-1",
            messageID: "child-message-1",
            type: "tool",
            callID,
            tool: "bash",
            state: {
              status: "running",
              input: { command: "npm test" },
              title: "Running tests",
              metadata: {},
              time: { start: Date.now() },
            },
          },
        },
      } as unknown as Event);
    }

    it("reports the current tool call id and its start time", () => {
      const onSubagent = vi.fn();
      summaryAggregator.setOnSubagent(onSubagent);
      startSubagent();

      emitChildTool("call-1");

      expect(onSubagent.mock.lastCall?.[1]).toEqual([
        expect.objectContaining({
          currentTool: "bash",
          currentToolCallId: "call-1",
          currentToolStartedAt: expect.any(Number),
        }),
      ]);
    });

    it("does not re-emit while the same call keeps reporting", () => {
      const onSubagent = vi.fn();
      summaryAggregator.setOnSubagent(onSubagent);
      startSubagent();

      emitChildTool("call-1");
      const callsAfterFirst = onSubagent.mock.calls.length;
      emitChildTool("call-1");

      expect(onSubagent.mock.calls).toHaveLength(callsAfterFirst);
    });

    it("stamps finishedAt when the subagent session goes idle", () => {
      const onSubagent = vi.fn();
      summaryAggregator.setOnSubagent(onSubagent);
      startSubagent();
      emitChildTool("call-1");

      summaryAggregator.processEvent({
        type: "session.idle",
        properties: { sessionID: "child-session-1" },
      } as unknown as Event);

      const card = onSubagent.mock.lastCall?.[1][0];
      expect(card.status).toBe("completed");
      expect(card.finishedAt).toEqual(expect.any(Number));
      expect(card.finishedAt).toBeGreaterThanOrEqual(card.createdAt);
      expect(card.currentToolStartedAt).toBeUndefined();
    });

    function launchInBackground(): void {
      summaryAggregator.processEvent({
        type: "message.part.updated",
        properties: {
          part: {
            id: "root-task",
            sessionID: "root-session",
            messageID: "root-message",
            type: "tool",
            callID: "call-task",
            tool: "task",
            state: {
              status: "running",
              input: { description: "task description", background: true },
              metadata: { sessionId: "child-session-1" },
              time: { start: Date.now() },
            },
          },
        },
      } as unknown as Event);
    }

    function emitIdle(sessionID: string): void {
      summaryAggregator.processEvent({
        type: "session.idle",
        properties: { sessionID },
      } as unknown as Event);
    }

    it("keeps a background subagent's card after its parent's turn ends", () => {
      const onSubagent = vi.fn();
      summaryAggregator.setOnSubagent(onSubagent);
      startSubagent();
      launchInBackground();
      emitIdle("root-session");

      emitChildTool("call-1");
      expect(onSubagent.mock.lastCall?.[1][0]).toMatchObject({
        background: true,
        status: "running",
        currentToolCallId: "call-1",
      });

      emitIdle("child-session-1");
      expect(onSubagent.mock.lastCall?.[1][0]).toMatchObject({
        status: "completed",
        finishedAt: expect.any(Number),
      });
    });

    it("keeps a background card through an update of its session in a later run", () => {
      const onSubagent = vi.fn();
      summaryAggregator.setOnSubagent(onSubagent);
      startSubagent();
      launchInBackground();
      emitIdle("root-session");
      summaryAggregator.processEvent({
        type: "message.updated",
        properties: {
          info: {
            id: "user-message-next",
            sessionID: "root-session",
            role: "user",
            time: { created: Date.now() + 1000 },
          },
        },
      } as unknown as Event);
      summaryAggregator.processEvent({
        type: "session.updated",
        properties: {
          info: {
            id: "child-session-1",
            parentID: "root-session",
            title: "task description (@explore subagent)",
            slug: "child",
            directory: "D:/repo",
            projectID: "p1",
            version: "1",
            time: { created: 1, updated: Date.now() },
          },
        },
      } as unknown as Event);

      emitChildTool("call-2");
      expect(onSubagent.mock.lastCall?.[1][0].currentToolCallId).toBe("call-2");
    });

    it("still retires a foreground subagent's card when the parent's turn ends", () => {
      const onSubagent = vi.fn();
      summaryAggregator.setOnSubagent(onSubagent);
      startSubagent();
      emitIdle("root-session");
      const callsAfterIdle = onSubagent.mock.calls.length;

      emitChildTool("call-1");
      expect(onSubagent.mock.calls).toHaveLength(callsAfterIdle);
    });

    it("stops following a background subagent once it is retired", () => {
      const onSubagent = vi.fn();
      summaryAggregator.setOnSubagent(onSubagent);
      startSubagent();
      launchInBackground();
      emitIdle("root-session");
      summaryAggregator.retireBackgroundSubagents();
      const callsAfterStop = onSubagent.mock.calls.length;

      emitChildTool("call-1");
      emitIdle("child-session-1");
      expect(onSubagent.mock.calls).toHaveLength(callsAfterStop);
    });

    describe("an interrupted subagent", () => {
      function emitInterruptedIdle(sessionID: string): void {
        summaryAggregator.processEvent({
          type: "session.idle",
          properties: { sessionID, interrupted: true },
        } as unknown as Event);
      }

      function emitError(sessionID: string, error: Record<string, unknown>): void {
        summaryAggregator.processEvent({
          type: "session.error",
          properties: { sessionID, error },
        } as unknown as Event);
      }

      const abortError = { name: "MessageAbortedError", data: { message: "Aborted" } };

      function lastCards(onSubagent: ReturnType<typeof vi.fn>) {
        return onSubagent.mock.lastCall?.[1] as Array<Record<string, unknown>>;
      }

      it("ends the card interrupted when OpenCode V2 interrupts the subagent", () => {
        const onSubagent = vi.fn();
        summaryAggregator.setOnSubagent(onSubagent);
        startSubagent();
        emitChildTool("call-1");

        emitInterruptedIdle("child-session-1");

        expect(lastCards(onSubagent)[0]).toMatchObject({
          status: "interrupted",
          finishedAt: expect.any(Number),
          currentTool: undefined,
        });
      });

      it("ends the card interrupted, not failed, on an OpenCode V1 abort error", () => {
        const onSubagent = vi.fn();
        summaryAggregator.setOnSubagent(onSubagent);
        startSubagent();
        emitChildTool("call-1");

        emitError("child-session-1", abortError);

        expect(lastCards(onSubagent)[0]).toMatchObject({
          status: "interrupted",
          terminalMessage: undefined,
        });
      });

      it("still ends a genuinely failed subagent with its error", () => {
        const onSubagent = vi.fn();
        summaryAggregator.setOnSubagent(onSubagent);
        startSubagent();

        emitError("child-session-1", { name: "UnknownError", data: { message: "boom" } });

        expect(lastCards(onSubagent)[0]).toMatchObject({ status: "error", terminalMessage: "boom" });
      });

      it("ends running cards, a nested subagent getting none, when the parent run is interrupted", () => {
        const onSubagent = vi.fn();
        summaryAggregator.setOnSubagent(onSubagent);
        startSubagent();
        emitChildTool("call-1");
        summaryAggregator.processEvent({
          type: "session.created",
          properties: {
            info: {
              id: "grandchild-session-1",
              parentID: "child-session-1",
              title: "nested task (@general subagent)",
              slug: "grandchild",
              directory: "D:/repo",
              projectID: "p1",
              version: "1",
              time: { created: Date.now(), updated: Date.now() },
            },
          },
        } as unknown as Event);

        emitInterruptedIdle("root-session");

        const cards = lastCards(onSubagent);
        expect(cards).toHaveLength(1);
        expect(cards[0]).toMatchObject({ sessionId: "child-session-1", status: "interrupted" });

        const callsAfterInterrupt = onSubagent.mock.calls.length;
        emitChildTool("call-2");
        emitIdle("child-session-1");
        expect(onSubagent.mock.calls).toHaveLength(callsAfterInterrupt);
      });

      it("ends running cards when the parent run stops with an OpenCode V1 abort error", () => {
        const onSubagent = vi.fn();
        summaryAggregator.setOnSubagent(onSubagent);
        startSubagent();
        emitChildTool("call-1");

        emitError("root-session", abortError);

        expect(lastCards(onSubagent)[0]).toMatchObject({ status: "interrupted" });
      });

      it("leaves cards running when the parent run simply ends", () => {
        const onSubagent = vi.fn();
        summaryAggregator.setOnSubagent(onSubagent);
        startSubagent();
        emitChildTool("call-1");

        emitIdle("root-session");

        expect(lastCards(onSubagent)[0]).toMatchObject({ status: "running" });
      });

      it("leaves a background card running on an interrupt, until its own end", () => {
        const onSubagent = vi.fn();
        summaryAggregator.setOnSubagent(onSubagent);
        startSubagent();
        launchInBackground();
        emitChildTool("call-1");
        const startedAt = lastCards(onSubagent)[0]!.createdAt as number;

        summaryAggregator.interruptSubagents();
        emitInterruptedIdle("root-session");
        emitChildTool("call-2");
        expect(lastCards(onSubagent)[0]).toMatchObject({
          status: "running",
          background: true,
          currentToolCallId: "call-2",
        });

        vi.spyOn(Date, "now").mockReturnValue(startedAt + 75_000);
        try {
          emitIdle("child-session-1");
        } finally {
          vi.restoreAllMocks();
        }

        expect(lastCards(onSubagent)[0]).toMatchObject({
          status: "completed",
          finishedAt: startedAt + 75_000,
        });
      });

      it("ends a background card left running with the failure its subagent reports", () => {
        const onSubagent = vi.fn();
        summaryAggregator.setOnSubagent(onSubagent);
        startSubagent();
        launchInBackground();

        summaryAggregator.interruptSubagents();
        emitError("child-session-1", { name: "UnknownError", data: { message: "boom" } });

        expect(lastCards(onSubagent)[0]).toMatchObject({ status: "error", terminalMessage: "boom" });
      });

      it("ends a background card interrupted once OpenCode reports its subagent interrupted", () => {
        const onSubagent = vi.fn();
        summaryAggregator.setOnSubagent(onSubagent);
        startSubagent();
        launchInBackground();

        summaryAggregator.interruptSubagents();
        emitInterruptedIdle("child-session-1");

        expect(lastCards(onSubagent)[0]).toMatchObject({
          status: "interrupted",
          finishedAt: expect.any(Number),
        });
      });

      it("passes on a question a background subagent asks after the parent run is interrupted", async () => {
        const onQuestion = vi.fn();
        summaryAggregator.setOnQuestion(onQuestion);
        startSubagent();
        launchInBackground();
        emitInterruptedIdle("root-session");
        summaryAggregator.interruptSubagents();

        summaryAggregator.processEvent({
          type: "question.asked",
          properties: {
            id: "q-background",
            sessionID: "child-session-1",
            questions: [{ header: "Pick", question: "Which?", options: [] }],
          },
        } as unknown as Event);

        await vi.waitFor(() => expect(onQuestion).toHaveBeenCalledTimes(1));
        expect(onQuestion.mock.calls[0]?.[2]).toBe("child-session-1");
      });

      it("counts the cards still running past the turn", () => {
        startSubagent();
        expect(summaryAggregator.countFollowedBackgroundSubagents()).toBe(0);

        launchInBackground();
        expect(summaryAggregator.countFollowedBackgroundSubagents()).toBe(1);

        summaryAggregator.interruptSubagents();
        expect(summaryAggregator.countFollowedBackgroundSubagents()).toBe(1);

        emitIdle("child-session-1");
        expect(summaryAggregator.countFollowedBackgroundSubagents()).toBe(0);
      });

      it("does not touch a card that already ended", () => {
        const onSubagent = vi.fn();
        summaryAggregator.setOnSubagent(onSubagent);
        startSubagent();
        emitIdle("child-session-1");
        const callsAfterEnd = onSubagent.mock.calls.length;

        summaryAggregator.interruptSubagents();
        summaryAggregator.interruptSubagents(true);

        expect(onSubagent.mock.calls).toHaveLength(callsAfterEnd);
      });

      it("gives a subagent resumed after a server restart a new card", () => {
        const onSubagent = vi.fn();
        summaryAggregator.setOnSubagent(onSubagent);
        startSubagent();
        launchInBackground();
        emitChildTool("call-1");

        summaryAggregator.interruptSubagents(true);
        const interrupted = lastCards(onSubagent)[0]!;
        expect(interrupted.status).toBe("interrupted");

        emitChildTool("call-2");

        const resumed = lastCards(onSubagent);
        expect(resumed).toHaveLength(1);
        expect(resumed[0]).toMatchObject({ status: "running", currentToolCallId: "call-2" });
        expect(resumed[0]!.cardId).not.toBe(interrupted.cardId);
      });
    });

    describe("a nested subagent", () => {
      function createSession(id: string, parentID: string): void {
        summaryAggregator.processEvent({
          type: "session.created",
          properties: {
            info: {
              id,
              parentID,
              title: "Count Kotlin files (@general subagent)",
              slug: id,
              directory: "D:/repo",
              projectID: "p1",
              version: "1",
              time: { created: Date.now(), updated: Date.now() },
            },
          },
        } as unknown as Event);
      }

      function emitPart(sessionID: string, part: Record<string, unknown>): void {
        summaryAggregator.processEvent({
          type: "message.part.updated",
          properties: {
            part: { id: `${sessionID}-${String(part.type)}`, sessionID, messageID: `${sessionID}-m`, ...part },
          },
        } as unknown as Event);
      }

      function emitLaunch(
        callID: string,
        status: string,
        input: Record<string, unknown> = { description: "Count Kotlin files", prompt: "Count" },
      ): void {
        emitPart("child-session-1", {
          type: "tool",
          callID,
          tool: "task",
          state: { status, input, metadata: {}, time: { start: Date.now() } },
        });
      }

      function emitError(sessionID: string): void {
        summaryAggregator.processEvent({
          type: "session.error",
          properties: { sessionID, error: { name: "UnknownError", data: { message: "boom" } } },
        } as unknown as Event);
      }

      function lastCard(onSubagent: ReturnType<typeof vi.fn>): Record<string, unknown> {
        return (onSubagent.mock.lastCall?.[1] as Array<Record<string, unknown>>)[0]!;
      }

      function at<T>(time: number, action: () => T): T {
        const spy = vi.spyOn(Date, "now").mockReturnValue(time);
        try {
          return action();
        } finally {
          spy.mockRestore();
        }
      }

      it("never gets a card of its own, at any depth", () => {
        const onSubagent = vi.fn();
        summaryAggregator.setOnSubagent(onSubagent);
        startSubagent();
        emitChildTool("call-1");
        const callsBeforeNested = onSubagent.mock.calls.length;

        createSession("nested-session-1", "child-session-1");
        createSession("nested-session-2", "nested-session-1");
        summaryAggregator.processEvent({
          type: "message.updated",
          properties: {
            info: {
              id: "nested-message",
              sessionID: "nested-session-1",
              role: "assistant",
              agent: "general",
              providerID: "openai",
              modelID: "gpt-5.4",
              time: { created: Date.now() },
            },
          },
        } as unknown as Event);
        emitPart("nested-session-1", { type: "step-start" });
        emitPart("nested-session-1", {
          type: "tool",
          callID: "nested-call",
          tool: "glob",
          state: { status: "running", input: { pattern: "**/*.kt" }, time: { start: Date.now() } },
        });
        emitPart("nested-session-2", {
          type: "tool",
          callID: "deeper-call",
          tool: "glob",
          state: { status: "running", input: { pattern: "**/*.kt" }, time: { start: Date.now() } },
        });
        emitPart("child-session-1", {
          type: "subtask",
          prompt: "Count",
          description: "Count Kotlin files",
          agent: "general",
        });
        emitIdle("nested-session-2");
        emitIdle("nested-session-1");

        for (const [, cards] of onSubagent.mock.calls.slice(callsBeforeNested - 1)) {
          expect((cards as Array<{ sessionId: string }>).map((card) => card.sessionId)).toEqual([
            "child-session-1",
          ]);
        }
        expect(lastCard(onSubagent)).toMatchObject({ status: "running", currentTool: "bash" });
      });

      it("still passes its questions and permission requests on, resolved to the root", async () => {
        const onQuestion = vi.fn();
        const onPermission = vi.fn();
        summaryAggregator.setOnQuestion(onQuestion);
        summaryAggregator.setOnPermission(onPermission);
        startSubagent();
        createSession("nested-session-1", "child-session-1");

        summaryAggregator.processEvent({
          type: "question.asked",
          properties: {
            id: "q-nested",
            sessionID: "nested-session-1",
            questions: [{ header: "Pick", question: "Which?", options: [] }],
          },
        } as unknown as Event);
        summaryAggregator.processEvent({
          type: "permission.asked",
          properties: {
            id: "p-nested",
            sessionID: "nested-session-1",
            permission: "bash",
            patterns: ["ls"],
            metadata: {},
            always: [],
          },
        } as unknown as Event);

        await vi.waitFor(() => {
          expect(onQuestion).toHaveBeenCalledTimes(1);
          expect(onPermission).toHaveBeenCalledTimes(1);
        });
        expect(onQuestion.mock.calls[0]?.[2]).toBe("nested-session-1");
        expect(summaryAggregator.isSubagentSession("nested-session-1")).toBe(true);
        expect(summaryAggregator.getRootSessionId("nested-session-1")).toBe("root-session");
      });

      it("is followed when a background parent launches it after the root's turn ended", () => {
        startSubagent();
        launchInBackground();
        emitIdle("root-session");

        createSession("nested-session-1", "child-session-1");

        expect(summaryAggregator.getRootSessionId("nested-session-1")).toBe("root-session");
      });

      it("stops being tracked when it ends, unless a deeper one still runs under it", () => {
        startSubagent();
        createSession("nested-session-1", "child-session-1");
        createSession("nested-session-2", "nested-session-1");

        emitIdle("nested-session-1");
        expect(summaryAggregator.getRootSessionId("nested-session-2")).toBe("root-session");

        emitError("nested-session-2");
        expect(summaryAggregator.isSubagentSession("nested-session-2")).toBe(false);
        expect(summaryAggregator.isSubagentSession("nested-session-1")).toBe(false);
        expect(summaryAggregator.isSubagentSession("child-session-1")).toBe(true);
      });

      it("shows its launch on the parent's line once the call carries its arguments", () => {
        const onSubagent = vi.fn();
        summaryAggregator.setOnSubagent(onSubagent);
        startSubagent();

        at(1_000, () => emitLaunch("launch-1", "pending", {}));
        expect(lastCard(onSubagent)).toMatchObject({
          currentTool: "task",
          launchStartedAt: undefined,
        });

        at(2_000, () => emitLaunch("launch-1", "running"));
        expect(lastCard(onSubagent)).toMatchObject({
          currentTool: "task",
          currentToolCallId: "launch-1",
          currentToolStartedAt: 1_000,
          launchStartedAt: 1_000,
          waitsOnBackgroundLaunch: false,
        });

        emitLaunch("launch-1", "completed");
        expect(lastCard(onSubagent)).toMatchObject({
          status: "running",
          currentTool: undefined,
          launchStartedAt: undefined,
        });
      });

      it("keeps the newest of parallel launches on the line, falling back to one still running", () => {
        const onSubagent = vi.fn();
        summaryAggregator.setOnSubagent(onSubagent);
        startSubagent();

        at(1_000, () => emitLaunch("launch-1", "running"));
        at(2_000, () => emitLaunch("launch-2", "running"));
        at(3_000, () => emitLaunch("launch-1", "running", { prompt: "Count", description: "Again" }));
        expect(lastCard(onSubagent)).toMatchObject({
          currentToolCallId: "launch-2",
          currentToolStartedAt: 2_000,
        });

        emitLaunch("launch-2", "completed");
        expect(lastCard(onSubagent)).toMatchObject({
          currentTool: undefined,
          launchStartedAt: 1_000,
          launchDescription: "Again",
        });

        emitLaunch("launch-1", "completed");
        expect(lastCard(onSubagent)).toMatchObject({
          launchStartedAt: undefined,
          launchDescription: undefined,
        });
      });

      it("names the newest open launch's task as its call last reported it", () => {
        const onSubagent = vi.fn();
        summaryAggregator.setOnSubagent(onSubagent);
        startSubagent();

        at(1_000, () => emitLaunch("launch-1", "running", { prompt: "Count" }));
        expect(lastCard(onSubagent)).toMatchObject({
          launchStartedAt: 1_000,
          launchDescription: undefined,
        });

        at(2_000, () =>
          emitLaunch("launch-1", "running", { prompt: "Count", description: "Count" }),
        );
        expect(lastCard(onSubagent)).toMatchObject({
          currentToolInput: { prompt: "Count", description: "Count" },
          launchDescription: "Count",
        });

        // A later event without it keeps the task the call already named.
        at(3_000, () => emitLaunch("launch-1", "running", { prompt: "Count" }));
        expect(lastCard(onSubagent)).toMatchObject({ launchDescription: "Count" });
      });

      it("leaves the line to a newer tool when a background launch ends", () => {
        const onSubagent = vi.fn();
        summaryAggregator.setOnSubagent(onSubagent);
        startSubagent();
        emitLaunch("launch-1", "running", { prompt: "Count", background: true });
        emitChildTool("call-1");

        emitLaunch("launch-1", "completed", { prompt: "Count", background: true });

        expect(lastCard(onSubagent)).toMatchObject({
          currentTool: "bash",
          currentToolCallId: "call-1",
          launchStartedAt: undefined,
          waitsOnBackgroundLaunch: false,
        });
      });

      function holdParentEnd() {
        const onSubagent = vi.fn();
        summaryAggregator.setOnSubagent(onSubagent);
        startSubagent();
        at(1_000, () => emitLaunch("launch-1", "running", { prompt: "Count", background: true }));
        emitChildTool("call-1");
        at(5_000, () => emitIdle("child-session-1"));
        return onSubagent;
      }

      it("holds the parent's own end until its background launch ends", () => {
        const onSubagent = holdParentEnd();

        expect(lastCard(onSubagent)).toMatchObject({
          status: "running",
          currentTool: undefined,
          launchStartedAt: 1_000,
          waitsOnBackgroundLaunch: true,
        });

        emitIdle("root-session");
        const callsAfterTurn = onSubagent.mock.calls.length;
        emitChildTool("call-2");
        expect(onSubagent.mock.calls).toHaveLength(callsAfterTurn);

        at(9_000, () => emitLaunch("launch-1", "completed", { prompt: "Count", background: true }));
        expect(lastCard(onSubagent)).toMatchObject({
          status: "completed",
          finishedAt: 5_000,
          launchStartedAt: undefined,
          waitsOnBackgroundLaunch: false,
        });

        const callsAfterEnd = onSubagent.mock.calls.length;
        emitChildTool("call-3");
        expect(onSubagent.mock.calls).toHaveLength(callsAfterEnd);
      });

      it("keeps a held card waiting on its launch through /abort", () => {
        const onSubagent = holdParentEnd();
        createSession("nested-session-1", "child-session-1");

        summaryAggregator.interruptSubagents();
        expect(lastCard(onSubagent)).toMatchObject({
          status: "running",
          waitsOnBackgroundLaunch: true,
        });
        expect(summaryAggregator.countFollowedBackgroundSubagents()).toBe(1);
        expect(summaryAggregator.getRootSessionId("nested-session-1")).toBe("root-session");

        at(9_000, () => emitLaunch("launch-1", "completed", { prompt: "Count", background: true }));
        expect(lastCard(onSubagent)).toMatchObject({ status: "completed", finishedAt: 5_000 });
      });

      it("shows an interrupted parent's end only once its background launch ends", () => {
        const onSubagent = vi.fn();
        summaryAggregator.setOnSubagent(onSubagent);
        startSubagent();
        at(1_000, () => emitLaunch("launch-1", "running", { prompt: "Count", background: true }));
        emitChildTool("call-1");

        at(4_000, () => summaryAggregator.interruptSubagents());
        expect(lastCard(onSubagent)).toMatchObject({
          status: "running",
          currentTool: undefined,
          launchStartedAt: 1_000,
          waitsOnBackgroundLaunch: true,
        });

        emitIdle("root-session");
        at(9_000, () => emitLaunch("launch-1", "completed", { prompt: "Count", background: true }));
        expect(lastCard(onSubagent)).toMatchObject({ status: "interrupted", finishedAt: 4_000 });
      });

      it("stops following a held card when background operations stop", () => {
        const onSubagent = holdParentEnd();
        emitIdle("root-session");

        summaryAggregator.retireBackgroundSubagents();
        const callsAfterStop = onSubagent.mock.calls.length;
        emitLaunch("launch-1", "completed", { prompt: "Count", background: true });

        expect(onSubagent.mock.calls).toHaveLength(callsAfterStop);
      });
    });

    function emitTaskPart(state: Record<string, unknown>): void {
      summaryAggregator.processEvent({
        type: "message.part.updated",
        properties: {
          part: {
            id: "root-task",
            sessionID: "root-session",
            messageID: "root-message",
            type: "tool",
            callID: "call-task",
            tool: "task",
            state,
          },
        },
      } as unknown as Event);
    }

    it("honors a background task part that arrives before the child session is created", () => {
      const onSubagent = vi.fn();
      summaryAggregator.setOnSubagent(onSubagent);
      summaryAggregator.setSession("root-session");

      emitTaskPart({
        status: "running",
        input: { description: "task description", background: true },
        metadata: { sessionId: "child-session-1" },
        time: { start: Date.now() },
      });

      summaryAggregator.processEvent({
        type: "session.created",
        properties: {
          info: {
            id: "child-session-1",
            parentID: "root-session",
            title: "task description (@explore subagent)",
            slug: "child",
            directory: "D:/repo",
            projectID: "p1",
            version: "1",
            time: { created: Date.now(), updated: Date.now() },
          },
        },
      } as unknown as Event);

      expect(onSubagent.mock.lastCall?.[1][0]).toMatchObject({ background: true });

      emitIdle("root-session");
      emitChildTool("call-1");
      expect(onSubagent.mock.lastCall?.[1][0]).toMatchObject({
        background: true,
        status: "running",
        currentToolCallId: "call-1",
      });
    });

    it("marks a promoted task as background when only its metadata carries the flag", () => {
      const onSubagent = vi.fn();
      summaryAggregator.setOnSubagent(onSubagent);
      startSubagent();

      emitTaskPart({
        status: "running",
        input: { description: "task description" },
        metadata: { sessionId: "child-session-1", background: true },
        time: { start: Date.now() },
      });

      expect(onSubagent.mock.lastCall?.[1][0]).toMatchObject({ background: true });

      emitIdle("root-session");
      emitChildTool("call-1");
      expect(onSubagent.mock.lastCall?.[1][0]).toMatchObject({
        background: true,
        currentToolCallId: "call-1",
      });
    });

    it("still retires a plain foreground task at the turn boundary", () => {
      const onSubagent = vi.fn();
      summaryAggregator.setOnSubagent(onSubagent);
      startSubagent();

      emitTaskPart({
        status: "running",
        input: { description: "task description" },
        metadata: { sessionId: "child-session-1" },
        time: { start: Date.now() },
      });

      emitIdle("root-session");
      const callsAfterIdle = onSubagent.mock.calls.length;

      emitChildTool("call-1");
      expect(onSubagent.mock.calls).toHaveLength(callsAfterIdle);
    });

    it("re-emits and restarts timing for an identical tool with a new call id", async () => {
      const onSubagent = vi.fn();
      summaryAggregator.setOnSubagent(onSubagent);
      startSubagent();

      emitChildTool("call-1");
      const firstStartedAt = onSubagent.mock.lastCall?.[1][0].currentToolStartedAt as number;
      const callsAfterFirst = onSubagent.mock.calls.length;

      await new Promise((resolve) => setTimeout(resolve, 5));
      emitChildTool("call-2");

      expect(onSubagent.mock.calls.length).toBeGreaterThan(callsAfterFirst);
      expect(onSubagent.mock.lastCall?.[1][0].currentToolCallId).toBe("call-2");
      expect(
        onSubagent.mock.lastCall?.[1][0].currentToolStartedAt as number,
      ).toBeGreaterThan(firstStartedAt);
    });
  });

  it("waits for session.created before attaching unknown child events", () => {
    const onSubagent = vi.fn();
    summaryAggregator.setOnSubagent(onSubagent);
    summaryAggregator.setSession("root-session");

    summaryAggregator.processEvent({
      type: "message.part.updated",
      properties: {
        part: {
          id: "subtask-1",
          sessionID: "root-session",
          messageID: "root-message",
          type: "subtask",
          prompt: "Explore architecture",
          description: "Explore architecture",
          agent: "explore",
        },
      },
    } as unknown as Event);

    const callsBeforeUnknownEvent = onSubagent.mock.calls.length;
    summaryAggregator.processEvent({
      type: "message.part.updated",
      properties: {
        part: {
          id: "step-1",
          sessionID: "child-unknown",
          messageID: "child-message-1",
          type: "step-finish",
          reason: "done",
          cost: 0.12,
          snapshot: "step snapshot",
          tokens: {
            input: 1000,
            output: 50,
            reasoning: 0,
            cache: { read: 200, write: 0 },
          },
        },
      },
    } as unknown as Event);

    expect(onSubagent).toHaveBeenCalledTimes(callsBeforeUnknownEvent);

    summaryAggregator.processEvent({
      type: "session.created",
      properties: {
        info: {
          id: "child-unknown",
          parentID: "root-session",
          title: "Explore architecture (@explore subagent)",
          slug: "child-unknown",
          directory: "D:/repo",
          projectID: "p1",
          version: "1",
          time: { created: Date.now(), updated: Date.now() },
        },
      },
    } as unknown as Event);

    expect(onSubagent.mock.lastCall?.[1]).toEqual([
      expect.objectContaining({
        sessionId: "child-unknown",
        cost: 0,
        tokens: expect.objectContaining({ input: 0, cacheRead: 0 }),
      }),
    ]);
  });

  it("tracks multiple parallel subagents independently", () => {
    const onSubagent = vi.fn();
    summaryAggregator.setOnSubagent(onSubagent);
    summaryAggregator.setSession("root-session");

    const subtasks = [
      { id: "subtask-1", agent: "explore", description: "first task", child: "child-1" },
      { id: "subtask-2", agent: "general", description: "second task", child: "child-2" },
    ];

    for (const item of subtasks) {
      summaryAggregator.processEvent({
        type: "message.part.updated",
        properties: {
          part: {
            id: item.id,
            sessionID: "root-session",
            messageID: "root-message",
            type: "subtask",
            prompt: item.description,
            description: item.description,
            agent: item.agent,
          },
        },
      } as unknown as Event);

      summaryAggregator.processEvent({
        type: "session.created",
        properties: {
          info: {
            id: item.child,
            parentID: "root-session",
            title: `${item.description} (@${item.agent} subagent)`,
            slug: item.child,
            directory: "D:/repo",
            projectID: "p1",
            version: "1",
            time: { created: Date.now(), updated: Date.now() },
          },
        },
      } as unknown as Event);

      summaryAggregator.processEvent({
        type: "message.part.updated",
        properties: {
          part: {
            id: `tool-${item.child}`,
            sessionID: item.child,
            messageID: `message-${item.child}`,
            type: "tool",
            callID: `call-${item.child}`,
            tool: "bash",
            state: {
              status: "running",
              input: { command: `echo ${item.child}` },
              title: `Running ${item.child}`,
              metadata: {},
              time: { start: Date.now() },
            },
          },
        },
      } as unknown as Event);
    }

    expect(onSubagent.mock.lastCall?.[1]).toHaveLength(2);
    expect(onSubagent.mock.lastCall?.[1]).toEqual([
      expect.objectContaining({
        sessionId: "child-1",
        description: "first task",
        agent: "explore",
      }),
      expect.objectContaining({
        sessionId: "child-2",
        description: "second task",
        agent: "general",
      }),
    ]);
  });

  it("emits terminal subagent cards once and excludes them from later snapshots", () => {
    const onSubagent = vi.fn();
    summaryAggregator.setOnSubagent(onSubagent);
    summaryAggregator.setSession("root-session");

    summaryAggregator.processEvent({
      type: "message.part.updated",
      properties: {
        part: {
          id: "subtask-1",
          sessionID: "root-session",
          messageID: "root-message",
          type: "subtask",
          prompt: "done task",
          description: "done task",
          agent: "explore",
        },
      },
    } as unknown as Event);

    summaryAggregator.processEvent({
      type: "session.created",
      properties: {
        info: {
          id: "child-done",
          parentID: "root-session",
          title: "done task (@explore subagent)",
          slug: "child-done",
          directory: "D:/repo",
          projectID: "p1",
          version: "1",
          time: { created: Date.now(), updated: Date.now() },
        },
      },
    } as unknown as Event);

    summaryAggregator.processEvent({
      type: "session.idle",
      properties: {
        sessionID: "child-done",
      },
    } as unknown as Event);

    expect(onSubagent.mock.lastCall?.[1]).toEqual([
      expect.objectContaining({ sessionId: "child-done", status: "completed" }),
    ]);

    summaryAggregator.processEvent({
      type: "message.part.updated",
      properties: {
        part: {
          id: "subtask-2",
          sessionID: "root-session",
          messageID: "root-message",
          type: "subtask",
          prompt: "failed task",
          description: "failed task",
          agent: "general",
        },
      },
    } as unknown as Event);

    summaryAggregator.processEvent({
      type: "session.created",
      properties: {
        info: {
          id: "child-error",
          parentID: "root-session",
          title: "failed task (@general subagent)",
          slug: "child-error",
          directory: "D:/repo",
          projectID: "p1",
          version: "1",
          time: { created: Date.now(), updated: Date.now() },
        },
      },
    } as unknown as Event);

    summaryAggregator.processEvent({
      type: "session.error",
      properties: {
        sessionID: "child-error",
        error: {
          data: { message: "Task failed" },
        },
      },
    } as unknown as Event);

    expect(onSubagent.mock.lastCall?.[1]).toEqual([
      expect.objectContaining({
        sessionId: "child-error",
        status: "error",
        terminalMessage: "Task failed",
      }),
    ]);
  });

  it("does not re-emit completed subagent cards for unchanged late child session updates", () => {
    const onSubagent = vi.fn();
    summaryAggregator.setOnSubagent(onSubagent);
    summaryAggregator.setSession("root-session");

    summaryAggregator.processEvent({
      type: "message.part.updated",
      properties: {
        part: {
          id: "subtask-1",
          sessionID: "root-session",
          messageID: "root-message",
          type: "subtask",
          prompt: "done task",
          description: "done task",
          agent: "explore",
        },
      },
    } as unknown as Event);

    summaryAggregator.processEvent({
      type: "session.created",
      properties: {
        info: {
          id: "child-done",
          parentID: "root-session",
          title: "done task (@explore subagent)",
          slug: "child-done",
          directory: "D:/repo",
          projectID: "p1",
          version: "1",
          time: { created: Date.now(), updated: Date.now() },
        },
      },
    } as unknown as Event);

    summaryAggregator.processEvent({
      type: "session.idle",
      properties: {
        sessionID: "child-done",
      },
    } as unknown as Event);

    expect(onSubagent.mock.lastCall?.[1]).toEqual([
      expect.objectContaining({ sessionId: "child-done", status: "completed" }),
    ]);
    const callsAfterIdle = onSubagent.mock.calls.length;

    summaryAggregator.processEvent({
      type: "session.updated",
      properties: {
        info: {
          id: "child-done",
          parentID: "root-session",
          title: "done task (@explore subagent)",
          slug: "child-done",
          directory: "D:/repo",
          projectID: "p1",
          version: "1",
          time: { created: Date.now(), updated: Date.now() + 1000 },
        },
      },
    } as unknown as Event);

    expect(onSubagent).toHaveBeenCalledTimes(callsAfterIdle);

    summaryAggregator.processEvent({
      type: "message.part.updated",
      properties: {
        part: {
          id: "late-child-tool",
          sessionID: "child-done",
          messageID: "late-child-message",
          type: "tool",
          callID: "late-call",
          tool: "bash",
          state: {
            status: "running",
            input: { command: "echo late" },
            metadata: {},
          },
        },
      },
    } as unknown as Event);

    expect(onSubagent).toHaveBeenCalledTimes(callsAfterIdle);

    summaryAggregator.processEvent({
      type: "message.part.updated",
      properties: {
        part: {
          id: "subtask-2",
          sessionID: "root-session",
          messageID: "root-message-2",
          type: "subtask",
          prompt: "new task",
          description: "new task",
          agent: "explore",
        },
      },
    } as unknown as Event);

    summaryAggregator.processEvent({
      type: "session.created",
      properties: {
        info: {
          id: "child-new",
          parentID: "root-session",
          title: "new task (@explore subagent)",
          slug: "child-new",
          directory: "D:/repo",
          projectID: "p1",
          version: "1",
          time: { created: Date.now(), updated: Date.now() },
        },
      },
    } as unknown as Event);

    expect(onSubagent.mock.lastCall?.[1]).toEqual([
      expect.objectContaining({ sessionId: "child-new", description: "new task" }),
    ]);
  });

  it("freezes unfinished subagent cards when the root session errors", () => {
    const onSubagent = vi.fn();
    summaryAggregator.setOnSubagent(onSubagent);
    summaryAggregator.setSession("root-session");

    summaryAggregator.processEvent({
      type: "message.part.updated",
      properties: {
        part: {
          id: "subtask-1",
          sessionID: "root-session",
          messageID: "root-message",
          type: "subtask",
          prompt: "running task",
          description: "running task",
          agent: "explore",
        },
      },
    } as unknown as Event);

    summaryAggregator.processEvent({
      type: "session.created",
      properties: {
        info: {
          id: "child-running",
          parentID: "root-session",
          title: "running task (@explore subagent)",
          slug: "child-running",
          directory: "D:/repo",
          projectID: "p1",
          version: "1",
          time: { created: Date.now(), updated: Date.now() },
        },
      },
    } as unknown as Event);

    summaryAggregator.processEvent({
      type: "message.part.updated",
      properties: {
        part: {
          id: "subtask-pending",
          sessionID: "root-session",
          messageID: "root-message",
          type: "subtask",
          prompt: "pending task",
          description: "pending task",
          agent: "explore",
        },
      },
    } as unknown as Event);

    const callsBeforeError = onSubagent.mock.calls.length;
    summaryAggregator.processEvent({
      type: "session.error",
      properties: {
        sessionID: "root-session",
        error: { data: { message: "Aborted" } },
      },
    } as unknown as Event);

    summaryAggregator.processEvent({
      type: "message.part.updated",
      properties: {
        part: {
          id: "late-child-tool",
          sessionID: "child-running",
          messageID: "late-child-message",
          type: "tool",
          callID: "late-call",
          tool: "bash",
          state: {
            status: "running",
            input: { command: "echo late" },
            metadata: {},
          },
        },
      },
    } as unknown as Event);

    summaryAggregator.processEvent({
      type: "session.created",
      properties: {
        info: {
          id: "child-pending-late",
          parentID: "root-session",
          title: "pending task (@explore subagent)",
          slug: "child-pending-late",
          directory: "D:/repo",
          projectID: "p1",
          version: "1",
          time: { created: Date.now(), updated: Date.now() },
        },
      },
    } as unknown as Event);

    expect(onSubagent).toHaveBeenCalledTimes(callsBeforeError);
  });

  it("rejects delayed child discovery after root idle and the next run starts", () => {
    const onSubagent = vi.fn();
    summaryAggregator.setOnSubagent(onSubagent);
    summaryAggregator.setSession("root-session");

    summaryAggregator.processEvent({
      type: "message.part.updated",
      properties: {
        part: {
          id: "subtask-old",
          sessionID: "root-session",
          messageID: "root-message-old",
          type: "subtask",
          prompt: "old task",
          description: "old task",
          agent: "explore",
        },
      },
    } as unknown as Event);

    summaryAggregator.processEvent({
      type: "session.idle",
      properties: { sessionID: "root-session" },
    } as unknown as Event);

    summaryAggregator.processEvent({
      type: "message.updated",
      properties: {
        info: {
          id: "user-message-new",
          sessionID: "root-session",
          role: "user",
          time: { created: 2_000 },
        },
      },
    } as unknown as Event);

    const callsBeforeLateChild = onSubagent.mock.calls.length;
    summaryAggregator.processEvent({
      type: "session.created",
      properties: {
        info: {
          id: "child-old-late",
          parentID: "root-session",
          title: "old task (@explore subagent)",
          slug: "child-old-late",
          directory: "D:/repo",
          projectID: "p1",
          version: "1",
          time: { created: 1_000, updated: 2_500 },
        },
      },
    } as unknown as Event);

    expect(onSubagent).toHaveBeenCalledTimes(callsBeforeLateChild);
  });

  it("retains exact finished identities beyond 200 subagents", () => {
    const onSubagent = vi.fn();
    summaryAggregator.setOnSubagent(onSubagent);
    summaryAggregator.setSession("root-session");

    for (let index = 0; index < 201; index++) {
      summaryAggregator.processEvent({
        type: "message.part.updated",
        properties: {
          part: {
            id: `subtask-${index}`,
            sessionID: "root-session",
            messageID: "root-message",
            type: "subtask",
            prompt: `task ${index}`,
            description: `task ${index}`,
            agent: "explore",
          },
        },
      } as unknown as Event);
      summaryAggregator.processEvent({
        type: "session.created",
        properties: {
          info: {
            id: `child-${index}`,
            parentID: "root-session",
            title: `task ${index} (@explore subagent)`,
            slug: `child-${index}`,
            directory: "D:/repo",
            projectID: "p1",
            version: "1",
            time: { created: index + 1, updated: index + 1 },
          },
        },
      } as unknown as Event);
      summaryAggregator.processEvent({
        type: "session.idle",
        properties: { sessionID: `child-${index}` },
      } as unknown as Event);
    }

    const callsAfterCompletions = onSubagent.mock.calls.length;
    summaryAggregator.processEvent({
      type: "session.updated",
      properties: {
        info: {
          id: "child-0",
          parentID: "root-session",
          title: "task 0 (@explore subagent)",
          slug: "child-0",
          directory: "D:/repo",
          projectID: "p1",
          version: "1",
          time: { created: 1, updated: 1_000 },
        },
      },
    } as unknown as Event);

    expect(onSubagent).toHaveBeenCalledTimes(callsAfterCompletions);
  });

  it("marks write tool without file attachment when payload is oversized", () => {
    const onTool = vi.fn();
    const onToolFile = vi.fn();
    summaryAggregator.setOnTool(onTool);
    summaryAggregator.setOnToolFile(onToolFile);
    summaryAggregator.setSession("session-1");

    summaryAggregator.processEvent({
      type: "message.updated",
      properties: {
        info: {
          id: "message-oversized",
          sessionID: "session-1",
          role: "assistant",
          time: { created: Date.now() },
        },
      },
    } as unknown as Event);

    summaryAggregator.processEvent({
      type: "message.part.updated",
      properties: {
        part: {
          id: "part-oversized",
          sessionID: "session-1",
          messageID: "message-oversized",
          type: "tool",
          callID: "call-oversized",
          tool: "write",
          state: {
            status: "completed",
            input: {
              filePath: "src/huge.ts",
              content: "x".repeat(101 * 1024),
            },
            metadata: {},
          },
        },
      },
    } as unknown as Event);

    expect(onTool).toHaveBeenCalledTimes(1);
    expect(defined(onTool.mock.calls[0]?.[0])).toEqual(
      expect.objectContaining({
        tool: "write",
        hasFileAttachment: false,
      }),
    );
    expect(onToolFile).not.toHaveBeenCalled();
  });

  it("passes reasoning sections to thinking callback when reasoning part arrives", async () => {
    const onThinking = vi.fn();
    summaryAggregator.setOnThinking(onThinking);
    summaryAggregator.setSession("session-1");

    summaryAggregator.processEvent({
      type: "message.updated",
      properties: {
        info: {
          id: "message-1",
          sessionID: "session-1",
          role: "assistant",
          time: { created: Date.now() },
        },
      },
    } as unknown as Event);

    summaryAggregator.processEvent({
      type: "message.part.updated",
      properties: {
        part: {
          id: "part-reasoning-1",
          sessionID: "session-1",
          messageID: "message-1",
          type: "reasoning",
          text: "Let me think about this...",
          time: { start: Date.now() },
        },
      },
    } as unknown as Event);

    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(onThinking).toHaveBeenCalledWith({
      sessionId: "session-1",
      messageId: "message-1",
      isFirstUpdate: true,
      sections: [
        {
          id: "part-reasoning-1",
          text: "Let me think about this...",
        },
      ],
    });
  });

  it("streams explicit reasoning deltas without adding them to assistant text", async () => {
    const onThinking = vi.fn();
    const onPartial = vi.fn();
    const onComplete = vi.fn();
    summaryAggregator.setOnThinking(onThinking);
    summaryAggregator.setOnPartial(onPartial);
    summaryAggregator.setOnComplete(onComplete);
    summaryAggregator.setSession("session-1");

    summaryAggregator.processEvent({
      type: "message.updated",
      properties: {
        info: {
          id: "message-reasoning-delta",
          sessionID: "session-1",
          role: "assistant",
          time: { created: Date.now() },
        },
      },
    } as unknown as Event);

    summaryAggregator.processEvent({
      type: "message.part.updated",
      properties: {
        part: {
          id: "reasoning-delta-part",
          sessionID: "session-1",
          messageID: "message-reasoning-delta",
          type: "reasoning",
          title: "Analysis",
          text: "First ",
        },
      },
    } as unknown as Event);

    summaryAggregator.processEvent({
      type: "message.part.delta",
      properties: {
        part: {
          id: "reasoning-delta-part",
          sessionID: "session-1",
          messageID: "message-reasoning-delta",
          type: "reasoning",
        },
        delta: "second",
      },
    } as unknown as Event);

    summaryAggregator.processEvent({
      type: "message.part.updated",
      properties: {
        part: {
          id: "answer-part",
          sessionID: "session-1",
          messageID: "message-reasoning-delta",
          type: "text",
          text: "Final answer.",
        },
      },
    } as unknown as Event);

    summaryAggregator.processEvent({
      type: "message.updated",
      properties: {
        info: {
          id: "message-reasoning-delta",
          sessionID: "session-1",
          role: "assistant",
          time: { created: Date.now(), completed: Date.now() },
        },
      },
    } as unknown as Event);

    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(onThinking).toHaveBeenLastCalledWith({
      sessionId: "session-1",
      messageId: "message-reasoning-delta",
      isFirstUpdate: false,
      sections: [
        {
          id: "reasoning-delta-part",
          title: "Analysis",
          text: "First second",
        },
      ],
    });
    expect(onPartial).toHaveBeenCalledWith("session-1", "message-reasoning-delta", "Final answer.");
    expect(onComplete).toHaveBeenCalledWith(
      "session-1",
      "message-reasoning-delta",
      "Final answer.",
      expect.any(Object),
    );
  });

  it("signals thinking finished once when assistant text starts after reasoning", async () => {
    const onThinkingFinished = vi.fn();
    summaryAggregator.setOnThinkingFinished(onThinkingFinished);
    summaryAggregator.setSession("session-1");

    summaryAggregator.processEvent({
      type: "message.updated",
      properties: {
        info: {
          id: "message-thinking-finished",
          sessionID: "session-1",
          role: "assistant",
          time: { created: Date.now() },
        },
      },
    } as unknown as Event);

    summaryAggregator.processEvent({
      type: "message.part.updated",
      properties: {
        part: {
          id: "reasoning-part",
          sessionID: "session-1",
          messageID: "message-thinking-finished",
          type: "reasoning",
          text: "Thinking...",
        },
      },
    } as unknown as Event);

    summaryAggregator.processEvent({
      type: "message.part.updated",
      properties: {
        part: {
          id: "text-part",
          sessionID: "session-1",
          messageID: "message-thinking-finished",
          type: "text",
          text: "Answer start",
        },
      },
    } as unknown as Event);

    summaryAggregator.processEvent({
      type: "message.part.delta",
      properties: {
        part: {
          id: "text-part",
          sessionID: "session-1",
          messageID: "message-thinking-finished",
          type: "text",
        },
        delta: " continues",
      },
    } as unknown as Event);

    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(onThinkingFinished).toHaveBeenCalledTimes(1);
    expect(onThinkingFinished).toHaveBeenCalledWith(
      "session-1",
      "message-thinking-finished",
    );
  });

  it("does not signal thinking finished for assistant text without reasoning", async () => {
    const onThinkingFinished = vi.fn();
    summaryAggregator.setOnThinkingFinished(onThinkingFinished);
    summaryAggregator.setSession("session-1");

    summaryAggregator.processEvent({
      type: "message.updated",
      properties: {
        info: {
          id: "message-no-thinking-finished",
          sessionID: "session-1",
          role: "assistant",
          time: { created: Date.now() },
        },
      },
    } as unknown as Event);

    summaryAggregator.processEvent({
      type: "message.part.updated",
      properties: {
        part: {
          id: "text-part",
          sessionID: "session-1",
          messageID: "message-no-thinking-finished",
          type: "text",
          text: "Answer only",
        },
      },
    } as unknown as Event);

    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(onThinkingFinished).not.toHaveBeenCalled();
  });

  it("streams partial text and passes messageId on completion", () => {
    const onPartial = vi.fn();
    const onComplete = vi.fn();

    summaryAggregator.setOnPartial(onPartial);
    summaryAggregator.setOnComplete(onComplete);
    summaryAggregator.setSession("session-1");

    summaryAggregator.processEvent({
      type: "message.updated",
      properties: {
        info: {
          id: "message-stream-1",
          sessionID: "session-1",
          role: "assistant",
          time: { created: Date.now() },
        },
      },
    } as unknown as Event);

    summaryAggregator.processEvent({
      type: "message.part.updated",
      properties: {
        part: {
          id: "part-stream-1",
          sessionID: "session-1",
          messageID: "message-stream-1",
          type: "text",
          text: "Partial answer",
          time: { start: Date.now() },
        },
      },
    } as unknown as Event);

    summaryAggregator.processEvent({
      type: "message.updated",
      properties: {
        info: {
          id: "message-stream-1",
          sessionID: "session-1",
          role: "assistant",
          time: { created: Date.now(), completed: Date.now() },
        },
      },
    } as unknown as Event);

    expect(onPartial).toHaveBeenCalledWith("session-1", "message-stream-1", "Partial answer");
    expect(onComplete).toHaveBeenCalledWith(
      "session-1",
      "message-stream-1",
      "Partial answer",
      expect.objectContaining({}),
    );
  });

  it("emits completed external user input for the current session", async () => {
    const onExternalUserInput = vi.fn();
    summaryAggregator.setOnExternalUserInput(onExternalUserInput);
    summaryAggregator.setSession("session-1");

    summaryAggregator.processEvent({
      type: "message.part.updated",
      properties: {
        part: {
          id: "part-user-1",
          sessionID: "session-1",
          messageID: "message-user-1",
          type: "text",
          text: "Check the failing tests",
          time: { start: Date.now() },
        },
      },
    } as unknown as Event);

    summaryAggregator.processEvent({
      type: "message.updated",
      properties: {
        info: {
          id: "message-user-1",
          sessionID: "session-1",
          role: "user",
          time: { created: Date.now() },
        },
      },
    } as unknown as Event);

    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(onExternalUserInput).toHaveBeenCalledWith(
      "session-1",
      "message-user-1",
      "Check the failing tests",
    );
  });

  it("ignores external user input from a different session", async () => {
    const onExternalUserInput = vi.fn();
    summaryAggregator.setOnExternalUserInput(onExternalUserInput);
    summaryAggregator.setSession("session-1");

    summaryAggregator.processEvent({
      type: "message.part.updated",
      properties: {
        part: {
          id: "part-user-other",
          sessionID: "session-2",
          messageID: "message-user-other",
          type: "text",
          text: "Hello from another session",
          time: { start: Date.now() },
        },
      },
    } as unknown as Event);

    summaryAggregator.processEvent({
      type: "message.updated",
      properties: {
        info: {
          id: "message-user-other",
          sessionID: "session-2",
          role: "user",
          time: { created: Date.now() },
        },
      },
    } as unknown as Event);

    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(onExternalUserInput).not.toHaveBeenCalled();
  });

  it("does not emit whitespace-only external user input", async () => {
    const onExternalUserInput = vi.fn();
    summaryAggregator.setOnExternalUserInput(onExternalUserInput);
    summaryAggregator.setSession("session-1");

    summaryAggregator.processEvent({
      type: "message.part.updated",
      properties: {
        part: {
          id: "part-user-empty",
          sessionID: "session-1",
          messageID: "message-user-empty",
          type: "text",
          text: "   ",
          time: { start: Date.now() },
        },
      },
    } as unknown as Event);

    summaryAggregator.processEvent({
      type: "message.updated",
      properties: {
        info: {
          id: "message-user-empty",
          sessionID: "session-1",
          role: "user",
          time: { created: Date.now() },
        },
      },
    } as unknown as Event);

    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(onExternalUserInput).not.toHaveBeenCalled();
  });

  it("combines multiple text parts into a single final message", () => {
    const onPartial = vi.fn();
    const onComplete = vi.fn();

    summaryAggregator.setOnPartial(onPartial);
    summaryAggregator.setOnComplete(onComplete);
    summaryAggregator.setSession("session-1");

    summaryAggregator.processEvent({
      type: "message.updated",
      properties: {
        info: {
          id: "message-multipart-1",
          sessionID: "session-1",
          role: "assistant",
          time: { created: Date.now() },
        },
      },
    } as unknown as Event);

    summaryAggregator.processEvent({
      type: "message.part.updated",
      properties: {
        part: {
          id: "part-a",
          sessionID: "session-1",
          messageID: "message-multipart-1",
          type: "text",
          text: "Hello ",
          time: { start: Date.now() },
        },
      },
    } as unknown as Event);

    summaryAggregator.processEvent({
      type: "message.part.updated",
      properties: {
        part: {
          id: "part-b",
          sessionID: "session-1",
          messageID: "message-multipart-1",
          type: "text",
          text: "world",
          time: { start: Date.now() },
        },
      },
    } as unknown as Event);

    summaryAggregator.processEvent({
      type: "message.updated",
      properties: {
        info: {
          id: "message-multipart-1",
          sessionID: "session-1",
          role: "assistant",
          time: { created: Date.now(), completed: Date.now() },
        },
      },
    } as unknown as Event);

    expect(onPartial).toHaveBeenLastCalledWith("session-1", "message-multipart-1", "Hello world");
    expect(onComplete).toHaveBeenCalledWith(
      "session-1",
      "message-multipart-1",
      "Hello world",
      expect.objectContaining({}),
    );
  });

  it("starts optimistic partial streaming after second unknown text update", () => {
    const onPartial = vi.fn();
    summaryAggregator.setOnPartial(onPartial);
    summaryAggregator.setSession("session-1");

    summaryAggregator.processEvent({
      type: "message.part.updated",
      properties: {
        part: {
          id: "part-unknown-1",
          sessionID: "session-1",
          messageID: "message-unknown-1",
          type: "text",
          text: "H",
          time: { start: Date.now() },
        },
      },
    } as unknown as Event);

    summaryAggregator.processEvent({
      type: "message.part.updated",
      properties: {
        part: {
          id: "part-unknown-2",
          sessionID: "session-1",
          messageID: "message-unknown-1",
          type: "text",
          text: "Hello",
          time: { start: Date.now() },
        },
      },
    } as unknown as Event);

    expect(onPartial).toHaveBeenCalledTimes(1);
    expect(onPartial).toHaveBeenCalledWith("session-1", "message-unknown-1", "Hello");
  });

  it("does not stream unknown text when only one update arrived", () => {
    const onPartial = vi.fn();
    summaryAggregator.setOnPartial(onPartial);
    summaryAggregator.setSession("session-1");

    summaryAggregator.processEvent({
      type: "message.part.updated",
      properties: {
        part: {
          id: "part-unknown-single",
          sessionID: "session-1",
          messageID: "message-unknown-single",
          type: "text",
          text: "Single update",
          time: { start: Date.now() },
        },
      },
    } as unknown as Event);

    expect(onPartial).not.toHaveBeenCalled();
  });

  it("does not emit partial when pending text is attached on completed message", () => {
    const onPartial = vi.fn();
    const onComplete = vi.fn();
    summaryAggregator.setOnPartial(onPartial);
    summaryAggregator.setOnComplete(onComplete);
    summaryAggregator.setSession("session-1");

    summaryAggregator.processEvent({
      type: "message.part.updated",
      properties: {
        part: {
          id: "part-pending-complete",
          sessionID: "session-1",
          messageID: "message-pending-complete",
          type: "text",
          text: "Final text",
          time: { start: Date.now() },
        },
      },
    } as unknown as Event);

    summaryAggregator.processEvent({
      type: "message.updated",
      properties: {
        info: {
          id: "message-pending-complete",
          sessionID: "session-1",
          role: "assistant",
          time: { created: Date.now(), completed: Date.now() },
        },
      },
    } as unknown as Event);

    expect(onPartial).not.toHaveBeenCalled();
    expect(onComplete).toHaveBeenCalledWith(
      "session-1",
      "message-pending-complete",
      "Final text",
      expect.objectContaining({}),
    );
  });

  it("reports root session.idle through callback", async () => {
    const onSessionIdle = vi.fn();
    summaryAggregator.setOnSessionIdle(onSessionIdle);
    summaryAggregator.setSession("session-1");

    summaryAggregator.processEvent({
      type: "session.idle",
      properties: {
        sessionID: "session-1",
      },
    } as unknown as Event);

    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(onSessionIdle).toHaveBeenCalledWith("session-1", { interrupted: false });
  });

  it("passes the interrupted mark of an idle to the callback", async () => {
    const onSessionIdle = vi.fn();
    summaryAggregator.setOnSessionIdle(onSessionIdle);
    summaryAggregator.setSession("session-1");

    summaryAggregator.processEvent({
      type: "session.idle",
      properties: { sessionID: "session-1", interrupted: true },
    } as unknown as Event);

    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(onSessionIdle).toHaveBeenCalledWith("session-1", { interrupted: true });
  });

  describe("live turn start", () => {
    function emitStatus(sessionID: string, type: "busy" | "idle"): void {
      summaryAggregator.processEvent({
        type: "session.status",
        properties: { sessionID, status: { type } },
      } as unknown as Event);
    }

    function emitIdle(sessionID: string): void {
      summaryAggregator.processEvent({
        type: "session.idle",
        properties: { sessionID },
      } as unknown as Event);
    }

    afterEach(() => {
      vi.useRealTimers();
    });

    it("keeps the first busy of a turn until the session goes idle", () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(1_000);
      summaryAggregator.setSession("session-1");

      emitStatus("session-1", "busy");
      vi.setSystemTime(5_000);
      emitStatus("session-1", "busy");

      expect(summaryAggregator.getLiveTurnStartedAt("session-1")).toBe(1_000);
      expect(summaryAggregator.getLiveTurnStartedAt("session-2")).toBeNull();

      emitIdle("session-1");
      expect(summaryAggregator.getLiveTurnStartedAt("session-1")).toBeNull();

      emitStatus("session-1", "busy");
      expect(summaryAggregator.getLiveTurnStartedAt("session-1")).toBe(5_000);
    });

    it("starts a turn the stream missed unless one runs or one ended since the mark", () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(1_000);
      summaryAggregator.setSession("session-1");

      const mark = summaryAggregator.getTurnEndMark();
      summaryAggregator.startMissedLiveTurn("session-2", mark);
      expect(summaryAggregator.getLiveTurnStartedAt("session-1")).toBeNull();

      summaryAggregator.startMissedLiveTurn("session-1", mark);
      expect(summaryAggregator.getLiveTurnStartedAt("session-1")).toBe(1_000);

      vi.setSystemTime(2_000);
      summaryAggregator.startMissedLiveTurn("session-1", mark);
      expect(summaryAggregator.getLiveTurnStartedAt("session-1")).toBe(1_000);

      const staleMark = summaryAggregator.getTurnEndMark();
      emitIdle("session-1");
      summaryAggregator.startMissedLiveTurn("session-1", staleMark);
      expect(summaryAggregator.getLiveTurnStartedAt("session-1")).toBeNull();
    });

    it("forgets the turn on a session error, a reconnect and a session change", () => {
      summaryAggregator.setSession("session-1");

      emitStatus("session-1", "busy");
      summaryAggregator.processEvent({
        type: "session.error",
        properties: { sessionID: "session-1", error: { message: "boom" } },
      } as unknown as Event);
      expect(summaryAggregator.getLiveTurnStartedAt("session-1")).toBeNull();

      emitStatus("session-1", "busy");
      summaryAggregator.forgetLiveTurn();
      expect(summaryAggregator.getLiveTurnStartedAt("session-1")).toBeNull();

      emitStatus("session-1", "busy");
      summaryAggregator.setSession("session-2");
      expect(summaryAggregator.getLiveTurnStartedAt("session-2")).toBeNull();
    });

    it("ignores a busy of another session", () => {
      summaryAggregator.setSession("session-1");

      emitStatus("session-2", "busy");

      expect(summaryAggregator.getLiveTurnStartedAt("session-1")).toBeNull();
    });
  });

  it.each([false, true])("passes assistant metadata to onComplete (failed=%s)", (failed) => {
    const onComplete = vi.fn();
    summaryAggregator.setOnComplete(onComplete);
    summaryAggregator.setSession("session-1");

    summaryAggregator.processEvent({
      type: "message.updated",
      properties: {
        info: {
          id: "message-meta-1",
          sessionID: "session-1",
          role: "assistant",
          agent: "plan",
          providerID: "openai",
          modelID: "gpt-5.4",
          time: { created: 1000 },
        },
      },
    } as unknown as Event);

    summaryAggregator.processEvent({
      type: "message.part.updated",
      properties: {
        part: {
          id: "part-meta-1",
          sessionID: "session-1",
          messageID: "message-meta-1",
          type: "text",
          text: "Done",
          time: { start: Date.now() },
        },
      },
    } as unknown as Event);

    summaryAggregator.processEvent({
      type: "message.updated",
      properties: {
        info: {
          id: "message-meta-1",
          sessionID: "session-1",
          role: "assistant",
          agent: "plan",
          providerID: "openai",
          modelID: "gpt-5.4",
          time: { created: 1000, completed: 2500 },
          ...(failed ? { error: { name: "MessageAbortedError", data: { message: "Interrupted" } } } : {}),
        },
      },
    } as unknown as Event);

    expect(onComplete).toHaveBeenCalledWith(
      "session-1",
      "message-meta-1",
      "Done",
      {
        agent: "plan",
        providerID: "openai",
        modelID: "gpt-5.4",
        createdAt: 1000,
        completedAt: 2500,
        ...(failed ? { failed: true } : {}),
      },
    );
  });

  it("streams text from message.part.delta events", () => {
    const onPartial = vi.fn();
    summaryAggregator.setOnPartial(onPartial);
    summaryAggregator.setSession("session-1");

    summaryAggregator.processEvent({
      type: "message.part.delta",
      properties: {
        part: {
          id: "part-delta-1",
          sessionID: "session-1",
          messageID: "message-delta-1",
          type: "text",
        },
        delta: "Hel",
      },
    } as unknown as Event);

    summaryAggregator.processEvent({
      type: "message.part.delta",
      properties: {
        part: {
          id: "part-delta-1",
          sessionID: "session-1",
          messageID: "message-delta-1",
          type: "text",
        },
        delta: "lo",
      },
    } as unknown as Event);

    expect(onPartial).toHaveBeenNthCalledWith(1, "session-1", "message-delta-1", "Hel");
    expect(onPartial).toHaveBeenNthCalledWith(2, "session-1", "message-delta-1", "Hello");
  });

  it("streams delta events even when part type is omitted", () => {
    const onPartial = vi.fn();
    summaryAggregator.setOnPartial(onPartial);
    summaryAggregator.setSession("session-1");

    summaryAggregator.processEvent({
      type: "message.part.delta",
      properties: {
        part: {
          id: "part-delta-unknown-type",
          sessionID: "session-1",
          messageID: "message-delta-unknown-type",
        },
        delta: "Hi",
      },
    } as unknown as Event);

    expect(onPartial).toHaveBeenCalledWith("session-1", "message-delta-unknown-type", "Hi");
  });

  it("does not stream unknown delta part after reasoning started", () => {
    const onPartial = vi.fn();
    summaryAggregator.setOnPartial(onPartial);
    summaryAggregator.setSession("session-1");

    summaryAggregator.processEvent({
      type: "message.part.updated",
      properties: {
        part: {
          id: "reasoning-part-1",
          sessionID: "session-1",
          messageID: "message-reasoning-1",
          type: "reasoning",
          text: "thinking",
          time: { start: Date.now() },
        },
      },
    } as unknown as Event);

    summaryAggregator.processEvent({
      type: "message.part.delta",
      properties: {
        part: {
          id: "unknown-part-after-reasoning",
          sessionID: "session-1",
          messageID: "message-reasoning-1",
        },
        delta: "internal thoughts",
      },
    } as unknown as Event);

    expect(onPartial).not.toHaveBeenCalled();
  });

  it("does not send thinking callback when no reasoning part arrives", async () => {
    const onThinking = vi.fn();
    summaryAggregator.setOnThinking(onThinking);
    summaryAggregator.setSession("session-1");

    // Only a message.updated event without any reasoning part — should NOT trigger thinking
    summaryAggregator.processEvent({
      type: "message.updated",
      properties: {
        info: {
          id: "message-no-reasoning",
          sessionID: "session-1",
          role: "assistant",
          time: { created: Date.now() },
        },
      },
    } as unknown as Event);

    summaryAggregator.processEvent({
      type: "message.part.updated",
      properties: {
        part: {
          id: "part-text-1",
          sessionID: "session-1",
          messageID: "message-no-reasoning",
          type: "text",
          text: "Here is my answer.",
          time: { start: Date.now() },
        },
      },
    } as unknown as Event);

    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(onThinking).not.toHaveBeenCalled();
  });

  it("streams all reasoning parts and marks only the first thinking update", async () => {
    const onThinking = vi.fn();
    summaryAggregator.setOnThinking(onThinking);
    summaryAggregator.setSession("session-1");

    summaryAggregator.processEvent({
      type: "message.updated",
      properties: {
        info: {
          id: "message-multi-reasoning",
          sessionID: "session-1",
          role: "assistant",
          time: { created: Date.now() },
        },
      },
    } as unknown as Event);

    for (let i = 0; i < 3; i++) {
      summaryAggregator.processEvent({
        type: "message.part.updated",
        properties: {
          part: {
            id: `part-reasoning-${i}`,
            sessionID: "session-1",
            messageID: "message-multi-reasoning",
            type: "reasoning",
            text: `Thinking step ${i}`,
            time: { start: Date.now() },
          },
        },
      } as unknown as Event);
    }

    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(onThinking).toHaveBeenCalledTimes(3);
    expect(defined(onThinking.mock.calls[0]?.[0])).toEqual(
      expect.objectContaining({
        sessionId: "session-1",
        messageId: "message-multi-reasoning",
        isFirstUpdate: true,
        sections: [{ id: "part-reasoning-0", text: "Thinking step 0" }],
      }),
    );
    expect(defined(onThinking.mock.calls[2]?.[0])).toEqual(
      expect.objectContaining({
        sessionId: "session-1",
        messageId: "message-multi-reasoning",
        isFirstUpdate: false,
        sections: [
          { id: "part-reasoning-0", text: "Thinking step 0" },
          { id: "part-reasoning-1", text: "Thinking step 1" },
          { id: "part-reasoning-2", text: "Thinking step 2" },
        ],
      }),
    );
  });

  it("reports session.error message through callback", async () => {
    const onSessionError = vi.fn();
    summaryAggregator.setOnSessionError(onSessionError);
    summaryAggregator.setSession("session-1");

    summaryAggregator.processEvent({
      type: "session.error",
      properties: {
        sessionID: "session-1",
        error: {
          name: "UnknownError",
          data: {
            message: "Model not found: opencode/foo.",
          },
        },
      },
    } as unknown as Event);

    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(onSessionError).toHaveBeenCalledWith("session-1", "Model not found: opencode/foo.", {
      interrupted: false,
    });
  });

  it("reports session.status retry through callback", async () => {
    const onSessionRetry = vi.fn();
    summaryAggregator.setOnSessionRetry(onSessionRetry);
    summaryAggregator.setSession("session-1");

    summaryAggregator.processEvent({
      type: "session.status",
      properties: {
        sessionID: "session-1",
        status: {
          type: "retry",
          attempt: 2,
          message: "Your current subscription plan does not yet include access to GLM-5",
          next: 1772203141283,
        },
      },
    } as unknown as Event);

    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(onSessionRetry).toHaveBeenCalledWith({
      sessionId: "session-1",
      attempt: 2,
      message: "Your current subscription plan does not yet include access to GLM-5",
      next: 1772203141283,
    });
  });

  it("sends apply_patch payload as tool file", () => {
    const onToolFile = vi.fn();
    summaryAggregator.setOnToolFile(onToolFile);
    summaryAggregator.setSession("session-1");

    summaryAggregator.processEvent({
      type: "message.updated",
      properties: {
        info: {
          id: "message-1",
          sessionID: "session-1",
          role: "assistant",
          time: { created: Date.now() },
        },
      },
    } as unknown as Event);

    summaryAggregator.processEvent({
      type: "message.part.updated",
      properties: {
        part: {
          id: "part-1",
          sessionID: "session-1",
          messageID: "message-1",
          type: "tool",
          callID: "call-apply-patch",
          tool: "apply_patch",
          state: {
            status: "completed",
            input: {
              patchText: "irrelevant for formatter in this path",
            },
            metadata: {
              filediff: {
                file: "D:/repo/src/one.ts",
                additions: 2,
                deletions: 1,
              },
              diff: [
                "@@ -1,2 +1,3 @@",
                "--- a/src/one.ts",
                "+++ b/src/one.ts",
                " old",
                "-before",
                "+after",
                "+extra",
              ].join("\n"),
            },
          },
        },
      },
    } as unknown as Event);

    expect(onToolFile).toHaveBeenCalledTimes(1);

    const filePayload = defined(onToolFile.mock.calls[0]?.[0]) as {
      sessionId: string;
      tool: string;
      hasFileAttachment: boolean;
      files: Array<{
        fileData: {
          filename: string;
          buffer: Buffer;
        };
      }>;
    };

    expect(filePayload.sessionId).toBe("session-1");
    expect(filePayload.tool).toBe("apply_patch");
    expect(filePayload.hasFileAttachment).toBe(true);
    expect(filePayload.files[0]?.fileData.filename).toBe("edit_one.ts.txt");
    expect(filePayload.files[0]?.fileData.buffer.toString("utf8")).toContain(
      "Edit File/Path: src/one.ts",
    );
  });

  it("sends apply_patch file using title and patchText fallback", () => {
    const onToolFile = vi.fn();
    summaryAggregator.setOnToolFile(onToolFile);
    summaryAggregator.setSession("session-1");

    summaryAggregator.processEvent({
      type: "message.updated",
      properties: {
        info: {
          id: "message-2",
          sessionID: "session-1",
          role: "assistant",
          time: { created: Date.now() },
        },
      },
    } as unknown as Event);

    summaryAggregator.processEvent({
      type: "message.part.updated",
      properties: {
        part: {
          id: "part-2",
          sessionID: "session-1",
          messageID: "message-2",
          type: "tool",
          callID: "call-apply-patch-fallback",
          tool: "apply_patch",
          state: {
            status: "completed",
            title: "Success. Updated the following files:\nM README.md",
            input: {
              patchText: [
                "--- a/README.md",
                "+++ b/README.md",
                "@@ -1,1 +1,2 @@",
                " old",
                "+new",
              ].join("\n"),
            },
            metadata: {},
          },
        },
      },
    } as unknown as Event);

    expect(onToolFile).toHaveBeenCalledTimes(1);

    const filePayload = defined(onToolFile.mock.calls[0]?.[0]) as {
      hasFileAttachment: boolean;
      files: Array<{
        fileData: {
          filename: string;
          buffer: Buffer;
        };
      }>;
    };

    expect(filePayload.hasFileAttachment).toBe(true);
    expect(filePayload.files[0]?.fileData.filename).toBe("edit_README.md.txt");
    expect(filePayload.files[0]?.fileData.buffer.toString("utf8")).toContain(
      "Edit File/Path: README.md",
    );
  });

  it("sends one apply_patch document and one file change per changed file", () => {
    const onTool = vi.fn();
    const onToolFile = vi.fn();
    const onFileChange = vi.fn();
    summaryAggregator.setOnTool(onTool);
    summaryAggregator.setOnToolFile(onToolFile);
    summaryAggregator.setOnFileChange(onFileChange);
    summaryAggregator.setSession("session-1");

    summaryAggregator.processEvent({
      type: "message.updated",
      properties: {
        info: {
          id: "message-multi",
          sessionID: "session-1",
          role: "assistant",
          time: { created: Date.now() },
        },
      },
    } as unknown as Event);

    summaryAggregator.processEvent({
      type: "message.part.updated",
      properties: {
        part: {
          id: "part-multi",
          sessionID: "session-1",
          messageID: "message-multi",
          type: "tool",
          callID: "call-apply-patch-multi",
          tool: "apply_patch",
          state: {
            status: "completed",
            title: "Success. Updated the following files:\nM src\\one.ts\nA src\\two.ts",
            input: { patchText: "*** Begin Patch" },
            metadata: {
              diff: "combined",
              files: [
                {
                  filePath: "D:\\repo\\src\\one.ts",
                  relativePath: "src\\one.ts",
                  type: "update",
                  diff: ["--- a/src/one.ts", "+++ b/src/one.ts", "@@ -1 +1 @@", "-a", "+b"].join(
                    "\n",
                  ),
                  additions: 1,
                  deletions: 1,
                },
                {
                  filePath: "D:\\repo\\src\\two.ts",
                  relativePath: "src\\two.ts",
                  type: "add",
                  patch: ["--- /dev/null", "+++ b/src/two.ts", "@@ -0,0 +1,2 @@", "+x", "+y"].join(
                    "\n",
                  ),
                  additions: 2,
                  deletions: 0,
                },
              ],
            },
          },
        },
      },
    } as unknown as Event);

    expect(defined(onTool.mock.calls[0]?.[0])).toEqual(
      expect.objectContaining({ tool: "apply_patch", hasFileAttachment: true }),
    );
    expect(onToolFile).toHaveBeenCalledTimes(1);
    const filePayload = defined(onToolFile.mock.calls[0]?.[0]) as {
      files: Array<{ fileData: { filename: string } | null; line?: string }>;
    };
    expect(filePayload.files.map(({ fileData }) => fileData?.filename)).toEqual([
      "edit_one.ts.txt",
      "edit_two.ts.txt",
    ]);
    expect(filePayload.files.map(({ line }) => line)).toEqual([
      "🩹 apply_patch src/one.ts (+1 -1)",
      "🩹 apply_patch src/two.ts (+2)",
    ]);
    expect(onFileChange.mock.calls.map((call) => call[1])).toEqual([
      { file: "src/one.ts", additions: 1, deletions: 1 },
      { file: "src/two.ts", additions: 2, deletions: 0 },
    ]);
  });

  it("shows a change that looks like a file header in the apply_patch document and its line", () => {
    const onToolFile = vi.fn();
    summaryAggregator.setOnToolFile(onToolFile);
    summaryAggregator.setSession("session-1");

    summaryAggregator.processEvent({
      type: "message.updated",
      properties: {
        info: {
          id: "message-counter",
          sessionID: "session-1",
          role: "assistant",
          time: { created: Date.now() },
        },
      },
    } as unknown as Event);

    summaryAggregator.processEvent({
      type: "message.part.updated",
      properties: {
        part: {
          id: "part-counter",
          sessionID: "session-1",
          messageID: "message-counter",
          type: "tool",
          callID: "call-apply-patch-counter",
          tool: "apply_patch",
          state: {
            status: "completed",
            title: "Success. Updated the following files:\nM src/counter.c",
            input: { patchText: "*** Begin Patch" },
            metadata: {
              files: [
                {
                  relativePath: "src/counter.c",
                  type: "update",
                  diff: [
                    "--- a/src/counter.c",
                    "+++ b/src/counter.c",
                    "@@ -1 +1 @@",
                    "--- counter;",
                    "+++ counter;",
                  ].join("\n"),
                },
              ],
            },
          },
        },
      },
    } as unknown as Event);

    const filePayload = defined(onToolFile.mock.calls[0]?.[0]) as {
      files: Array<{ fileData: { buffer: Buffer }; line?: string }>;
    };
    const file = defined(filePayload.files[0]);
    expect(file.fileData.buffer.toString("utf8").split("\n\n").pop()).toBe(
      "- -- counter;\n+ ++ counter;",
    );
    expect(file.line).toBe("🩹 apply_patch src/counter.c (+1 -1)");
  });

  it("leaves an oversized apply_patch file as a text line and keeps the other documents", () => {
    const onToolFile = vi.fn();
    const onFileChange = vi.fn();
    summaryAggregator.setOnToolFile(onToolFile);
    summaryAggregator.setOnFileChange(onFileChange);
    summaryAggregator.setSession("session-1");

    summaryAggregator.processEvent({
      type: "message.updated",
      properties: {
        info: {
          id: "message-big",
          sessionID: "session-1",
          role: "assistant",
          time: { created: Date.now() },
        },
      },
    } as unknown as Event);

    summaryAggregator.processEvent({
      type: "message.part.updated",
      properties: {
        part: {
          id: "part-big",
          sessionID: "session-1",
          messageID: "message-big",
          type: "tool",
          callID: "call-apply-patch-big",
          tool: "apply_patch",
          state: {
            status: "completed",
            input: { patchText: "*** Begin Patch" },
            metadata: {
              files: [
                {
                  relativePath: "src/huge.ts",
                  diff: "+" + "x".repeat(101 * 1024),
                },
                {
                  relativePath: "src/small.ts",
                  diff: "+one",
                },
              ],
            },
          },
        },
      },
    } as unknown as Event);

    const filePayload = defined(onToolFile.mock.calls[0]?.[0]) as {
      files: Array<{ fileData: { filename: string } | null; line?: string }>;
    };
    expect(filePayload.files).toEqual([
      { fileData: null, line: "🩹 apply_patch src/huge.ts (+1)" },
      expect.objectContaining({
        fileData: expect.objectContaining({ filename: "edit_small.ts.txt" }),
        line: "🩹 apply_patch src/small.ts (+1)",
      }),
    ]);
    expect(onFileChange).toHaveBeenCalledTimes(2);
  });

  it("adds nothing for a failed apply_patch", () => {
    const onToolFile = vi.fn();
    const onFileChange = vi.fn();
    summaryAggregator.setOnToolFile(onToolFile);
    summaryAggregator.setOnFileChange(onFileChange);
    summaryAggregator.setSession("session-1");

    summaryAggregator.processEvent({
      type: "message.part.updated",
      properties: {
        part: {
          id: "part-failed",
          sessionID: "session-1",
          messageID: "message-failed",
          type: "tool",
          callID: "call-apply-patch-failed",
          tool: "apply_patch",
          state: {
            status: "error",
            input: { patchText: "*** Begin Patch\n*** Update File: src/one.ts\n@@\n-a\n+b" },
            error: "patch verification failed",
          },
        },
      },
    } as unknown as Event);

    expect(onToolFile).not.toHaveBeenCalled();
    expect(onFileChange).not.toHaveBeenCalled();
  });

  it("fires onTokens with isCompleted=true when message has completed timestamp", () => {
    const onTokens = vi.fn();
    summaryAggregator.setOnTokens(onTokens);
    summaryAggregator.setOnComplete(() => {});
    summaryAggregator.setSession("session-1");

    summaryAggregator.processEvent({
      type: "message.updated",
      properties: {
        info: {
          id: "msg-tokens-completed",
          sessionID: "session-1",
          role: "assistant",
          time: { created: Date.now() },
        },
      },
    } as unknown as Event);

    summaryAggregator.processEvent({
      type: "message.part.updated",
      properties: {
        part: {
          id: "part-text-tokens",
          sessionID: "session-1",
          messageID: "msg-tokens-completed",
          type: "text",
          text: "Done",
          time: { start: Date.now() },
        },
      },
    } as unknown as Event);

    summaryAggregator.processEvent({
      type: "message.updated",
      properties: {
        info: {
          id: "msg-tokens-completed",
          sessionID: "session-1",
          role: "assistant",
          tokens: { input: 800, output: 200, reasoning: 0, cache: { read: 100, write: 0 } },
          cost: 0.01,
          time: { created: Date.now(), completed: Date.now() },
        },
      },
    } as unknown as Event);

    expect(onTokens).toHaveBeenCalledTimes(1);
    expect(onTokens).toHaveBeenCalledWith(
      "session-1",
      expect.objectContaining({ input: 800, output: 200, cacheRead: 100 }),
      true,
    );
  });

  it("fires onTokens with isCompleted=false for non-completed message with tokens", () => {
    const onTokens = vi.fn();
    summaryAggregator.setOnTokens(onTokens);
    summaryAggregator.setSession("session-1");

    summaryAggregator.processEvent({
      type: "message.updated",
      properties: {
        info: {
          id: "msg-tokens-intermediate",
          sessionID: "session-1",
          role: "assistant",
          tokens: { input: 500, output: 50, reasoning: 0, cache: { read: 200, write: 0 } },
          time: { created: Date.now() },
        },
      },
    } as unknown as Event);

    expect(onTokens).toHaveBeenCalledTimes(1);
    expect(onTokens).toHaveBeenCalledWith(
      "session-1",
      expect.objectContaining({ input: 500, output: 50, cacheRead: 200 }),
      false,
    );
  });

  it("fires onTokens for non-completed message with non-zero tokens (intermediate update)", () => {
    const onTokens = vi.fn();
    summaryAggregator.setOnTokens(onTokens);
    summaryAggregator.setSession("session-1");

    // First message with zero tokens (new message starting)
    summaryAggregator.processEvent({
      type: "message.updated",
      properties: {
        info: {
          id: "msg-step2",
          sessionID: "session-1",
          role: "assistant",
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          time: { created: Date.now() },
        },
      },
    } as unknown as Event);

    // The callback IS fired (filtering zero tokens is done at bot/index.ts level)
    expect(onTokens).toHaveBeenCalledTimes(1);
    expect(onTokens).toHaveBeenCalledWith(
      "session-1",
      expect.objectContaining({ input: 0, cacheRead: 0 }),
      false,
    );

    onTokens.mockClear();

    // Later update with real tokens
    summaryAggregator.processEvent({
      type: "message.updated",
      properties: {
        info: {
          id: "msg-step2",
          sessionID: "session-1",
          role: "assistant",
          tokens: { input: 4000, output: 300, reasoning: 0, cache: { read: 12000, write: 0 } },
          time: { created: Date.now() },
        },
      },
    } as unknown as Event);

    expect(onTokens).toHaveBeenCalledTimes(1);
    expect(onTokens).toHaveBeenCalledWith(
      "session-1",
      expect.objectContaining({ input: 4000, cacheRead: 12000 }),
      false,
    );
  });

  it("does not fire onTokens when message.updated has no tokens field", () => {
    const onTokens = vi.fn();
    summaryAggregator.setOnTokens(onTokens);
    summaryAggregator.setSession("session-1");

    summaryAggregator.processEvent({
      type: "message.updated",
      properties: {
        info: {
          id: "msg-no-tokens",
          sessionID: "session-1",
          role: "assistant",
          time: { created: Date.now() },
        },
      },
    } as unknown as Event);

    expect(onTokens).not.toHaveBeenCalled();
  });

  it("forwards permission.asked events from tracked subagent (child) sessions", async () => {
    const onPermission = vi.fn();
    summaryAggregator.setOnPermission(onPermission);
    summaryAggregator.setSession("root-session");

    // Register a tracked child session via the task tool flow.
    summaryAggregator.processEvent({
      type: "message.part.updated",
      properties: {
        part: {
          id: "subtask-1",
          sessionID: "root-session",
          messageID: "root-message",
          type: "subtask",
          prompt: "Edit file",
          description: "Edit file",
          agent: "general",
        },
      },
    } as unknown as Event);

    summaryAggregator.processEvent({
      type: "session.created",
      properties: {
        info: {
          id: "child-session-1",
          parentID: "root-session",
          title: "Edit file (@general subagent)",
          slug: "child",
          directory: "D:/repo",
          projectID: "p1",
          version: "1",
          time: { created: Date.now(), updated: Date.now() },
        },
      },
    } as unknown as Event);

    // permission.asked from the child (subagent) session must reach the callback.
    summaryAggregator.processEvent({
      type: "permission.asked",
      properties: {
        id: "req-child-1",
        sessionID: "child-session-1",
        permission: "write",
        patterns: ["src/foo.ts"],
        metadata: {},
        always: [],
      },
    } as unknown as Event);

    await vi.waitFor(() => {
      expect(onPermission).toHaveBeenCalledTimes(1);
    });
    expect(defined(onPermission.mock.calls[0]?.[0])).toEqual(
      expect.objectContaining({
        id: "req-child-1",
        sessionID: "child-session-1",
        permission: "write",
      }),
    );
    expect(summaryAggregator.isSubagentSession("child-session-1")).toBe(true);
  });

  it("serializes permission callbacks so equivalent requests can be registered before the next dispatch", async () => {
    let releaseFirstPermission: () => void = () => {};
    const firstPermissionDone = new Promise<void>((resolve) => {
      releaseFirstPermission = resolve;
    });
    const calls: string[] = [];

    summaryAggregator.setOnPermission(async (request) => {
      calls.push(`start:${request.id}`);

      if (request.id === "req-1") {
        await firstPermissionDone;
      }

      calls.push(`end:${request.id}`);
    });
    summaryAggregator.setSession("session-1");

    summaryAggregator.processEvent({
      type: "permission.asked",
      properties: {
        id: "req-1",
        sessionID: "session-1",
        permission: "bash",
        patterns: ["pwd"],
        metadata: {},
        always: [],
      },
    } as unknown as Event);

    summaryAggregator.processEvent({
      type: "permission.asked",
      properties: {
        id: "req-2",
        sessionID: "session-1",
        permission: "bash",
        patterns: ["pwd"],
        metadata: {},
        always: [],
      },
    } as unknown as Event);

    await vi.waitFor(() => {
      expect(calls).toEqual(["start:req-1"]);
    });

    releaseFirstPermission();

    await vi.waitFor(() => {
      expect(calls).toEqual(["start:req-1", "end:req-1", "start:req-2", "end:req-2"]);
    });
  });

  describe("requests of subagent sessions", () => {
    function trackChildSession(): void {
      summaryAggregator.setSession("root-session");
      summaryAggregator.processEvent({
        type: "message.part.updated",
        properties: {
          part: {
            id: "subtask-1",
            sessionID: "root-session",
            messageID: "root-message",
            type: "subtask",
            prompt: "Ask the user",
            description: "Ask the user",
            agent: "general",
          },
        },
      } as unknown as Event);
      summaryAggregator.processEvent({
        type: "session.created",
        properties: {
          info: {
            id: "child-session-1",
            parentID: "root-session",
            title: "Ask the user (@general subagent)",
            slug: "child",
            directory: "D:/repo",
            projectID: "p1",
            version: "1",
            time: { created: Date.now(), updated: Date.now() },
          },
        },
      } as unknown as Event);
    }

    function emitQuestion(id: string, sessionID: string): void {
      summaryAggregator.processEvent({
        type: "question.asked",
        properties: {
          id,
          sessionID,
          questions: [{ header: "Pick", question: "Which?", options: [] }],
        },
      } as unknown as Event);
    }

    it("forwards question.asked from a tracked subagent session and ignores unrelated ones", async () => {
      const onQuestion = vi.fn();
      summaryAggregator.setOnQuestion(onQuestion);
      trackChildSession();

      emitQuestion("q-child", "child-session-1");
      emitQuestion("q-other", "some-other-session");

      await vi.waitFor(() => {
        expect(onQuestion).toHaveBeenCalledTimes(1);
      });
      await new Promise((resolve) => setImmediate(resolve));
      expect(onQuestion).toHaveBeenCalledTimes(1);
      expect(onQuestion.mock.calls[0]?.[1]).toBe("q-child");
      expect(onQuestion.mock.calls[0]?.[2]).toBe("child-session-1");
    });

    it("reports questions settled outside Telegram for the followed session and its subagents", async () => {
      const onQuestionSettled = vi.fn();
      summaryAggregator.setOnQuestionSettled(onQuestionSettled);
      trackChildSession();

      summaryAggregator.processEvent({
        type: "question.replied",
        properties: { sessionID: "root-session", requestID: "q-root", answers: [] },
      } as unknown as Event);
      summaryAggregator.processEvent({
        type: "question.rejected",
        properties: { sessionID: "child-session-1", requestID: "q-child" },
      } as unknown as Event);
      summaryAggregator.processEvent({
        type: "question.replied",
        properties: { sessionID: "some-other-session", requestID: "q-other", answers: [] },
      } as unknown as Event);

      await vi.waitFor(() => {
        expect(onQuestionSettled).toHaveBeenCalledTimes(2);
      });
      expect(onQuestionSettled).toHaveBeenCalledWith("root-session", "q-root", "answered");
      expect(onQuestionSettled).toHaveBeenCalledWith("child-session-1", "q-child", "cancelled");
    });

    it("passes OpenCode's decision along with a replied permission", async () => {
      const onPermissionReplied = vi.fn();
      summaryAggregator.setOnPermissionReplied(onPermissionReplied);
      trackChildSession();

      summaryAggregator.processEvent({
        type: "permission.replied",
        properties: { sessionID: "child-session-1", requestID: "perm-1", reply: "reject" },
      } as unknown as Event);
      summaryAggregator.processEvent({
        type: "permission.replied",
        properties: { sessionID: "root-session", requestID: "perm-2" },
      } as unknown as Event);

      await vi.waitFor(() => {
        expect(onPermissionReplied).toHaveBeenCalledTimes(2);
      });
      expect(onPermissionReplied).toHaveBeenCalledWith("child-session-1", "perm-1", "reject");
      expect(onPermissionReplied).toHaveBeenCalledWith("root-session", "perm-2", null);
    });

    it("reports the end of a run for the followed session and its subagents", async () => {
      const onSessionRunEnded = vi.fn();
      summaryAggregator.setOnSessionRunEnded(onSessionRunEnded);
      trackChildSession();

      summaryAggregator.processEvent({
        type: "session.error",
        properties: { sessionID: "child-session-1", error: { name: "UnknownError", data: {} } },
      } as unknown as Event);
      summaryAggregator.processEvent({
        type: "session.idle",
        properties: { sessionID: "root-session" },
      } as unknown as Event);
      summaryAggregator.processEvent({
        type: "session.idle",
        properties: { sessionID: "some-other-session" },
      } as unknown as Event);

      await vi.waitFor(() => {
        expect(onSessionRunEnded).toHaveBeenCalledTimes(2);
      });
      expect(onSessionRunEnded).toHaveBeenCalledWith("child-session-1");
      expect(onSessionRunEnded).toHaveBeenCalledWith("root-session");
    });
  });

  it("ignores permission.asked events from unrelated sessions", async () => {
    const onPermission = vi.fn();
    summaryAggregator.setOnPermission(onPermission);
    summaryAggregator.setSession("root-session");

    summaryAggregator.processEvent({
      type: "permission.asked",
      properties: {
        id: "req-other",
        sessionID: "some-other-session",
        permission: "write",
        patterns: ["src/foo.ts"],
        metadata: {},
        always: [],
      },
    } as unknown as Event);

    await new Promise((resolve) => setImmediate(resolve));

    expect(onPermission).not.toHaveBeenCalled();
    expect(summaryAggregator.isSubagentSession("some-other-session")).toBe(false);
  });

  it("drops the upstream empty-response placeholder instead of showing it to the user", async () => {
    const onPartial = vi.fn();
    const onComplete = vi.fn();
    summaryAggregator.setOnPartial(onPartial);
    summaryAggregator.setOnComplete(onComplete);
    summaryAggregator.setSession("session-1");

    summaryAggregator.processEvent({
      type: "message.updated",
      properties: {
        info: {
          id: "message-empty-response",
          sessionID: "session-1",
          role: "assistant",
          time: { created: Date.now() },
        },
      },
    } as unknown as Event);

    summaryAggregator.processEvent({
      type: "message.part.updated",
      properties: {
        part: {
          id: "empty-response-part",
          sessionID: "session-1",
          messageID: "message-empty-response",
          type: "text",
          text: "Empty response: {'content': [{'type': 'thinking'}], 'stop_reason': 'end_turn'}",
        },
      },
    } as unknown as Event);

    summaryAggregator.processEvent({
      type: "message.updated",
      properties: {
        info: {
          id: "message-empty-response",
          sessionID: "session-1",
          role: "assistant",
          time: { created: Date.now(), completed: Date.now() },
        },
      },
    } as unknown as Event);

    await new Promise<void>((resolve) => setImmediate(resolve));

    // Nothing is left to send, so the run completes silently - same as when the
    // provider returns no text part at all.
    expect(onPartial).not.toHaveBeenCalled();
    expect(onComplete).not.toHaveBeenCalled();
  });

  it("drops the empty-response placeholder while it is still streaming in", () => {
    const onPartial = vi.fn();
    summaryAggregator.setOnPartial(onPartial);
    summaryAggregator.setSession("session-1");

    summaryAggregator.processEvent({
      type: "message.updated",
      properties: {
        info: {
          id: "message-empty-streaming",
          sessionID: "session-1",
          role: "assistant",
          time: { created: Date.now() },
        },
      },
    } as unknown as Event);

    for (const delta of ["Empty", " resp", "onse: ", "{'content'"]) {
      summaryAggregator.processEvent({
        type: "message.part.delta",
        properties: {
          part: {
            id: "empty-streaming-part",
            sessionID: "session-1",
            messageID: "message-empty-streaming",
            type: "text",
          },
          delta,
        },
      } as unknown as Event);
    }

    expect(onPartial).not.toHaveBeenCalled();
  });

  it("delivers user text that looks like the empty-response placeholder unfiltered", async () => {
    const onExternalUserInput = vi.fn();
    summaryAggregator.setOnExternalUserInput(onExternalUserInput);
    summaryAggregator.setSession("session-1");

    const userText = "Empty response: {'content': [{'type': 'thinking'}]} - why do I get this?";

    summaryAggregator.processEvent({
      type: "message.part.updated",
      properties: {
        part: {
          id: "part-user-marker",
          sessionID: "session-1",
          messageID: "message-user-marker",
          type: "text",
          text: userText,
          time: { start: Date.now() },
        },
      },
    } as unknown as Event);

    summaryAggregator.processEvent({
      type: "message.updated",
      properties: {
        info: {
          id: "message-user-marker",
          sessionID: "session-1",
          role: "user",
          time: { created: Date.now() },
        },
      },
    } as unknown as Event);

    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(onExternalUserInput).toHaveBeenCalledWith("session-1", "message-user-marker", userText);
  });

  it("recovers streamed text that diverges from the marker mid-stream", () => {
    const onPartial = vi.fn();
    summaryAggregator.setOnPartial(onPartial);
    summaryAggregator.setSession("session-1");

    summaryAggregator.processEvent({
      type: "message.updated",
      properties: {
        info: {
          id: "message-empty-diverging",
          sessionID: "session-1",
          role: "assistant",
          time: { created: Date.now() },
        },
      },
    } as unknown as Event);

    // "Empty resp" is still a prefix of the marker and stays suppressed, but the
    // next chunk diverges from it and the whole text has to surface.
    for (const delta of ["Empty resp", "onse from the server, retrying."]) {
      summaryAggregator.processEvent({
        type: "message.part.delta",
        properties: {
          part: {
            id: "diverging-part",
            sessionID: "session-1",
            messageID: "message-empty-diverging",
            type: "text",
          },
          delta,
        },
      } as unknown as Event);
    }

    expect(onPartial).toHaveBeenLastCalledWith(
      "session-1",
      "message-empty-diverging",
      "Empty response from the server, retrying.",
    );
  });

  it("releases a completed answer that legitimately opens with the marker", async () => {
    const onComplete = vi.fn();
    summaryAggregator.setOnComplete(onComplete);
    summaryAggregator.setSession("session-1");

    // The user can ask the model to start its reply with that exact line. It is
    // held back while streaming, but the completed text carries no serialized
    // response object, so it must reach the user.
    const answer = "Empty response: {'content': 'test'} is what the provider sends back.";

    summaryAggregator.processEvent({
      type: "message.updated",
      properties: {
        info: {
          id: "message-legit-marker",
          sessionID: "session-1",
          role: "assistant",
          time: { created: Date.now() },
        },
      },
    } as unknown as Event);

    summaryAggregator.processEvent({
      type: "message.part.updated",
      properties: {
        part: {
          id: "legit-marker-part",
          sessionID: "session-1",
          messageID: "message-legit-marker",
          type: "text",
          text: answer,
        },
      },
    } as unknown as Event);

    summaryAggregator.processEvent({
      type: "message.updated",
      properties: {
        info: {
          id: "message-legit-marker",
          sessionID: "session-1",
          role: "assistant",
          time: { created: Date.now(), completed: Date.now() },
        },
      },
    } as unknown as Event);

    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(onComplete).toHaveBeenCalledWith(
      "session-1",
      "message-legit-marker",
      answer,
      expect.any(Object),
    );
  });

  it("keeps assistant text that only starts like the empty-response placeholder", () => {
    const onPartial = vi.fn();
    summaryAggregator.setOnPartial(onPartial);
    summaryAggregator.setSession("session-1");

    summaryAggregator.processEvent({
      type: "message.updated",
      properties: {
        info: {
          id: "message-empty-lookalike",
          sessionID: "session-1",
          role: "assistant",
          time: { created: Date.now() },
        },
      },
    } as unknown as Event);

    summaryAggregator.processEvent({
      type: "message.part.updated",
      properties: {
        part: {
          id: "lookalike-part",
          sessionID: "session-1",
          messageID: "message-empty-lookalike",
          type: "text",
          text: "Empty response body is expected here.",
        },
      },
    } as unknown as Event);

    expect(onPartial).toHaveBeenCalledWith(
      "session-1",
      "message-empty-lookalike",
      "Empty response body is expected here.",
    );
  });

  it("ignores synthetic text parts so an attached file is not echoed into the chat", async () => {
    const onExternalUserInput = vi.fn();
    summaryAggregator.setOnExternalUserInput(onExternalUserInput);
    summaryAggregator.setSession("session-1");

    summaryAggregator.processEvent({
      type: "message.updated",
      properties: {
        info: {
          id: "message-user",
          sessionID: "session-1",
          role: "user",
          time: { created: Date.now() },
        },
      },
    } as unknown as Event);

    summaryAggregator.processEvent({
      type: "message.part.updated",
      properties: {
        part: {
          id: "part-prompt",
          sessionID: "session-1",
          messageID: "message-user",
          type: "text",
          text: "what does this file do?",
        },
      },
    } as unknown as Event);

    // OpenCode expands a file:// attachment into synthetic parts carrying the whole file.
    summaryAggregator.processEvent({
      type: "message.part.updated",
      properties: {
        part: {
          id: "part-synthetic",
          sessionID: "session-1",
          messageID: "message-user",
          type: "text",
          synthetic: true,
          text: "Called the Read tool with the following input: {}\n1: SECRET_FILE_CONTENT",
        },
      },
    } as unknown as Event);

    await new Promise((resolve) => setImmediate(resolve));

    for (const call of onExternalUserInput.mock.calls) {
      expect(call[2]).not.toContain("SECRET_FILE_CONTENT");
      expect(call[2]).not.toContain("Called the Read tool");
    }
  });

  it("ignores deltas streamed for a part already known to be synthetic", async () => {
    const onExternalUserInput = vi.fn();
    summaryAggregator.setOnExternalUserInput(onExternalUserInput);
    summaryAggregator.setSession("session-1");

    summaryAggregator.processEvent({
      type: "message.updated",
      properties: {
        info: {
          id: "message-user-delta",
          sessionID: "session-1",
          role: "user",
          time: { created: Date.now() },
        },
      },
    } as unknown as Event);

    summaryAggregator.processEvent({
      type: "message.part.updated",
      properties: {
        part: {
          id: "part-synthetic-streamed",
          sessionID: "session-1",
          messageID: "message-user-delta",
          type: "text",
          synthetic: true,
          text: "Called the Read tool with the following input: {}",
        },
      },
    } as unknown as Event);

    // Delta events often carry only the part id, so the flag must be remembered.
    summaryAggregator.processEvent({
      type: "message.part.delta",
      properties: {
        part: {
          id: "part-synthetic-streamed",
          sessionID: "session-1",
          messageID: "message-user-delta",
        },
        delta: "\n1: SECRET_STREAMED_CONTENT",
      },
    } as unknown as Event);

    await new Promise((resolve) => setImmediate(resolve));

    for (const call of onExternalUserInput.mock.calls) {
      expect(call[2]).not.toContain("SECRET_STREAMED_CONTENT");
    }
  });

  it("ignores a delta whose own part is flagged synthetic", async () => {
    const onExternalUserInput = vi.fn();
    summaryAggregator.setOnExternalUserInput(onExternalUserInput);
    summaryAggregator.setSession("session-1");

    summaryAggregator.processEvent({
      type: "message.updated",
      properties: {
        info: {
          id: "message-user-delta-first",
          sessionID: "session-1",
          role: "user",
          time: { created: Date.now() },
        },
      },
    } as unknown as Event);

    summaryAggregator.processEvent({
      type: "message.part.delta",
      properties: {
        part: {
          id: "part-synthetic-first",
          sessionID: "session-1",
          messageID: "message-user-delta-first",
          type: "text",
          synthetic: true,
        },
        delta: "1: SECRET_FIRST_DELTA",
      },
    } as unknown as Event);

    await new Promise((resolve) => setImmediate(resolve));

    for (const call of onExternalUserInput.mock.calls) {
      expect(call[2]).not.toContain("SECRET_FIRST_DELTA");
    }
  });

  describe("unexpected event shapes", () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("warns and skips a message.part.delta whose properties are not an object", () => {
      const warnSpy = vi.spyOn(logger, "warn");
      const onPartial = vi.fn();
      summaryAggregator.setOnPartial(onPartial);
      summaryAggregator.setSession("session-1");

      summaryAggregator.processEvent({
        type: "message.part.delta",
        properties: null,
      } as unknown as Event);
      summaryAggregator.processEvent({
        type: "message.part.delta",
      } as unknown as Event);

      expect(warnSpy).toHaveBeenCalledWith(
        "[Aggregator] message.part.delta with unexpected shape, ignoring",
      );
      expect(onPartial).not.toHaveBeenCalled();
    });

    it("falls back to a generic message and warns when session.error carries a non-object error", async () => {
      const warnSpy = vi.spyOn(logger, "warn");
      const onSessionError = vi.fn();
      summaryAggregator.setOnSessionError(onSessionError);
      summaryAggregator.setSession("session-1");

      summaryAggregator.processEvent({
        type: "session.error",
        properties: {
          sessionID: "session-1",
          error: 42,
        },
      } as unknown as Event);

      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(onSessionError).toHaveBeenCalledWith("session-1", "Unknown session error", {
        interrupted: false,
      });
      expect(warnSpy).toHaveBeenCalled();
    });

    it("surfaces a string session.error with a warn instead of the generic fallback", async () => {
      const warnSpy = vi.spyOn(logger, "warn");
      const onSessionError = vi.fn();
      summaryAggregator.setOnSessionError(onSessionError);
      summaryAggregator.setSession("session-1");

      summaryAggregator.processEvent({
        type: "session.error",
        properties: {
          sessionID: "session-1",
          error: "upstream exploded",
        },
      } as unknown as Event);

      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(onSessionError).toHaveBeenCalledWith("session-1", "upstream exploded", {
        interrupted: false,
      });
      expect(warnSpy).toHaveBeenCalled();
    });

    it("passes a reasoning part without title keys to the thinking callback without a title", async () => {
      const onThinking = vi.fn();
      summaryAggregator.setOnThinking(onThinking);
      summaryAggregator.setSession("session-1");

      summaryAggregator.processEvent({
        type: "message.updated",
        properties: {
          info: {
            id: "message-no-title",
            sessionID: "session-1",
            role: "assistant",
            time: { created: Date.now() },
          },
        },
      } as unknown as Event);

      summaryAggregator.processEvent({
        type: "message.part.updated",
        properties: {
          part: {
            id: "part-reasoning-no-title",
            sessionID: "session-1",
            messageID: "message-no-title",
            type: "reasoning",
            text: "Just thinking",
            time: { start: Date.now() },
          },
        },
      } as unknown as Event);

      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(onThinking).toHaveBeenCalledWith({
        sessionId: "session-1",
        messageId: "message-no-title",
        isFirstUpdate: true,
        sections: [{ id: "part-reasoning-no-title", text: "Just thinking" }],
      });
    });

    it("does not crash when a completed tool part carries non-object metadata", () => {
      const onTool = vi.fn();
      summaryAggregator.setOnTool(onTool);
      summaryAggregator.setSession("session-1");

      summaryAggregator.processEvent({
        type: "message.part.updated",
        properties: {
          part: {
            id: "part-tool-weird-meta",
            sessionID: "session-1",
            messageID: "message-1",
            type: "tool",
            callID: "call-weird-meta",
            tool: "bash",
            state: {
              status: "completed",
              input: { command: "ls" },
              title: "ls",
              metadata: "not-an-object",
              time: { start: Date.now(), end: Date.now() },
            },
          },
        },
      } as unknown as Event);

      expect(onTool).toHaveBeenCalledTimes(1);
      expect(onTool).toHaveBeenCalledWith(
        expect.objectContaining({ callId: "call-weird-meta", tool: "bash" }),
      );
    });
  });
});
