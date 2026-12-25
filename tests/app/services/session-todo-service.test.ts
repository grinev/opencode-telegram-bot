import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readSessionTodos } from "../../../src/app/services/session-todo-service.js";

const mocked = vi.hoisted(() => ({
  todo: vi.fn(),
  warn: vi.fn(),
}));

vi.mock("../../../src/opencode/client.js", () => ({
  opencodeClient: { session: { todo: mocked.todo } },
}));
vi.mock("../../../src/utils/logger.js", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: mocked.warn, error: vi.fn() },
}));

describe("readSessionTodos", () => {
  beforeEach(() => {
    mocked.todo.mockReset();
    mocked.warn.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns only the todo fields used downstream and passes the session directory", async () => {
    mocked.todo.mockResolvedValue({
      data: [{ id: "todo-1", content: "Implement", status: "in_progress", priority: "high" }],
      error: undefined,
    });

    const result = await readSessionTodos({ id: "ses-1", directory: "D:/repo" });

    expect(result).toEqual([{ content: "Implement", status: "in_progress" }]);
    expect(mocked.todo).toHaveBeenCalledExactlyOnceWith(
      {
        sessionID: "ses-1",
        directory: "D:/repo",
      },
      { signal: expect.any(AbortSignal) },
    );
  });

  it("returns an empty list when the client has no todos", async () => {
    mocked.todo.mockResolvedValue({ data: [], error: undefined });

    expect(await readSessionTodos({ id: "ses-1" })).toEqual([]);
  });

  it("returns null and logs the session ID when the client returns an error", async () => {
    const error = new Error("offline");
    mocked.todo.mockResolvedValue({ data: undefined, error });

    expect(await readSessionTodos({ id: "ses-1" })).toBeNull();
    expect(mocked.warn).toHaveBeenCalledWith(expect.stringContaining("ses-1"), error);
  });

  it("returns null and logs the session ID when the client throws", async () => {
    const error = new Error("offline");
    mocked.todo.mockRejectedValue(error);

    expect(await readSessionTodos({ id: "ses-1" })).toBeNull();
    expect(mocked.warn).toHaveBeenCalledWith(expect.stringContaining("ses-1"), error);
  });

  it("returns null and logs when the client call does not finish within five seconds", async () => {
    vi.useFakeTimers();
    mocked.todo.mockReturnValue(new Promise(() => {}));
    const pending = Symbol("pending");
    const resultPromise = readSessionTodos({ id: "ses-1" });

    await vi.advanceTimersByTimeAsync(5_000);
    const result = await Promise.race([resultPromise, Promise.resolve(pending)]);

    expect(result).toBeNull();
    expect(mocked.warn).toHaveBeenCalledWith(
      expect.stringContaining("ses-1"),
    );
    expect(vi.getTimerCount()).toBe(0);
  });
});
