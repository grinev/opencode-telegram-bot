import { describe, expect, it } from "vitest";
import {
  countTodos,
  formatTodoCounts,
  formatTodoItemLine,
  hasOpenTodos,
} from "../../../src/app/formatters/todo-progress-formatter.js";

describe("app/formatters/todo-progress-formatter", () => {
  it("counts unknown statuses as pending", () => {
    expect(
      countTodos([
        { content: "Completed", status: "completed" },
        { content: "In progress", status: "in_progress" },
        { content: "Pending", status: "pending" },
        { content: "Cancelled", status: "cancelled" },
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

  it("considers in-progress and pending todos open", () => {
    expect(hasOpenTodos({ completed: 3, inProgress: 0, pending: 0 })).toBe(false);
    expect(hasOpenTodos({ completed: 3, inProgress: 0, pending: 1 })).toBe(true);
    expect(hasOpenTodos({ completed: 3, inProgress: 1, pending: 0 })).toBe(true);
  });

  it("formats todo content with the status marker", () => {
    expect(formatTodoItemLine({ content: "Write *tests*", status: "in_progress" })).toBe(
      "🔄 Write *tests*",
    );
  });

  it("uses pending marker for statuses other than completed or in progress", () => {
    expect(formatTodoItemLine({ content: "Review output", status: "cancelled" })).toBe(
      "🔲 Review output",
    );
  });
});
