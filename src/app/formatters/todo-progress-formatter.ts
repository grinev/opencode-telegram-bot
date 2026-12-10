export interface TodoItem {
  content: string;
  status: string;
}

export interface TodoCounts {
  completed: number;
  inProgress: number;
  pending: number;
}

const TODO_MARKERS = {
  completed: "✅",
  inProgress: "🔄",
  pending: "🔲",
} as const;

export function countTodos(todos: readonly TodoItem[]): TodoCounts {
  const counts: TodoCounts = { completed: 0, inProgress: 0, pending: 0 };

  for (const todo of todos) {
    switch (todo.status) {
      case "completed":
        counts.completed += 1;
        break;
      case "in_progress":
        counts.inProgress += 1;
        break;
      default:
        counts.pending += 1;
        break;
    }
  }

  return counts;
}

export function hasOpenTodos(counts: TodoCounts): boolean {
  return counts.inProgress + counts.pending > 0;
}

export function formatTodoCounts(counts: TodoCounts): string {
  return `${TODO_MARKERS.completed} ${counts.completed} · ${TODO_MARKERS.inProgress} ${counts.inProgress} · ${TODO_MARKERS.pending} ${counts.pending}`;
}

export function formatTodoItemLine(todo: TodoItem): string {
  const marker =
    todo.status === "completed"
      ? TODO_MARKERS.completed
      : todo.status === "in_progress"
        ? TODO_MARKERS.inProgress
        : TODO_MARKERS.pending;

  return `${marker} ${todo.content}`;
}
