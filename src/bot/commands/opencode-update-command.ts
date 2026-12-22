import { CommandContext, Context } from "grammy";
import { config } from "../../config.js";
import { t } from "../../i18n/index.js";
import {
  getOpencodeApiVersion,
  readLocalOpencodeVersion,
  resolveLocalOpencodeTarget,
  upgradeLocalOpencode,
} from "../../opencode/process.js";
import { getActiveOpencodeServer } from "../../opencode/server-target.js";
import { isUpgradeRunning, setUpgradeRunning } from "../../opencode/upgrade-lock.js";
import { isContainerRuntime } from "../../runtime/container.js";
import { logger } from "../../utils/logger.js";
import { safeBackgroundTask } from "../../utils/safe-background-task.js";
import { editBotText } from "../messages/telegram-text.js";

async function updateAndCheckVersion(): Promise<string> {
  const previous = await readLocalOpencodeVersion();
  const result = await upgradeLocalOpencode();
  if (result.status === "failed") {
    return t("opencode_update.failed_with_error", {
      error: result.output || t("common.unknown_error"),
    });
  }
  const version = await readLocalOpencodeVersion();
  if (!version) return t("opencode_update.unverified");
  const api = getOpencodeApiVersion(version);
  if (api !== config.opencode.serverVersion) {
    return t("opencode_update.mismatch", { version, api });
  }
  if (result.status === "updated" && (!previous || version === previous)) {
    return t("opencode_update.unverified");
  }
  return t(result.status === "current" ? "opencode_update.current" : "opencode_update.success", {
    version,
  });
}

export async function opencodeUpdateCommand(ctx: CommandContext<Context>): Promise<void> {
  if (isContainerRuntime()) {
    await ctx.reply(t("runtime.container.command_unavailable"));
    return;
  }

  if (!resolveLocalOpencodeTarget(getActiveOpencodeServer().url)) {
    await ctx.reply(t("opencode_update.remote_configured"));
    return;
  }

  if (isUpgradeRunning()) {
    await ctx.reply(t("opencode_update.busy"));
    return;
  }
  if (config.opencode.serverVersion === "v1" && ctx.match?.trim() !== "confirm") {
    await ctx.reply(t("opencode_update.confirm"));
    return;
  }

  setUpgradeRunning(true);
  const statusMessage = await ctx.reply(t("opencode_update.updating")).catch((error) => {
    setUpgradeRunning(false);
    throw error;
  });
  safeBackgroundTask({
    taskName: "bot.opencodeUpdate",
    task: async () => {
      let text: string;
      try {
        text = await updateAndCheckVersion();
      } catch (error) {
        logger.error("[Bot] Error in /opencode_update:", error);
        text = t("opencode_update.failed_with_error", { error: t("common.unknown_error") });
      } finally {
        setUpgradeRunning(false);
      }

      await editBotText({
        api: ctx.api,
        chatId: ctx.chat.id,
        messageId: statusMessage.message_id,
        text,
      });
    },
  });
}
