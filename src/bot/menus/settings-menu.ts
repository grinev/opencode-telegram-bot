import { InlineKeyboard } from "grammy";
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
  type ResponseStreamingMode,
  type TtsMode,
} from "../../app/stores/settings-store.js";
import type { PromptQueueMode } from "../../app/types/settings.js";
import { t } from "../../i18n/index.js";
import { opencodeServerVersion } from "../../opencode/client.js";
import { useLiveUpdates, useRichText } from "../services/telegram-compatibility.js";

export const SETTINGS_CALLBACK_PREFIX = "settings:";
export const SETTINGS_COMPACT_OUTPUT_CALLBACK = `${SETTINGS_CALLBACK_PREFIX}compact_output`;
export const SETTINGS_DELETE_PROGRESS_ON_FINISH_CALLBACK = `${SETTINGS_CALLBACK_PREFIX}delete_progress_on_finish`;
export const SETTINGS_THINKING_CONTENT_CALLBACK = `${SETTINGS_CALLBACK_PREFIX}thinking_content`;
export const SETTINGS_RESPONSE_STREAMING_CALLBACK = `${SETTINGS_CALLBACK_PREFIX}response_streaming`;
export const SETTINGS_RICH_TEXT_CALLBACK = `${SETTINGS_CALLBACK_PREFIX}rich_text`;
export const SETTINGS_LIVE_UPDATES_CALLBACK = `${SETTINGS_CALLBACK_PREFIX}live_updates`;
export const SETTINGS_LEGACY_CALLBACK = `${SETTINGS_CALLBACK_PREFIX}legacy`;
export const SETTINGS_DIFF_FILES_CALLBACK = `${SETTINGS_CALLBACK_PREFIX}diff_files`;
export const SETTINGS_ASSISTANT_FOOTER_CALLBACK = `${SETTINGS_CALLBACK_PREFIX}assistant_footer`;
export const SETTINGS_PIN_SESSION_DASHBOARD_CALLBACK = `${SETTINGS_CALLBACK_PREFIX}pin_session_dashboard`;
export const SETTINGS_TTS_CALLBACK = `${SETTINGS_CALLBACK_PREFIX}tts`;
export const SETTINGS_PROMPT_QUEUE_CALLBACK = `${SETTINGS_CALLBACK_PREFIX}prompt_queue`;
export const SETTINGS_BOTTOM_KEYBOARD_CALLBACK = `${SETTINGS_CALLBACK_PREFIX}bottom_keyboard`;

export function formatBooleanSettingValue(enabled: boolean): string {
  return enabled ? t("settings.value.on") : t("settings.value.off");
}

export function formatTtsModeValue(mode: TtsMode): string {
  if (mode === "all") {
    return t("status.tts.all");
  }

  if (mode === "auto") {
    return t("status.tts.auto");
  }

  return t("status.tts.off");
}

export function formatResponseStreamingModeValue(mode: ResponseStreamingMode): string {
  return mode === "draft"
    ? t("settings.response_streaming.draft")
    : t("settings.response_streaming.edit");
}

/** V2 names the three modes; V1 has only the bot's own queue, so it stays On/Off. */
export function formatPromptQueueModeValue(mode: PromptQueueMode): string {
  if (opencodeServerVersion !== "v2") {
    return formatBooleanSettingValue(mode !== "off");
  }

  if (mode === "queue") {
    return t("settings.prompt_queue.queue");
  }

  if (mode === "steer") {
    return t("settings.prompt_queue.steer");
  }

  return t("settings.value.off");
}

export function buildSettingsMenuView(): { text: string; keyboard: InlineKeyboard } {
  const compactOutputMode = getCompactOutputMode();
  const deleteCompactProgressOnFinish = getDeleteCompactProgressOnFinish();
  const showThinkingContent = getShowThinkingContent();
  const responseStreamingMode = getResponseStreamingMode();
  const sendDiffFileAttachments = getSendDiffFileAttachments();
  const showAssistantRunFooter = getShowAssistantRunFooter();
  const pinnedDashboardEnabled = getPinnedDashboardEnabled();
  const ttsMode = getTtsMode();
  const promptQueueMode = getPromptQueueMode();
  const showBottomKeyboard = getShowBottomKeyboard();
  const keyboard = new InlineKeyboard()
    .text(
      `${t("settings.compact_output.label")}: ${formatBooleanSettingValue(compactOutputMode)}`,
      SETTINGS_COMPACT_OUTPUT_CALLBACK,
    );

  if (compactOutputMode) {
    keyboard.row().text(
      `${t("settings.delete_progress_on_finish.label")}: ${formatBooleanSettingValue(deleteCompactProgressOnFinish)}`,
      SETTINGS_DELETE_PROGRESS_ON_FINISH_CALLBACK,
    );
  } else {
    keyboard.row().text(
      `${t("settings.thinking_content.label")}: ${formatBooleanSettingValue(showThinkingContent)}`,
      SETTINGS_THINKING_CONTENT_CALLBACK,
    );

    keyboard.row().text(
      `${t("settings.diff_files.label")}: ${formatBooleanSettingValue(sendDiffFileAttachments)}`,
      SETTINGS_DIFF_FILES_CALLBACK,
    );
  }

  keyboard
    .row()
    .text(
      `${t("settings.response_streaming.label")}: ${formatResponseStreamingModeValue(responseStreamingMode)}`,
      SETTINGS_RESPONSE_STREAMING_CALLBACK,
    )
    .row()
    .text(
      `${t("settings.assistant_footer.label")}: ${formatBooleanSettingValue(showAssistantRunFooter)}`,
      SETTINGS_ASSISTANT_FOOTER_CALLBACK,
    )
    .row()
    .text(
      `${t("settings.pin_session_dashboard.label")}: ${formatBooleanSettingValue(pinnedDashboardEnabled)}`,
      SETTINGS_PIN_SESSION_DASHBOARD_CALLBACK,
    )
    .row()
    .text(`${t("settings.tts.label")}: ${formatTtsModeValue(ttsMode)}`, SETTINGS_TTS_CALLBACK)
    .row()
    .text(
      `${t("settings.prompt_queue.label")}: ${formatPromptQueueModeValue(promptQueueMode)}`,
      SETTINGS_PROMPT_QUEUE_CALLBACK,
    )
    .row()
    .text(
      `${t("settings.bottom_keyboard.label")}: ${formatBooleanSettingValue(showBottomKeyboard)}`,
      SETTINGS_BOTTOM_KEYBOARD_CALLBACK,
    )
    .row()
    .text(
      `${t("settings.compat.rich")}: ${formatBooleanSettingValue(useRichText())}`,
      SETTINGS_RICH_TEXT_CALLBACK,
    )
    .row()
    .text(
      `${t("settings.compat.live")}: ${formatBooleanSettingValue(useLiveUpdates())}`,
      SETTINGS_LIVE_UPDATES_CALLBACK,
    )
    .row()
    .text(t("settings.compat.legacy"), SETTINGS_LEGACY_CALLBACK);

  return {
    text: `${t("settings.menu.title")}\n\n${t("settings.compat.note")}`,
    keyboard,
  };
}
