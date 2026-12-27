import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ScheduledOnceTask } from "../../../src/app/types/scheduled-task.js";
import { t } from "../../../src/i18n/index.js";

const mocked = vi.hoisted(() => ({
  createMock: vi.fn(),
  promptAsyncMock: vi.fn(),
  messagesMock: vi.fn(),
  statusMock: vi.fn(),
  abortMock: vi.fn(),
  deleteMock: vi.fn(),
  questionListMock: vi.fn(),
  questionRejectMock: vi.fn(),
  permissionListMock: vi.fn(),
  permissionReplyMock: vi.fn(),
  cleanupIgnoresMock: vi.fn(),
  registerIgnoreMock: vi.fn(),
  markDeletedMock: vi.fn(),
  loggerWarnMock: vi.fn(),
  checkFolderPresenceMock: vi.fn(),
}));

vi.mock("../../../src/app/services/folder-presence-service.js", () => ({
  checkFolderPresence: mocked.checkFolderPresenceMock,
}));

vi.mock("../../../src/opencode/client.js", () => ({
  opencodeClient: {
    session: {
      create: mocked.createMock,
      promptAsync: mocked.promptAsyncMock,
      messages: mocked.messagesMock,
      status: mocked.statusMock,
      abort: mocked.abortMock,
      delete: mocked.deleteMock,
    },
    question: {
      list: mocked.questionListMock,
      reject: mocked.questionRejectMock,
    },
    permission: {
      list: mocked.permissionListMock,
      reply: mocked.permissionReplyMock,
    },
  },
}));

vi.mock("../../../src/config.js", () => ({
  config: {
    bot: {
      scheduledTaskExecutionTimeoutMinutes: 120,
    },
  },
}));

