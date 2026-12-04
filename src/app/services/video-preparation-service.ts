import { execFile } from "node:child_process";
import { constants, promises as fs } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import type { FilePartInput, Model } from "@opencode-ai/sdk/v2";
import { isTextMimeType, MAX_FILE_SIZE_BYTES, toDataUri } from "./file-download-service.js";
import { logger } from "../../utils/logger.js";

export type VideoPreparationErrorCode =
  "unsupported_model" | "processor_unavailable" | "processing_failed" | "too_large";

export class VideoPreparationError extends Error {
  constructor(
    public readonly code: VideoPreparationErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "VideoPreparationError";
  }
}

const VIDEO_MIMES: Record<string, string> = {
  mp4: "video/mp4",
  mov: "video/quicktime",
  m4v: "video/mp4",
  webm: "video/webm",
  mkv: "video/x-matroska",
  avi: "video/x-msvideo",
  gif: "image/gif",
};
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const MAX_PIXELS = 4096 * 4096;
const PROCESSING_TIMEOUT_MS = 45_000;

function normalizedMime(mime: string): string {
  return (mime.split(";", 1)[0] ?? "").trim().toLowerCase();
}

function extension(filename: string): string {
  return path.extname(filename).slice(1).toLowerCase();
}

export function isVideoFile(mime: string, filename?: string): boolean {
  const type = normalizedMime(mime);
  if (type.startsWith("video/") || type === "image/gif") return true;
  if (isTextMimeType(type, filename ?? "")) return false;
  return Boolean(filename && Object.hasOwn(VIDEO_MIMES, extension(filename)));
}

async function resolveTool(name: "ffmpeg" | "ffprobe"): Promise<string> {
  const configured = process.env[`${name.toUpperCase()}_PATH`];
  if (configured) {
    return configured;
  }
  const local = path.join(homedir(), ".local", "bin", name);
  try {
    await fs.access(local, constants.X_OK);
    return local;
  } catch {
    return name;
  }
}

async function runTool(
  executable: string,
  args: string[],
  deadline: number,
  timeoutMs: number,
  maxBuffer: number,
): Promise<Buffer> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    throw new VideoPreparationError("processing_failed", "Video processing timed out");
  }
  return new Promise((resolve, reject) => {
    execFile(
      executable,
      args,
      {
        encoding: "buffer",
        timeout: Math.min(timeoutMs, remaining),
        killSignal: "SIGKILL",
        maxBuffer,
        windowsHide: true,
        shell: false,
      },
      (error, stdout) => {
        if (error) {
          const code = (error as NodeJS.ErrnoException).code;
          const mapped =
            code === "ENOENT" || code === "EACCES" ? "processor_unavailable" : "processing_failed";
          reject(new VideoPreparationError(mapped, "Unable to process video attachment"));
          return;
        }
        if (stdout.length > maxBuffer) {
          reject(
            new VideoPreparationError("processing_failed", "Video processor output is too large"),
          );
          return;
        }
        resolve(stdout);
      },
    );
  });
}

// No playlists or network protocols. MOV external references stay disabled by default;
// its private enable_drefs/use_absolute_path options cannot be passed to other demuxers.
function inputArgs(input: string): string[] {
  return [
    "-v",
    "error",
    "-max_alloc",
    "67108864",
    "-threads",
    "1",
    "-max_pixels",
    String(MAX_PIXELS),
    "-protocol_whitelist",
    "file",
    "-format_whitelist",
    "mov,matroska,webm,avi,gif",
    "-probesize",
    "5242880",
    "-analyzeduration",
    "5000000",
    "-i",
    input,
  ];
}

function videoMetadata(output: Buffer): { duration: number; streamIndex: number } {
  const data = JSON.parse(output.toString("utf8")) as {
    streams?: {
      index: number;
      codec_type?: string;
      width?: number;
      height?: number;
      duration?: string;
      disposition?: { attached_pic?: number };
    }[];
    format?: { duration?: string };
  };
  const stream = data.streams?.find(
    (item) => item.codec_type === "video" && item.disposition?.attached_pic !== 1,
  );
  const duration =
    [stream?.duration, data.format?.duration]
      .map(Number)
      .find((value) => Number.isFinite(value) && value > 0) ?? 0;
  const width = stream?.width ?? 0;
  const height = stream?.height ?? 0;
  if (
    !stream ||
    !Number.isInteger(stream.index) ||
    stream.index < 0 ||
    !Number.isFinite(duration) ||
    duration <= 0 ||
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width <= 0 ||
    height <= 0 ||
    width > 8192 ||
    height > 8192 ||
    width * height > MAX_PIXELS
  ) {
    throw new VideoPreparationError(
      "processing_failed",
      "Video has invalid duration or dimensions",
    );
  }
  return { duration, streamIndex: stream.index };
}

function jpegFrames(output: Buffer, limit: number): Buffer[] {
  const frames: Buffer[] = [];
  let offset = 0;
  while (offset < output.length) {
    if (output[offset] !== 0xff || output[offset + 1] !== 0xd8) {
      throw new VideoPreparationError("processing_failed", "Invalid video frame output");
    }
    const end = output.indexOf(Buffer.from([0xff, 0xd9]), offset + 2);
    if (end === -1 || frames.length >= limit) {
      throw new VideoPreparationError("processing_failed", "Invalid video frame output");
    }
    frames.push(output.subarray(offset, end + 2));
    offset = end + 2;
  }
  if (frames.length === 0) {
    throw new VideoPreparationError("processing_failed", "No video frames could be extracted");
  }
  return frames;
}

