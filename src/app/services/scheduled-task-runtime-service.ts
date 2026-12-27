import type { Bot, Context } from "grammy";
import { config } from "../../config.js";
import { t } from "../../i18n/index.js";
import { clipText, sliceOnSafeBoundary } from "../../utils/error-format.js";
import { logger } from "../../utils/logger.js";
import { safeBackgroundTask } from "../../utils/safe-background-task.js";
import {
  formatAssistantRunFooter,
  type AssistantRunStep,
} from "../formatters/assistant-run-footer-formatter.js";
import { executeScheduledTask } from "./scheduled-task-executor-service.js";
import { isScheduledTaskSilentResult } from "./scheduled-task-silence-service.js";
import type { ForegroundSessionState } from "../managers/foreground-session-state-manager.js";
import { cleanupScheduledTaskSessionIgnores } from "./scheduled-task-session-ignore-service.js";
import { computeNextRunAt, isTaskDue } from "./scheduled-task-next-run-service.js";
import {
  getScheduledTask,
  listScheduledTasks,
  removeScheduledTask,
  replaceScheduledTasks,
  updateScheduledTask,
} from "../stores/scheduled-task-store.js";
import type { QueuedScheduledTaskDelivery, ScheduledTask } from "../types/scheduled-task.js";

const MAX_TIMER_DELAY_MS = 2_147_483_647;
const TASK_DESCRIPTION_PREVIEW_LENGTH = 64;
const TELEGRAM_TEXT_MESSAGE_LIMIT = 4096;
const RESTART_INTERRUPTED_ERROR = "Interrupted by bot restart during scheduled task execution.";

export interface ScheduledTaskDeliverySender {
  send(delivery: QueuedScheduledTaskDelivery): Promise<boolean>;
}

function normalizeTaskPrompt(prompt: string): string {
  const normalized = prompt.replace(/\s+/g, " ").trim();
  if (normalized.length <= TASK_DESCRIPTION_PREVIEW_LENGTH) {
    return normalized;
  }

  return `${sliceOnSafeBoundary(normalized, TASK_DESCRIPTION_PREVIEW_LENGTH)}...`;
}

function calculateElapsedMs(startedAt: string, finishedAt: string): number {
  const startedAtMs = Date.parse(startedAt);
  const finishedAtMs = Date.parse(finishedAt);

  if (Number.isNaN(startedAtMs) || Number.isNaN(finishedAtMs)) {
    return 0;
  }

  return finishedAtMs - startedAtMs;
}

function buildSuccessDelivery(
  task: ScheduledTask,
  startedAt: string,
  runAt: string,
  resultText: string,
  steps: readonly AssistantRunStep[] | undefined,
): QueuedScheduledTaskDelivery {
  return {
    taskId: task.id,
    projectDirectory: task.projectWorktree,
    scheduleSummary: task.scheduleSummary,
    prompt: task.prompt,
    runAt,
    status: "success",
    notificationText: t("task.run.success", {
      description: normalizeTaskPrompt(task.prompt),
    }),
    resultText,
    footerText: formatAssistantRunFooter({
      agent: task.agent,
      providerID: task.model.providerID,
      modelID: task.model.modelID,
      elapsedMs: calculateElapsedMs(startedAt, runAt),
      ...(steps ? { steps } : {}),
    }),
  };
}

function buildErrorDelivery(
  task: ScheduledTask,
  runAt: string,
  errorMessage: string,
): QueuedScheduledTaskDelivery {
  const notificationText = t("task.run.error", {
    description: normalizeTaskPrompt(task.prompt),
    error: errorMessage,
  });

  return {
    taskId: task.id,
    scheduleSummary: task.scheduleSummary,
    prompt: task.prompt,
    runAt,
    status: "error",
    notificationText: clipText(notificationText, TELEGRAM_TEXT_MESSAGE_LIMIT),
  };
}

export class ScheduledTaskRuntime {
  private botApi: Bot<Context>["api"] | null = null;
  private chatId: number | null = null;
  private deliverySender: ScheduledTaskDeliverySender | null = null;
  private initialized = false;
  private timersByTaskId = new Map<string, ReturnType<typeof setTimeout>>();
  private runningTaskIds = new Set<string>();
  private deliveryQueue: QueuedScheduledTaskDelivery[] = [];
  private flushInProgress = false;

