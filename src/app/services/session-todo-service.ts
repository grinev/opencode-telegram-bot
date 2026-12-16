import { opencodeClient } from "../../opencode/client.js";
import { logger } from "../../utils/logger.js";

type SessionTodo = { content: string; status: string };

const SESSION_TODO_TIMEOUT_MS = 5_000;
const SESSION_TODO_TIMEOUT = Symbol("session-todo-timeout");

export async function readSessionTodos(session: {
  id: string;
  directory?: string;
}): Promise<SessionTodo[] | null> {
  const signal = AbortSignal.timeout(SESSION_TODO_TIMEOUT_MS);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timeoutExpired = false;

  try {
    const timeout = new Promise<typeof SESSION_TODO_TIMEOUT>((resolve) => {
      timer = setTimeout(() => {
        timeoutExpired = true;
        resolve(SESSION_TODO_TIMEOUT);
      }, SESSION_TODO_TIMEOUT_MS);
      timer.unref?.();
    });
    const result = await Promise.race([
      opencodeClient.session.todo(
        {
          sessionID: session.id,
          ...(session.directory !== undefined ? { directory: session.directory } : {}),
        },
        { signal },
      ),
      timeout,
    ]);
    if (result === SESSION_TODO_TIMEOUT || timeoutExpired || signal.aborted) {
      logger.warn(`[SessionTodoService] Timed out reading todos for session ${session.id}`);
      return null;
    }
    if (result.error !== undefined) {
      logger.warn(
        `[SessionTodoService] Failed to read todos for session ${session.id}`,
        result.error,
      );
      return null;
    }

    return (result.data ?? []).map(({ content, status }) => ({ content, status }));
  } catch (error) {
    logger.warn(
      `[SessionTodoService] ${timeoutExpired || signal.aborted ? "Timed out reading todos" : "Failed to read todos"} for session ${session.id}`,
      error,
    );
    return null;
  } finally {
    clearTimeout(timer);
  }
}
