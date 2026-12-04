import type { Context } from "grammy";
import { createIncomingPrompt, type IncomingPrompt } from "../../app/types/prompt.js";
import {
  downloadTelegramFile,
  MAX_FILE_SIZE_BYTES,
} from "../../app/services/file-download-service.js";
import { getModelCapabilities, supportsInput } from "../../app/services/model-capabilities-service.js";
import { getStoredModel } from "../../app/services/model-selection-service.js";
import { opencodeServerVersion } from "../../opencode/client.js";
import {
  isVideoFile,
  prepareVideo,
  VideoPreparationError,
  type VideoPreparationErrorCode,
} from "../../app/services/video-preparation-service.js";
import { t } from "../../i18n/index.js";
import { logger } from "../../utils/logger.js";
import { flushPendingPrompt } from "./message-merger.js";
import { processUserPrompt, type ProcessPromptDeps } from "./prompt.js";
import { rejectQueuedMediaBeforePreparation, tryEnqueuePromptIfBusy } from "./prompt-queue-dispatch.js";

export interface TelegramVideoInput {
  fileId: string;
  filename: string;
  mime: string;
  fileSize?: number;
}

export interface VideoHandlerDeps extends ProcessPromptDeps {
  prepareVideo?: typeof prepareVideo;
  processPrompt?: (ctx: Context, input: IncomingPrompt, deps: ProcessPromptDeps) => Promise<boolean>;
}

const VIDEO_ERROR_LOCALIZATION_KEYS: Record<
  VideoPreparationErrorCode,
  Parameters<typeof t>[0]
> = {
  unsupported_model: "bot.video_model_unsupported",
  processor_unavailable: "bot.video_processor_unavailable",
  processing_failed: "bot.video_processing_error",
  too_large: "bot.video_too_large",
};

/** User-facing message key for a failed video preparation. */
export function videoErrorMessageKey(
  error: unknown,
  fallback: Parameters<typeof t>[0] = "bot.video_processing_error",
): Parameters<typeof t>[0] {
  return error instanceof VideoPreparationError
    ? VIDEO_ERROR_LOCALIZATION_KEYS[error.code]
    : fallback;
}

export function getTelegramVideoInput(ctx: Context): TelegramVideoInput | null {
  const message = ctx.message;
  if (!message) return null;
  const media = message.video ?? message.animation ?? message.video_note;
  if (media) {
    return {
      fileId: media.file_id,
      filename: ("file_name" in media && media.file_name) || `video-${message.message_id}.mp4`,
      // Let the preparation service infer the MIME type from the extension when
      // Telegram omits it: a hardcoded video/mp4 mislabels WebM or MOV input.
      mime: ("mime_type" in media && media.mime_type) || "",
      ...(media.file_size === undefined ? {} : { fileSize: media.file_size }),
    };
  }
  const doc = message.document;
  if (doc && isVideoFile(doc.mime_type || "", doc.file_name)) {
    return {
      fileId: doc.file_id,
      filename: doc.file_name || "video.mp4",
      mime: doc.mime_type || "",
      ...(doc.file_size === undefined ? {} : { fileSize: doc.file_size }),
    };
  }
  return null;
}

export async function handleVideoMessage(ctx: Context, deps: VideoHandlerDeps): Promise<void> {
  const video = getTelegramVideoInput(ctx);
  if (!video) return;
  flushPendingPrompt(ctx.chat!.id);
  const caption = ctx.message?.caption || "";
  const processPrompt = deps.processPrompt ?? processUserPrompt;
  try {
    if (video.fileSize !== undefined && video.fileSize > MAX_FILE_SIZE_BYTES) {
      await ctx.reply(t("bot.video_too_large"));
      return;
    }
    const model = (deps.getStoredModel ?? getStoredModel)();
    const capabilities = await (deps.getModelCapabilities ?? getModelCapabilities)(model.providerID, model.modelID);
    // OpenCode V2 never forwards raw video bytes to the model, even when the
    // catalog advertises video input, so V2 always needs sampled image frames.
    const allowNativeVideo = opencodeServerVersion === "v1";
    if (
      !(allowNativeVideo && supportsInput(capabilities, "video")) &&
      !supportsInput(capabilities, "image")
    ) {
      await ctx.reply(t("bot.video_model_unsupported"));
      if (caption.trim()) {
        const input = createIncomingPrompt(caption);
        if (!(await tryEnqueuePromptIfBusy(ctx, { ...input, displayText: caption.trim() }))) {
          await processPrompt(ctx, input, deps);
        }
      }
      return;
    }
    if (await rejectQueuedMediaBeforePreparation(ctx, video.fileSize)) return;
    await ctx.reply(t("bot.video_processing"));
    const downloaded = await (deps.downloadFile ?? downloadTelegramFile)(ctx.api, video.fileId);
    const prepared = await (deps.prepareVideo ?? prepareVideo)(downloaded.buffer, {
      filename: video.filename,
      mime: video.mime,
      capabilities,
      allowNativeVideo,
      framePrefix: `video-${ctx.message?.message_id ?? 0}`,
    });
    const input = createIncomingPrompt([caption, prepared.text].filter(Boolean).join("\n\n"), {
      fileParts: prepared.fileParts,
    });
    if (await tryEnqueuePromptIfBusy(ctx, {
      ...input,
      displayText: caption.trim() || video.filename,
      mediaBytes: downloaded.buffer.length,
    })) return;
    await processPrompt(ctx, input, deps);
  } catch (error) {
    logger.error("[Video] Failed to prepare Telegram video:", error);
    await ctx.reply(t(videoErrorMessageKey(error)));
  }
}
