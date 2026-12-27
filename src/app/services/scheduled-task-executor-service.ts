import { config } from "../../config.js";
import { t } from "../../i18n/index.js";
import { opencodeClient } from "../../opencode/client.js";
import { clipText } from "../../utils/error-format.js";
import { logger } from "../../utils/logger.js";
import { extractErrorMessage } from "../../utils/opencode-error.js";
import { checkFolderPresence } from "./folder-presence-service.js";
import {
  cleanupScheduledTaskSessionIgnores,
  markScheduledTaskSessionDeleted,
  registerScheduledTaskSessionIgnore,
} from "./scheduled-task-session-ignore-service.js";
import type { AssistantRunStep } from "../formatters/assistant-run-footer-formatter.js";
import type { ScheduledTask, ScheduledTaskExecutionResult } from "../types/scheduled-task.js";

const SCHEDULED_TASK_SESSION_TITLE = "Scheduled task run";
const EXECUTION_POLL_INTERVAL_MS = 2000;
const MAX_IDLE_POLLS_WITHOUT_RESULT = 3;
// Grace period for the server to start the session before any activity is seen.
const MAX_STARTUP_POLLS_WITHOUT_ACTIVITY = 45;
const COMPLETED_EMPTY_RESULT_RECHECK_INTERVAL_MS = 500;
const MAX_COMPLETED_EMPTY_RESULT_RECHECKS = 3;
const MODELS_DOCS_URL = "https://opencode.ai/docs/config/#models";
const EXECUTION_TIMEOUT_ERROR_PREFIX = "Scheduled task exceeded bot execution timeout";
const MAX_INTERACTIVE_ERROR_LENGTH = 4096;
const INTERACTIVE_PERMISSION_REJECT_MESSAGE =
  "Scheduled task cannot continue because it requires interactive permission.";

type InteractiveRequestKind = "question" | "permission";

type PendingQuestion = {
  question: string;
  header?: string;
  options?: Array<{ label: string; description?: string }>;
  multiple?: boolean;
};

type PendingQuestionRequest = {
  id: string;
  sessionID: string;
  questions?: PendingQuestion[];
};

type PendingPermissionRequest = {
  id: string;
  sessionID: string;
  permission?: string;
  patterns?: string[];
};

type PendingInteractiveRequest =
  | { kind: "question"; request: PendingQuestionRequest }
  | { kind: "permission"; request: PendingPermissionRequest };

type MessagePartSnapshot = {
  id?: string;
  type?: string;
  text?: string;
  ignored?: boolean;
  tool?: string;
  reason?: string;
  state?: { status?: string };
};

type TextLikePart = Pick<MessagePartSnapshot, "type" | "text" | "ignored">;

type AssistantMessageSnapshot = {
  info: {
    id?: string;
    role: string;
    summary?: unknown;
    finish?: string;
    time?: { completed?: number };
    error?: unknown;
  };
  parts: MessagePartSnapshot[];
};

class ScheduledTaskEmptyAssistantResponseError extends Error {
  constructor() {
    super("Scheduled task returned an empty assistant response");
    this.name = "ScheduledTaskEmptyAssistantResponseError";
  }
}

class ScheduledTaskInteractiveRequestError extends Error {
  readonly baseMessage: string;

  constructor(kind: InteractiveRequestKind, details: string) {
    const baseMessage = t(
      kind === "question"
        ? "task.run.error.interactive_question"
        : "task.run.error.interactive_permission",
    );
    const message = details ? `${baseMessage}\n\n${details}` : baseMessage;
    super(clipText(message, MAX_INTERACTIVE_ERROR_LENGTH));
    this.name = "ScheduledTaskInteractiveRequestError";
    this.baseMessage = baseMessage;
  }
}

function collectRawResponseText(parts: TextLikePart[]): string {
  return parts
    .filter((part) => part.type === "text" && typeof part.text === "string" && !part.ignored)
    .map((part) => part.text)
    .join("");
}

function isTimeoutErrorMessage(message: string): boolean {
  return /(timed out|timeout|time out|deadline exceeded|request aborted)/i.test(message);
}

function isBotExecutionTimeoutMessage(message: string): boolean {
  return message.startsWith(EXECUTION_TIMEOUT_ERROR_PREFIX);
}

function createExecutionTimeoutMessage(): string {
  return `${EXECUTION_TIMEOUT_ERROR_PREFIX} after ${config.bot.scheduledTaskExecutionTimeoutMinutes} minutes.`;
}

