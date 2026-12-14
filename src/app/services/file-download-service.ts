import nodeFetch, { type RequestInit as NodeFetchRequestInit } from "node-fetch";
import { GrammyError, type Api } from "grammy";
import { Agent as HttpsAgent } from "https";
import { config } from "../../config.js";
import { logger } from "../../utils/logger.js";
import { withTelegramRateLimitRetry } from "../../utils/telegram-rate-limit-retry.js";

/** Telegram Bot API refuses to serve files larger than this to bots. */
export const MAX_FILE_SIZE_BYTES = 20 * 1024 * 1024;
const DEFAULT_TELEGRAM_API_ROOT = "https://api.telegram.org";

export interface DownloadedFile {
  buffer: Buffer;
  filePath: string;
  mimeType?: string;
}

export class TelegramFileTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TelegramFileTooLargeError";
  }
}

function telegramFileUrlBase(): string {
  const apiRoot = config.telegram.apiRoot
    ? config.telegram.apiRoot.replace(/\/+$/, "")
    : DEFAULT_TELEGRAM_API_ROOT;

  return `${apiRoot}/file/bot`;
}

export function buildTelegramFileUrl(filePath: string): string {
  return `${telegramFileUrlBase()}${config.telegram.token}/${filePath}`;
}

class TelegramFileDownloadResponseError extends Error {
  readonly status: number;
  readonly parameters?: { retry_after: number };

  constructor(status: number, statusText: string, retryAfterSeconds: number | null) {
    super(`Failed to download file: ${status} ${statusText}`);
    this.status = status;
    if (retryAfterSeconds !== null) {
      this.parameters = { retry_after: retryAfterSeconds };
    }
  }
}

function redactBotToken(value: string): string {
  return config.telegram.token ? value.replaceAll(config.telegram.token, "***") : value;
}

function sanitizeTelegramFileDownloadError(error: unknown): Error {
  if (!(error instanceof Error)) {
    return new Error(redactBotToken(String(error)));
  }

  const sanitized = new Error(redactBotToken(error.message));
  sanitized.name = error.name;
  if (error.stack) {
    sanitized.stack = redactBotToken(error.stack);
  }

  for (const field of ["code", "errno", "status", "type"] as const) {
    const value = Reflect.get(error, field);
    if (typeof value === "string" || typeof value === "number") {
      Reflect.set(sanitized, field, value);
    }
  }

  return sanitized;
}

function getRetryAfterSeconds(response: Awaited<ReturnType<typeof nodeFetch>>): number | null {
  const value = response.headers.get("retry-after");
  if (!value) {
    return null;
  }
  const seconds = Number.parseInt(value, 10);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
}

export async function downloadTelegramFile(api: Api, fileId: string): Promise<DownloadedFile> {
  logger.debug(`[FileDownload] Getting file info for fileId=${fileId}`);

  let file: Awaited<ReturnType<Api["getFile"]>>;
  try {
    file = await api.getFile(fileId);
  } catch (error) {
    if (
      error instanceof GrammyError &&
      error.method === "getFile" &&
      error.error_code === 400 &&
      /^(?:Bad Request:\s*)?file (?:is )?too (?:big|large)$/i.test(error.description.trim())
    ) {
      throw new TelegramFileTooLargeError(error.description);
    }
    throw error;
  }

  if (file.file_size && file.file_size > MAX_FILE_SIZE_BYTES) {
    const sizeMb = (file.file_size / (1024 * 1024)).toFixed(2);
    throw new TelegramFileTooLargeError(
      `File too large: ${sizeMb}MB (max ${MAX_FILE_SIZE_BYTES / (1024 * 1024)}MB)`,
    );
  }

  if (!file.file_path) {
    throw new Error("File path not available from Telegram");
  }

  const fileUrl = buildTelegramFileUrl(file.file_path);
  logger.debug(`[FileDownload] Downloading from ${fileUrl.replace(config.telegram.token, "***")}`);

  const fetchOptions: NodeFetchRequestInit = {};

  if (config.telegram.proxyUrl) {
    const proxyUrl = config.telegram.proxyUrl;
    if (proxyUrl.startsWith("socks")) {
      const { SocksProxyAgent } = await import("socks-proxy-agent");
      fetchOptions.agent = new SocksProxyAgent(proxyUrl);
    } else {
      const { HttpsProxyAgent } = await import("https-proxy-agent");
      fetchOptions.agent = new HttpsProxyAgent(proxyUrl);
    }
  } else if (config.telegram.forceIpv4) {
    fetchOptions.agent = new HttpsAgent({ family: 4, keepAlive: true });
  }

  if (config.telegram.proxySecret) {
    fetchOptions.headers = {
      ...(fetchOptions.headers as Record<string, string> | undefined),
      "X-Proxy-Secret": config.telegram.proxySecret,
    };
  }

  let buffer: Buffer;
  try {
    buffer = await withTelegramRateLimitRetry(
      async () => {
        const response = await nodeFetch(fileUrl, fetchOptions);
        if (!response.ok) {
          throw new TelegramFileDownloadResponseError(
            response.status,
            response.statusText,
            getRetryAfterSeconds(response),
          );
        }
        return Buffer.from(await response.arrayBuffer());
      },
      {
        maxRetries: 3,
        retryTransientServerErrors: true,
        retryTransientNetworkErrors: true,
        onRetry: ({ attempt, retryAfterMs }) => {
          logger.warn(
            `[FileDownload] Transient Telegram file download failure; retrying in ${retryAfterMs}ms (attempt=${attempt})`,
          );
        },
      },
    );
  } catch (error) {
    throw sanitizeTelegramFileDownloadError(error);
  }

  logger.debug(`[FileDownload] Downloaded ${buffer.length} bytes`);

  return {
    buffer,
    filePath: file.file_path,
  };
}

