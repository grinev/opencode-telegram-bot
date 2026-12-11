import type { AppContainer } from "../../app/bootstrap/app-container.js";
import { detachAttachedSession } from "../../app/services/attach-service.js";
import { clearSession } from "../../app/services/session-service.js";
import type { SessionInfo } from "../../app/types/session.js";
import { logger } from "../../utils/logger.js";
import { clearPromptResponseMode } from "./prompt.js";
import { handOverPromptQueue } from "./prompt-handover.js";

export type SessionSwitchDeps = Pick<
  AppContainer,
  | "assistantRunState"
  | "attachManager"
  | "foregroundSessionState"
  | "goalManager"
  | "resetAggregator"
  | "resetInteractions"
> &
  Partial<Pick<AppContainer, "manualCompaction">>;

/**
 * Releases the current selection before a one-tap switch, without aborting the
 * session. Queued prompts stay with the old session, as they do for /detach.
 */
export async function detachForSessionSwitch(
  session: SessionInfo,
  deps: SessionSwitchDeps,
): Promise<void> {
  await handOverPromptQueue(session);
  detachAttachedSession("session_switch", deps);
  clearPromptResponseMode(session.id);
  deps.foregroundSessionState.markIdle(session.id);
  deps.assistantRunState.clearRun(session.id, "session_switch");
  deps.resetInteractions("session_switch");
  clearSession();

  logger.info(
    `[SessionSwitch] Detached the previous selection: session=${session.id}, directory=${session.directory}`,
  );
}