function getExecutionTimeoutMs(): number {
  return config.bot.scheduledTaskExecutionTimeoutMinutes * 60 * 1000;
}

function normalizeScheduledTaskErrorMessage(message: string): string {
  if (
    isBotExecutionTimeoutMessage(message) ||
    !isTimeoutErrorMessage(message) ||
    message.includes(MODELS_DOCS_URL)
  ) {
    return message;
  }

  return `${message} Check OpenCode model timeout settings: ${MODELS_DOCS_URL}`;
}

function toErrorMessage(error: unknown): string {
  if (error instanceof ScheduledTaskInteractiveRequestError) {
    return error.message;
  }

  const message = extractErrorMessage(error);
  if (message) {
    return normalizeScheduledTaskErrorMessage(message);
  }

  return "Unknown scheduled task execution error";
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function collectAssistantSteps(
  messages: Array<{
    info: {
      id?: string;
      role: string;
      summary?: unknown;
      time?: { created?: number; streamed?: number };
      tokens?: { output?: number; reasoning?: number };
    };
  }>,
): AssistantRunStep[] {
  const steps: AssistantRunStep[] = [];
  for (const message of messages) {
    if (!message || message.info.role !== "assistant" || message.info.summary) {
      continue;
    }
    const streamed = message.info.time?.streamed;
    steps.push({
      messageID: message.info.id ?? "",
      created: typeof message.info.time?.created === "number" ? message.info.time.created : 0,
      ...(typeof streamed === "number" ? { streamed } : {}),
      output: message.info.tokens?.output ?? 0,
      reasoning: message.info.tokens?.reasoning ?? 0,
    });
  }
  return steps;
}

function findLatestAssistantMessage(
  messages: Array<{
    info: { role: string; summary?: unknown; finish?: string };
    parts: MessagePartSnapshot[];
  }>,
): AssistantMessageSnapshot | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.info.role === "assistant" && !message.info.summary) {
      return message;
    }
  }

  return null;
}

function getAssistantFinishReason(message: AssistantMessageSnapshot): string | null {
  for (let index = message.parts.length - 1; index >= 0; index -= 1) {
    const part = message.parts[index];
    if (part?.type === "step-finish" && typeof part.reason === "string" && part.reason.trim()) {
      return part.reason.trim();
    }
  }

  if (typeof message.info.finish === "string" && message.info.finish.trim()) {
    return message.info.finish.trim();
  }

  return null;
}

function extractAssistantResult(message: AssistantMessageSnapshot | null): {
  resultText: string | null;
  errorMessage: string | null;
  completed: boolean;
  message: AssistantMessageSnapshot | null;
} {
  if (!message) {
    return {
      resultText: null,
      errorMessage: null,
      completed: false,
      message: null,
    };
  }

  const errorMessage = extractErrorMessage(message.info.error);
  if (errorMessage) {
    return {
      resultText: null,
      errorMessage: normalizeScheduledTaskErrorMessage(errorMessage),
      completed: true,
      message,
    };
  }

  const resultText = collectRawResponseText(message.parts).trim();
  const completed = Boolean(message.info.time?.completed);
  const finishReason = getAssistantFinishReason(message);
  const awaitingToolCalls = completed && finishReason === "tool-calls";

  return {
    resultText: awaitingToolCalls ? null : resultText,
    errorMessage: null,
    completed: completed && !awaitingToolCalls,
    message,
  };
}

function summarizeAssistantParts(parts: MessagePartSnapshot[]): Array<{
  id?: string | undefined;
  type?: string | undefined;
  ignored?: boolean | undefined;
  textLength?: number | undefined;
  tool?: string | undefined;
  status?: string | undefined;
  reason?: string | undefined;
}> {
  return parts.map((part) => ({
    id: part.id,
    type: part.type,
    ignored: part.ignored,
    reason: part.reason,
    ...(typeof part.text === "string" ? { textLength: part.text.length } : {}),
    ...(part.tool ? { tool: part.tool } : {}),
    ...(part.state?.status ? { status: part.state.status } : {}),
  }));
}

