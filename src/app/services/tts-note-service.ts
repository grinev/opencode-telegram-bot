import { config } from "../../config.js";
import type { PromptResponseMode } from "../types/prompt.js";
import { isTtsConfigured } from "./tts-service.js";

export function formatTtsNote(): string | null {
  const notePrompt = config.tts.notePrompt.trim();
  if (!notePrompt || notePrompt.toLowerCase() === "false" || notePrompt === "0") {
    return null;
  }
  return `[Note: ${notePrompt}]`;
}

export function appendTtsNote(text: string, responseMode: PromptResponseMode): string {
  if (responseMode !== "text_and_tts" || !isTtsConfigured()) {
    return text;
  }
  const note = formatTtsNote();
  if (!note) {
    return text;
  }
  return text.trim().length > 0 ? `${text}\n${note}` : note;
}

export function stripTtsNoteForDisplay(text: string): string {
  const note = formatTtsNote();
  if (!note) {
    return text;
  }
  const suffix = `\n${note}`;
  return text.endsWith(suffix) ? text.slice(0, -suffix.length) : text;
}
