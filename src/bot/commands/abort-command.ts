import { CommandContext, Context } from "grammy";
import type { AppContainer } from "../../app/bootstrap/app-container.js";
import { opencodeClient } from "../../opencode/client.js";
import { getCurrentSession } from "../../app/services/session-service.js";
import { logger } from "../../utils/logger.js";
import { formatAbortWithGoalPause } from "../../app/formatters/goal-text.js";
import { t } from "../../i18n/index.js";
import { markAttachedSessionIdle } from "../../app/services/attach-service.js";
import { clearPromptResponseMode } from "../handlers/prompt.js";
import { withdrawHandedOverPrompts } from "../handlers/prompt-handover.js";
import { markUserAbortRequested } from "../../app/managers/abort-suppression-manager.js";
import { withdrawPromptQueue } from "../../app/services/prompt-inbox-service.js";
import { promptAttachment } from "../../app/managers/prompt-attachment-manager.js";
import { safeBackgroundTask } from "../../utils/safe-background-task.js";

type SessionState = "idle" | "busy" | "not-found";

export type AbortCommandDeps = Pick<
  AppContainer,
  | "assistantRunState"
  | "attachManager"
  | "countBackgroundOperations"
  | "foregroundSessionState"
  | "goalService"
  | "interruptSubagents"
  | "keyboardManager"
  | "resetInteractions"
> &
  Partial<
    Pick<
      AppContainer,
      | "manualCompaction"
      | "captureMinimalProgressEnd"
      | "externalUserInputSuppressionManager"
    >
  >;

