import type { Context, NextFunction } from "grammy";
import { logger } from "../../utils/logger.js";
import { t } from "../../i18n/index.js";

/** A receipt means Telegram input reached the bot, not that the model read it. */
export async function promptReceiptMiddleware(ctx: Context, next: NextFunction): Promise<void> {
  const message = ctx.message;
  const text = message?.text ?? message?.caption ?? "";
  const hasContent = Boolean(text.trim() || message?.photo?.length || message?.document || message?.voice || message?.audio || message?.video || message?.animation || message?.video_note);
  if (!ctx.chat || !message || !hasContent || text.trim().startsWith("/")) {
    await next();
    return;
  }

  // Neither Telegram feedback request may delay admission to OpenCode's inbox.
  void Promise.resolve().then(() => ctx.api.sendChatAction(ctx.chat!.id, "typing")).catch((error) => {
    logger.debug("[PromptReceipt] Typing feedback unavailable:", error);
  });
  void Promise.resolve().then(() => ctx.api.setMessageReaction(ctx.chat!.id, message.message_id, [
    { type: "emoji", emoji: "👀" },
  ])).catch(async (error) => {
    logger.debug("[PromptReceipt] Reaction unavailable, sending a text receipt:", error);
    await ctx.reply(t("bot.prompt_received"), {
      disable_notification: true,
      reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true },
    }).catch((replyError) => logger.debug("[PromptReceipt] Text receipt unavailable:", replyError));
  });
  await next();
}
