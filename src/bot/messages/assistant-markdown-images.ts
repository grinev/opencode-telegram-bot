import { posix } from "node:path";
import { InputFile, type Api } from "grammy";
import type { Image, ImageReference, Nodes } from "mdast";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { config } from "../../config.js";
import { opencodeClient } from "../../opencode/client.js";
import { logger } from "../../utils/logger.js";
import { useRichText } from "../services/telegram-compatibility.js";

const parser = unified().use(remarkParse);
const MAX_IMAGES = 4;
const MAX_PHOTO_BYTES = 10 * 1024 * 1024;

function normalizeImagePath(url: string): string | null {
  try {
    const decoded = decodeURIComponent(url);
    if (!decoded || /[\u0000-\u001f:%\\?#]/u.test(decoded) || decoded.startsWith("/") ||
        decoded.split("/").some((segment) => segment === ".." || (segment.startsWith(".") && segment !== "."))) {
      return null;
    }
    const relative = posix.normalize(decoded);
    return /\.(?:png|jpe?g|webp)$/i.test(relative) ? relative : null;
  } catch {
    return null;
  }
}

export function collectAssistantImagePaths(markdown: string): string[] {
  const definitions = new Map<string, string>();
  const images: Array<Image | ImageReference> = [];
  const stack: Nodes[] = [parser.parse(markdown)];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.type === "definition" && !definitions.has(node.identifier)) {
      definitions.set(node.identifier, node.url);
    } else if (node.type === "image" || node.type === "imageReference") {
      images.push(node);
    } else if ("children" in node) {
      for (let index = node.children.length - 1; index >= 0; index--) stack.push(node.children[index]!);
    }
  }
  const paths = new Set<string>();
  for (const image of images) {
    const url = image.type === "image" ? image.url : definitions.get(image.identifier);
    const relative = url ? normalizeImagePath(url) : null;
    if (relative) paths.add(relative);
    if (paths.size === MAX_IMAGES) break;
  }
  return [...paths];
}

function photoExtension(bytes: Buffer): string | null {
  if (bytes.length >= 24 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "png";
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "jpg";
  if (bytes.length >= 30 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") return "webp";
  return null;
}

export async function sendAssistantMarkdownImages(
  api: Pick<Api, "sendPhoto">,
  chatId: number,
  directory: string,
  markdown: string,
  canDeliver: () => boolean,
): Promise<void> {
  if (!useRichText() || config.bot.messageFormatMode !== "markdown" || !directory || !markdown.includes("![")) return;
  for (const path of collectAssistantImagePaths(markdown)) {
    if (!canDeliver()) return;
    try {
      const { data, error } = await opencodeClient.file.read({ directory, path });
      if (error || data?.type !== "binary" || data.encoding !== "base64" ||
          data.content.length > Math.ceil(MAX_PHOTO_BYTES / 3) * 4) continue;
      const bytes = Buffer.from(data.content, "base64");
      const extension = photoExtension(bytes);
      if (!extension || bytes.length > MAX_PHOTO_BYTES || !canDeliver()) continue;
      await api.sendPhoto(chatId, new InputFile(bytes, `image.${extension}`), { disable_notification: true });
    } catch (error) {
      // Text has already been delivered; one missing photo must not fail the reply.
      logger.debug("[AssistantImages] Could not deliver generated image:", error);
    }
  }
}
