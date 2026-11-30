import { parseAssistantTelegramBlocks, parseTelegramBlocks } from "./block-parser.js";
import type { AssistantMarkdownSource } from "./assistant-file-links.js";
import { toBlockPlainText } from "./block-plain-text.js";
import { splitOversizeTelegramBlocks, type BlockSplitLimits } from "./block-splitter.js";
import { chunkTelegramRenderedBlocks, type TelegramChunkerOptions } from "./chunker.js";
import { liftTextListContent, toRichBlock } from "./rich-blocks.js";
import type { TelegramBlock, TelegramRenderedBlock } from "./types.js";
import type { TelegramRenderedPart } from "./types.js";

/**
 * Lifts native content out of lists that are written as text, splits blocks
 * that exceed the per-message budgets, then pairs every block with its native
 * rich form and its plain-text projection.
 */
export function toRenderedBlocks(
  blocks: TelegramBlock[],
  limits?: Partial<BlockSplitLimits>,
): TelegramRenderedBlock[] {
  return splitOversizeTelegramBlocks(liftTextListContent(blocks), limits).map((block) => ({
    block: toRichBlock(block),
    plainText: toBlockPlainText(block),
  }));
}

export function renderTelegramBlocks(
  markdown: string,
  limits?: Partial<BlockSplitLimits>,
  assistantSource?: AssistantMarkdownSource,
): TelegramRenderedBlock[] {
  const blocks = assistantSource
    ? parseAssistantTelegramBlocks(markdown, false, assistantSource)
    : parseTelegramBlocks(markdown);
  return toRenderedBlocks(blocks, limits);
}

export function renderTelegramParts(
  markdown: string,
  options?: TelegramChunkerOptions,
  images = false,
  assistantSource?: AssistantMarkdownSource,
): TelegramRenderedPart[] {
  const blocks = assistantSource
    ? parseAssistantTelegramBlocks(markdown, images, assistantSource)
    : parseTelegramBlocks(markdown, images);
  return chunkTelegramRenderedBlocks(toRenderedBlocks(blocks, options), options);
}
