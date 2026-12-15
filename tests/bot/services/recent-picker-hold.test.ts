import { afterEach, describe, expect, it, vi } from "vitest";
import { RecentPickerHold } from "../../../src/bot/services/recent-picker-hold.js";
import type { SummaryAggregator } from "../../../src/app/managers/summary-aggregation-manager.js";

function fakeAggregator() {
  return {
    holdOutbound: vi.fn(() => 7),
    drainOutbound: vi.fn().mockResolvedValue(undefined),
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("RecentPickerHold", () => {
  it("holds once per picker message and releases the previous hold", () => {
    const hold = new RecentPickerHold();
    const aggregator = fakeAggregator();

    hold.begin(aggregator as unknown as SummaryAggregator, 1);
    expect(aggregator.holdOutbound).toHaveBeenCalledTimes(1);
    expect(hold.isHolding(1)).toBe(true);

    hold.begin(aggregator as unknown as SummaryAggregator, 1);
    expect(aggregator.holdOutbound).toHaveBeenCalledTimes(1);

    hold.begin(aggregator as unknown as SummaryAggregator, 2);
    expect(aggregator.drainOutbound).toHaveBeenCalledWith(0, 7);
    expect(aggregator.holdOutbound).toHaveBeenCalledTimes(2);
    expect(hold.isHolding(2)).toBe(true);

    hold.release("selected");
    expect(aggregator.drainOutbound).toHaveBeenCalledTimes(2);
    expect(hold.isHolding(2)).toBe(false);
  });

  it("releases the hold after the safety timeout", () => {
    vi.useFakeTimers();
    const hold = new RecentPickerHold();
    const aggregator = fakeAggregator();

    hold.begin(aggregator as unknown as SummaryAggregator, 1);
    vi.advanceTimersByTime(60_000);

    expect(aggregator.drainOutbound).toHaveBeenCalledWith(0, 7);
    expect(hold.isHolding(1)).toBe(false);
  });
});
