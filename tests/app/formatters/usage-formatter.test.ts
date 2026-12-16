import { afterEach, describe, expect, it } from "vitest";
import { formatUsageLimits } from "../../../src/app/formatters/usage-formatter.js";
import { resetRuntimeLocale, setRuntimeLocale } from "../../../src/i18n/index.js";

const now = 1_798_000_000_000;
const minute = 60_000;
const limits = {
  workspaceName: "Go [Team]_*",
  rolling: { percent: 30.5, limited: false, resetsAt: now + 200 * minute },
  weekly: { percent: 100, limited: true, resetsAt: now + (4 * 24 + 2) * 60 * minute },
  monthly: { percent: 0, limited: false, resetsAt: now },
};

describe("usage formatter", () => {
  afterEach(resetRuntimeLocale);

  it("shows a plain workspace name and three rows, marking only the exhausted window", () => {
    setRuntimeLocale("en");
    expect(formatUsageLimits(limits, now)).toBe(
      [
        "OpenCode Go",
        "Workspace: Go [Team]_*",
        "5 hours: 30.5% · resets in 3h 20m",
        "Weekly: 100% (limit reached) · resets in 4d 2h",
        "Monthly: 0% · resets soon",
      ].join("\n"),
    );
  });

  it("localizes relative resets in Russian and omits the workspace line when unnamed", () => {
    setRuntimeLocale("ru");
    const { rolling, weekly, monthly } = limits;
    expect(formatUsageLimits({ rolling, weekly, monthly }, now)).toBe(
      [
        "OpenCode Go",
        "За 5 часов: 30.5% · сброс через 3ч 20м",
        "За неделю: 100% (лимит исчерпан) · сброс через 4д 2ч",
        "За месяц: 0% · сброс скоро",
      ].join("\n"),
    );
  });

  it.each([
    [-1, "soon"],
    [minute - 1, "soon"],
    [minute, "in 1m"],
    [60 * minute, "in 1h"],
    [24 * 60 * minute + 5 * minute, "in 1d"],
  ])("formats the reset offset %d without zero or lower-order units", (offset, expected) => {
    setRuntimeLocale("en");
    const rolling = { percent: 100, limited: false, resetsAt: now + offset };
    expect(formatUsageLimits({ ...limits, rolling }, now).split("\n")[2]).toBe(
      `5 hours: 100% · resets ${expected}`,
    );
  });
});
