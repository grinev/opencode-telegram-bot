import { CommandContext, Context } from "grammy";
import { opencodeClient } from "../../opencode/client.js";
import { getGitWorktreeDisplayContext } from "../../app/services/worktree-service.js";
import { fetchSessionTitle, getCurrentSession } from "../../app/services/session-service.js";
import { formatSessionTitle } from "../../app/formatters/session-title-formatter.js";
import { getCurrentProject } from "../../app/stores/settings-store.js";
import { fetchCurrentAgent } from "../../app/services/agent-selection-service.js";
import { fetchCurrentModel } from "../../app/services/model-selection-service.js";
import { getAgentDisplayName } from "../../app/types/agent.js";
import { keyboardManager } from "../keyboards/keyboard-manager.js";
import { pinnedMessageManager } from "../pinned/pinned-message-manager.js";
import { logger } from "../../utils/logger.js";
import { isExpectedOpencodeUnavailableError } from "../../utils/opencode-error.js";
import { t } from "../../i18n/index.js";
import { sendBotText } from "../messages/telegram-text.js";
import { getBotVersion } from "../../runtime/bot-version.js";

export async function statusCommand(ctx: CommandContext<Context>) {
  try {
    const { data, error } = await opencodeClient.global.health();

    if (error || !data) {
      throw error || new Error("No data received from server");
    }

    const botVersion = await getBotVersion();
    let message = `${t("status.header_running")}\n\n`;
    message += `${t("status.line.bot_version", { version: botVersion })}\n`;
    const heapMb = Math.round(process.memoryUsage().heapUsed / 1024 / 1024);
    message += `${t("status.line.memory", { mb: heapMb })}\n`;
    if (data.version) {
      message += `${t("status.line.version", { version: data.version })}\n`;
    }

    // Add agent information
    const currentAgent = await fetchCurrentAgent();
    const agentDisplay = currentAgent
      ? getAgentDisplayName(currentAgent)
      : t("status.agent_not_set");
    message += `\n${t("status.line.mode", { mode: agentDisplay })}\n`;

    // Add model information
    const currentModel = fetchCurrentModel();
    const modelName = `${currentModel.providerID}/${currentModel.modelID}`;
    const modelDisplay = currentModel.variant
      ? `🧠 ${modelName} (${currentModel.variant})`
      : `🧠 ${modelName}`;
    message += `${t("status.line.model", { model: modelDisplay })}\n`;

    const currentProject = getCurrentProject();
    if (currentProject) {
      let projectDisplay = currentProject.worktree;
      let linkedWorktreePath: string | null = null;

      try {
        const worktreeContext = await getGitWorktreeDisplayContext(currentProject.worktree);
        if (worktreeContext) {
          projectDisplay = worktreeContext.branch
            ? `${worktreeContext.mainProjectPath}: ${worktreeContext.branch}`
            : worktreeContext.mainProjectPath;
          linkedWorktreePath = worktreeContext.isLinkedWorktree
            ? worktreeContext.activeWorktreePath
            : null;
        }
      } catch (error) {
        logger.debug("[Status] Could not resolve git worktree metadata", error);
      }

      message += `\n${t("status.project_selected", { project: projectDisplay })}\n`;
      if (linkedWorktreePath) {
        message += `${t("status.worktree_selected", { worktree: linkedWorktreePath })}\n`;
      }
    } else {
      message += `\n${t("status.project_not_selected")}\n`;
      message += t("status.project_hint");
    }

    const currentSession = getCurrentSession();
    if (currentSession) {
      const title = formatSessionTitle(await fetchSessionTitle(currentSession));
      message += `\n${t("status.session_selected", { title })}\n`;
    } else {
      message += `\n${t("status.session_not_selected")}\n`;
      message += t("status.session_hint");
    }

    if (ctx.chat) {
      if (!pinnedMessageManager.isInitialized()) {
        pinnedMessageManager.initialize(ctx.api, ctx.chat.id);
      }
      // Fetch context limit if not yet loaded (e.g. fresh bot start)
      if (pinnedMessageManager.getContextLimit() === 0) {
        await pinnedMessageManager.refreshContextLimit();
      }
      keyboardManager.initialize(ctx.api, ctx.chat.id);
    }
    // Sync current context (tokens used + limit) into keyboard state
    const contextInfo = pinnedMessageManager.getContextInfo();
    if (contextInfo) {
      keyboardManager.updateContext(contextInfo.tokensUsed, contextInfo.tokensLimit);
    }
    const keyboard = keyboardManager.getKeyboard();
    if (ctx.chat) {
      await sendBotText({
        api: ctx.api,
        chatId: ctx.chat.id,
        text: message,
        options: keyboard ? { reply_markup: keyboard } : {},
      });
    } else {
      await ctx.reply(message, keyboard ? { reply_markup: keyboard } : {});
    }
  } catch (error) {
    if (isExpectedOpencodeUnavailableError(error)) {
      logger.warn("[Bot] OpenCode server unavailable; cannot report status");
    } else {
      logger.error("[Bot] Error checking server status:", error);
    }
    const botVersion = await getBotVersion();
    await ctx.reply(
      `${t("status.header_unavailable")}\n${t("status.line.bot_version", { version: botVersion })}\n\n${t("status.unavailable_hint")}`,
    );
  }
}
