import type { AppContainer } from "../../../app/bootstrap/app-container.js";
import { getCurrentSession } from "../../../app/services/session-service.js";
import type { V2InboxDelivery } from "../../../opencode/v2/client.js";
import {
  clearPromptResponseMode,
  resolvePromptResponseMode,
  setPromptResponseMode,
  startInboxPromptRun,
  type PromptResponseMode,
} from "../../handlers/prompt.js";
import type { SessionRuntimeState } from "../session-runtime-state.js";
import type { SessionTargetPolicy } from "../telegram-event-delivery.js";
import { closeForegroundRun } from "./run-close.js";

export type InboxPromptPickupDeps = Pick<
  AppContainer,
  "assistantRunState" | "attachManager" | "foregroundSessionState" | "keyboardManager"
> &
  Partial<{
    runtime: SessionRuntimeState;
    policy: SessionTargetPolicy;
  }>;

type ActiveInboxPickupHandler = (
  sessionId: string,
  delivery: V2InboxDelivery,
  responseMode?: PromptResponseMode,
) => Promise<void>;

let activeInboxPickupHandler: ActiveInboxPickupHandler | null = null;

export function setActiveInboxPromptPickupHandler(
  handler: ActiveInboxPickupHandler | null,
): void {
  activeInboxPickupHandler = handler;
}

export function clearActiveInboxPromptPickupHandler(): void {
  activeInboxPickupHandler = null;
}

/**
 * Applies the turn/audio mode a picked-up V2 inbox prompt was admitted with. Queue
 * delivery closes the answered run and opens the prompt's own; steer keeps the active
 * turn. The mode is recorded even while detached so a later reattach does not lose it.
 */
export async function applyInboxPromptPickup(
  deps: InboxPromptPickupDeps,
  sessionId: string,
  delivery: V2InboxDelivery,
  responseMode?: PromptResponseMode,
): Promise<void> {
  if ((!deps.runtime || !deps.policy) && activeInboxPickupHandler) {
    await activeInboxPickupHandler(sessionId, delivery, responseMode);
    return;
  }

  const resolvedMode = resolvePromptResponseMode(responseMode);
  const destination = deps.policy?.getDestination(sessionId) ?? null;
  const foreground = deps.policy
    ? deps.policy.isForegroundSession(sessionId)
    : getCurrentSession()?.id === sessionId;

  if (delivery === "queue" && deps.assistantRunState.hasRun(sessionId)) {
    deps.assistantRunState.sealRun(sessionId);
    const completedRun = deps.assistantRunState.finishRun(sessionId, "inbox_queue_pickup");
    clearPromptResponseMode(sessionId);
    if (foreground && destination && deps.runtime && deps.policy) {
      await closeForegroundRun(
        {
          runtime: deps.runtime,
          policy: deps.policy,
          keyboardManager: deps.keyboardManager,
        },
        sessionId,
        destination,
        completedRun,
        "inbox_queue_pickup",
      );
    }
  }

  if (foreground) {
    if (delivery === "steer" && deps.assistantRunState.hasBotRun(sessionId)) {
      setPromptResponseMode(sessionId, resolvedMode);
      return;
    }
    const session = getCurrentSession();
    if (session?.id === sessionId) {
      await startInboxPromptRun(session, deps, resolvedMode);
      return;
    }
  }

  setPromptResponseMode(sessionId, resolvedMode);
}
