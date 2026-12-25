export interface TodoItem {
  content: string;
  status: string;
}

interface TodoCounts {
  completed: number;
  inProgress: number;
  pending: number;
}

const TODO_MARKERS = {
  completed: "✅",
  inProgress: "🔄",
  pending: "🔲",
  cancelled: "❌",
} as const;

function todoStatus(todo: TodoItem): keyof typeof TODO_MARKERS {
  switch (todo.status) {
    case "completed":
    case "cancelled":
      return todo.status;
    case "in_progress":
      return "inProgress";
    default:
      return "pending";
  }
}

export function countTodos(todos: readonly TodoItem[]): TodoCounts {
  const counts: TodoCounts = { completed: 0, inProgress: 0, pending: 0 };

  for (const todo of todos) {
    const status = todoStatus(todo);
    if (status !== "cancelled") counts[status] += 1;
  }

  return counts;
}

export function isOpenTodo(todo: TodoItem): boolean {
  const status = todoStatus(todo);
  return status === "inProgress" || status === "pending";
}

export function formatTodoCounts(counts: TodoCounts): string {
  return `${TODO_MARKERS.completed} ${counts.completed} · ${TODO_MARKERS.inProgress} ${counts.inProgress} · ${TODO_MARKERS.pending} ${counts.pending}`;
}

export function formatTodoItemLine(todo: TodoItem): string {
  return `${TODO_MARKERS[todoStatus(todo)]} ${todo.content}`;
}
