import type { Context, NextFunction } from "grammy";
import type { FilePartInput, Model } from "@opencode-ai/sdk/v2";
import { config } from "../../config.js";
import { t } from "../../i18n/index.js";
import { getModelCapabilities, supportsInput } from "../../app/services/model-capabilities-service.js";
import { getStoredModel } from "../../app/services/model-selection-service.js";
import { opencodeServerVersion } from "../../opencode/client.js";
import { logger } from "../../utils/logger.js";
import {
  downloadTelegramFile,
  isFileSizeAllowed,
  isTextMimeType,
  MAX_FILE_SIZE_BYTES,
  toDataUri,
} from "../../app/services/file-download-service.js";
import {
  getBinaryUploadExtension,
  stageBinaryUpload,
  type BinaryUploadExtension,
} from "../../app/services/binary-upload-service.js";
import { processUserPrompt, type ProcessPromptDeps } from "./prompt.js";
import { createIncomingPrompt, type IncomingPrompt } from "../../app/types/prompt.js";
import { flushPendingPrompt } from "./message-merger.js";
import { handleUnsupportedMessages } from "./unsupported-message-handler.js";
import {
  getTelegramVideoInput,
  videoErrorMessageKey,
  type TelegramVideoInput,
} from "./video-handler.js";
import { isVideoFile, prepareVideo } from "../../app/services/video-preparation-service.js";
import {
  rejectQueuedMediaBeforePreparation,
  tryEnqueuePromptIfBusy,
} from "./prompt-queue-dispatch.js";

const DEFAULT_MEDIA_GROUP_DEBOUNCE_MS = 1_000;
// One sampling budget and one processing deadline cover every video in an album.
const ALBUM_VIDEO_FRAME_BUDGET = 24;
const VIDEO_PREPARATION_DEADLINE_MS = 45_000;

type TelegramDocument = NonNullable<NonNullable<Context["message"]>["document"]>;
type TelegramPhoto = NonNullable<NonNullable<Context["message"]>["photo"]>;

type PendingMediaGroupItem = {
  ctx: Context;
  messageId: number;
  caption: string;
} & (
  | {
      kind: "photo";
      photos: TelegramPhoto;
    }
  | {
      kind: "document";
      document: TelegramDocument;
    }
  | {
      kind: "video";
      video: TelegramVideoInput;
    }
  | {
      kind: "unsupported";
    }
);

type ValidMediaGroupItem =
  | {
      kind: "file" | "video";
      ctx: Context;
      messageId: number;
      fileId: string;
      mime: string;
      filename: string;
    }
  | {
      kind: "text";
      ctx: Context;
      fileId: string;
      filename: string;
    }
  | {
      kind: "binary";
      ctx: Context;
      fileId: string;
      filename: string;
      extension: BinaryUploadExtension;
    };

interface MediaGroupBatch {
  timer: ReturnType<typeof setTimeout>;
  items: PendingMediaGroupItem[];
}

interface ValidatedMediaGroup {
  items: ValidMediaGroupItem[];
  capabilities: Model["capabilities"] | null;
}

interface MediaGroupValidationError {
  reason: string;
}

export interface MediaGroupHandlerDeps extends ProcessPromptDeps {
  prepareVideo?: typeof prepareVideo;
  downloadFile?: (
    api: Context["api"],
    fileId: string,
  ) => Promise<{ buffer: Buffer; filePath: string }>;
  getModelCapabilities?: (
    providerId: string,
    modelId: string,
  ) => Promise<Model["capabilities"] | null>;
  getStoredModel?: () => { providerID: string; modelID: string };
  processPrompt?: (
    ctx: Context,
    input: IncomingPrompt,
    deps: ProcessPromptDeps,
  ) => Promise<boolean>;
}

export interface MediaGroupHandlerOptions {
  debounceMs?: number;
}

export class MediaGroupAttachmentHandler {
  private readonly deps: MediaGroupHandlerDeps;
  private readonly debounceMs: number;
  private readonly batches = new Map<string, MediaGroupBatch>();

  constructor(deps: MediaGroupHandlerDeps, options: MediaGroupHandlerOptions = {}) {
    this.deps = deps;
    this.debounceMs = options.debounceMs ?? DEFAULT_MEDIA_GROUP_DEBOUNCE_MS;
  }

