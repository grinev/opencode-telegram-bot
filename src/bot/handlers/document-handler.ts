import type { Context } from "grammy";
import { config } from "../../config.js";
import { processUserPrompt, type ProcessPromptDeps } from "./prompt.js";
import {
  downloadTelegramFile,
  toDataUri,
  isTextMimeType,
  isFileSizeAllowed,
  MAX_FILE_SIZE_BYTES,
  formatFileSize,
} from "../../app/services/file-download-service.js";
import { isDocExtractorConfigured, extractDocument } from "../../app/services/document-extractor-service.js";
import {
  getBinaryUploadExtension,
  stageBinaryUpload,
} from "../../app/services/binary-upload-service.js";
import { getModelCapabilities, supportsInput } from "../../app/services/model-capabilities-service.js";
import { getStoredModel } from "../../app/services/model-selection-service.js";
import { logger } from "../../utils/logger.js";
import { t } from "../../i18n/index.js";
import type { FilePartInput, Model } from "@opencode-ai/sdk/v2";
import { flushPendingPrompt } from "./message-merger.js";
import { createIncomingPrompt, type IncomingPrompt } from "../../app/types/prompt.js";
import { getTelegramVideoInput, handleVideoMessage } from "./video-handler.js";
import {
  rejectQueuedMediaBeforePreparation,
  tryEnqueuePromptIfBusy,
} from "./prompt-queue-dispatch.js";