vi.mock("../../../src/utils/logger.js", () => ({
  logger: {
    warn: mocked.loggerWarnMock,
    info: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock("../../../src/app/services/scheduled-task-session-ignore-service.js", () => ({
  cleanupScheduledTaskSessionIgnores: mocked.cleanupIgnoresMock,
  registerScheduledTaskSessionIgnore: mocked.registerIgnoreMock,
  markScheduledTaskSessionDeleted: mocked.markDeletedMock,
}));

function createTask(partial: Partial<ScheduledOnceTask> = {}): ScheduledOnceTask {
  return {
    id: "task-1",
    kind: "once",
    projectId: "project-1",
    projectWorktree: "D:\\Projects\\Repo",
    agent: "build",
    model: {
      providerID: "openai",
      modelID: "gpt-5",
      variant: "default",
    },
    scheduleText: "tomorrow at 12:00",
    scheduleSummary: "Tomorrow at 12:00",
    timezone: "UTC",
    runAt: "2026-03-16T10:00:00.000Z",
    prompt: "Send report",
    createdAt: "2026-03-16T09:00:00.000Z",
    nextRunAt: "2026-03-16T10:00:00.000Z",
    lastRunAt: null,
    runCount: 0,
    lastStatus: "idle",
    lastError: null,
    ...partial,
  };
}

function mockTemporarySession(): void {
  mocked.createMock.mockResolvedValueOnce({
    data: { id: "session-1", directory: "D:\\Projects\\Repo", title: "Scheduled task run" },
    error: null,
  });
  mocked.promptAsyncMock.mockResolvedValueOnce({ data: undefined, error: null });
}

function createAssistantMessage(
  text: string,
  options: {
    completed?: boolean;
    error?: unknown;
    summary?: boolean;
    finish?: string;
    stepFinishReason?: string;
    parts?: Array<Record<string, unknown>>;
  } = {},
) {
  const generatedParts: Array<Record<string, unknown>> = [];
  if (text) {
    generatedParts.push({
      id: "part-1",
      sessionID: "session-1",
      messageID: "assistant-1",
      type: "text",
      text,
    });
  }
  if (options.stepFinishReason) {
    generatedParts.push({
      id: "finish-1",
      sessionID: "session-1",
      messageID: "assistant-1",
      type: "step-finish",
      reason: options.stepFinishReason,
      cost: 0,
      tokens: {
        input: 0,
        output: 0,
        reasoning: 0,
        cache: { read: 0, write: 0 },
      },
    });
  }

  return {
    info: {
      id: "assistant-1",
      sessionID: "session-1",
      role: "assistant" as const,
      time: options.completed
        ? { created: Date.now(), completed: Date.now() }
        : { created: Date.now() },
      parentID: "user-1",
      modelID: "gpt-5",
      providerID: "openai",
      mode: "default",
      agent: "build",
      path: { cwd: "D:\\Projects\\Repo", root: "D:\\Projects\\Repo" },
      cost: 0,
      tokens: {
        input: 0,
        output: 0,
        reasoning: 0,
        cache: { read: 0, write: 0 },
      },
      error: options.error,
      summary: options.summary,
      finish: options.finish,
    },
    parts: options.parts ?? generatedParts,
  };
}

describe("app/services/scheduled-task-executor-service", () => {
  beforeEach(() => {
    mocked.createMock.mockReset();
    mocked.promptAsyncMock.mockReset();
    mocked.messagesMock.mockReset();
    mocked.statusMock.mockReset();
    mocked.abortMock.mockReset();
    mocked.deleteMock.mockReset();
    mocked.questionListMock.mockReset();
    mocked.questionRejectMock.mockReset();
    mocked.permissionListMock.mockReset();
    mocked.permissionReplyMock.mockReset();
    mocked.cleanupIgnoresMock.mockReset();
    mocked.registerIgnoreMock.mockReset();
    mocked.markDeletedMock.mockReset();
    mocked.loggerWarnMock.mockReset();
    mocked.questionListMock.mockResolvedValue({ data: [], error: null });
    mocked.questionRejectMock.mockResolvedValue({ data: true, error: null });
    mocked.permissionListMock.mockResolvedValue({ data: [], error: null });
    mocked.permissionReplyMock.mockResolvedValue({ data: true, error: null });
    mocked.abortMock.mockResolvedValue({ data: true, error: null });
    mocked.deleteMock.mockResolvedValue({ data: true, error: null });
    mocked.cleanupIgnoresMock.mockResolvedValue(0);
    mocked.registerIgnoreMock.mockResolvedValue(undefined);
    mocked.checkFolderPresenceMock.mockReset().mockResolvedValue("present");
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("starts scheduled task with promptAsync and polls until the assistant reply completes", async () => {
    const { executeScheduledTask } = await import("../../../src/app/services/scheduled-task-executor-service.js");

    mocked.createMock.mockResolvedValueOnce({
      data: { id: "session-1", directory: "D:\\Projects\\Repo", title: "Scheduled task run" },
      error: null,
    });
    mocked.promptAsyncMock.mockResolvedValueOnce({ data: undefined, error: null });
    mocked.messagesMock.mockResolvedValueOnce({ data: [], error: null }).mockResolvedValueOnce({
      data: [createAssistantMessage("Finished successfully", { completed: true })],
      error: null,
    });
    mocked.statusMock.mockResolvedValueOnce({
      data: { "session-1": { type: "busy" } },
      error: null,
    });

    vi.useFakeTimers();

    const resultPromise = executeScheduledTask(createTask());

    await vi.advanceTimersByTimeAsync(2000);

    await expect(resultPromise).resolves.toMatchObject({
      taskId: "task-1",
      status: "success",
      resultText: "Finished successfully",
      errorMessage: null,
    });
    expect(mocked.promptAsyncMock).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionID: "session-1",
        directory: "D:\\Projects\\Repo",
        agent: "build",
        variant: "default",
      }),
    );
    expect(mocked.statusMock).toHaveBeenCalledTimes(1);
    expect(mocked.messagesMock).toHaveBeenCalledTimes(2);
    expect(mocked.cleanupIgnoresMock).toHaveBeenCalledTimes(1);
    expect(mocked.registerIgnoreMock).toHaveBeenCalledWith("session-1");
    expect(mocked.deleteMock).toHaveBeenCalledWith({ sessionID: "session-1" });
    expect(mocked.markDeletedMock).toHaveBeenCalledWith("session-1");
  });

  it("fails the run with the folder-gone reason and creates no session when the folder is gone", async () => {
    mocked.checkFolderPresenceMock.mockResolvedValue("missing");
    const { executeScheduledTask } = await import("../../../src/app/services/scheduled-task-executor-service.js");

    const result = await executeScheduledTask(createTask());

    expect(mocked.checkFolderPresenceMock).toHaveBeenCalledWith("D:\\Projects\\Repo");
    expect(result).toMatchObject({
      taskId: "task-1",
      status: "error",
      errorMessage: t("task.run.error.folder_missing", { path: "D:\\Projects\\Repo" }),
    });
    expect(mocked.createMock).not.toHaveBeenCalled();
    expect(mocked.promptAsyncMock).not.toHaveBeenCalled();
  });

  it("runs as usual when the folder's presence is unknown", async () => {
    mocked.checkFolderPresenceMock.mockResolvedValue("unknown");
    mocked.createMock.mockResolvedValue({ data: null, error: new Error("create failed") });
    const { executeScheduledTask } = await import("../../../src/app/services/scheduled-task-executor-service.js");

    const result = await executeScheduledTask(createTask());

    expect(mocked.createMock).toHaveBeenCalled();
    expect(result).toMatchObject({ status: "error", errorMessage: "create failed" });
  });

  it("passes the task's stored agent to promptAsync", async () => {
    const { executeScheduledTask } = await import("../../../src/app/services/scheduled-task-executor-service.js");

    mocked.createMock.mockResolvedValueOnce({
      data: { id: "session-1", directory: "D:\\Projects\\Repo", title: "Scheduled task run" },
      error: null,
    });
    mocked.promptAsyncMock.mockResolvedValueOnce({ data: undefined, error: null });
    mocked.messagesMock.mockResolvedValueOnce({
      data: [createAssistantMessage("Done", { completed: true })],
      error: null,
    });

    await expect(executeScheduledTask(createTask({ agent: "plan" }))).resolves.toMatchObject({
      status: "success",
      resultText: "Done",
      errorMessage: null,
    });
    expect(mocked.promptAsyncMock).toHaveBeenCalledWith(
      expect.objectContaining({ agent: "plan" }),
    );
  });

  it("re-reads messages after idle before returning the assistant result", async () => {
    const { executeScheduledTask } = await import("../../../src/app/services/scheduled-task-executor-service.js");

    mocked.createMock.mockResolvedValueOnce({
      data: { id: "session-1", directory: "D:\\Projects\\Repo", title: "Scheduled task run" },
      error: null,
    });
    mocked.promptAsyncMock.mockResolvedValueOnce({ data: undefined, error: null });
    mocked.messagesMock
      .mockResolvedValueOnce({
        data: [createAssistantMessage("Partial output")],
        error: null,
      })
      .mockResolvedValueOnce({
        data: [createAssistantMessage("Final completed output", { completed: true })],
        error: null,
      });
    mocked.statusMock.mockResolvedValueOnce({
      data: { "session-1": { type: "idle" } },
      error: null,
    });

    await expect(executeScheduledTask(createTask())).resolves.toMatchObject({
      status: "success",
      resultText: "Final completed output",
      errorMessage: null,
    });
    expect(mocked.messagesMock).toHaveBeenCalledTimes(2);
  });

  it("returns a helpful timeout message when promptAsync fails with timeout", async () => {
    const { executeScheduledTask } = await import("../../../src/app/services/scheduled-task-executor-service.js");

    mocked.createMock.mockResolvedValueOnce({
      data: { id: "session-1", directory: "D:\\Projects\\Repo", title: "Scheduled task run" },
      error: null,
    });
    mocked.promptAsyncMock.mockResolvedValueOnce({
      data: undefined,
      error: new Error("Request timed out after 300000ms"),
    });

    await expect(executeScheduledTask(createTask())).resolves.toMatchObject({
      status: "error",
      resultText: null,
      errorMessage: expect.stringContaining("https://opencode.ai/docs/config/#models"),
    });
    expect(mocked.messagesMock).not.toHaveBeenCalled();
    expect(mocked.deleteMock).toHaveBeenCalledWith({ sessionID: "session-1" });
  });

  it("returns a helpful timeout message when assistant result contains a timeout error", async () => {
    const { executeScheduledTask } = await import("../../../src/app/services/scheduled-task-executor-service.js");

    mocked.createMock.mockResolvedValueOnce({
      data: { id: "session-1", directory: "D:\\Projects\\Repo", title: "Scheduled task run" },
      error: null,
    });
    mocked.promptAsyncMock.mockResolvedValueOnce({ data: undefined, error: null });
    mocked.messagesMock.mockResolvedValueOnce({
      data: [
        createAssistantMessage("", {
          completed: true,
          error: { name: "APIError", data: { message: "Model request timed out" } },
        }),
      ],
      error: null,
    });

    await expect(executeScheduledTask(createTask())).resolves.toMatchObject({
      status: "error",
      resultText: null,
      errorMessage: expect.stringContaining("Check OpenCode model timeout settings"),
    });
  });

  it("fails when execution stays busy beyond the bot polling deadline", async () => {
    const { executeScheduledTask } = await import("../../../src/app/services/scheduled-task-executor-service.js");

    mocked.createMock.mockResolvedValueOnce({
      data: { id: "session-1", directory: "D:\\Projects\\Repo", title: "Scheduled task run" },
      error: null,
    });
    mocked.promptAsyncMock.mockResolvedValueOnce({ data: undefined, error: null });
    mocked.messagesMock.mockResolvedValue({ data: [], error: null });
    mocked.statusMock.mockResolvedValue({
      data: { "session-1": { type: "busy" } },
      error: null,
    });

    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-16T10:00:00.000Z"));

    const resultPromise = executeScheduledTask(createTask());

    await vi.advanceTimersByTimeAsync(2 * 60 * 60 * 1000 + 2000);

    await expect(resultPromise).resolves.toMatchObject({
      status: "error",
      resultText: null,
      errorMessage: "Scheduled task exceeded bot execution timeout after 120 minutes.",
    });
    expect(mocked.deleteMock).toHaveBeenCalledWith({ sessionID: "session-1" });
  });

  it("waits through startup before the server registers the session as active", async () => {
    const { executeScheduledTask } = await import("../../../src/app/services/scheduled-task-executor-service.js");

    mocked.createMock.mockResolvedValueOnce({
      data: { id: "session-1", directory: "D:\\Projects\\Repo", title: "Scheduled task run" },
      error: null,
    });
    mocked.promptAsyncMock.mockResolvedValueOnce({ data: undefined, error: null });

    mocked.messagesMock.mockResolvedValue({
      data: [createAssistantMessage("Started late but finished", { completed: true })],
      error: null,
    });
    for (let index = 0; index < 7; index += 1) {
      mocked.messagesMock.mockResolvedValueOnce({ data: [], error: null });
    }

    mocked.statusMock.mockResolvedValue({
      data: { "session-1": { type: "busy" } },
      error: null,
    });
    mocked.statusMock
      .mockResolvedValueOnce({ data: {}, error: null })
      .mockResolvedValueOnce({ data: {}, error: null })
      .mockResolvedValueOnce({ data: {}, error: null });

    vi.useFakeTimers();

    const resultPromise = executeScheduledTask(createTask());

    await vi.advanceTimersByTimeAsync(12000);

    await expect(resultPromise).resolves.toMatchObject({
      taskId: "task-1",
      status: "success",
      resultText: "Started late but finished",
      errorMessage: null,
    });
    expect(mocked.statusMock.mock.calls.length).toBeGreaterThan(3);
    expect(mocked.loggerWarnMock).not.toHaveBeenCalledWith(
      expect.stringContaining("Scheduled task finished without a completed assistant response"),
    );
    expect(mocked.deleteMock).toHaveBeenCalledWith({ sessionID: "session-1" });
  });

  it("treats an empty completed assistant reply as an execution error", async () => {
    const { executeScheduledTask } = await import("../../../src/app/services/scheduled-task-executor-service.js");

    mocked.createMock.mockResolvedValueOnce({
      data: { id: "session-1", directory: "D:\\Projects\\Repo", title: "Scheduled task run" },
      error: null,
    });
    mocked.promptAsyncMock.mockResolvedValueOnce({ data: undefined, error: null });
    mocked.messagesMock.mockResolvedValue({
      data: [createAssistantMessage("", { completed: true, stepFinishReason: "stop" })],
      error: null,
    });

    vi.useFakeTimers();

    const resultPromise = executeScheduledTask(createTask());

    await vi.advanceTimersByTimeAsync(1500);

    await expect(resultPromise).resolves.toMatchObject({
      status: "error",
      resultText: null,
      errorMessage: "Scheduled task returned an empty assistant response",
    });
    expect(mocked.messagesMock).toHaveBeenCalledTimes(4);
    expect(mocked.deleteMock).not.toHaveBeenCalled();
    expect(mocked.loggerWarnMock).toHaveBeenCalledWith(
      "[ScheduledTaskExecutor] Empty completed assistant response diagnostics",
      expect.objectContaining({
        taskId: "task-1",
        sessionId: "session-1",
        directory: "D:\\Projects\\Repo",
        readCount: 4,
        assistantMessage: expect.objectContaining({
          completed: true,
          summary: false,
          finish: "stop",
          parts: [expect.objectContaining({ type: "step-finish", reason: "stop" })],
        }),
      }),
    );
    expect(mocked.loggerWarnMock).toHaveBeenCalledWith(
      expect.stringContaining("Keeping temporary session for inspection"),
    );
  });

  it("re-reads an empty completed assistant reply before accepting late text", async () => {
    const { executeScheduledTask } = await import("../../../src/app/services/scheduled-task-executor-service.js");

    mocked.createMock.mockResolvedValueOnce({
      data: { id: "session-1", directory: "D:\\Projects\\Repo", title: "Scheduled task run" },
      error: null,
    });
    mocked.promptAsyncMock.mockResolvedValueOnce({ data: undefined, error: null });
    mocked.messagesMock
      .mockResolvedValueOnce({
        data: [createAssistantMessage("", { completed: true })],
        error: null,
      })
      .mockResolvedValueOnce({
        data: [createAssistantMessage("", { completed: true })],
        error: null,
      })
      .mockResolvedValueOnce({
        data: [createAssistantMessage("", { completed: true })],
        error: null,
      })
      .mockResolvedValueOnce({
        data: [createAssistantMessage("Late completed output", { completed: true })],
        error: null,
      });

    vi.useFakeTimers();

    const resultPromise = executeScheduledTask(createTask());

    await vi.advanceTimersByTimeAsync(1500);

    await expect(resultPromise).resolves.toMatchObject({
      status: "success",
      resultText: "Late completed output",
      errorMessage: null,
    });
    expect(mocked.messagesMock).toHaveBeenCalledTimes(4);
    expect(mocked.deleteMock).toHaveBeenCalledWith({ sessionID: "session-1" });
  });

  it("waits for the final assistant response after completed tool-call turns", async () => {
    const { executeScheduledTask } = await import("../../../src/app/services/scheduled-task-executor-service.js");

    const toolCallTurn = createAssistantMessage("", {
      completed: true,
      stepFinishReason: "tool-calls",
    });

    mocked.createMock.mockResolvedValueOnce({
      data: { id: "session-1", directory: "D:\\Projects\\Repo", title: "Scheduled task run" },
      error: null,
    });
    mocked.promptAsyncMock.mockResolvedValueOnce({ data: undefined, error: null });
    mocked.messagesMock
      .mockResolvedValueOnce({ data: [toolCallTurn], error: null })
      .mockResolvedValueOnce({ data: [toolCallTurn], error: null })
      .mockResolvedValueOnce({ data: [toolCallTurn], error: null })
      .mockResolvedValueOnce({ data: [toolCallTurn], error: null })
      .mockResolvedValueOnce({
        data: [
          toolCallTurn,
          createAssistantMessage("SCHEDULED_TASK_FINAL_OK", {
            completed: true,
            stepFinishReason: "stop",
          }),
        ],
        error: null,
      });
    mocked.statusMock.mockResolvedValue({
      data: { "session-1": { type: "busy" } },
      error: null,
    });

    vi.useFakeTimers();

    const resultPromise = executeScheduledTask(createTask());

    await vi.advanceTimersByTimeAsync(8000);

    await expect(resultPromise).resolves.toMatchObject({
      status: "success",
      resultText: "SCHEDULED_TASK_FINAL_OK",
      errorMessage: null,
    });
    expect(mocked.messagesMock).toHaveBeenCalledTimes(5);
    expect(mocked.statusMock).toHaveBeenCalledTimes(4);
    expect(mocked.deleteMock).toHaveBeenCalledWith({ sessionID: "session-1" });
    expect(mocked.loggerWarnMock).not.toHaveBeenCalledWith(
      "[ScheduledTaskExecutor] Empty completed assistant response diagnostics",
      expect.anything(),
    );
  });

  it("ignores technical summary assistant messages when finding the scheduled task result", async () => {
    const { executeScheduledTask } = await import("../../../src/app/services/scheduled-task-executor-service.js");

    mocked.createMock.mockResolvedValueOnce({
      data: { id: "session-1", directory: "D:\\Projects\\Repo", title: "Scheduled task run" },
      error: null,
    });
    mocked.promptAsyncMock.mockResolvedValueOnce({ data: undefined, error: null });
    mocked.messagesMock.mockResolvedValueOnce({
      data: [
        createAssistantMessage("Real scheduled result", { completed: true }),
        createAssistantMessage("", { completed: true, summary: true }),
      ],
      error: null,
    });

    await expect(executeScheduledTask(createTask())).resolves.toMatchObject({
      status: "success",
      resultText: "Real scheduled result",
      errorMessage: null,
    });
    expect(mocked.deleteMock).toHaveBeenCalledWith({ sessionID: "session-1" });
  });

  it("fails, rejects, aborts, and cleans up when scheduled task asks a question", async () => {
    const { executeScheduledTask } =
      await import("../../../src/app/services/scheduled-task-executor-service.js");

    mockTemporarySession();
    mocked.questionListMock.mockResolvedValueOnce({
      data: [
        {
          id: "question-1",
          sessionID: "session-1",
          questions: [
            {
              header: "Settings",
              question: "Which timeout strategies should I use?",
              multiple: true,
              options: [{ label: "Retry", description: "Try again" }, { label: "Skip" }],
            },
            { header: "Continue?", question: "Continue?", options: [] },
          ],
        },
      ],
      error: null,
    });
    mocked.permissionListMock.mockResolvedValueOnce({
      data: [{ id: "permission-1", sessionID: "session-1", permission: "edit", patterns: [] }],
      error: null,
    });

    const errorMessage = [
      t("task.run.error.interactive_question"),
      "",
      `1. [${t("task.run.error.question_multi_select")}] Which timeout strategies should I use? (Settings)`,
      "  - Retry — Try again",
      "  - Skip",
      "2. Continue?",
    ].join("\n");

    await expect(executeScheduledTask(createTask())).resolves.toMatchObject({
      status: "error",
      resultText: null,
      errorMessage,
    });
    expect(mocked.loggerWarnMock).toHaveBeenCalledWith(
      "[ScheduledTaskExecutor] Scheduled task requested interactive action",
      expect.objectContaining({ kind: "question", questionCount: 2, message: errorMessage }),
    );
    expect(mocked.questionRejectMock).toHaveBeenCalledWith({
      requestID: "question-1",
      directory: "D:\\Projects\\Repo",
    });
    expect(mocked.permissionReplyMock).not.toHaveBeenCalled();
    expect(mocked.abortMock).toHaveBeenCalledWith({
      sessionID: "session-1",
      directory: "D:\\Projects\\Repo",
    });
    expect(mocked.deleteMock).toHaveBeenCalledWith({ sessionID: "session-1" });
    expect(mocked.messagesMock).not.toHaveBeenCalled();
  });

  it("fails, rejects, aborts, and cleans up when scheduled task asks permission", async () => {
    const { executeScheduledTask } =
      await import("../../../src/app/services/scheduled-task-executor-service.js");

    mockTemporarySession();
    mocked.permissionListMock.mockResolvedValueOnce({
      data: [
        {
          id: "permission-1",
          sessionID: "session-1",
          permission: "edit",
          patterns: ["src/index.ts", "*_{literal}", "notes.txt "],
          metadata: { private: "NOT FOR THE LOG OR CHAT" },
          always: [],
        },
      ],
      error: null,
    });

    const errorMessage = [
      t("task.run.error.interactive_permission"),
      "",
      "edit",
      "  - src/index.ts",
      "  - *_{literal}",
      "  - notes.txt ",
    ].join("\n");
    await expect(executeScheduledTask(createTask())).resolves.toMatchObject({
      status: "error",
      resultText: null,
      errorMessage,
    });
    expect(mocked.loggerWarnMock).toHaveBeenCalledWith(
      "[ScheduledTaskExecutor] Scheduled task requested interactive action",
      {
        taskId: "task-1",
        sessionId: "session-1",
        directory: "D:\\Projects\\Repo",
        kind: "permission",
        requestId: "permission-1",
        message: errorMessage,
      },
    );
    expect(mocked.permissionReplyMock).toHaveBeenCalledWith({
      requestID: "permission-1",
      directory: "D:\\Projects\\Repo",
      reply: "reject",
      message: "Scheduled task cannot continue because it requires interactive permission.",
    });
    expect(mocked.abortMock).toHaveBeenCalledWith({
      sessionID: "session-1",
      directory: "D:\\Projects\\Repo",
    });
    expect(mocked.deleteMock).toHaveBeenCalledWith({ sessionID: "session-1" });
    expect(mocked.messagesMock).not.toHaveBeenCalled();
  });

  it.each([
    { kind: "question", payload: { questions: [] }, details: "" },
    { kind: "question", payload: { questions: { question: "Not a list" } }, details: "" },
    {
      kind: "question",
      payload: {
        questions: [
          null,
          { question: "What's next?", options: [null, { label: "Wait", description: 42 }] },
        ],
      },
      details: "\n\n1. What's next?\n  - Wait",
    },
    {
      kind: "permission",
      payload: { permission: "edit", patterns: "not a list" },
      details: "\n\nedit",
    },
    { kind: "permission", payload: { permission: null, patterns: [42, " "] }, details: "" },
  ] as const)("handles incomplete $kind details ($details)", async ({ kind, payload, details }) => {
    const { executeScheduledTask } =
      await import("../../../src/app/services/scheduled-task-executor-service.js");
    mockTemporarySession();
    const listMock = kind === "question" ? mocked.questionListMock : mocked.permissionListMock;
    listMock.mockResolvedValueOnce({
      data: [{ id: "request-1", sessionID: "session-1", ...payload }],
      error: null,
    });

    const baseMessage = t(
      kind === "question"
        ? "task.run.error.interactive_question"
        : "task.run.error.interactive_permission",
    );
    await expect(executeScheduledTask(createTask())).resolves.toMatchObject({
      status: "error",
      errorMessage: baseMessage + details,
    });
    expect(mocked.deleteMock).toHaveBeenCalledWith({ sessionID: "session-1" });
  });

  it("bounds oversized question details before returning and logging the error", async () => {
    const { executeScheduledTask } =
      await import("../../../src/app/services/scheduled-task-executor-service.js");
    mockTemporarySession();
    mocked.questionListMock.mockResolvedValueOnce({
      data: [
        {
          id: "question-1",
          sessionID: "session-1",
          questions: [{ question: "Proceed?", options: [{ label: "🧪".repeat(3000) }] }],
        },
      ],
      error: null,
    });

    const { errorMessage } = await executeScheduledTask(createTask());
    const message = errorMessage ?? "";
    expect(message).toContain(`${t("task.run.error.interactive_question")}\n\n1. Proceed?\n  - 🧪`);
    expect(message.endsWith("...")).toBe(true);
    expect(message.length).toBeLessThanOrEqual(4096);
    expect(Buffer.from(message, "utf8").toString("utf8")).toBe(message);
    expect(mocked.loggerWarnMock).toHaveBeenCalledWith(
      "[ScheduledTaskExecutor] Scheduled task requested interactive action",
      expect.objectContaining({ message }),
    );
  });

  it("ignores pending interactive requests for other sessions", async () => {
    const { executeScheduledTask } = await import("../../../src/app/services/scheduled-task-executor-service.js");

    mocked.createMock.mockResolvedValueOnce({
      data: { id: "session-1", directory: "D:\\Projects\\Repo", title: "Scheduled task run" },
      error: null,
    });
    mocked.promptAsyncMock.mockResolvedValueOnce({ data: undefined, error: null });
    mocked.questionListMock.mockResolvedValueOnce({
      data: [
        {
          id: "question-1",
          sessionID: "other-session",
          questions: [{ header: "Choice", question: "Continue?", options: [] }],
        },
      ],
      error: null,
    });
    mocked.permissionListMock.mockResolvedValueOnce({
      data: [
        {
          id: "permission-1",
          sessionID: "other-session",
          permission: "edit",
          patterns: ["src/index.ts"],
          metadata: {},
          always: [],
        },
      ],
      error: null,
    });
    mocked.messagesMock.mockResolvedValueOnce({
      data: [createAssistantMessage("Done", { completed: true })],
      error: null,
    });

    await expect(executeScheduledTask(createTask())).resolves.toMatchObject({
      status: "success",
      resultText: "Done",
      errorMessage: null,
    });
    expect(mocked.questionRejectMock).not.toHaveBeenCalled();
    expect(mocked.permissionReplyMock).not.toHaveBeenCalled();
    expect(mocked.abortMock).not.toHaveBeenCalled();
    expect(mocked.deleteMock).toHaveBeenCalledWith({ sessionID: "session-1" });
  });

  it("keeps the successful result even if temporary session cleanup fails", async () => {
    const { executeScheduledTask } = await import("../../../src/app/services/scheduled-task-executor-service.js");

    mocked.createMock.mockResolvedValueOnce({
      data: { id: "session-1", directory: "D:\\Projects\\Repo", title: "Scheduled task run" },
      error: null,
    });
    mocked.promptAsyncMock.mockResolvedValueOnce({ data: undefined, error: null });
    mocked.messagesMock.mockResolvedValueOnce({
      data: [createAssistantMessage("All good", { completed: true })],
      error: null,
    });
    mocked.deleteMock.mockRejectedValueOnce(new Error("cleanup failed"));

    await expect(executeScheduledTask(createTask())).resolves.toMatchObject({
      status: "success",
      resultText: "All good",
      errorMessage: null,
    });
    expect(mocked.loggerWarnMock).toHaveBeenCalledWith(
      expect.stringContaining("Failed to delete temporary session"),
      expect.any(Error),
    );
    expect(mocked.markDeletedMock).not.toHaveBeenCalled();
  });
});