  constructor(private readonly foregroundSessionState: ForegroundSessionState) {}

  async initialize(bot: Bot<Context>, deliverySender?: ScheduledTaskDeliverySender): Promise<void> {
    this.botApi = bot.api;
    this.chatId = config.telegram.allowedUserId;
    this.deliverySender = deliverySender ?? null;

    if (this.initialized) {
      return;
    }

    this.initialized = true;
    await cleanupScheduledTaskSessionIgnores();
    await this.recoverTasksOnStartup();
    await this.flushDeferredDeliveries();
  }

  registerTask(task: ScheduledTask): void {
    if (!this.initialized) {
      return;
    }

    this.scheduleTask(task);
  }

  async refreshTask(taskId: string): Promise<ScheduledTask | null> {
    this.removeTaskTimer(taskId);
    let task = getScheduledTask(taskId);
    while (
      task?.kind === "cron" &&
      task.enabled !== false &&
      task.activationPending &&
      (!task.nextRunAt || Date.parse(task.nextRunAt) <= Date.now())
    ) {
      task = await updateScheduledTask(taskId, (current) => {
        if (current.kind !== "cron" || current.enabled === false || !current.activationPending) {
          return current;
        }
        return { ...current, nextRunAt: computeNextRunAt(current) };
      });
    }
    if (this.initialized && task) this.scheduleTask(task);
    return task;
  }

  removeTask(taskId: string): void {
    const timer = this.timersByTaskId.get(taskId);
    if (timer) {
      clearTimeout(timer);
      this.timersByTaskId.delete(taskId);
    }

    this.runningTaskIds.delete(taskId);
    this.deliveryQueue = this.deliveryQueue.filter((delivery) => delivery.taskId !== taskId);
  }

  async flushDeferredDeliveries(): Promise<void> {
    if (
      this.flushInProgress ||
      !this.botApi ||
      this.chatId === null ||
      this.foregroundSessionState.isBusy() ||
      this.deliveryQueue.length === 0
    ) {
      return;
    }

    this.flushInProgress = true;

    try {
      while (this.deliveryQueue.length > 0 && !this.foregroundSessionState.isBusy()) {
        const nextDelivery = this.deliveryQueue[0];
        if (!nextDelivery) {
          break;
        }
        const sent = await this.sendDelivery(nextDelivery);
        if (!sent) {
          break;
        }

        this.deliveryQueue.shift();
      }
    } finally {
      this.flushInProgress = false;
    }
  }

  shutdown(): void {
    for (const timer of this.timersByTaskId.values()) {
      clearTimeout(timer);
    }

    this.timersByTaskId.clear();
    this.runningTaskIds.clear();
    this.initialized = false;
  }

  private async recoverTasksOnStartup(): Promise<void> {
    const tasks = listScheduledTasks();
    if (tasks.length === 0) {
      return;
    }

    const now = new Date();
    let hasChanges = false;
    const normalizedTasks = tasks.map((task) => {
      const normalizedTask: ScheduledTask = { ...task, model: { ...task.model } };

      if (normalizedTask.lastStatus === "running") {
        normalizedTask.lastStatus = "error";
        normalizedTask.lastError = RESTART_INTERRUPTED_ERROR;
        hasChanges = true;
      }

      if (normalizedTask.kind === "cron") {
        if (normalizedTask.enabled === false) {
          if (normalizedTask.nextRunAt !== null) {
            normalizedTask.nextRunAt = null;
            hasChanges = true;
          }
        } else if (
          !normalizedTask.nextRunAt ||
          Number.isNaN(Date.parse(normalizedTask.nextRunAt)) ||
          (normalizedTask.activationPending &&
            Date.parse(normalizedTask.nextRunAt) <= now.getTime())
        ) {
          try {
            normalizedTask.nextRunAt = computeNextRunAt(normalizedTask, now);
          } catch (error) {
            logger.error(
              `[ScheduledTaskRuntime] Failed to recover next run for cron task: id=${normalizedTask.id}`,
              error,
            );
            normalizedTask.nextRunAt = null;
            normalizedTask.lastStatus = "error";
            normalizedTask.lastError =
              normalizedTask.lastError || "Failed to recover cron schedule.";
          }
          hasChanges = true;
        }
      } else {
        const runAtMs = Date.parse(normalizedTask.runAt);
        if (Number.isNaN(runAtMs)) {
          normalizedTask.nextRunAt = null;
          normalizedTask.lastStatus = "error";
          normalizedTask.lastError =
            normalizedTask.lastError || "Invalid one-time task runAt value.";
          hasChanges = true;
        } else if (normalizedTask.nextRunAt === null && normalizedTask.lastStatus === "idle") {
          normalizedTask.nextRunAt = new Date(runAtMs).toISOString();
          hasChanges = true;
        }
      }

      return normalizedTask;
    });

    if (hasChanges) {
      await replaceScheduledTasks(normalizedTasks);
    }

    for (const task of normalizedTasks) {
      this.scheduleTask(task);
    }
  }

