import type { Context } from "grammy";
import { isTtsConfigured } from "../../app/services/tts-service.js";
import {
  getCompactOutputMode,
  getDeleteCompactProgressOnFinish,
  getPromptQueueMode,
  getResponseStreamingMode,
  getSendDiffFileAttachments,
  getPinnedDashboardEnabled,
  getShowAssistantRunFooter,
  getShowBottomKeyboard,
  getShowThinkingContent,
  getTtsMode,
  isOwnerUser,
  setCompactOutputMode,
  setDeleteCompactProgressOnFinish,
  setPinnedDashboardEnabled,
  setPromptQueueMode,
  setResponseStreamingMode,
  setSendDiffFileAttachments,
  setShowAssistantRunFooter,
  setShowBottomKeyboard,
  setShowThinkingContent,
  setTtsMode,
  type ResponseStreamingMode,
  type TtsMode,
} from "../../app/stores/settings-store.js";
import type { PromptQueueMode } from "../../app/types/settings.js";
import { t } from "../../i18n/index.js";
import { opencodeServerVersion } from "../../opencode/client.js";
import { logger } from "../../utils/logger.js";
import { appendInlineMenuCancelButton, ensureActiveInlineMenu } from "../menus/inline-menu.js";
import { pinnedMessageManager } from "../pinned/pinned-message-manager.js";
import { removeKeyboard } from "../keyboards/main-reply-keyboard.js";
import { enableTelegramLegacyMode, setTelegramCompatibility, useLiveUpdates, useRichText } from "../services/telegram-compatibility.js";
import {
  buildSettingsMenuView,
  SETTINGS_ASSISTANT_FOOTER_CALLBACK,
  SETTINGS_BOTTOM_KEYBOARD_CALLBACK,
  SETTINGS_CALLBACK_PREFIX,
  SETTINGS_COMPACT_OUTPUT_CALLBACK,
  SETTINGS_DELETE_PROGRESS_ON_FINISH_CALLBACK,
  SETTINGS_DIFF_FILES_CALLBACK,
  SETTINGS_PIN_SESSION_DASHBOARD_CALLBACK,
  SETTINGS_PROMPT_QUEUE_CALLBACK,
  SETTINGS_RESPONSE_STREAMING_CALLBACK,
  SETTINGS_RICH_TEXT_CALLBACK,
  SETTINGS_LIVE_UPDATES_CALLBACK,
  SETTINGS_LEGACY_CALLBACK,
  SETTINGS_THINKING_CONTENT_CALLBACK,
  SETTINGS_TTS_CALLBACK,
} from "../menus/settings-menu.js";

/** V2 cycles Off → Queue → Steer; V1 toggles its own queue on and off. */
function getNextPromptQueueMode(mode: PromptQueueMode): PromptQueueMode {
  if (mode === "off") {
    return "queue";
  }

  if (mode === "queue" && opencodeServerVersion === "v2") {
    return "steer";
  }

  return "off";
}

function getTtsSavedMessageKey(mode: TtsMode): "tts.off" | "tts.all" | "tts.auto" {
  if (mode === "all") {
    return "tts.all";
  }

  if (mode === "auto") {
    return "tts.auto";
  }

  return "tts.off";
}

function getNextTtsMode(mode: TtsMode): TtsMode {
  if (mode === "off") {
    return "all";
  }

  if (mode === "all") {
    return "auto";
  }

  return "off";
}

function getNextResponseStreamingMode(mode: ResponseStreamingMode): ResponseStreamingMode {
  return mode === "edit" ? "draft" : "edit";
}

