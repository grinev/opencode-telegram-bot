import { describe, expect, it } from "vitest";
import {
  formatSessionSummaryButtonLabel,
  SESSION_SUMMARY_BUTTON_TEXT_PATTERN,
} from "../../../src/bot/keyboards/session-summary-button.js";

describe("session summary button", () => {
  it("shows one count per status", () => {
    expect(formatSessionSummaryButtonLabel({
      running: 2,
      idle: 5,
      permission: 1,
      question: 0,
      unread: 0,
    })).toBe("🗂 ⏳2 ○5 🔐1 ❓0");
  });

  it("appends unread only when it is present", () => {
    expect(formatSessionSummaryButtonLabel({
      running: 0,
      idle: 1,
      permission: 0,
      question: 0,
      unread: 3,
    })).toBe("🗂 ⏳0 ○1 🔐0 ❓0 🔔3");
  });

  it("falls back to the icon before the first snapshot", () => {
    expect(formatSessionSummaryButtonLabel(null)).toBe("🗂");
    expect(SESSION_SUMMARY_BUTTON_TEXT_PATTERN.test("🗂 ⏳2 ○5 🔐1 ❓0")).toBe(true);
    expect(SESSION_SUMMARY_BUTTON_TEXT_PATTERN.test("hello")).toBe(false);
  });
});