function logEmptyAssistantResponseDiagnostics(
  taskId: string,
  sessionId: string,
  directory: string,
  message: AssistantMessageSnapshot | null,
  readCount: number,
): void {
  logger.warn("[ScheduledTaskExecutor] Empty completed assistant response diagnostics", {
    taskId,
    sessionId,
    directory,
    readCount,
    assistantMessage: message
      ? {
          id: message.info.id,
          completed: Boolean(message.info.time?.completed),
          summary: Boolean(message.info.summary),
          finish: getAssistantFinishReason(message),
          errorMessage: extractErrorMessage(message.info.error),
          parts: summarizeAssistantParts(message.parts),
        }
      : null,
  });
}

async function loadPendingInteractiveRequest(
  sessionId: string,
  directory: string,
): Promise<PendingInteractiveRequest | null> {
  const [questionsResult, permissionsResult] = await Promise.all([
    opencodeClient.question.list({ directory }),
    opencodeClient.permission.list({ directory }),
  ]);

  if (questionsResult.error) {
    logger.warn(
      `[ScheduledTaskExecutor] Failed to list pending questions: sessionId=${sessionId}`,
      questionsResult.error,
    );
  }

  const question = questionsResult.data?.find((request) => request.sessionID === sessionId);
  if (question) {
    return { kind: "question", request: question };
  }

  if (permissionsResult.error) {
    logger.warn(
      `[ScheduledTaskExecutor] Failed to list pending permissions: sessionId=${sessionId}`,
      permissionsResult.error,
    );
  }

  const permission = permissionsResult.data?.find((request) => request.sessionID === sessionId);
  if (permission) {
    return { kind: "permission", request: permission };
  }

  return null;
}

async function rejectInteractiveRequest(
  request: PendingInteractiveRequest,
  directory: string,
): Promise<void> {
  try {
    if (request.kind === "question") {
      const { error } = await opencodeClient.question.reject({
        requestID: request.request.id,
        directory,
      });

      if (error) {
        logger.warn(
          `[ScheduledTaskExecutor] Failed to reject pending question: requestId=${request.request.id}`,
          error,
        );
      }

      return;
    }

    const { error } = await opencodeClient.permission.reply({
      requestID: request.request.id,
      directory,
      reply: "reject",
      message: INTERACTIVE_PERMISSION_REJECT_MESSAGE,
    });

    if (error) {
      logger.warn(
        `[ScheduledTaskExecutor] Failed to reject pending permission: requestId=${request.request.id}`,
        error,
      );
    }
  } catch (error) {
    logger.warn(
      `[ScheduledTaskExecutor] Failed to reject pending interactive request: requestId=${request.request.id}`,
      error,
    );
  }
}

async function abortScheduledTaskSession(sessionId: string, directory: string): Promise<void> {
  try {
    const { error } = await opencodeClient.session.abort({ sessionID: sessionId, directory });
    if (error) {
      logger.warn(
        `[ScheduledTaskExecutor] Failed to abort interactive scheduled task session: sessionId=${sessionId}`,
        error,
      );
    }
  } catch (error) {
    logger.warn(
      `[ScheduledTaskExecutor] Failed to abort interactive scheduled task session: sessionId=${sessionId}`,
      error,
    );
  }
}

function nonBlankText(value: unknown): string {
  return typeof value === "string" && value.trim() ? value : "";
}

function formatQuestionDetails(questions: PendingQuestionRequest["questions"]): string {
  if (!Array.isArray(questions)) {
    return "";
  }

  const lines: string[] = [];
  let questionNumber = 0;
  for (const question of questions) {
    const text = nonBlankText(question?.question);
    if (!text) {
      continue;
    }

    questionNumber += 1;
    const header = nonBlankText(question.header);
    const heading = header && header !== text ? ` (${header})` : "";
    const marker =
      question.multiple === true ? `[${t("task.run.error.question_multi_select")}] ` : "";
    lines.push(`${questionNumber}. ${marker}${text}${heading}`);

    if (Array.isArray(question.options)) {
      for (const option of question.options) {
        const label = nonBlankText(option?.label);
        if (label) {
          const description = nonBlankText(option.description);
          lines.push(`  - ${label}${description ? ` — ${description}` : ""}`);
        }
      }
    }
  }

  return lines.join("\n");
}

function formatPermissionDetails(request: PendingPermissionRequest): string {
  const permission = nonBlankText(request.permission);
  const lines = permission ? [permission] : [];
  if (Array.isArray(request.patterns)) {
    for (const entry of request.patterns) {
      const pattern = nonBlankText(entry);
      if (pattern) {
        lines.push(`  - ${pattern}`);
      }
    }
  }

  return lines.join("\n");
}