  private scheduleTask(task: ScheduledTask): void {
    task = getScheduledTask(task.id) ?? task;
    this.removeTaskTimer(task.id);

    if ((task.kind === "cron" && task.enabled === false) || !task.nextRunAt) {
      return;
    }

    const nextRunAtMs = Date.parse(task.nextRunAt);
    if (Number.isNaN(nextRunAtMs)) {
      logger.warn(
        `[ScheduledTaskRuntime] Invalid nextRunAt: id=${task.id}, value=${task.nextRunAt}`,
      );
      return;
    }

    const delayMs = nextRunAtMs - Date.now();
    if (delayMs <= 0) {
      if (task.kind === "cron" && task.activationPending) {
        safeBackgroundTask({
          taskName: `scheduledTask.refresh.${task.id}`,
          task: async () => {
            await this.refreshTask(task.id);
          },
          onError: (error) => {
            logger.error(`[ScheduledTaskRuntime] Failed to refresh task: id=${task.id}`, error);
          },
        });
        return;
      }
      this.startExecution(task.id);
      return;
    }

    const timeoutMs = Math.min(delayMs, MAX_TIMER_DELAY_MS);
    const timer = setTimeout(() => {
      this.timersByTaskId.delete(task.id);
      const currentTask = getScheduledTask(task.id);
      if (!currentTask) {
        return;
      }

      if (isTaskDue(currentTask)) {
        this.startExecution(task.id);
        return;
      }

      this.scheduleTask(currentTask);
    }, timeoutMs);

    this.timersByTaskId.set(task.id, timer);
  }

  private removeTaskTimer(taskId: string): void {
    const timer = this.timersByTaskId.get(taskId);
    if (!timer) {
      return;
    }

    clearTimeout(timer);
    this.timersByTaskId.delete(taskId);
  }

  private startExecution(taskId: string): void {
    if (this.runningTaskIds.has(taskId)) {
      return;
    }

    const task = getScheduledTask(taskId);
    if (!task) {
      this.removeTask(taskId);
      return;
    }

    if (!isTaskDue(task)) {
      this.scheduleTask(task);
      return;
    }

    this.runningTaskIds.add(taskId);
    safeBackgroundTask({
      taskName: `scheduledTask.run.${taskId}`,
      task: async () => {
        await this.executeTask(taskId);
      },
      onError: (error) => {
        logger.error(`[ScheduledTaskRuntime] Scheduled task run crashed: id=${taskId}`, error);
        this.runningTaskIds.delete(taskId);
      },
    });
  }

  private async executeTask(taskId: string): Promise<void> {
    const taskSnapshot = getScheduledTask(taskId);
    if (!taskSnapshot) {
      this.removeTask(taskId);
      this.runningTaskIds.delete(taskId);
      return;
    }

    const startedAt = new Date().toISOString();
    let started = false;
    const runningTask = await updateScheduledTask(taskId, (task) => {
      if (!isTaskDue(task)) return task;
      started = true;
      return {
        ...task,
        ...(task.kind === "cron" ? { activationPending: undefined } : {}),
        lastStatus: "running",
        lastError: null,
        lastRunAt: startedAt,
        runCount: task.runCount + 1,
      };
    });

    if (!runningTask) {
      this.removeTask(taskId);
      this.runningTaskIds.delete(taskId);
      return;
    }

    if (!started) {
      this.runningTaskIds.delete(taskId);
      this.scheduleTask(runningTask);
      return;
    }

    try {
      const result = await executeScheduledTask(runningTask);

      if (result.status === "success") {
        await this.handleSuccessfulExecution(
          runningTask,
          result.startedAt,
          result.finishedAt,
          result.resultText || "",
          result.steps,
          result.rawResultText,
        );
      } else {
        await this.handleFailedExecution(
          runningTask,
          result.finishedAt,
          result.errorMessage || "Unknown error",
        );
      }
    } finally {
      this.runningTaskIds.delete(taskId);
    }
  }

