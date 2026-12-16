import type { CommandContext, Context } from "grammy";
import { formatUsageLimits } from "../../app/formatters/usage-formatter.js";
import { t } from "../../i18n/index.js";
import { opencodeV2Client } from "../../opencode/client.js";
import { logger } from "../../utils/logger.js";
import { safeBackgroundTask } from "../../utils/safe-background-task.js";
import { sendBotText } from "../messages/telegram-text.js";

async function loadUsageText(): Promise<string> {
  const { data, error } = await opencodeV2Client.usage.limits();
  if (data === undefined) {
    logger.warn("[Bot] Could not load OpenCode Go limits for /usage", error);
    return t("usage.error");
  }
  return data === null ? t("usage.unavailable") : formatUsageLimits(data);
}

export function usageCommand(ctx: CommandContext<Context>): void {
  const { api, chat } = ctx;
  safeBackgroundTask({
    taskName: "bot.usage",
    task: async () => {
      const text = await loadUsageText();
      await sendBotText({ api, chatId: chat.id, text });
    },
  });
}
