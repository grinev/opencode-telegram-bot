import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocked = vi.hoisted(() => ({
  getDeleteCompactProgressOnFinish: vi.fn(() => false),
  getOutputMode: vi.fn(() => "compact"),
  getShowAssistantRunFooter: vi.fn(() => true),
  readSessionTodos: vi.fn<
    (session: { id: string; directory?: string }) =>
      Promise<Array<{ content: string; status: string }> | null>
  >(),
}));

vi.mock("../../../../src/app/stores/settings-store.js", () => ({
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
    mocked.getDeleteCompactProgressOnFinish.mockReturnValue(false);
    mocked.getOutputMode.mockReturnValue("compact");
    mocked.getShowAssistantRunFooter.mockReturnValue(true);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("sends the footer without looking up open todos", async () => {
    mocked.readSessionTodos.mockResolvedValue([
      { content: "First", status: "completed" },
      { content: "Second", status: "in_progress" },
      { content: "Third", status: "pending" },
    ]);
    const { deps, sendText } = createDeps();

    await closeForegroundRun(deps, "session-1", {} as never, createCompletedRun(), "complete");

    expect(mocked.readSessionTodos).not.toHaveBeenCalled();
    expect(sendText.mock.calls[0]?.[1]).toBe("🛠️ Build · 🧠 openai/gpt-5 · 🕒 1s");
  });

  it("does not send a footer when the setting is disabled", async () => {
    mocked.getShowAssistantRunFooter.mockReturnValue(false);
    const { deps, sendText } = createDeps();

    await closeForegroundRun(deps, "session-1", {} as never, createCompletedRun(), "complete");

    expect(sendText).not.toHaveBeenCalled();
  });

  it("does not send a footer when the run produced no completed response", async () => {
    const { deps, sendText } = createDeps();

    await closeForegroundRun(
      deps,
      "session-1",
      {} as never,
      createCompletedRun({ hasCompletedResponse: false }),
      "complete",
    );

    expect(sendText).not.toHaveBeenCalled();
  });
});