  async handle(ctx: Context, next: NextFunction): Promise<void> {
    const item = this.createPendingItem(ctx);

    if (!item) {
      await next();
      return;
    }

    const mediaGroupId = ctx.message?.media_group_id;
    const chatId = ctx.chat?.id;
    if (!mediaGroupId || chatId === undefined) {
      await next();
      return;
    }

    flushPendingPrompt(chatId);

    const key = this.getBatchKey(chatId, mediaGroupId);
    const existingBatch = this.batches.get(key);

    if (existingBatch) {
      clearTimeout(existingBatch.timer);
      existingBatch.items.push(item);
      existingBatch.timer = this.createFlushTimer(key);
      return;
    }

    this.batches.set(key, {
      items: [item],
      timer: this.createFlushTimer(key),
    });
  }

  async flushAll(): Promise<void> {
    const keys = Array.from(this.batches.keys());
    await Promise.all(keys.map((key) => this.flushBatch(key)));
  }

  private createPendingItem(ctx: Context): PendingMediaGroupItem | null {
    const message = ctx.message;
    const mediaGroupId = message?.media_group_id;

    if (!message || !mediaGroupId || !ctx.chat) {
      return null;
    }

    const baseItem = {
      ctx,
      messageId: message.message_id,
      caption: message.caption || "",
    };

    if (message.photo && message.photo.length > 0) {
      return {
        ...baseItem,
        kind: "photo",
        photos: message.photo,
      };
    }

    if (message.document) {
      return {
        ...baseItem,
        kind: "document",
        document: message.document,
      };
    }

    const video = getTelegramVideoInput(ctx);
    if (video) return { ...baseItem, kind: "video", video };

    return {
      ...baseItem,
      kind: "unsupported",
    };
  }

  private getBatchKey(chatId: number | string, mediaGroupId: string): string {
    return `${chatId}:${mediaGroupId}`;
  }

  private createFlushTimer(key: string): ReturnType<typeof setTimeout> {
    return setTimeout(() => {
      this.flushBatch(key).catch((err: unknown) => {
        logger.error(`[MediaGroup] Unhandled media group flush failure: key=${key}`, err);
      });
    }, this.debounceMs);
  }

  private async flushBatch(key: string): Promise<void> {
    const batch = this.batches.get(key);
    if (!batch) {
      return;
    }

    clearTimeout(batch.timer);
    this.batches.delete(key);

    const items = [...batch.items].sort((left, right) => left.messageId - right.messageId);
    const replyCtx = items[0]?.ctx;

    if (!replyCtx) {
      return;
    }

    logger.info(`[MediaGroup] Processing Telegram media group: key=${key}, items=${items.length}`);

    try {
      // One unsupported sibling must not
      // silently discard the valid rest of the album: report it and keep
      // processing whatever is supported.
      const supportedItems = items.filter((item) => item.kind !== "unsupported");
      const unsupportedContexts = items
        .filter((item) => item.kind === "unsupported")
        .map((item) => item.ctx);
      if (unsupportedContexts.length > 0) {
        const reported = await handleUnsupportedMessages(unsupportedContexts);
        if (!reported) {
          await replyCtx.reply(t("bot.message_type_unsupported"));
        }
        if (supportedItems.length === 0) {
          return;
        }
      }

      const mediaBytes = supportedItems.reduce<number | undefined>((total, item) => {
        if (total === undefined) {
          return undefined;
        }
        if (item.kind === "photo") {
          const size = item.photos[item.photos.length - 1]?.file_size;
          return size === undefined ? undefined : total + size;
        }
        if (item.kind === "document") {
          return item.document.file_size === undefined ? undefined : total + item.document.file_size;
        }
        if (item.kind === "video") {
          return item.video.fileSize === undefined ? undefined : total + item.video.fileSize;
        }
        return total;
      }, 0);
      if (await rejectQueuedMediaBeforePreparation(replyCtx, mediaBytes)) {
        return;
      }

      const validationResult = await this.validateItems(supportedItems);
      if ("reason" in validationResult) {
        logger.warn(
          `[MediaGroup] Rejecting media group: key=${key}, reason=${validationResult.reason}`,
        );
        if (validationResult.reason === "binary_too_large") {
          await replyCtx.reply(t("bot.file_too_large", { maxSizeMb: MAX_FILE_SIZE_BYTES / 1024 ** 2 }));
          return;
        }
        const rejectionKey: Parameters<typeof t>[0] =
          validationResult.reason === "video_too_large"
            ? "bot.video_too_large"
            : validationResult.reason.startsWith("model_no_video")
              ? "bot.video_model_unsupported"
              : "bot.media_group_not_processed";
        await replyCtx.reply(t(rejectionKey));
        return;
      }

      await replyCtx.reply(t("bot.files_downloading"));

      const { promptText, fileParts } = await this.preparePrompt(validationResult.items, items, validationResult.capabilities);
      const processPrompt = this.deps.processPrompt ?? processUserPrompt;

      logger.info(
        `[MediaGroup] Sending media group as one prompt: key=${key}, files=${fileParts.length}, textLength=${promptText.length}`,
      );

      const captions = items
        .map((item) => item.caption.trim())
        .filter((caption) => caption.length > 0);
      if (
        await tryEnqueuePromptIfBusy(replyCtx, {
          ...createIncomingPrompt(promptText, { fileParts }),
          displayText: captions.join(" / ") || `[Album: ${items.length} files]`,
          fileParts,
          ...(mediaBytes === undefined ? {} : { mediaBytes }),
        })
      ) {
        return;
      }
      await processPrompt(replyCtx, createIncomingPrompt(promptText, { fileParts }), this.deps);
    } catch (err) {
      logger.error(`[MediaGroup] Failed to process media group: key=${key}`, err);
      // This runs from a timer: a failed error reply (chat gone, 429) must
      // not escape as an unhandled rejection.
      const errorText = t(
        videoErrorMessageKey(err, "bot.media_group_download_error"),
      );
      await replyCtx.reply(errorText).catch((replyErr: unknown) => {
        logger.warn(`[MediaGroup] Failed to report media group error: key=${key}`, replyErr);
      });
    }
  }

