import type { CommandContext, Context } from "grammy";
import { isOwnerUser } from "../../app/stores/settings-store.js";
import { t } from "../../i18n/index.js";
import { logger } from "../../utils/logger.js";
import { enableTelegramLegacyMode } from "../services/telegram-compatibility.js";

export async function legacyCommand(ctx: CommandContext<Context>): Promise<void> {
  if (!isOwnerUser(ctx.from?.id)) return;
  try {
    enableTelegramLegacyMode();
  } catch (error) {
    logger.error("[Settings] Could not enable Telegram legacy mode:", error);
    await ctx.reply(t("callback.processing_error"));
    return;
  }
  await ctx.reply(t("settings.compat.legacy_enabled"));
}
