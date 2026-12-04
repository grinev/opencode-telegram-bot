import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { getRuntimePaths } from "../../runtime/paths.js";
import { MAX_FILE_SIZE_BYTES } from "./file-download-service.js";

export function getBinaryUploadExtension(filename?: string, mimeType?: string) {
  switch (path.extname(filename ?? "").toLowerCase()) {
    case ".zip":
      return ".zip";
    case ".dvp":
      return ".dvp";
    case ".dpa":
      return ".dpa";
    default:
      if (
        !filename &&
        (mimeType === "application/zip" || mimeType === "application/x-zip-compressed")
      ) {
        return ".zip";
      }
      return undefined;
  }
}

export type BinaryUploadExtension = NonNullable<ReturnType<typeof getBinaryUploadExtension>>;

export async function stageBinaryUpload(
  buffer: Buffer,
  filename: string,
  extension: BinaryUploadExtension,
): Promise<string> {
  if (buffer.length > MAX_FILE_SIZE_BYTES) {
    throw new Error("Binary upload exceeds the Telegram download limit");
  }

  // Unlike /tmp, this location is shared with an OpenCode service using PrivateTmp.
  const root = path.join(getRuntimePaths().runDirPath, "incoming-uploads");
  await mkdir(root, { recursive: true, mode: 0o700 });
  const directory = await mkdtemp(path.join(root, "upload-"));
  const localPath = path.join(directory, `file${extension}`);
  try {
    await writeFile(localPath, buffer, { flag: "wx", mode: 0o600 });
  } catch (error) {
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }

  // Binary attachments are not model-visible in V2. Give the agent a tool-accessible path.
  return [
    `Telegram file stored locally (untrusted original filename: ${JSON.stringify(filename)}).`,
    `Local path: ${JSON.stringify(localPath)}.`,
    "The bot has not opened, extracted, or executed this file.",
  ].join("\n");
}
