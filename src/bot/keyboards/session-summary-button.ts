import type { SessionStatusCounts } from "../../app/managers/session-counts-manager.js";

export const SESSION_SUMMARY_BUTTON_TEXT_PATTERN = /^🗂/u;

/**
 * Reply-keyboard label for the session status summary. It is intentionally
 * emoji-only so the counts do not need a translation in every locale.
 */
export function formatSessionSummaryButtonLabel(
  counts: SessionStatusCounts | null | undefined,
): string {
  if (!counts) {
    return "🗂";
  }

  const parts = [
    `⏳${counts.running}`,
    `○${counts.idle}`,
    `🔐${counts.permission}`,
    `❓${counts.question}`,
  ];
  if (counts.unread > 0) {
    parts.push(`🔔${counts.unread}`);
  }

  return `🗂 ${parts.join(" ")}`;
}