interface AbortCurrentOperationOptions {
  notifyUser?: boolean;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function releaseAbortBusyState(
  deps: AbortCommandDeps,
  sessionId: string,
  reason: string,
): Promise<void> {
  deps.foregroundSessionState.markIdle(sessionId);
  deps.assistantRunState.clearRun(sessionId, reason);
  await markAttachedSessionIdle(sessionId, deps);
  clearPromptResponseMode(sessionId);
}

async function pollSessionStatus(
  sessionId: string,
  directory: string,
  maxWaitMs: number = 5000,
): Promise<SessionState> {
  const startedAt = Date.now();
  const pollIntervalMs = 500;

  while (Date.now() - startedAt < maxWaitMs) {
    try {
      const { data, error } = await opencodeClient.session.status({ directory });

      if (error || !data) {
        break;
      }

      const sessionStatus = (data as Record<string, { type?: string }>)[sessionId];
      if (!sessionStatus) {
        return "not-found";
      }

      if (sessionStatus.type === "idle" || sessionStatus.type === "error") {
        return "idle";
      }

      if (sessionStatus.type !== "busy") {
        return "not-found";
      }

      await sleep(pollIntervalMs);
    } catch (error) {
      logger.warn("[Abort] Failed to poll session status:", error);
      break;
    }
  }

  return "busy";
}

export async function abortCurrentOperation(
  ctx: Context,
  deps: AbortCommandDeps,
  options: AbortCurrentOperationOptions = {},
): Promise<void> {
  const notifyUser = options.notifyUser ?? true;

  try {
    deps.resetInteractions("abort_command");
    // V2 reports /abort as the same interrupted idle as a client stop. Mark the run
    // footerless before any await, so that idle cannot send a footer while abort is in flight.
    const sessionToAbort = getCurrentSession();
    const manualCompaction = deps.manualCompaction;
    const compaction = manualCompaction?.get(sessionToAbort?.id);
    if (sessionToAbort && !compaction) {
      deps.assistantRunState.suppressFooter(sessionToAbort.id);
    }
    // Awaited: a prompt still waiting in the OpenCode V2 inbox must not start a new turn
    // once the current one is interrupted.
    await withdrawPromptQueue("abort_command", deps.externalUserInputSuppressionManager);
    // The interactions reset drops the waiting mode, so the attachment has to go with it -
    // otherwise it would ride along on the next, unrelated prompt with no confirmation left.
    promptAttachment.clear("abort_command");

    const currentSession = getCurrentSession();

    if (!currentSession) {
      if (notifyUser) {
        await ctx.reply(t("stop.no_active_session"));
      }
      return;
    }

    const hadGoalRow = deps.keyboardManager.getGoalLabels().length > 0;
    const pauseOutcome = await deps.goalService.pauseForAbort(
      currentSession.id,
      currentSession.directory,
    );
    const withPause = (text: string) => formatAbortWithGoalPause(text, pauseOutcome);

    let waitingMessageId: number | null = null;
    let chatId: number | null = null;

    const finishReply = async (text: string): Promise<void> => {
      if (!notifyUser || chatId === null || waitingMessageId === null) return;
      if (
        hadGoalRow ||
        pauseOutcome.kind !== "silent" ||
        deps.keyboardManager.getGoalLabels().length > 0
      ) {
        // A reply keyboard cannot be attached by editing the progress message.
        const keyboard = deps.keyboardManager.getKeyboard();
        await ctx.reply(withPause(text), keyboard ? { reply_markup: keyboard } : {});
        await ctx.api.deleteMessage(chatId, waitingMessageId).catch((error) => {
          logger.debug("[Abort] Could not remove the progress message", error);
        });
      } else {
        await ctx.api.editMessageText(chatId, waitingMessageId, withPause(text));
      }
    };

    if (notifyUser) {
      // No reply_markup here: this message is edited below, and Telegram
      // refuses to edit a message that carries a custom reply keyboard.
      const waitingMessage = await ctx.reply(t(compaction ? "context.cancel_pending" : "stop.in_progress"));
      waitingMessageId = waitingMessage.message_id;
      chatId = ctx.chat?.id ?? null;

      if (!chatId) {
        logger.warn("[Abort] Chat context is missing while aborting active session");
        return;
      }
    }

    if (manualCompaction && compaction) {
      markUserAbortRequested(currentSession.id);
      safeBackgroundTask({
        taskName: "manualCompaction.cancel",
        task: () => manualCompaction.cancel(compaction),
        onSuccess: async (cancelled) => {
          const text = t(cancelled ? "context.interrupted" : "context.cancel_unconfirmed");
          if (notifyUser && chatId !== null && waitingMessageId !== null &&
              getCurrentSession()?.id !== currentSession.id) {
            await ctx.api.editMessageText(chatId, waitingMessageId, withPause(text));
          } else {
            await finishReply(text);
          }
        },
        onError: () => finishReply(t("context.cancel_unconfirmed")),
      });
      return;
    }

    const endMinimal = deps.captureMinimalProgressEnd?.(currentSession.id);
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 5000);
    markUserAbortRequested(currentSession.id);

    try {
      const { data: abortResult, error: abortError } = await opencodeClient.session.abort(
        {
          sessionID: currentSession.id,
          directory: currentSession.directory,
        },
        { signal: controller.signal },
      );

      clearTimeout(timeoutId);

      if (abortError) {
        logger.warn("[Abort] Abort request failed:", abortError);
        await releaseAbortBusyState(deps, currentSession.id, "abort_unconfirmed");
        if (notifyUser && chatId !== null && waitingMessageId !== null) {
          await finishReply(t("stop.warn_unconfirmed"));
        }
        return;
      }

      if (abortResult !== true) {
        await releaseAbortBusyState(deps, currentSession.id, "abort_maybe_finished");
        if (notifyUser && chatId !== null && waitingMessageId !== null) {
          await finishReply(t("stop.warn_maybe_finished"));
        }
        return;
      }

      const finalStatus = await pollSessionStatus(
        currentSession.id,
        currentSession.directory,
        5000,
      );

      if (finalStatus === "idle" || finalStatus === "not-found") {
        const minimalClosed = endMinimal?.();
        if (minimalClosed) await minimalClosed;
        await releaseAbortBusyState(deps, currentSession.id, "abort_confirmed");
        try {
          if (notifyUser && chatId !== null && waitingMessageId !== null) {
            // Background operations are not stopped by the bot: they end with what OpenCode
            // reports about them later, so the reply says they are still coming.
            const backgroundCount = deps.countBackgroundOperations(currentSession.id);
            await finishReply(
              backgroundCount > 0
                ? t("stop.success_background_running", { count: backgroundCount })
                : t("stop.success"),
            );
          }
        } finally {
          // The abort succeeded even when its reply could not be shown.
          deps.interruptSubagents("abort_command");
        }
      } else {
        // The turn is still going, so a later completion keeps today's footer.
        deps.assistantRunState.clearFooterSuppression(currentSession.id);
        if (notifyUser && chatId !== null && waitingMessageId !== null) {
          await finishReply(t("stop.warn_still_busy"));
        }
      }
    } catch (error) {
      clearTimeout(timeoutId);
      await releaseAbortBusyState(deps, currentSession.id, "abort_error");

      if (error instanceof Error && error.name === "AbortError") {
        if (notifyUser && chatId !== null && waitingMessageId !== null) {
          await finishReply(t("stop.warn_timeout"));
        }
      } else {
        logger.error("[Abort] Error while aborting session:", error);
        if (notifyUser && chatId !== null && waitingMessageId !== null) {
          await finishReply(t("stop.warn_local_only"));
        }
      }
    }
  } catch (error) {
    logger.error("[Abort] Unexpected error:", error);
    await ctx.reply(t("stop.error"));
  }
}

export async function abortCommand(
  ctx: CommandContext<Context>,
  deps: AbortCommandDeps,
): Promise<void> {
  // Only /abort itself: /start shares the abort below but leaves what /detach handed over.
  const currentSession = getCurrentSession();
  if (currentSession) {
    await withdrawHandedOverPrompts(currentSession.id, "abort_command");
  }
  await abortCurrentOperation(ctx, deps);
}
