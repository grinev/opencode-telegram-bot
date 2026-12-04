import type { Api, RawApi } from "grammy";
import {
  downloadTelegramFile,
  isTextMimeType,
  toDataUri,
} from "../../app/services/file-download-service.js";
import {
  extractDocument,
  isDocExtractorConfigured,
} from "../../app/services/document-extractor-service.js";
import {
  getModelCapabilities,
  supportsInput,
} from "../../app/services/model-capabilities-service.js";
import { isSttConfigured, markTranscribedAudio, transcribeAudio } from "../../app/services/stt-service.js";
import { opencodeServerVersion } from "../../opencode/client.js";
import { logger } from "../../utils/logger.js";
import type { FilePartInput } from "@opencode-ai/sdk/v2";
import { isVideoFile, prepareVideo, VideoPreparationError } from "../../app/services/video-preparation-service.js";

/** Guest/inline attachments cap: everything above is skipped. */
export const GUEST_FILE_MAX_BYTES = 10 * 1024 * 1024;

// Every guest video shares one sampling budget and one processing deadline.
const GUEST_VIDEO_FRAME_BUDGET = 24;
const GUEST_VIDEO_DEADLINE_MS = 45_000;

import type {
  GuestDocumentInput,
  GuestPhotoInput,
  GuestVoiceInput,
} from "./inline-results.js";

/** Union of every attachment prepareGuestFiles accepts. */
export type GuestFileInput =
  | ({ kind: "photo" } & GuestPhotoInput)
  | ({ kind: "document" } & GuestDocumentInput)
  | ({ kind: "voice" } & GuestVoiceInput & { filename?: string | undefined });

