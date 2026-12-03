import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocked = vi.hoisted(() => ({
  getCurrentSession: vi.fn<
    () => { id: string; title: string; directory: string } | undefined
  >(() => undefined),
  getDeleteCompactProgressOnFinish: vi.fn(() => false),
  getOutputMode: vi.fn(() => "compact"),
  getShowAssistantRunFooter: vi.fn(() => true),
  readSessionTodos: vi.fn<
    (session: { id: string; directory?: string }) =>
      Promise<Array<{ content: string; status: string }> | null>
  >(),
}));

vi.mock("../../../../src/app/stores/settings-store.js", () => ({
  getCurrentSession: mocked.getCurrentSession,
  getDeleteCompactProgressOnFinish: mocked.getDeleteCompactProgressOnFinish,
  getOutputMode: mocked.getOutputMode,
  getShowAssistantRunFooter: mocked.getShowAssistantRunFooter,
}));

vi.mock("../../../../src/app/services/session-todo-service.js", () => ({
  readSessionTodos: mocked.readSessionTodos,
}));

const { closeForegroundRun } = await import(
  "../../../../src/bot/events/handlers/run-close.js"
);

const FOOTER_WITHOUT_TODOS = "🛠️ Build · 🧠 openai/gpt-5 · 🕒 1s";

function createCompletedRun(overrides: Record<string, unknown> = {}) {
  return {
    hasCompletedResponse: true,
    suppressFooter: false,
    actualAgent: "build",
    configuredAgent: "build",
    actualProviderID: "openai",
    configuredProviderID: "openai",
    actualModelID: "gpt-5",
    configuredModelID: "gpt-5",
    startedAt: 0,
    steps: [],
    interrupted: false,
    ...overrides,
  } as never;
}

function createDeps() {
  const sendText = vi.fn().mockResolvedValue(undefined);
  const deps = {
    runtime: {
      toolMessageBatcher: { flushSession: vi.fn().mockResolvedValue(undefined) },
      toolCallStreamer: { breakSession: vi.fn().mockResolvedValue(undefined) },
      compactProgressStreamer: { finalize: vi.fn().mockResolvedValue(undefined) },
      delivery: { sendText },
    },
    policy: { isForegroundSession: vi.fn() },
    keyboardManager: {
      isInitialized: vi.fn(() => false),
      getKeyboard: vi.fn(),
    },
  } as never;

  return { deps, sendText };
}

describe("bot/events/handlers/run-close", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    mocked.getCurrentSession.mockReturnValue({
      id: "session-1",
      title: "Session",
      directory: "project-directory",
    });
    mocked.getDeleteCompactProgressOnFinish.mockReturnValue(false);
    mocked.getOutputMode.mockReturnValue("compact");
    mocked.getShowAssistantRunFooter.mockReturnValue(true);
    mocked.readSessionTodos.mockResolvedValue([]);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("appends counts for open todos to a completed assistant footer", async () => {
    mocked.readSessionTodos.mockResolvedValue([
      { content: "First", status: "completed" },
      { content: "Second", status: "in_progress" },
      { content: "Third", status: "pending" },
    ]);
    const { deps, sendText } = createDeps();

    await closeForegroundRun(deps, "session-1", {} as never, createCompletedRun(), "complete");

    expect(mocked.readSessionTodos).toHaveBeenCalledWith({
      id: "session-1",
      directory: "project-directory",
    });
    expect(sendText.mock.calls[0]?.[1]).toBe(
      "🛠️ Build · 🧠 openai/gpt-5 · 🕒 1s · ✅ 1 · 🔄 1 · 🔲 1",
    );
  });

  it("keeps the run duration measured before a slow todo lookup", async () => {
    let resolveLookupStarted!: () => void;
    const lookupStarted = new Promise<void>((resolve) => {
      resolveLookupStarted = resolve;
    });
    mocked.readSessionTodos.mockImplementation(async () => {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 3_000);
        resolveLookupStarted();
      });
      return [];
    });
    const { deps, sendText } = createDeps();

    const closePromise = closeForegroundRun(
      deps,
      "session-1",
      {} as never,
      createCompletedRun(),
      "complete",
    );
    await lookupStarted;
    await vi.advanceTimersByTimeAsync(3_000);
    await closePromise;

    expect(sendText.mock.calls[0]?.[1]).toBe(FOOTER_WITHOUT_TODOS);
  });

  it.each([
    {
      name: "all completed",
      todos: [{ content: "Finished", status: "completed" }],
    },
    { name: "empty", todos: [] },
    { name: "unavailable", todos: null },
  ])("keeps the existing footer when the todo list is $name", async ({ todos }) => {
    mocked.readSessionTodos.mockResolvedValue(todos);
    const { deps, sendText } = createDeps();

    await closeForegroundRun(deps, "session-1", {} as never, createCompletedRun(), "complete");

    expect(sendText.mock.calls[0]?.[1]).toBe(FOOTER_WITHOUT_TODOS);
  });

  it("does not reuse a different selected session's directory for the todo lookup", async () => {
    mocked.getCurrentSession.mockReturnValue({
      id: "session-2",
      title: "Other session",
      directory: "other-directory",
    });
    const { deps, sendText } = createDeps();

    await closeForegroundRun(deps, "session-1", {} as never, createCompletedRun(), "complete");

    expect(mocked.readSessionTodos).toHaveBeenCalledWith({ id: "session-1" });
    expect(sendText.mock.calls[0]?.[1]).toBe(FOOTER_WITHOUT_TODOS);
  });

  it("does not look up todos when the footer setting is disabled", async () => {
    mocked.getShowAssistantRunFooter.mockReturnValue(false);
    const { deps, sendText } = createDeps();

    await closeForegroundRun(deps, "session-1", {} as never, createCompletedRun(), "complete");

    expect(mocked.readSessionTodos).not.toHaveBeenCalled();
    expect(sendText).not.toHaveBeenCalled();
  });

  it("does not look up todos when the run produced no completed response", async () => {
    const { deps, sendText } = createDeps();

    await closeForegroundRun(
      deps,
      "session-1",
      {} as never,
      createCompletedRun({ hasCompletedResponse: false }),
      "complete",
    );

    expect(mocked.readSessionTodos).not.toHaveBeenCalled();
    expect(sendText).not.toHaveBeenCalled();
  });
});