  private async validateItems(
    items: PendingMediaGroupItem[],
  ): Promise<ValidatedMediaGroup | MediaGroupValidationError> {
    const storedModel = (this.deps.getStoredModel ?? getStoredModel)();
    const validItems: ValidMediaGroupItem[] = [];
    let needsImageSupport = false;
    let needsPdfSupport = false;
    let needsVideoSupport = false;
    let capabilities: Model["capabilities"] | null = null;

    for (const item of items) {
      if (item.kind === "unsupported") {
        return { reason: "unsupported_media_kind" };
      }

      if (item.kind === "photo") {
        needsImageSupport = true;
        const largestPhoto = item.photos[item.photos.length - 1];
        if (!largestPhoto) {
          return { reason: "unsupported_media_kind" };
        }
        validItems.push({
          kind: "file",
          ctx: item.ctx,
          messageId: item.messageId,
          fileId: largestPhoto.file_id,
          mime: "image/jpeg",
          filename: `photo-${item.messageId}.jpg`,
        });
        continue;
      }

      if (item.kind === "video") {
        if (item.video.fileSize !== undefined && item.video.fileSize > MAX_FILE_SIZE_BYTES) {
          return { reason: "video_too_large" };
        }
        needsVideoSupport = true;
        validItems.push({ kind: "video", ctx: item.ctx, messageId: item.messageId, ...item.video });
        continue;
      }

      const document = item.document;
      const mimeType = document.mime_type || "";
      const filename = document.file_name || "document";
      const binaryExtension = getBinaryUploadExtension(document.file_name, mimeType);

      if (binaryExtension) {
        if (document.file_size !== undefined && document.file_size > MAX_FILE_SIZE_BYTES) {
          return { reason: "binary_too_large" };
        }
        validItems.push({
          kind: "binary",
          ctx: item.ctx,
          fileId: document.file_id,
          filename: document.file_name || `file${binaryExtension}`,
          extension: binaryExtension,
        });
        continue;
      }

      if (isVideoFile(mimeType, filename)) {
        if (document.file_size !== undefined && document.file_size > MAX_FILE_SIZE_BYTES) {
          return { reason: "video_too_large" };
        }
        needsVideoSupport = true;
        validItems.push({ kind: "video", ctx: item.ctx, messageId: item.messageId, fileId: document.file_id, mime: mimeType, filename });
        continue;
      }

      if (isTextMimeType(mimeType, filename)) {
        if (!isFileSizeAllowed(document.file_size, config.files.maxFileSizeKb)) {
          return { reason: "text_file_too_large" };
        }

        validItems.push({
          kind: "text",
          ctx: item.ctx,
          fileId: document.file_id,
          filename,
        });
        continue;
      }

      if (mimeType.startsWith("image/")) {
        needsImageSupport = true;
        validItems.push({
          kind: "file",
          ctx: item.ctx,
          messageId: item.messageId,
          fileId: document.file_id,
          mime: mimeType,
          filename,
        });
        continue;
      }

      if (mimeType === "application/pdf") {
        needsPdfSupport = true;
        validItems.push({
          kind: "file",
          ctx: item.ctx,
          messageId: item.messageId,
          fileId: document.file_id,
          mime: mimeType,
          filename,
        });
        continue;
      }

      return { reason: `unsupported_document_mime:${mimeType || "unknown"}` };
    }

    if (needsImageSupport || needsPdfSupport || needsVideoSupport) {
      const getCapabilities = this.deps.getModelCapabilities ?? getModelCapabilities;
      capabilities = await getCapabilities(storedModel.providerID, storedModel.modelID);

      const allowNativeVideo = opencodeServerVersion === "v1";
      if (
        needsVideoSupport &&
        !(allowNativeVideo && supportsInput(capabilities, "video")) &&
        !supportsInput(capabilities, "image")
      ) {
        return { reason: `model_no_video:${storedModel.providerID}/${storedModel.modelID}` };
      }

      if (needsImageSupport && !supportsInput(capabilities, "image")) {
        return { reason: `model_no_image:${storedModel.providerID}/${storedModel.modelID}` };
      }

      if (needsPdfSupport && !supportsInput(capabilities, "pdf")) {
        return { reason: `model_no_pdf:${storedModel.providerID}/${storedModel.modelID}` };
      }
    }

    return { items: validItems, capabilities };
  }