export interface DocumentHandlerDeps extends ProcessPromptDeps {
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

/**
 * Paranoia check after download: metadata sizes can lie, so verify the actual
 * bytes against the shared 20MB cap before base64-inflating into a data URI.
 */
function assertDownloadedSize(actualBytes: number, filename: string): void {
  if (actualBytes > MAX_FILE_SIZE_BYTES) {
    logger.warn(
      `[Document] Downloaded file exceeds size cap: ${filename} (${formatFileSize(actualBytes)})`,
    );
    throw new Error(`Downloaded file too large: ${formatFileSize(actualBytes)} (max 20MB)`);
  }
}

export async function handleDocumentMessage(
  ctx: Context,
  deps: DocumentHandlerDeps,
): Promise<void> {
  const downloadFile = deps.downloadFile ?? downloadTelegramFile;
  const getCapabilities = deps.getModelCapabilities ?? getModelCapabilities;
  const getStored = deps.getStoredModel ?? getStoredModel;
  const processPrompt = deps.processPrompt ?? processUserPrompt;

  const doc = ctx.message?.document;
  if (!doc) {
    return;
  }

  const binaryExtension = getBinaryUploadExtension(doc.file_name, doc.mime_type);
  if (!binaryExtension && getTelegramVideoInput(ctx)) {
    await handleVideoMessage(ctx, deps);
    return;
  }

  flushPendingPrompt(ctx.chat!.id);

  const caption = ctx.message.caption || "";
  const mimeType = doc.mime_type || "";
  const filename = doc.file_name || "document";
  const submitPrompt = async (
    text: string,
    fileParts: FilePartInput[] = [],
    mediaBytes: number | undefined = 0,
  ): Promise<void> => {
    const input = createIncomingPrompt(text, { fileParts });
    if (
      await tryEnqueuePromptIfBusy(ctx, {
        ...input,
        displayText: caption.trim() || filename,
        mediaBytes,
      })
    ) {
      return;
    }
    await processPrompt(ctx, input, deps);
  };

  try {
    if (binaryExtension) {
      if (doc.file_size !== undefined && doc.file_size > MAX_FILE_SIZE_BYTES) {
        await ctx.reply(t("bot.file_too_large", { maxSizeMb: MAX_FILE_SIZE_BYTES / 1024 ** 2 }));
        return;
      }
      if (await rejectQueuedMediaBeforePreparation(ctx, doc.file_size)) {
        return;
      }
      await ctx.reply(t("bot.file_downloading"));
      const { buffer } = await downloadFile(ctx.api, doc.file_id);
      const note = await stageBinaryUpload(
        buffer,
        doc.file_name || `file${binaryExtension}`,
        binaryExtension,
      );
      await submitPrompt([note, caption].filter(Boolean).join("\n\n"), [], buffer.length);
      return;
    }

    if (isTextMimeType(mimeType, filename)) {
      if (!isFileSizeAllowed(doc.file_size, config.files.maxFileSizeKb)) {
        logger.warn(
          `[Document] Text file too large: ${filename} (${doc.file_size} bytes > ${config.files.maxFileSizeKb}KB)`,
        );
        await ctx.reply(
          t("bot.text_file_too_large", { maxSizeKb: String(config.files.maxFileSizeKb) }),
        );
        return;
      }

      await ctx.reply(t("bot.file_downloading"));
      if (await rejectQueuedMediaBeforePreparation(ctx, doc.file_size)) {
        return;
      }
      const downloadedFile = await downloadFile(ctx.api, doc.file_id);

      // Metadata can lie: re-check the actual bytes after download.
      if (downloadedFile.buffer.length > config.files.maxFileSizeKb * 1024) {
        logger.warn(
          `[Document] Text file too large after download: ${filename} (${downloadedFile.buffer.length} bytes)`,
        );
        await ctx.reply(
          t("bot.text_file_too_large", { maxSizeKb: String(config.files.maxFileSizeKb) }),
        );
        return;
      }

      const textContent = downloadedFile.buffer.toString("utf-8");

      const promptWithFile = `--- Content of ${filename} ---\n${textContent}\n--- End of file ---\n\n${caption}`;

      logger.info(
        `[Document] Sending text file (${downloadedFile.buffer.length} bytes, ${filename}) as prompt`,
      );

      await submitPrompt(promptWithFile, [], doc.file_size);
      return;
    }

    if (mimeType.startsWith("image/")) {
      const storedModel = getStored();
      const capabilities = await getCapabilities(storedModel.providerID, storedModel.modelID);

      if (!supportsInput(capabilities, "image")) {
        logger.warn(
          `[Document] Model ${storedModel.providerID}/${storedModel.modelID} doesn't support image input`,
        );
        await ctx.reply(t("bot.photo_model_no_image"));

        if (caption.trim().length > 0) {
          await submitPrompt(caption);
        }
        return;
      }

      await ctx.reply(t("bot.file_downloading"));
      if (await rejectQueuedMediaBeforePreparation(ctx, doc.file_size)) {
        return;
      }
      const downloadedFile = await downloadFile(ctx.api, doc.file_id);
      assertDownloadedSize(downloadedFile.buffer.length, filename);

      const dataUri = toDataUri(downloadedFile.buffer, mimeType);

      const filePart: FilePartInput = {
        type: "file",
        mime: mimeType,
        filename: filename,
        url: dataUri,
      };

      logger.info(
        `[Document] Sending image (${downloadedFile.buffer.length} bytes, ${filename}, ${mimeType}) with prompt`,
      );

      await submitPrompt(caption, [filePart], doc.file_size);
      return;
    }

    const DOCUMENT_MIME_TYPES = [
      "application/pdf",
      "application/msword",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "application/vnd.ms-powerpoint",
      "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      "application/vnd.ms-excel",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "application/vnd.oasis.opendocument.text",
      "application/vnd.oasis.opendocument.presentation",
      "application/vnd.oasis.opendocument.spreadsheet",
      "text/rtf",
    ];

    if (DOCUMENT_MIME_TYPES.includes(mimeType)) {
      const storedModel = getStored();
      const capabilities = await getCapabilities(storedModel.providerID, storedModel.modelID);

      if (!supportsInput(capabilities, "pdf")) {
        if (isDocExtractorConfigured()) {
          logger.warn(
            `[Document] Model doesn't support PDF input, delegating document to DOC_EXTRACTOR_URL`,
          );
          await ctx.reply(t("bot.file_downloading"));
          if (await rejectQueuedMediaBeforePreparation(ctx, doc.file_size)) {
            return;
          }
          const downloadedFile = await downloadFile(ctx.api, doc.file_id);

          try {
            const result = await extractDocument(downloadedFile.buffer, mimeType, filename);
            // Extracted text goes straight into the prompt: apply the same text
            // cap as direct text files instead of sending megabytes to the model.
            if (result.text.length > config.files.maxFileSizeKb * 1024) {
              logger.warn(
                `[Document] Extracted text too large: ${filename} (${result.text.length} chars)`,
              );
              await ctx.reply(
                t("bot.text_file_too_large", { maxSizeKb: String(config.files.maxFileSizeKb) }),
              );
              return;
            }
            const promptWithFile = `--- Content of ${filename} ---\n${result.text}\n--- End of file ---\n\n${caption}`;
            logger.info(
              `[Document] Sending extracted document text from ${filename} (${result.text.length} chars) as prompt`,
            );
            await submitPrompt(promptWithFile, [], doc.file_size);
          } catch (extractErr) {
            const errMsg = extractErr instanceof Error ? extractErr.message : String(extractErr);
            logger.error(`[Document] Document extraction failed: ${errMsg}`);
            await ctx.reply(t("bot.document_extraction_error"));
            if (caption.trim().length > 0) {
              await submitPrompt(caption);
            }
          }
        } else {
          logger.warn(
            `[Document] Model doesn't support PDF input and DOC_EXTRACTOR_URL is not configured`,
          );
          await ctx.reply(t("bot.model_no_pdf"));
          if (caption.trim().length > 0) {
            await submitPrompt(caption);
          }
        }
        return;
      }

      await ctx.reply(t("bot.file_downloading"));
      if (await rejectQueuedMediaBeforePreparation(ctx, doc.file_size)) {
        return;
      }
      const downloadedFile = await downloadFile(ctx.api, doc.file_id);
      assertDownloadedSize(downloadedFile.buffer.length, filename);

      const dataUri = toDataUri(downloadedFile.buffer, mimeType);

      const filePart: FilePartInput = {
        type: "file",
        mime: mimeType,
        filename: filename,
        url: dataUri,
      };

      logger.info(
        `[Document] Sending document (${downloadedFile.buffer.length} bytes, ${filename}, ${mimeType}) with prompt`,
      );

      await submitPrompt(caption, [filePart], doc.file_size);
      return;
    }

    logger.warn(`[Document] Unsupported document MIME type: ${mimeType}, filename=${filename}`);
    await ctx.reply(t("bot.file_type_unsupported"));
  } catch (err) {
    logger.error("[Document] Error handling document message:", err);
    await ctx.reply(t("bot.file_download_error"));
  }
}