export async function handleSettingsCallback(ctx: Context): Promise<boolean> {
  const callbackData = ctx.callbackQuery?.data;

  if (!callbackData?.startsWith(SETTINGS_CALLBACK_PREFIX)) {
    return false;
  }

  const isActiveMenu = await ensureActiveInlineMenu(ctx, "settings");
  if (!isActiveMenu) {
    return true;
  }

  try {
    if (callbackData === SETTINGS_RICH_TEXT_CALLBACK || callbackData === SETTINGS_LIVE_UPDATES_CALLBACK || callbackData === SETTINGS_LEGACY_CALLBACK) {
      if (!isOwnerUser(ctx.from?.id)) {
        await ctx.answerCallbackQuery();
        return true;
      }
      if (callbackData === SETTINGS_RICH_TEXT_CALLBACK) setTelegramCompatibility("richText", !useRichText());
      else if (callbackData === SETTINGS_LIVE_UPDATES_CALLBACK) setTelegramCompatibility("liveUpdates", !useLiveUpdates());
      else enableTelegramLegacyMode();
      const { text, keyboard } = buildSettingsMenuView();
      await ctx.answerCallbackQuery({ text: t("settings.saved") });
      await ctx.editMessageText(text, { reply_markup: appendInlineMenuCancelButton(keyboard, "settings") });
      return true;
    }
    if (callbackData === SETTINGS_COMPACT_OUTPUT_CALLBACK) {
      setCompactOutputMode(!getCompactOutputMode());
      const { text, keyboard } = buildSettingsMenuView();
      await ctx.answerCallbackQuery({ text: t("settings.saved") });
      await ctx.editMessageText(text, {
        reply_markup: appendInlineMenuCancelButton(keyboard, "settings"),
      });
      return true;
    }

    if (callbackData === SETTINGS_DELETE_PROGRESS_ON_FINISH_CALLBACK) {
      setDeleteCompactProgressOnFinish(!getDeleteCompactProgressOnFinish());
      const { text, keyboard } = buildSettingsMenuView();
      await ctx.answerCallbackQuery({ text: t("settings.saved") });
      await ctx.editMessageText(text, {
        reply_markup: appendInlineMenuCancelButton(keyboard, "settings"),
      });
      return true;
    }

    if (callbackData === SETTINGS_THINKING_CONTENT_CALLBACK) {
      setShowThinkingContent(!getShowThinkingContent());
      const { text, keyboard } = buildSettingsMenuView();
      await ctx.answerCallbackQuery({ text: t("settings.saved") });
      await ctx.editMessageText(text, {
        reply_markup: appendInlineMenuCancelButton(keyboard, "settings"),
      });
      return true;
    }

    if (callbackData === SETTINGS_RESPONSE_STREAMING_CALLBACK) {
      setResponseStreamingMode(getNextResponseStreamingMode(getResponseStreamingMode()));
      const { text, keyboard } = buildSettingsMenuView();
      await ctx.answerCallbackQuery({ text: t("settings.saved") });
      await ctx.editMessageText(text, {
        reply_markup: appendInlineMenuCancelButton(keyboard, "settings"),
      });
      return true;
    }

    if (callbackData === SETTINGS_DIFF_FILES_CALLBACK) {
      setSendDiffFileAttachments(!getSendDiffFileAttachments());
      const { text, keyboard } = buildSettingsMenuView();
      await ctx.answerCallbackQuery({ text: t("settings.saved") });
      await ctx.editMessageText(text, {
        reply_markup: appendInlineMenuCancelButton(keyboard, "settings"),
      });
      return true;
    }

    if (callbackData === SETTINGS_PROMPT_QUEUE_CALLBACK) {
      setPromptQueueMode(getNextPromptQueueMode(getPromptQueueMode()));
      const { text, keyboard } = buildSettingsMenuView();
      await ctx.answerCallbackQuery({ text: t("settings.saved") });
      await ctx.editMessageText(text, {
        reply_markup: appendInlineMenuCancelButton(keyboard, "settings"),
      });
      return true;
    }

    if (callbackData === SETTINGS_ASSISTANT_FOOTER_CALLBACK) {
      setShowAssistantRunFooter(!getShowAssistantRunFooter());
      const { text, keyboard } = buildSettingsMenuView();
      await ctx.answerCallbackQuery({ text: t("settings.saved") });
      await ctx.editMessageText(text, {
        reply_markup: appendInlineMenuCancelButton(keyboard, "settings"),
      });
      return true;
    }

    if (callbackData === SETTINGS_PIN_SESSION_DASHBOARD_CALLBACK) {
      const nextEnabled = !getPinnedDashboardEnabled();
      const chatId = ctx.chat?.id ?? ctx.callbackQuery?.message?.chat?.id;
      if (ctx.api && chatId !== undefined) {
        pinnedMessageManager.initialize(ctx.api, chatId);
      }
      await pinnedMessageManager.applyPinnedDashboardEnabled(nextEnabled);
      setPinnedDashboardEnabled(nextEnabled);
      const { text, keyboard } = buildSettingsMenuView();
      await ctx.answerCallbackQuery({ text: t("settings.saved") });
      await ctx.editMessageText(text, {
        reply_markup: appendInlineMenuCancelButton(keyboard, "settings"),
      });
      return true;
    }

    if (callbackData === SETTINGS_BOTTOM_KEYBOARD_CALLBACK) {
      const nextEnabled = !getShowBottomKeyboard();
      setShowBottomKeyboard(nextEnabled);
      if (!nextEnabled) {
        // Telegram only removes a persistent reply keyboard when a message
        // carries remove_keyboard, so drop it right away.
        await ctx.reply(t("settings.bottom_keyboard.removed"), {
          reply_markup: removeKeyboard(),
        }).catch((error) => {
          logger.warn("[Settings] Failed to remove bottom keyboard:", error);
        });
      }
      const { text, keyboard } = buildSettingsMenuView();
      await ctx.answerCallbackQuery({ text: t("settings.saved") });
      await ctx.editMessageText(text, {
        reply_markup: appendInlineMenuCancelButton(keyboard, "settings"),
      });
      return true;
    }

    if (callbackData === SETTINGS_TTS_CALLBACK) {
      const nextMode = getNextTtsMode(getTtsMode());

      if (nextMode !== "off" && !isTtsConfigured()) {
        await ctx.answerCallbackQuery({ text: t("tts.not_configured"), show_alert: true });
        return true;
      }

      setTtsMode(nextMode);
      const { text, keyboard } = buildSettingsMenuView();
      await ctx.answerCallbackQuery({ text: t(getTtsSavedMessageKey(nextMode)) });
      await ctx.editMessageText(text, {
        reply_markup: appendInlineMenuCancelButton(keyboard, "settings"),
      });
      return true;
    }

    await ctx.answerCallbackQuery({ text: t("callback.processing_error") });
    return true;
  } catch (error) {
    logger.error("[Settings] Error handling settings callback:", error);
    await ctx.answerCallbackQuery({ text: t("callback.processing_error") }).catch(() => {});
    return true;
  }
}
