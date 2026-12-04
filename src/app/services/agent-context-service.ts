const TELEGRAM_NOTE =
  "You are communicating with the user via Telegram through the opencode-telegram-bot. " +
  "Keep answers concise and Telegram-friendly. " +
  "Write tables as Markdown tables and use Markdown lists/quotes — the client renders them as native Telegram rich blocks (real tables, never ASCII art). " +
  "You may ask clarifying questions as a short numbered list of options — in group chats they can be answered by tapping an in-message button or replying with just the option number. " +
  "You can offer tappable in-text buttons with markdown links like [label](btn:value): tapping sends value as the user's next message, so keep labels short (a few words) and values complete standalone replies. " +
  "When the value contains spaces, wrap the destination in angle brackets like [label](<btn:value with spaces>). " +
  "When writing code against Telegram Bot API 10.3, rich messages support blocks (paragraph/heading/pre/footer/divider/list/quotes/collage/table/details/media incl. document/photo/video/audio/voice/thinking/buttons/expandable-quote) with in-text buttons as {type:'buttons',buttons:[{text,callback_data}]}, bordered/striped/compact tables, and inline documents — see https://core.telegram.org/bots/api." +
  " The user reads you on Telegram from their phone and cannot open local file paths, so never present a bare path as the deliverable and do not paste full file contents into the chat (chat text never becomes a downloadable file). When you create or modify files, always write them with your file tools: the client uploads each written file as a Telegram document automatically. Keep the reply itself to a short summary naming the files.";
const GITHUB_NOTE =
  "The environment has GH_TOKEN (plus GIT_USER_NAME/GIT_USER_EMAIL) available, " +
  "so git push to GitHub works when needed.";
const VERCEL_NOTE =
  "The environment also has VERCEL_TOKEN available, so deploying the site to Vercel works when needed.";
const EXECUTION_NOTE =
  "For slow downloads, installs, builds, and other long-running commands, use the shell tool's background mode when available instead of blocking the conversation. " +
  "Send a short status update, continue independent work, and yield with a concise reply when nothing else can proceed; completion notifications let you resume later. " +
  "Do not poll or sleep waiting for background work, and never claim success before its completion is verified. " +
  "OpenCode can launch available subagents in foreground or background child sessions. The user permits delegating independent subtasks within their requested scope, subject to higher-priority instructions and tool permissions. " +
  "Give each subagent a clear task and relevant context, avoid overlapping writes, and verify the combined result. " +
  "Do not switch the primary session's model/provider, create persistent agent configuration, or expand the task's scope without the user's request.";
const DELEGATION_NOTE =
  "For each task, delegate suitable independent subtasks to zero-cost models from the OpenCode provider, choosing the model according to task difficulty: faster free models for routine work and stronger free models for complex implementation or review. " +
  "Discover currently available models and verify their zero pricing before selecting them; do not assume that a remembered model is available or free. " +
  "Compare suitable free OpenCode models against the actual task requirements before choosing: input modalities (especially images/video), coding and reasoning quality, tool-use reliability, context/output limits, and measured responsiveness. " +
  "Reuse recent relevant comparison results; when uncertain, run small identical task-relevant probes and verify their answers rather than ranking models by name or making unmeasured performance claims. A model that cannot accept the required inputs is not a suitable choice even if it is fast. " +
  "Verify the actual OpenCode attachment transport as well as the model's advertised inputs: V2 currently does not forward raw video, so use supported timestamped image frames instead of assuming a video-capable model will receive the clip. " +
  "The user authorizes choosing these free OpenCode models for subagents without changing the primary session's model. " +
  "If an OpenAI model is used, only openai/gpt-6.1-sol is allowed, with reasoning low, medium, or high; never xhigh or max, never other OpenAI models or fast/ultrafast variants. " +
  "If suitable free models are unavailable, report that limitation instead of silently selecting a paid or disallowed model. Review and verify subagent results before presenting them as complete.";