  private async preparePrompt(
    validItems: ValidMediaGroupItem[],
    originalItems: PendingMediaGroupItem[],
    capabilities: Model["capabilities"] | null,
  ): Promise<{ promptText: string; fileParts: FilePartInput[] }> {
    const downloadFile = this.deps.downloadFile ?? downloadTelegramFile;
    const textSections: string[] = [];
    const fileParts: FilePartInput[] = [];
    const videoCount = validItems.filter((item) => item.kind === "video").length;
    const maxFramesPerVideo =
      videoCount > 0 ? Math.max(1, Math.floor(ALBUM_VIDEO_FRAME_BUDGET / videoCount)) : undefined;
    const videoDeadline =
      videoCount > 0 ? Date.now() + VIDEO_PREPARATION_DEADLINE_MS : undefined;

    for (const item of validItems) {
      const downloadedFile = await downloadFile(item.ctx.api, item.fileId);

      if (item.kind === "binary") {
        textSections.push(
          await stageBinaryUpload(downloadedFile.buffer, item.filename, item.extension),
        );
        continue;
      }

      if (item.kind === "text") {
        const textContent = downloadedFile.buffer.toString("utf-8");
        textSections.push(
          `--- Content of ${item.filename} ---\n${textContent}\n--- End of file ---`,
        );
        continue;
      }

      if (item.kind === "video") {
        const prepared = await (this.deps.prepareVideo ?? prepareVideo)(downloadedFile.buffer, {
          filename: item.filename,
          mime: item.mime,
          capabilities,
          allowNativeVideo: opencodeServerVersion === "v1",
          ...(maxFramesPerVideo === undefined ? {} : { maxFrames: maxFramesPerVideo }),
          attachmentOffset: fileParts.length,
          framePrefix: `video-${item.messageId}`,
          ...(videoDeadline === undefined ? {} : { deadline: videoDeadline }),
        });
        if (prepared.text) textSections.push(prepared.text);
        fileParts.push(...prepared.fileParts);
        continue;
      }

      fileParts.push({
        type: "file",
        mime: item.mime,
        filename: item.filename,
        url: toDataUri(downloadedFile.buffer, item.mime),
      });
    }

    const captions = originalItems
      .map((item) => item.caption.trim())
      .filter((caption) => caption.length > 0);

    return {
      promptText: [...textSections, ...captions].join("\n\n"),
      fileParts,
    };
  }
}

export function createMediaGroupAttachmentMiddleware(
  deps: MediaGroupHandlerDeps,
  options: MediaGroupHandlerOptions = {},
): (ctx: Context, next: NextFunction) => Promise<void> {
  const handler = new MediaGroupAttachmentHandler(deps, options);
  return (ctx, next) => handler.handle(ctx, next);
}
