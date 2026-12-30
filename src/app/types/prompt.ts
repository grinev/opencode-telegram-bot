import type { FilePartInput } from "@opencode-ai/sdk/v2";

export type PromptResponseMode = "text_only" | "text_and_tts";
export type TtsNoteCondition = "always" | "new_turn" | "steer";

export type TelegramPhotoSource = "standalone" | "album" | "rich";

export interface TelegramPhotoInput {
  fileId: string;
  filename: string;
  source: TelegramPhotoSource;
  fileSize?: number;
}

export interface IncomingPrompt {
  text: string;
  fileParts: FilePartInput[];
  photos: TelegramPhotoInput[];
}

export function createIncomingPrompt(
  text: string,
  options: {
    fileParts?: FilePartInput[];
    photos?: TelegramPhotoInput[];
  } = {},
): IncomingPrompt {
  return {
    text,
    fileParts: options.fileParts ?? [],
    photos: options.photos ?? [],
  };
}