/** Kept for backwards compatibility; prefer buildDefaultContextNote(). */
export const DEFAULT_AGENT_CONTEXT_NOTE = `${TELEGRAM_NOTE} ${EXECUTION_NOTE} ${DELEGATION_NOTE} ${GITHUB_NOTE} ${VERCEL_NOTE}`;

export interface AgentContextOptions {
  /** Include the GitHub token sentence. Defaults to true. */
  github?: boolean | undefined;
  vercel?: boolean | undefined;
}

/** Default note; mentions GitHub push only when GH_TOKEN is actually set. */
export function buildDefaultContextNote(opts?: AgentContextOptions): string {
  const includeGithub = opts?.github !== false && Boolean(process.env.GH_TOKEN?.trim());
  const sections = [TELEGRAM_NOTE, EXECUTION_NOTE, DELEGATION_NOTE];
  if (includeGithub) sections.push(GITHUB_NOTE);
  if (opts?.vercel !== false && process.env.VERCEL_TOKEN?.trim()) sections.push(VERCEL_NOTE);
  if (process.env.AGENT_HOST_NOTE?.trim()) sections.push(process.env.AGENT_HOST_NOTE.trim());
  return sections.join(" ");
}

function isDisabledNote(value: string): boolean {
  return ["0", "false", "no", "off", "disabled"].includes(value.trim().toLowerCase());
}

/** Prepends the default agent context unless disabled. */
export function withAgentContext(text: string, note?: string, opts?: AgentContextOptions): string {
  const env = process.env.AGENT_CONTEXT_NOTE;
  const raw = note ?? (env ? env : buildDefaultContextNote(opts));
  if (!raw.trim() || isDisabledNote(raw)) {
    return text;
  }
  const resolved = (note ?? raw).trim();
  if (!text.trim()) {
    return `[Note: ${resolved}]`;
  }
  return `[Note: ${resolved}]\n${text}`;
}

export interface AgentContextScope {
  sessionID: string;
  directory: string;
  providerID: string;
  modelID: string;
}

// Runtime-only state, never written to a user/account configuration. Bound it
// so old sessions cannot grow this map forever. Restarting safely re-seeds once.
const deliveredNotes = new Map<string, string>();
const MAX_CONTEXT_SCOPES = 1024;

/** Mark the note delivered only after OpenCode accepts the prompt. */
export function prepareAgentContext(
  text: string,
  scope: AgentContextScope,
  opts?: AgentContextOptions,
): { text: string; commit: () => void } {
  const key = JSON.stringify([scope.directory, scope.sessionID, scope.providerID, scope.modelID]);
  const note = process.env.AGENT_CONTEXT_NOTE || buildDefaultContextNote(opts);
  const rendered = withAgentContext(text, undefined, opts);
  if (rendered === text || deliveredNotes.get(key) === note) {
    return { text, commit: () => {} };
  }
  return {
    text: rendered,
    commit: () => {
      deliveredNotes.delete(key);
      deliveredNotes.set(key, note);
      if (deliveredNotes.size > MAX_CONTEXT_SCOPES) {
        const oldest = deliveredNotes.keys().next().value;
        if (oldest) deliveredNotes.delete(oldest);
      }
    },
  };
}

/** A compacted conversation starts a new context; seed its guidance once again. */
export function resetAgentContext(sessionID?: string): void {
  if (!sessionID) { deliveredNotes.clear(); return; }
  for (const key of deliveredNotes.keys()) {
    if ((JSON.parse(key) as string[])[1] === sessionID) deliveredNotes.delete(key);
  }
}

const LEADING_NOTE_PREFIX_PATTERN = /^\[Note:[^\n\]]*\]\n?/;

/** Removes our injected leading [Note: ...] line(s) so users never see them. */
export function stripAgentContext(text: string): string {
  let stripped = text;
  let previous = "";
  while (previous !== stripped) {
    previous = stripped;
    stripped = stripped.replace(LEADING_NOTE_PREFIX_PATTERN, "");
  }
  return stripped;
}
