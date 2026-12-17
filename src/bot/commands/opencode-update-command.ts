import { CommandContext, Context } from "grammy";
import { t } from "../../i18n/index.js";
import {
  readLocalOpencodeVersion,
  resolveLocalOpencodeTarget,
  upgradeLocalOpencode,
} from "../../opencode/process.js";
import { getActiveOpencodeServer } from "../../opencode/server-target.js";
import { isContainerRuntime } from "../../runtime/container.js";
import { safeBackgroundTask } from "../../utils/safe-background-task.js";
import { editBotText } from "../messages/telegram-text.js";

/**
 * Command handler for /opencode-update
 * Runs `opencode upgrade` for the local OpenCode CLI; a running server keeps the
 * old version until it is restarted with /opencode_stop and /opencode_start.
 */
export async function opencodeUpdateCommand(ctx: CommandContext<Context>): Promise<void> {
  if (isContainerRuntime()) {
    await ctx.reply(t("runtime.container.command_unavailable"));
    return;
  }

  if (!resolveLocalOpencodeTarget(getActiveOpencodeServer().url)) {
    await ctx.reply(t("opencode_update.remote_configured"));
    return;
  }

  const statusMessage = await ctx.reply(t("opencode_update.updating"));
  safeBackgroundTask({
    taskName: "bot.opencodeUpdate",
    task: async () => {
      const result = await upgradeLocalOpencode().catch(() => ({ ok: false, output: "" }));
      const text = result.ok
        ? t("opencode_update.success", {
            version: (await readLocalOpencodeVersion()) ?? t("common.unknown"),
          })
        : t("opencode_update.failed_with_error", {
            error: result.output || t("common.unknown_error"),
          });

      await editBotText({
        api: ctx.api,
        chatId: ctx.chat.id,
        messageId: statusMessage.message_id,
        text,
      });
    },
  });
}