export function toDataUri(buffer: Buffer, mimeType: string): string {
  const base64 = buffer.toString("base64");
  return `data:${mimeType};base64,${base64}`;
}

export function isFileSizeAllowed(fileSize: number | undefined, maxSizeKb: number): boolean {
  if (!fileSize) {
    return true;
  }

  const maxBytes = maxSizeKb * 1024;
  return fileSize <= maxBytes;
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes}B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)}KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

const APPLICATION_TEXT_MIME_TYPES = new Set([
  "application/json",
  "application/xml",
  "application/javascript",
  "application/x-yaml",
  "application/sql",
]);

const TEXT_FILE_EXTENSIONS = new Set([
  "svelte",
  "vue",
  "ts",
  "tsx",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "json",
  "txt",
  "xml",
  "csv",
  "tsv",
  "sql",
  "env",
  "lock",
  "conf",
  "properties",
  "tf",
  "go",
  "rs",
  "rb",
  "py",
  "java",
  "c",
  "cpp",
  "h",
  "hpp",
  "cs",
  "swift",
  "kt",
  "kts",
  "sh",
  "bash",
  "yaml",
  "yml",
  "toml",
  "ini",
  "cfg",
  "md",
  "mdx",
  "css",
  "scss",
  "less",
  "html",
  "htm",
  "graphql",
  "gql",
  "proto",
  "gradle",
]);

// Text files that carry no extension, plus dotfiles whose whole name is the marker.
const TEXT_FILE_NAMES = new Set([
  "makefile",
  "dockerfile",
  "license",
  "readme",
  "changelog",
  ".gitignore",
  ".dockerignore",
  ".editorconfig",
  ".env",
  ".env.example",
  ".npmrc",
  ".prettierrc",
  ".eslintrc",
]);

/**
 * Whether a local file looks like text, judging by its name alone.
 *
 * Files picked from the /ls browser carry no MIME type - Telegram only provides one for
 * uploaded documents - so `isTextMimeType` cannot be used for them.
 */
export function isTextFileName(filename: string): boolean {
  const baseName = filename.split(/[\\/]/).pop()?.toLowerCase();
  if (!baseName) {
    return false;
  }

  if (TEXT_FILE_NAMES.has(baseName)) {
    return true;
  }

  const ext = baseName.includes(".") ? baseName.split(".").pop() : undefined;
  return Boolean(ext && TEXT_FILE_EXTENSIONS.has(ext));
}

export function isTextMimeType(mimeType: string | undefined, filename?: string): boolean {
  if (!mimeType) {
    return false;
  }

  if (mimeType.startsWith("text/")) {
    return true;
  }

  if (APPLICATION_TEXT_MIME_TYPES.has(mimeType)) {
    return true;
  }

  if (filename) {
    const ext = filename.split(".").pop()?.toLowerCase();
    if (ext && TEXT_FILE_EXTENSIONS.has(ext)) {
      return true;
    }
  }

  return false;
}