  private async handleSuccessfulExecution(
    task: ScheduledTask,
    startedAt: string,
    finishedAt: string,
    resultText: string,
    steps: readonly AssistantRunStep[] | undefined,
    rawResultText: string = resultText,
  ): Promise<void> {
    const delivery = isScheduledTaskSilentResult(rawResultText)
      ? null
      : buildSuccessDelivery(task, startedAt, finishedAt, resultText, steps);

    if (task.kind === "once") {
      await removeScheduledTask(task.id);
      this.removeTask(task.id);
      if (delivery) {
        await this.enqueueDelivery(delivery);
      }
      return;
    }

    let nextRunAt: string | null;
    try {
      nextRunAt = computeNextRunAt(task, new Date(finishedAt));
    } catch (error) {
      logger.error(
        `[ScheduledTaskRuntime] Failed to compute next run after success: id=${task.id}`,
        error,
      );
      nextRunAt = null;
    }

    const updatedTask = await updateScheduledTask(task.id, (currentTask) => ({
      ...currentTask,
      lastStatus: "success",
      lastError: null,
      nextRunAt:
        currentTask.kind === "cron" && currentTask.enabled === false
          ? null
          : currentTask.kind === "cron" && currentTask.activationPending
            ? currentTask.nextRunAt
            : nextRunAt,
    }));

    if (updatedTask) {
      this.scheduleTask(updatedTask);
    }

    if (delivery) {
      await this.enqueueDelivery(delivery);
    }
  }

  private async handleFailedExecution(
    task: ScheduledTask,
    finishedAt: string,
    errorMessage: string,
  ): Promise<void> {
    const delivery = buildErrorDelivery(task, finishedAt, errorMessage);

    let nextRunAt: string | null = null;
    if (task.kind === "cron") {
      try {
        nextRunAt = computeNextRunAt(task, new Date(finishedAt));
      } catch (error) {
        logger.error(
          `[ScheduledTaskRuntime] Failed to compute next run after error: id=${task.id}`,
          error,
        );
      }
    }

    const updatedTask = await updateScheduledTask(task.id, (currentTask) => ({
      ...currentTask,
      lastStatus: "error",
      lastError: errorMessage,
      nextRunAt:
        currentTask.kind === "cron" && currentTask.enabled === false
          ? null
          : currentTask.kind === "cron" && currentTask.activationPending
            ? currentTask.nextRunAt
            : nextRunAt,
    }));

    if (updatedTask) {
      this.scheduleTask(updatedTask);
    }

    await this.enqueueDelivery(delivery);
  }

  private async enqueueDelivery(delivery: QueuedScheduledTaskDelivery): Promise<void> {
    if (
      this.deliveryQueue.length === 0 &&
      !this.flushInProgress &&
      !this.foregroundSessionState.isBusy() &&
      (await this.sendDelivery(delivery))
    ) {
      return;
    }

    this.deliveryQueue.push(delivery);
  }

  private async sendDelivery(delivery: QueuedScheduledTaskDelivery): Promise<boolean> {
    if (!this.botApi || this.chatId === null) {
      return false;
    }

    try {
      if (this.deliverySender) {
        return await this.deliverySender.send(delivery);
      }

      await this.botApi.sendMessage(this.chatId, delivery.notificationText);

      return true;
    } catch (error) {
      logger.error(
        `[ScheduledTaskRuntime] Failed to send delivery: id=${delivery.taskId}, status=${delivery.status}`,
        error,
      );
      return false;
    }
  }
}
