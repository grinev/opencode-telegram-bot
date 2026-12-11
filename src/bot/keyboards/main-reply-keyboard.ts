import { Keyboard } from "grammy";
import { getAgentButtonLabel } from "../../app/types/agent.js";
import { formatModelForButton } from "../../app/types/model.js";
import type { ModelInfo } from "../../app/types/model.js";
import type { ContextInfo } from "./keyboard-types.js";
import { t } from "../../i18n/index.js";
import { getDashboardButtonLabel } from "./dashboard-button.js";
import { formatSessionSummaryButtonLabel } from "./session-summary-button.js";
import type { SessionStatusCounts } from "../../app/managers/session-counts-manager.js";

/**
 * Format token count for display (e.g., 150000 -> "150K", 1500000 -> "1.5M")
 */
function formatTokenCount(count: number): string {
  if (count >= 1000000) {
    return `${(count / 1000000).toFixed(1)}M`;
  } else if (count >= 1000) {
    return `${Math.round(count / 1000)}K`;
  }
  return count.toString();
}

/**
 * Format context information for button
 */
function formatContextForButton(contextInfo: ContextInfo): string {
  const used = formatTokenCount(contextInfo.tokensUsed);
  const limit = formatTokenCount(contextInfo.tokensLimit);
  const percent = Math.round((contextInfo.tokensUsed / contextInfo.tokensLimit) * 100);
  return t("keyboard.context", { used, limit, percent });
}

/**
 * Create Reply Keyboard with agent, model, variant, and context indicators
 * @param currentAgent Current agent name (e.g., "build", "plan")
 * @param currentModel Current model info
 * @param contextInfo Optional context information (tokens used/limit)
 * @param variantName Optional variant display name (e.g., "💭 Default")
 * @param queuedPromptLabels Optional queued prompt labels, one row each above the fixed grid
 * @returns Reply Keyboard with queued prompts, goal, dashboard, and the fixed grid
 */
export function createMainKeyboard(
  currentAgent: string,
  currentModel: ModelInfo,
  contextInfo?: ContextInfo,
  variantName?: string,
  queuedPromptLabels: string[] = [],
  goalLabels: string[] = [],
  sessionCounts?: SessionStatusCounts | null,
): Keyboard {
  const keyboard = new Keyboard();
  const agentText = getAgentButtonLabel(currentAgent);

  // Format model with compact provider/model text and icon
  const modelText = formatModelForButton(currentModel.providerID, currentModel.modelID);

  // Context text - show "0" if no data available
  const contextText = contextInfo
    ? formatContextForButton(contextInfo)
    : t("keyboard.context_empty");

  // Variant text - default to "💭 Default" if not provided
  const variantText = variantName || t("keyboard.variant_default");

  // Queued prompts sit above the fixed grid, one per row
  for (const label of queuedPromptLabels) {
    keyboard.text(label).row();
  }

  if (goalLabels.length > 0) {
    for (const label of goalLabels) {
      keyboard.text(label);
    }
    keyboard.row();
  }

  keyboard.text(getDashboardButtonLabel()).row();

  // Agent and context buttons
  keyboard.text(agentText).text(contextText).row();

  // Model and variant buttons
  keyboard.text(modelText).text(variantText).row();

  // The session summary is the one-tap entry to the Recent picker.
  keyboard.text(formatSessionSummaryButtonLabel(sessionCounts)).row();

  return keyboard.resized().persistent();
}

/**
 * Create Reply Keyboard with agent indicator
 * @param currentAgent Current agent name (e.g., "build", "plan")
 * @returns Reply Keyboard with single button showing current agent
 * @deprecated Use createMainKeyboard instead
 */
export function createAgentKeyboard(currentAgent: string): Keyboard {
  const keyboard = new Keyboard();
  const displayName = getAgentButtonLabel(currentAgent);

  // Single button with current agent
  keyboard.text(displayName).row();

  return keyboard.resized().persistent();
}

/**
 * Remove Reply Keyboard (for cleanup)
 */
export function removeKeyboard(): { remove_keyboard: true } {
  return { remove_keyboard: true };
}