async function failIfInteractiveRequest(
  taskId: string,
  sessionId: string,
  directory: string,
): Promise<void> {
  const interactiveRequest = await loadPendingInteractiveRequest(sessionId, directory);
  if (!interactiveRequest) {
    return;
  }

  const questions =
    interactiveRequest.kind === "question" ? interactiveRequest.request.questions : undefined;
  const details =
    interactiveRequest.kind === "question"
      ? formatQuestionDetails(questions)
      : formatPermissionDetails(interactiveRequest.request);
  const error = new ScheduledTaskInteractiveRequestError(interactiveRequest.kind, details);

  logger.warn("[ScheduledTaskExecutor] Scheduled task requested interactive action", {
    taskId,
    sessionId,
    directory,
    kind: interactiveRequest.kind,
    requestId: interactiveRequest.request.id,
    message: error.message,
    ...(Array.isArray(questions) ? { questionCount: questions.length } : {}),
  });

  await rejectInteractiveRequest(interactiveRequest, directory);
  await abortScheduledTaskSession(sessionId, directory);
  throw error;
}

async function loadAssistantResult(
  sessionId: string,
  directory: string,
): Promise<ReturnType<typeof extractAssistantResult> & { steps: AssistantRunStep[] }> {
  const { data: messages, error: messagesError } = await opencodeClient.session.messages({
    sessionID: sessionId,
    directory,
  });

  if (messagesError || !messages) {
    throw messagesError || new Error("Failed to load scheduled task messages");
  }

  return {
    ...extractAssistantResult(findLatestAssistantMessage(messages)),
    steps: collectAssistantSteps(messages),
  };
}

async function waitForScheduledTaskResult(
  taskId: string,
  sessionId: string,
  directory: string,
): Promise<{ resultText: string; rawResultText: string; steps: AssistantRunStep[] }> {
  const startedAtMs = Date.now();
  const executionTimeoutMs = getExecutionTimeoutMs();
  let idlePollsWithoutResult = 0;
  let startupPollsWithoutActivity = 0;
  let hasObservedActivity = false;
  let completedEmptyResultReadCount = 0;

  while (true) {
    if (Date.now() - startedAtMs >= executionTimeoutMs) {
      throw new Error(createExecutionTimeoutMessage());
    }

    await failIfInteractiveRequest(taskId, sessionId, directory);

    const assistantResult = await loadAssistantResult(sessionId, directory);

    if (assistantResult.errorMessage) {
      throw new Error(assistantResult.errorMessage);
    }

    if (assistantResult.completed) {
      if (assistantResult.resultText) {
        return {
          resultText: assistantResult.resultText,
          rawResultText: collectRawResponseText(assistantResult.message?.parts ?? []),
          steps: assistantResult.steps,
        };
      }

      completedEmptyResultReadCount += 1;
      if (completedEmptyResultReadCount > MAX_COMPLETED_EMPTY_RESULT_RECHECKS) {
        logEmptyAssistantResponseDiagnostics(
          taskId,
          sessionId,
          directory,
          assistantResult.message,
          completedEmptyResultReadCount,
        );
        throw new ScheduledTaskEmptyAssistantResponseError();
      }

      await sleep(COMPLETED_EMPTY_RESULT_RECHECK_INTERVAL_MS);
      continue;
    }

    completedEmptyResultReadCount = 0;

    const { data: statuses, error: statusError } = await opencodeClient.session.status({
      directory,
    });
    if (statusError || !statuses) {
      throw statusError || new Error("Failed to load scheduled task status");
    }

    const sessionStatus = statuses[sessionId];
    const sessionIsActive = sessionStatus !== undefined && sessionStatus.type !== "idle";

    if (sessionIsActive) {
      hasObservedActivity = true;
      idlePollsWithoutResult = 0;
      startupPollsWithoutActivity = 0;
    } else {
      const confirmedAssistantResult = await loadAssistantResult(sessionId, directory);

      if (confirmedAssistantResult.errorMessage) {
        throw new Error(confirmedAssistantResult.errorMessage);
      }

      if (confirmedAssistantResult.completed) {
        if (confirmedAssistantResult.resultText) {
          return {
            resultText: confirmedAssistantResult.resultText,
            rawResultText: collectRawResponseText(confirmedAssistantResult.message?.parts ?? []),
            steps: confirmedAssistantResult.steps,
          };
        }

        completedEmptyResultReadCount += 1;
        if (completedEmptyResultReadCount > MAX_COMPLETED_EMPTY_RESULT_RECHECKS) {
          logEmptyAssistantResponseDiagnostics(
            taskId,
            sessionId,
            directory,
            confirmedAssistantResult.message,
            completedEmptyResultReadCount,
          );
          throw new ScheduledTaskEmptyAssistantResponseError();
        }

        await sleep(COMPLETED_EMPTY_RESULT_RECHECK_INTERVAL_MS);
        continue;
      }

      if (hasObservedActivity) {
        idlePollsWithoutResult += 1;
        if (idlePollsWithoutResult >= MAX_IDLE_POLLS_WITHOUT_RESULT) {
          throw new Error("Scheduled task finished without a completed assistant response");
        }
      } else {
        startupPollsWithoutActivity += 1;
        if (startupPollsWithoutActivity >= MAX_STARTUP_POLLS_WITHOUT_ACTIVITY) {
          throw new Error("Scheduled task did not start producing a response in time");
        }
      }
    }

    await sleep(EXECUTION_POLL_INTERVAL_MS);
  }
}