export interface VideoPreparationOptions {
  filename: string;
  mime: string;
  capabilities: Model["capabilities"] | null;
  /** Only enable after verifying that the transport forwards raw video (not V2). */
  allowNativeVideo?: boolean;
  maxFrames?: number;
  attachmentOffset?: number;
  framePrefix?: string;
  /** Shared absolute deadline for batches; cannot extend the per-clip deadline. */
  deadline?: number;
}

export async function prepareVideo(
  buffer: Buffer,
  options: VideoPreparationOptions,
): Promise<{ text: string; fileParts: FilePartInput[] }> {
  if (buffer.length > MAX_FILE_SIZE_BYTES) {
    throw new VideoPreparationError("too_large", "Video exceeds the 20 MiB attachment limit");
  }
  const { filename, capabilities } = options;
  const nativeVideo = options.allowNativeVideo === true && capabilities?.input.video;
  if (!nativeVideo && !capabilities?.input.image) {
    throw new VideoPreparationError("unsupported_model", "Model does not support video or images");
  }
  if (buffer.length === 0 || !isVideoFile(options.mime, filename)) {
    throw new VideoPreparationError("processing_failed", "Invalid video attachment");
  }
  if (nativeVideo) {
    const type = normalizedMime(options.mime);
    const mime =
      type.startsWith("video/") || type === "image/gif" ? type : VIDEO_MIMES[extension(filename)];
    if (!mime) {
      throw new VideoPreparationError("processing_failed", "Invalid video attachment MIME type");
    }
    return {
      text: `Video attachment: ${filename}`,
      fileParts: [{ type: "file", mime, filename, url: toDataUri(buffer, mime) }],
    };
  }

  const maxFrames = options.maxFrames ?? 24;
  const attachmentOffset = options.attachmentOffset ?? 0;
  if (
    !Number.isInteger(maxFrames) ||
    maxFrames < 1 ||
    maxFrames > 24 ||
    !Number.isInteger(attachmentOffset) ||
    attachmentOffset < 0
  ) {
    throw new VideoPreparationError("processing_failed", "Invalid video sampling budget");
  }
  const prefix = options.framePrefix?.replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 80);
  const frameName = (index: number): string =>
    `${prefix ? `${prefix}-` : ""}frame-${String(index + 1).padStart(2, "0")}.jpg`;
  const started = Date.now();
  const deadline = Math.min(options.deadline ?? Infinity, started + PROCESSING_TIMEOUT_MS);
  if (!Number.isFinite(deadline) || deadline <= started) {
    throw new VideoPreparationError("processing_failed", "Video processing timed out");
  }
  let directory: string | undefined;
  try {
    directory = await fs.mkdtemp(path.join(tmpdir(), "telegram-video-"));
    const input = path.join(directory, "input.media");
    await fs.writeFile(input, buffer, { mode: 0o600 });
    const [ffprobe, ffmpeg] = await Promise.all([resolveTool("ffprobe"), resolveTool("ffmpeg")]);
    const metadata = await runTool(
      ffprobe,
      [
        ...inputArgs(input),
        "-show_entries",
        "stream=index,codec_type,width,height,duration:stream_disposition=attached_pic:format=duration",
        "-of",
        "json",
      ],
      deadline,
      8_000,
      64 * 1024,
    );
    const { duration, streamIndex } = videoMetadata(metadata);
    const count = Math.min(maxFrames, Math.max(1, Math.ceil(duration * 4)));
    const rate = count / duration;
    const output = await runTool(
      ffmpeg,
      [
        "-nostdin",
        "-xerror",
        ...inputArgs(input),
        "-map",
        `0:${streamIndex}`,
        "-an",
        "-sn",
        "-dn",
        "-filter_threads",
        "1",
        "-vf",
        `fps=${rate}:start_time=0:round=near,scale=w='min(800,iw)':h='min(800,ih)':force_original_aspect_ratio=decrease`,
        "-frames:v",
        String(count),
        "-c:v",
        "mjpeg",
        "-threads",
        "1",
        "-q:v",
        "5",
        "-f",
        "image2pipe",
        "pipe:1",
      ],
      deadline,
      35_000,
      Math.max(64 * 1024, Math.floor((MAX_OUTPUT_BYTES * maxFrames) / 24)),
    );
    const frames = jpegFrames(output, count);
    return {
      text: [
        `Video attachment: ${filename}. Duration: ${duration.toFixed(2)} seconds.`,
        `These are ${frames.length} sampled frames, not the full video. No audio is included or transcribed.`,
        "Frame attachments are in chronological order (approximate timestamps):",
        ...frames.map(
          (_, index) =>
            `Attachment ${attachmentOffset + index + 1} (${frameName(index)}, source ${JSON.stringify(filename)}): ${(index / rate).toFixed(2)}s`,
        ),
      ].join("\n"),
      fileParts: frames.map((frame, index) => ({
        type: "file",
        mime: "image/jpeg",
        filename: frameName(index),
        url: toDataUri(frame, "image/jpeg"),
      })),
    };
  } catch (error) {
    if (error instanceof VideoPreparationError) {
      throw error;
    }
    throw new VideoPreparationError("processing_failed", "Unable to process video attachment");
  } finally {
    if (directory) {
      try {
        await fs.rm(directory, { recursive: true, force: true });
      } catch (error) {
        logger.warn("[Video] Unable to clean up temporary video attachment:", error);
      }
    }
  }
}
