import { describe, expect, it } from "vitest";
import {
  countTodos,
  formatTodoCounts,
  formatTodoItemLine,
  isOpenTodo,
} from "../../../src/app/formatters/todo-progress-formatter.js";

describe("app/formatters/todo-progress-formatter", () => {
  it("excludes cancelled todos from the counts and counts unknown statuses as pending", () => {
    expect(
      countTodos([
        { content: "Completed", status: "completed" },
        { content: "In progress", status: "in_progress" },
        { content: "Pending", status: "pending" },
        { content: "Cancelled", status: "cancelled" },
        { content: "Unknown", status: "unknown" },
      ]),
    ).toEqual({ completed: 1, inProgress: 1, pending: 2 });
  });

  it("formats all counts, including zeros", () => {
    expect(formatTodoCounts({ completed: 0, inProgress: 1, pending: 4 })).toBe(
      "✅ 0 · 🔄 1 · 🔲 4",
    );
    expect(formatTodoCounts({ completed: 0, inProgress: 0, pending: 0 })).toBe(
      "✅ 0 · 🔄 0 · 🔲 0",
    );
  });

  it("considers completed and cancelled todos closed", () => {
    expect(isOpenTodo({ content: "First", status: "completed" })).toBe(false);
    expect(isOpenTodo({ content: "Second", status: "cancelled" })).toBe(false);
    expect(isOpenTodo({ content: "Third", status: "pending" })).toBe(true);
    expect(isOpenTodo({ content: "Fourth", status: "in_progress" })).toBe(true);
  });

  it("formats todo content with the status marker", () => {
    expect(formatTodoItemLine({ content: "Write *tests*", status: "in_progress" })).toBe(
      "🔄 Write *tests*",
    );
  });

  it("uses a separate marker for cancelled todos", () => {
    expect(formatTodoItemLine({ content: "Review output", status: "cancelled" })).toBe(
      "❌ Review output",
    );
  });
});
