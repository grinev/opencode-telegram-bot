import type { SummaryAggregator } from "../../app/managers/summary-aggregation-manager.js";
import { logger } from "../../utils/logger.js";

const AUTO_RELEASE_MS = 60_000;

interface ActiveHold {
  messageId: number;
  aggregator: SummaryAggregator;
  generation: number;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Keeps the Recent picker at the bottom of the chat while the current session
 * streams. Outbound assistant and tool messages are deferred by the aggregator
 * and drained when the picker is closed or a session is selected.
 *
 * Telegram has no way to pin a menu above the message stream, so pausing the
 * stream is the only way to keep the picker visible without replacing the UI.
 */
export class RecentPickerHold {
  private active: ActiveHold | null = null;

  begin(aggregator: SummaryAggregator, messageId: number): void {
    if (this.active?.messageId === messageId) {
      return;
    }

    this.release("replaced");
    const generation = aggregator.holdOutbound();
    const timer = setTimeout(() => this.release("timeout"), AUTO_RELEASE_MS);
    timer.unref?.();
    this.active = { messageId, aggregator, generation, timer };
    logger.debug(`[RecentPicker] Held outbound: messageId=${messageId}, generation=${generation}`);
  }

  release(reason: string): void {
    const active = this.active;
    if (!active) {
      return;
    }

    this.active = null;
    clearTimeout(active.timer);
    logger.debug(
      `[RecentPicker] Released outbound: messageId=${active.messageId}, reason=${reason}`,
    );
    void active.aggregator.drainOutbound(0, active.generation).catch((error) => {
      logger.warn("[RecentPicker] Failed to drain the held outbound:", error);
    });
  }

  isHolding(messageId: number): boolean {
    return this.active?.messageId === messageId;
  }

  resetForTests(): void {
    if (this.active) {
      clearTimeout(this.active.timer);
      this.active = null;
    }
  }
}

export const recentPickerHold = new RecentPickerHold();