export async function executeScheduledTask(
  task: ScheduledTask,
): Promise<ScheduledTaskExecutionResult> {
  const startedAt = new Date().toISOString();
  let sessionId: string | null = null;
  let deleteTemporarySession = true;

  try {
    await cleanupScheduledTaskSessionIgnores();

    if ((await checkFolderPresence(task.projectWorktree)) === "missing") {
      throw new Error(t("task.run.error.folder_missing", { path: task.projectWorktree }));
    }

    const { data: session, error: createError } = await opencodeClient.session.create({
      directory: task.projectWorktree,
      title: SCHEDULED_TASK_SESSION_TITLE,
    });

    if (createError || !session) {
      throw createError || new Error("Failed to create temporary scheduled task session");
    }

    sessionId = session.id;
    await registerScheduledTaskSessionIgnore(session.id);

    const promptOptions: {
      sessionID: string;
      directory: string;
      parts: Array<{ type: "text"; text: string }>;
      agent: string;
      model?: { providerID: string; modelID: string };
      variant?: string;
    } = {
      sessionID: session.id,
      directory: session.directory,
      parts: [{ type: "text", text: task.prompt }],
      agent: task.agent,
    };

    if (task.model.providerID && task.model.modelID) {
      promptOptions.model = {
        providerID: task.model.providerID,
        modelID: task.model.modelID,
      };
    }

    if (task.model.variant) {
      promptOptions.variant = task.model.variant;
    }

    const { error: promptError } = await opencodeClient.session.promptAsync(promptOptions);

    if (promptError) {
      throw promptError || new Error("Scheduled task prompt execution failed");
    }

    const result = await waitForScheduledTaskResult(task.id, session.id, session.directory);

    return {
      taskId: task.id,
      status: "success",
      startedAt,
      finishedAt: new Date().toISOString(),
      resultText: result.resultText,
      rawResultText: result.rawResultText,
      errorMessage: null,
      steps: result.steps,
    };
  } catch (error) {
    const errorMessage = toErrorMessage(error);
    if (error instanceof ScheduledTaskEmptyAssistantResponseError && sessionId) {
      deleteTemporarySession = false;
      logger.warn(
        `[ScheduledTaskExecutor] Keeping temporary session for inspection: id=${task.id}, sessionId=${sessionId}`,
      );
    }

    const loggedMessage =
      error instanceof ScheduledTaskInteractiveRequestError ? error.baseMessage : errorMessage;
    logger.warn(
      `[ScheduledTaskExecutor] Task execution failed: id=${task.id}, message=${loggedMessage}`,
    );

    return {
      taskId: task.id,
      status: "error",
      startedAt,
      finishedAt: new Date().toISOString(),
      resultText: null,
      errorMessage,
    };
  } finally {
    if (sessionId && deleteTemporarySession) {
      try {
        const { data, error } = await opencodeClient.session.delete({ sessionID: sessionId });
        if (error || data !== true) throw error || new Error("Session deletion was not confirmed");
        await markScheduledTaskSessionDeleted(sessionId);
      } catch (error) {
        logger.warn(
          `[ScheduledTaskExecutor] Failed to delete temporary session: sessionId=${sessionId}`,
          error,
        );
      }
    }
  }
}
