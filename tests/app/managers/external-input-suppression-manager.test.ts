import { beforeEach, describe, expect, it } from "vitest";
import { ExternalUserInputSuppressionManager } from "../../../src/app/managers/external-input-suppression-manager.js";

let externalUserInputSuppressionManager: ExternalUserInputSuppressionManager;

beforeEach(() => {
  externalUserInputSuppressionManager = new ExternalUserInputSuppressionManager();
});

describe("external-input/suppression", () => {
  it("consumes a matching suppressed input for the same session", () => {
    externalUserInputSuppressionManager.register("session-1", "Review README");

    expect(externalUserInputSuppressionManager.consume("session-1", "Review README")).toBe(true);
    expect(externalUserInputSuppressionManager.consume("session-1", "Review README")).toBe(false);
  });

  it("does not consume a suppressed input from another session", () => {
    externalUserInputSuppressionManager.register("session-1", "Review README");

    expect(externalUserInputSuppressionManager.consume("session-2", "Review README")).toBe(false);
  });

  it("does not consume different text", () => {
    externalUserInputSuppressionManager.register("session-1", "Review README");

    expect(externalUserInputSuppressionManager.consume("session-1", "Review tests")).toBe(false);
  });

  it("expires stale suppression entries", () => {
    externalUserInputSuppressionManager.register("session-1", "Review README", 1_000);

    expect(externalUserInputSuppressionManager.consume("session-1", "Review README", 61_001)).toBe(
      false,
    );
  });

  it("clears a legacy text entry when sending fails", () => {
    externalUserInputSuppressionManager.register("session-1", "Review README");

    externalUserInputSuppressionManager.clearText("session-1", "Review README");

    expect(externalUserInputSuppressionManager.consume("session-1", "Review README")).toBe(false);
  });

  it("clears only one of multiple identical legacy text entries", () => {
    externalUserInputSuppressionManager.register("session-1", "Review README");
    externalUserInputSuppressionManager.register("session-1", "Review README");

    externalUserInputSuppressionManager.clearText("session-1", "Review README");

    expect(externalUserInputSuppressionManager.consume("session-1", "Review README")).toBe(true);
    expect(externalUserInputSuppressionManager.consume("session-1", "Review README")).toBe(false);
  });

  it("suppresses and consumes an inbox id without matching on text", () => {
    externalUserInputSuppressionManager.registerInbox("session-1", "inbox-1");

    expect(externalUserInputSuppressionManager.consumeInbox("session-1", "inbox-2")).toBe(false);
    expect(externalUserInputSuppressionManager.consumeInbox("session-1", "inbox-1")).toBe(true);
    expect(externalUserInputSuppressionManager.consumeInbox("session-1", "inbox-1")).toBe(false);
  });

  it("clears inbox suppression on cancellation or pickup", () => {
    externalUserInputSuppressionManager.registerInbox("session-1", "inbox-1");
    externalUserInputSuppressionManager.registerInbox("session-1", "inbox-2");

    externalUserInputSuppressionManager.clearInbox("session-1", "inbox-1");

    expect(externalUserInputSuppressionManager.consumeInbox("session-1", "inbox-1")).toBe(false);
    expect(externalUserInputSuppressionManager.consumeInbox("session-1", "inbox-2")).toBe(true);
  });
});
