import type { JsonValue } from "@opencode/client";
import type { TextPartInput } from "@opencode-ai/sdk/v2";
import { config } from "../../config.js";
import { isRecord } from "../../utils/type-guards.js";
import type { PromptResponseMode, TtsNoteCondition } from "../types/prompt.js";
import { isTtsConfigured } from "./tts-service.js";

const METADATA_KEY = "opencode-telegram-bot";
const NOTE_KIND = "tts-note";
const NOTE_VERSION = 1;

export function getConfiguredTtsNotePrompt(): string | null {
  const notePrompt = config.tts.notePrompt.trim();
  if (!notePrompt || notePrompt.toLowerCase() === "false" || notePrompt === "0") {
    return null;
  }
  return notePrompt;
}

export function formatTtsNote(condition: TtsNoteCondition = "always"): string | null {
  const notePrompt = getConfiguredTtsNotePrompt();
  if (!notePrompt) {
    return null;
  }
  if (condition === "new_turn") {
    return `[Note: Apply this instruction only if this message starts a new turn. If it is steered into the current turn, ignore it. ${notePrompt}]`;
  }
  if (condition === "steer") {
    return `[Note: Apply this instruction only if this message is steered into the current turn. If it starts a new turn, ignore it. ${notePrompt}]`;
  }
  return `[Note: ${notePrompt}]`;
}

export function buildTtsNoteText(
  responseMode: PromptResponseMode | undefined,
  condition: TtsNoteCondition = "always",
): string | null {
  if (responseMode !== "text_and_tts" || !isTtsConfigured()) {
    return null;
  }
  return formatTtsNote(condition);
}

export function getTtsNoteMetadata(noteText: string): Record<string, JsonValue> {
  return {
    [METADATA_KEY]: { kind: NOTE_KIND, version: NOTE_VERSION, text: noteText },
  };
}

export function getTtsNoteTextFromMetadata(metadata: unknown): string | null {
  if (!isRecord(metadata)) {
    return null;
  }
  const descriptor = metadata[METADATA_KEY];
  if (
    !isRecord(descriptor) ||
    descriptor.kind !== NOTE_KIND ||
    descriptor.version !== NOTE_VERSION ||
    typeof descriptor.text !== "string" ||
    descriptor.text.trim().length === 0
  ) {
    return null;
  }
  return descriptor.text;
}

export function createTtsNotePart(noteText: string | null): TextPartInput | null {
  if (!noteText) {
    return null;
  }
  return {
    type: "text",
    text: noteText,
    synthetic: true,
    metadata: getTtsNoteMetadata(noteText),
  };
}

export function isTtsNoteText(part: {
  type?: string;
  text?: string;
  synthetic?: boolean;
  metadata?: unknown;
}): boolean {
  return (
    part.type === "text" &&
    part.synthetic === true &&
    typeof part.text === "string" &&
    getTtsNoteTextFromMetadata(part.metadata) === part.text
  );
}

export function isTtsNotePart(part: TextPartInput): boolean {
  return isTtsNoteText(part);
}

export function joinTtsNoteWireText(text: string, note: string): string {
  return text.trim().length > 0 ? `${text}\n${note}` : note;
}

export function splitTtsNoteWireText(
  text: string,
  metadata: unknown,
): { text: string; note: string | null } {
  const note = getTtsNoteTextFromMetadata(metadata);
  if (!note) {
    return { text, note: null };
  }
  if (text === note) {
    return { text: "", note };
  }
  const suffix = `\n${note}`;
  if (!text.endsWith(suffix)) {
    return { text, note: null };
  }
  return { text: text.slice(0, -suffix.length), note };
}
