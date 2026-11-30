import { config } from "../../config.js";
import { logger } from "../../utils/logger.js";
import { chunkPlainText, chunkTelegramRenderedBlocks } from "../render/chunker.js";
import { renderTelegramBlocks, renderTelegramParts, toRenderedBlocks } from "../render/pipeline.js";
import type { TelegramRenderedBlock, TelegramRenderedPart } from "../render/types.js";
import type { StreamingMessagePayload } from "../streaming/response-streamer.js";
import { omitMarkdownImages } from "../render/block-parser.js";
import {
  assistantMarkdownSource,
  collectAssistantFileLinks,
  projectAssistantFileLabels,
  type AssistantMarkdownSource,
} from "../render/assistant-file-links.js";
import { richBlockHasInlineMath } from "../render/rich-blocks.js";

export function createPlainRenderedParts(text: string): TelegramRenderedPart[] {
  return chunkPlainText(text);
}

function useAssistantEntitiesFormat(): boolean {
  return config.bot.messageFormatMode === "markdown";
}

function renderAssistantBlocksSafe(
  text: string,
  source?: AssistantMarkdownSource,
): TelegramRenderedBlock[] {
  if (!text) {
    return [];
  }

  try {
    return renderTelegramBlocks(text, undefined, source);
  } catch (error) {
    logger.warn(
      "[AssistantRender] Block rendering failed, falling back to plain streaming block",
      error,
    );
    return toRenderedBlocks([{ type: "plain", text }]);
  }
}

export function renderAssistantFinalPartsSafe(
  text: string,
  imageDirectory?: string,
  canDeliver?: () => boolean,
  source: AssistantMarkdownSource = { text },
  images = true,
): TelegramRenderedPart[] {
  if (!text) {
    return [];
  }

  const formatMode = useAssistantEntitiesFormat() ? "blocks" : "raw";

  if (!useAssistantEntitiesFormat()) {
    const parts = createPlainRenderedParts(text);
    logger.debug("[AssistantRender] Built final assistant parts in raw mode", {
      formatMode,
      textLength: text.length,
      partCount: parts.length,
    });
    return parts;
  }

  try {
    const parts = renderTelegramParts(text, undefined, images, source).map((part) => ({
      ...part,
      ...(imageDirectory ? { imageDirectory } : {}),
      ...(canDeliver ? { canDeliver } : {}),
    }));
    logger.debug("[AssistantRender] Built final assistant parts in blocks mode", {
      formatMode,
      textLength: text.length,
      partCount: parts.length,
    });
    return parts;
  } catch (error) {
    logger.warn("[AssistantRender] Part rendering failed, falling back to plain text parts", error);
    const parts = createPlainRenderedParts(text);
    logger.debug("[AssistantRender] Built final assistant parts in raw fallback mode", {
      formatMode,
      textLength: text.length,
      partCount: parts.length,
    });
    return parts;
  }
}

function getStableStreamingBoundary(messageText: string): number {
  if (!messageText) {
    return 0;
  }

  if (messageText.endsWith("\n\n")) {
    return messageText.length;
  }

  const lastBlockSeparatorIndex = messageText.lastIndexOf("\n\n");
  return lastBlockSeparatorIndex >= 0 ? lastBlockSeparatorIndex + 2 : 0;
}

/**
 * Blocks for text that is still arriving: everything up to the last blank line
 * is structurally complete and gets parsed, the trailing tail stays literal
 * until its block is finished.
 */
export function buildStreamingBlocks(messageText: string): TelegramRenderedBlock[] {
  const originalBoundary = getStableStreamingBoundary(messageText);
  const prefix = messageText.slice(0, originalBoundary);
  if (prefix.includes("$")) {
    const links = collectAssistantFileLinks(prefix, messageText);
    const source = assistantMarkdownSource(prefix, links, messageText);
    const projectedPrefix = projectStreamingText(prefix, messageText);
    const formattedPrefix = renderAssistantBlocksSafe(projectedPrefix, source);
    if (formattedPrefix.some(({ block }) => richBlockHasInlineMath(block))) {
      const tail = projectStreamingText(messageText.slice(originalBoundary), messageText);
      return [...formattedPrefix, ...literalStreamingTail(tail)];
    }
  }

  const projected = projectAssistantFileLabels(omitMarkdownImages(messageText));
  const stableBoundary = getStableStreamingBoundary(projected);
  return [
    ...renderAssistantBlocksSafe(projected.slice(0, stableBoundary)),
    ...literalStreamingTail(projected.slice(stableBoundary)),
  ];
}

function projectStreamingText(text: string, definitionSource: string): string {
  const withoutImages = omitMarkdownImages(text);
  return projectAssistantFileLabels(
    withoutImages,
    collectAssistantFileLinks(withoutImages, definitionSource),
  );
}

function literalStreamingTail(text: string): TelegramRenderedBlock[] {
  return text ? toRenderedBlocks([{ type: "plain", text }]) : [];
}

export function prepareAssistantStreamingPayload(
  messageText: string,
): StreamingMessagePayload | null {
  if (!messageText) {
    return null;
  }

  const formatMode = useAssistantEntitiesFormat() ? "blocks" : "raw";

  if (!useAssistantEntitiesFormat()) {
    const parts = createPlainRenderedParts(messageText);
    logger.debug("[AssistantRender] Built streaming assistant payload in raw mode", {
      formatMode,
      textLength: messageText.length,
      partCount: parts.length,
    });
    return parts.length > 0 ? { parts } : null;
  }

  const blocks = buildStreamingBlocks(messageText);
  const parts = chunkTelegramRenderedBlocks(blocks);
  logger.debug("[AssistantRender] Built streaming assistant payload in blocks mode", {
    formatMode,
    textLength: messageText.length,
    blockCount: blocks.length,
    partCount: parts.length,
  });

  return parts.length > 0 ? { parts } : null;
}

export function prepareAssistantFinalStreamingPayload(
  messageText: string,
  source?: AssistantMarkdownSource,
  images = true,
): StreamingMessagePayload | null {
  const parts = renderAssistantFinalPartsSafe(messageText, undefined, undefined, source, images);
  return parts.length > 0 ? { parts } : null;
}
