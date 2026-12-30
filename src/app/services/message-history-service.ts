import { opencodeClient } from "../../opencode/client.js";
import { logger } from "../../utils/logger.js";
import { isTtsNoteText } from "./tts-note-service.js";

const LATEST_ASSISTANT_RESPONSE_MESSAGES_LIMIT = 20;

export interface UserMessageItem {
  id: string;
  text: string;
  created: number;
}

export interface AssistantMessageMetrics {
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
}

type SessionMessageLike = {
  info: {
    id?: string;
    role?: string;
    summary?: boolean;
    error?: unknown;
    time?: {
      created?: number;
      completed?: number;
    };
  };
  parts: Array<{ type: string; text?: string; synthetic?: boolean; metadata?: unknown }>;
};

function extractTextParts(
  parts: Array<{ type: string; text?: string; synthetic?: boolean; metadata?: unknown }>,
): string | null {
  const text = parts
    .filter((part) => part.type === "text" && typeof part.text === "string" && !isTtsNoteText(part))
    .map((part) => part.text as string)
    .join("")
    .trim();

  return text.length > 0 ? text : null;
}

export async function loadUserMessages(
  sessionId: string,
  directory: string,
): Promise<UserMessageItem[]> {
  const { data, error } = await opencodeClient.session.messages({
    sessionID: sessionId,
    directory,
  });

  if (error || !data) {
    throw error || new Error("No message data received");
  }

  const { data: sessionData } = await opencodeClient.session.get({
    sessionID: sessionId,
    directory,
  });

  const revertMessageID = sessionData?.revert?.messageID;

  const messages = (data as SessionMessageLike[])
    .map((message) => {
      if (message.info.role !== "user") {
        return null;
      }

      const text = extractTextParts(message.parts);
      if (!text) {
        return null;
      }

      return {
        id: message.info.id ?? `${message.info.time?.created ?? 0}`,
        text,
        created: message.info.time?.created ?? 0,
      } satisfies UserMessageItem;
    })
    .filter((message): message is UserMessageItem => Boolean(message))
    .sort((a, b) => b.created - a.created);

  if (revertMessageID) {
    const revertIndex = messages.findIndex((msg) => msg.id === revertMessageID);
    if (revertIndex !== -1) {
      return messages.slice(revertIndex + 1);
    }
  }

  return messages;
}

export async function loadLatestAssistantResponse(
  sessionId: string,
  directory: string,
): Promise<{ text: string; completed: boolean } | null> {
  try {
    const { data: messages, error } = await opencodeClient.session.messages({
      sessionID: sessionId,
      directory,
      limit: LATEST_ASSISTANT_RESPONSE_MESSAGES_LIMIT,
    });

    if (error || !messages) {
      logger.warn("[Messages] Failed to fetch latest assistant response:", error);
      return null;
    }

    const latestResponse = (messages as SessionMessageLike[]).reduce<{
      text: string;
      created: number;
      completed: boolean;
    } | null>((latest, message) => {
      if (message.info.role !== "assistant" || message.info.summary) {
        return latest;
      }

      const text = extractTextParts(message.parts);
      if (!text) {
        return latest;
      }

      const created = message.info.time?.created ?? 0;
      if (!latest || created >= latest.created) {
        return { text, created, completed: message.info.time?.completed !== undefined && !message.info.error };
      }

      return latest;
    }, null);

    return latestResponse ? { text: latestResponse.text, completed: latestResponse.completed } : null;
  } catch (err) {
    logger.error("[Messages] Error loading latest assistant response:", err);
    return null;
  }
}

export async function loadLatestAssistantMetrics(
  sessionId: string,
  directory: string,
): Promise<AssistantMessageMetrics | null> {
  const { data, error } = await opencodeClient.session.messages({ sessionID: sessionId, directory });
  if (error || !data) {
    throw error || new Error("No message data received");
  }

  const latest = data.reduce<(typeof data)[number] | null>((current, message) => {
    if (message.info.role !== "assistant" || message.info.summary) {
      return current;
    }
    if (!current || (message.info.time?.created ?? 0) >= (current.info.time?.created ?? 0)) {
      return message;
    }
    return current;
  }, null);

  if (!latest || latest.info.role !== "assistant") {
    return null;
  }

  const { tokens, cost } = latest.info;
  return {
    input: tokens.input,
    output: tokens.output,
    reasoning: tokens.reasoning,
    cacheRead: tokens.cache.read,
    cacheWrite: tokens.cache.write,
    cost,
  };
}