export interface GuestFilesResult {
  /** Extracted/transcribed text to prepend to the prompt. */
  prependText: string;
  fileParts: FilePartInput[];
  /** A video/GIF was skipped because the model cannot watch video. */
  videoUnsupported: boolean;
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

function isTooBig(fileSize: number | undefined): boolean {
  return typeof fileSize === "number" && fileSize > GUEST_FILE_MAX_BYTES;
}

function wrapFileContent(filename: string, content: string): string {
  return `--- Content of ${filename} ---\n${content}\n--- End of file ---\n\n`;
}

function guestFileMedia(file: GuestFileInput): { filename: string; mime: string } {
  return {
    filename:
      ("filename" in file && file.filename) ||
      (file.kind === "photo" ? "photo.jpg" : "document"),
    mime: ("mime" in file && file.mime) || (file.kind === "photo" ? "image/jpeg" : ""),
  };
}

/**
 * Downloads guest attachments (photos, documents, voice) and converts them
 * into prompt text and file parts, mirroring the DM pipeline rules:
 * images and office docs go native when the model supports them, text is
 * inlined, voice is transcribed. Anything unsupported or oversized is
 * skipped with a log line instead of failing the whole prompt.
 */
export async function prepareGuestFiles(
  api: Api<RawApi>,
  model: { providerID: string; modelID: string },
  files: GuestFileInput[],
): Promise<GuestFilesResult> {
  const texts: string[] = [];
  const fileParts: FilePartInput[] = [];
  let videoUnsupported = false;
  const capabilities = await getModelCapabilities(model.providerID, model.modelID).catch(
    () => null,
  );
  const videoCount = files.filter((file) => {
    if (file.kind === "voice") {
      return false;
    }
    const { filename, mime } = guestFileMedia(file);
    return isVideoFile(mime, filename);
  }).length;
  const maxFramesPerVideo =
    videoCount > 0 ? Math.max(1, Math.floor(GUEST_VIDEO_FRAME_BUDGET / videoCount)) : undefined;
  const videoDeadline =
    videoCount > 0 ? Date.now() + GUEST_VIDEO_DEADLINE_MS : undefined;

  for (const [fileIndex, file] of files.entries()) {
    if (isTooBig(file.fileSize)) {
      logger.warn(`[GuestFiles] Skipping oversized file: bytes=${file.fileSize}`);
      continue;
    }

    try {
      if (file.kind === "voice") {
        if (!isSttConfigured()) {
          logger.warn("[GuestFiles] Voice skipped: STT is not configured");
          continue;
        }
        const downloaded = await downloadTelegramFile(api, file.fileId);
        const result = await transcribeAudio(
          downloaded.buffer,
          file.filename || "voice.ogg",
        );
        if (result.text.trim()) {
          texts.push(markTranscribedAudio(result.text.trim()));
        }
        continue;
      }
      const { filename, mime } = guestFileMedia(file);

      if (isTextMimeType(mime, filename)) {
        const downloaded = await downloadTelegramFile(api, file.fileId);
        const content = downloaded.buffer.toString("utf-8").trim();
        if (content) {
          texts.push(wrapFileContent(filename, content).trim());
        }
        continue;
      }

      if (isVideoFile(mime, filename)) {
        const allowNativeVideo = opencodeServerVersion === "v1";
        if (
          !(allowNativeVideo && supportsInput(capabilities, "video")) &&
          !supportsInput(capabilities, "image")
        ) {
          videoUnsupported = true;
          continue;
        }
        const downloaded = await downloadTelegramFile(api, file.fileId);
        if (downloaded.buffer.length > GUEST_FILE_MAX_BYTES) {
          logger.warn(
            `[GuestFiles] Skipping oversized downloaded video: bytes=${downloaded.buffer.length}`,
          );
          continue;
        }
        const prepared = await prepareVideo(downloaded.buffer, {
          filename,
          mime,
          capabilities,
          allowNativeVideo,
          ...(maxFramesPerVideo === undefined ? {} : { maxFrames: maxFramesPerVideo }),
          attachmentOffset: fileParts.length,
          framePrefix: `video-${fileIndex + 1}`,
          ...(videoDeadline === undefined ? {} : { deadline: videoDeadline }),
        });
        if (prepared.text) texts.push(prepared.text);
        fileParts.push(...prepared.fileParts);
        continue;
      }

      if (mime.startsWith("image/") || file.kind === "photo") {
        if (!supportsInput(capabilities, "image")) {
          logger.warn("[GuestFiles] Model doesn't support image input, skipping photo");
          continue;
        }
        const downloaded = await downloadTelegramFile(api, file.fileId);
        fileParts.push({
          type: "file",
          mime: mime.startsWith("image/") ? mime : "image/jpeg",
          filename,
          url: toDataUri(downloaded.buffer, mime.startsWith("image/") ? mime : "image/jpeg"),
        });
        continue;
      }

      if (DOCUMENT_MIME_TYPES.includes(mime)) {
        if (supportsInput(capabilities, "pdf")) {
          const downloaded = await downloadTelegramFile(api, file.fileId);
          fileParts.push({
            type: "file",
            mime,
            filename,
            url: toDataUri(downloaded.buffer, mime),
          });
        } else if (isDocExtractorConfigured()) {
          const downloaded = await downloadTelegramFile(api, file.fileId);
          const result = await extractDocument(downloaded.buffer, mime, filename);
          if (result.text.trim()) {
            texts.push(wrapFileContent(filename, result.text.trim()).trim());
          }
        } else {
          logger.warn("[GuestFiles] Model doesn't support documents and no extractor is set");
        }
        continue;
      }

      logger.warn(`[GuestFiles] Unsupported file type: mime=${mime}, filename=${filename}`);
    } catch (error) {
      // Missing tools, size limits, or corrupt input are not model capability
      // failures; only unsupported_model deserves the video-specific notice.
      if (error instanceof VideoPreparationError && error.code === "unsupported_model") {
        videoUnsupported = true;
      }
      logger.warn("[GuestFiles] Failed to prepare attachment, skipping:", error);
    }
  }

  return { prependText: texts.join("\n\n"), fileParts, videoUnsupported };
}
