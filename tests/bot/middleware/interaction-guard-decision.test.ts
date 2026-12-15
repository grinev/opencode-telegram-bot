import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Context } from "grammy";
import { resolveInteractionGuardDecision } from "../../../src/bot/middleware/interaction-guard-decision.js";
import { startInteractionForTest } from "../../helpers/interaction.js";
import { createTestAppContainer } from "../../helpers/app-container.js";
import type { AppContainer } from "../../../src/app/bootstrap/app-container.js";

let deps: AppContainer;

function createContext({
  text,
  callbackData,
  voice,
  audio,
  photo,
}: {
  text?: string;
  callbackData?: string;
  voice?: boolean;
  audio?: boolean;
  photo?: boolean;
}): Context {
  const message: Record<string, unknown> = {};

  if (text !== undefined) {
    message.text = text;
  }

  if (voice) {
    message.voice = { file_id: "voice-file-id" };
  }

  if (audio) {
    message.audio = { file_id: "audio-file-id" };
  }

  if (photo) {
    message.photo = [
      { file_id: "photo-file-id", file_unique_id: "unique-photo-id", width: 1280, height: 720 },
    ];
  }

  return {
    message:
      Object.keys(message).length > 0 ? (message as unknown as Context["message"]) : undefined,
    callbackQuery:
      callbackData !== undefined ? ({ data: callbackData } as Context["callbackQuery"]) : undefined,
  } as Context;
}

beforeEach(() => {
  deps = createTestAppContainer();
});

describe("interaction guard", () => {
  beforeEach(() => {
    deps.interactionManager.clear("test_setup");
  });

  it("allows input when there is no active interaction", () => {
    const decision = resolveInteractionGuardDecision(createContext({ text: "hello" }), deps);

    expect(decision.allow).toBe(true);
    expect(decision.state).toBeNull();
  });

  it("blocks text when callback input is expected", () => {
    startInteractionForTest(deps.interactionManager, {
      kind: "inline",
      expectedInput: "callback",
    });

    const decision = resolveInteractionGuardDecision(createContext({ text: "hello" }), deps);

    expect(decision.allow).toBe(false);
    expect(decision.reason).toBe("expected_callback");
    expect(decision.inputType).toBe("text");
  });

  it("allows callback when callback input is expected", () => {
    startInteractionForTest(deps.interactionManager, {
      kind: "inline",
      expectedInput: "callback",
    });

    const decision = resolveInteractionGuardDecision(
      createContext({ callbackData: "model:foo:bar" }), deps,
    );

    expect(decision.allow).toBe(true);
    expect(decision.inputType).toBe("callback");
  });

  it("allows command from allowed commands list", () => {
    startInteractionForTest(deps.interactionManager, {
      kind: "inline",
      expectedInput: "callback",
      allowedCommands: ["/status"],
    });

    const decision = resolveInteractionGuardDecision(createContext({ text: "/status" }), deps);

    expect(decision.allow).toBe(true);
    expect(decision.command).toBe("/status");
  });

  it("always allows /start even when command list is restricted", () => {
    startInteractionForTest(deps.interactionManager, {
      kind: "inline",
      expectedInput: "callback",
      allowedCommands: ["/status"],
    });

    const decision = resolveInteractionGuardDecision(createContext({ text: "/start" }), deps);

    expect(decision.allow).toBe(true);
    expect(decision.command).toBe("/start");
  });

  it.each(["/abort", "/abort@test_bot"])(
    "allows %s even when the idle interaction restricts commands",
    (text) => {
      startInteractionForTest(deps.interactionManager, {
        kind: "inline",
        expectedInput: "callback",
        allowedCommands: ["/status"],
      });

      const decision = resolveInteractionGuardDecision(createContext({ text }), deps);

      expect(decision).toMatchObject({ allow: true, inputType: "command", command: "/abort" });
    },
  );

  it("blocks command that is not allowed", () => {
    startInteractionForTest(deps.interactionManager, {
      kind: "inline",
      expectedInput: "callback",
      allowedCommands: ["/status"],
    });

    const decision = resolveInteractionGuardDecision(createContext({ text: "/help" }), deps);

    expect(decision.allow).toBe(false);
    expect(decision.reason).toBe("command_not_allowed");
    expect(decision.command).toBe("/help");
  });

  it("clears state and blocks when interaction is expired", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));

    startInteractionForTest(deps.interactionManager, {
      kind: "permission",
      expectedInput: "callback",
      expiresInMs: 1000,
    });

    vi.advanceTimersByTime(1001);

    const decision = resolveInteractionGuardDecision(createContext({ text: "hello" }), deps);

    expect(decision.allow).toBe(false);
    expect(decision.reason).toBe("expired");
    expect(deps.interactionManager.isActive()).toBe(false);
  });

  it("allows mixed input for non-command events", () => {
    startInteractionForTest(deps.interactionManager, {
      kind: "question",
      expectedInput: "mixed",
    });

    const decisionText = resolveInteractionGuardDecision(createContext({ text: "custom answer" }), deps);
    const decisionCallback = resolveInteractionGuardDecision(
      createContext({ callbackData: "question:select:0:1" }), deps,
    );

    expect(decisionText.allow).toBe(true);
    expect(decisionCallback.allow).toBe(true);
  });

  it("allows voice input when there is no active interaction", () => {
    const decision = resolveInteractionGuardDecision(createContext({ voice: true }), deps);

    expect(decision.allow).toBe(true);
    expect(decision.state).toBeNull();
    expect(decision.inputType).toBe("other");
  });

  it("blocks voice input when text input is expected", () => {
    startInteractionForTest(deps.interactionManager, {
      kind: "rename",
      expectedInput: "text",
    });

    const decision = resolveInteractionGuardDecision(createContext({ voice: true }), deps);

    expect(decision.allow).toBe(false);
    expect(decision.reason).toBe("expected_text");
    expect(decision.inputType).toBe("other");
  });

  it("blocks audio input when mixed input is expected", () => {
    startInteractionForTest(deps.interactionManager, {
      kind: "question",
      expectedInput: "mixed",
    });

    const decision = resolveInteractionGuardDecision(createContext({ audio: true }), deps);

    expect(decision.allow).toBe(false);
    expect(decision.reason).toBe("expected_text");
    expect(decision.inputType).toBe("other");
  });

  it("blocks text while permission interaction is active", () => {
    startInteractionForTest(deps.interactionManager, {
      kind: "permission",
      expectedInput: "callback",
    });

    const decision = resolveInteractionGuardDecision(createContext({ text: "some text" }), deps);

    expect(decision.allow).toBe(false);
    expect(decision.reason).toBe("expected_callback");
    expect(decision.state?.kind).toBe("permission");
  });

  it("allows default status command while permission interaction is active", () => {
    startInteractionForTest(deps.interactionManager, {
      kind: "permission",
      expectedInput: "callback",
    });

    const decision = resolveInteractionGuardDecision(createContext({ text: "/status" }), deps);

    expect(decision.allow).toBe(true);
    expect(decision.command).toBe("/status");
    expect(decision.state?.kind).toBe("permission");
  });

  it("blocks disallowed command while question mixed interaction is active", () => {
    startInteractionForTest(deps.interactionManager, {
      kind: "question",
      expectedInput: "mixed",
      allowedCommands: ["/status"],
    });

    const decision = resolveInteractionGuardDecision(createContext({ text: "/new" }), deps);

    expect(decision.allow).toBe(false);
    expect(decision.reason).toBe("command_not_allowed");
    expect(decision.state?.kind).toBe("question");
  });

  it("allows the status summary button and /recent while a session is busy", () => {
    deps.foregroundSessionState.markBusy("session", "/repo");

    const panel = resolveInteractionGuardDecision(createContext({ text: "🗂 ⏳1 ○2" }), deps);
    const command = resolveInteractionGuardDecision(createContext({ text: "/recent" }), deps);
    const callback = resolveInteractionGuardDecision(
      createContext({ callbackData: "recent:0" }),
      deps,
    );

    expect(panel.allow).toBe(true);
    expect(command.allow).toBe(true);
    expect(callback.allow).toBe(true);
  });

  it("does not replace a permission prompt with the status summary", () => {
    deps.foregroundSessionState.markBusy("session", "/repo");
    startInteractionForTest(deps.interactionManager, {
      kind: "permission",
      expectedInput: "callback",
    });

    const panel = resolveInteractionGuardDecision(createContext({ text: "🗂 ⏳1" }), deps);
    const command = resolveInteractionGuardDecision(createContext({ text: "/recent" }), deps);
    const callback = resolveInteractionGuardDecision(
      createContext({ callbackData: "recent:0" }),
      deps,
    );

    expect(panel.allow).toBe(false);
    expect(command.allow).toBe(false);
    expect(callback.allow).toBe(false);
    expect(deps.interactionManager.getSnapshot()?.kind).toBe("permission");
  });

  it("allows rename cancel callback when rename expects text", () => {
    startInteractionForTest(deps.interactionManager, {
      kind: "rename",
      expectedInput: "text",
    });

    const decision = resolveInteractionGuardDecision(
      createContext({ callbackData: "rename:cancel" }), deps,
    );

    expect(decision.allow).toBe(true);
    expect(decision.inputType).toBe("callback");
    expect(decision.state?.kind).toBe("rename");
  });

  it("blocks non-rename callback while rename expects text", () => {
    startInteractionForTest(deps.interactionManager, {
      kind: "rename",
      expectedInput: "text",
    });

    const decision = resolveInteractionGuardDecision(
      createContext({ callbackData: "project:abc" }), deps,
    );

    expect(decision.allow).toBe(false);
    expect(decision.reason).toBe("expected_text");
    expect(decision.state?.kind).toBe("rename");
  });

  it("blocks photo input when text input is expected (rename)", () => {
    startInteractionForTest(deps.interactionManager, {
      kind: "rename",
      expectedInput: "text",
    });

    const decision = resolveInteractionGuardDecision(createContext({ photo: true }), deps);

    expect(decision.allow).toBe(false);
    expect(decision.reason).toBe("expected_text");
    expect(decision.inputType).toBe("other");
    expect(decision.state?.kind).toBe("rename");
  });

  it("blocks photo input when mixed input is expected (question)", () => {
    startInteractionForTest(deps.interactionManager, {
      kind: "question",
      expectedInput: "mixed",
    });

    const decision = resolveInteractionGuardDecision(createContext({ photo: true }), deps);

    expect(decision.allow).toBe(false);
    expect(decision.reason).toBe("expected_text");
    expect(decision.inputType).toBe("other");
    expect(decision.state?.kind).toBe("question");
  });

  it("allows photo input when there is no active interaction", () => {
    const decision = resolveInteractionGuardDecision(createContext({ photo: true }), deps);

    expect(decision.allow).toBe(true);
    expect(decision.state).toBeNull();
    expect(decision.inputType).toBe("other");
  });

  it("allows abort, detach, status, help, and opencode_stop while busy without interaction", () => {
    deps.foregroundSessionState.markBusy("session-1", "D:\\Projects\\Repo");

    expect(resolveInteractionGuardDecision(createContext({ text: "/abort" }), deps).allow).toBe(true);
    expect(resolveInteractionGuardDecision(createContext({ text: "/detach" }), deps).allow).toBe(true);
    expect(resolveInteractionGuardDecision(createContext({ text: "/status" }), deps).allow).toBe(true);
    expect(resolveInteractionGuardDecision(createContext({ text: "/help" }), deps).allow).toBe(true);
    expect(resolveInteractionGuardDecision(createContext({ text: "/opencode_stop" }), deps).allow).toBe(
      true,
    );

    const startDecision = resolveInteractionGuardDecision(createContext({ text: "/opencode_start" }), deps);
    expect(startDecision.allow).toBe(false);
    expect(startDecision.reason).toBe("command_not_allowed");
    expect(startDecision.busy).toBe(true);

    const blockedDecision = resolveInteractionGuardDecision(createContext({ text: "/new" }), deps);
    expect(blockedDecision.allow).toBe(false);
    expect(blockedDecision.reason).toBe("command_not_allowed");
    expect(blockedDecision.busy).toBe(true);
  });

  it("allows opencode_stop during an active interaction without busy", () => {
    startInteractionForTest(deps.interactionManager, {
      kind: "inline",
      expectedInput: "callback",
    });

    const decision = resolveInteractionGuardDecision(createContext({ text: "/opencode_stop" }), deps);

    expect(decision.allow).toBe(true);
    expect(decision.command).toBe("/opencode_stop");
    expect(decision.state?.kind).toBe("inline");
  });

  it("blocks start, plain text, and media while busy without interaction", () => {
    deps.foregroundSessionState.markBusy("session-1", "D:\\Projects\\Repo");

    const startDecision = resolveInteractionGuardDecision(createContext({ text: "/start" }), deps);
    const textDecision = resolveInteractionGuardDecision(createContext({ text: "hello" }), deps);
    const voiceDecision = resolveInteractionGuardDecision(createContext({ voice: true }), deps);
    const photoDecision = resolveInteractionGuardDecision(createContext({ photo: true }), deps);

    expect(startDecision.allow).toBe(false);
    expect(startDecision.reason).toBe("command_not_allowed");
    expect(textDecision.allow).toBe(false);
    expect(textDecision.reason).toBe("expected_text");
    expect(voiceDecision.allow).toBe(false);
    expect(voiceDecision.reason).toBe("expected_text");
    expect(photoDecision.allow).toBe(false);
    expect(photoDecision.reason).toBe("expected_text");
  });

  it("allows queued prompt button presses while busy", () => {
    deps.foregroundSessionState.markBusy("session-1", "D:\\Projects\\Repo");

    const decision = resolveInteractionGuardDecision(createContext({ text: "❌ 2. fix the bug" }), deps);

    expect(decision.allow).toBe(true);
    expect(decision.busy).toBe(true);
  });

  it("allows valid question answers while busy", () => {
    deps.foregroundSessionState.markBusy("session-1", "D:\\Projects\\Repo");
    startInteractionForTest(deps.interactionManager, {
      kind: "question",
      expectedInput: "mixed",
    });

    const callbackDecision = resolveInteractionGuardDecision(
      createContext({ callbackData: "question:select:0:1" }), deps,
    );
    const textDecision = resolveInteractionGuardDecision(createContext({ text: "custom answer" }), deps);
    const commandDecision = resolveInteractionGuardDecision(createContext({ text: "/status" }), deps);
    const detachDecision = resolveInteractionGuardDecision(createContext({ text: "/detach" }), deps);
    const blockedCommand = resolveInteractionGuardDecision(createContext({ text: "/new" }), deps);

    expect(callbackDecision.allow).toBe(true);
    expect(callbackDecision.busy).toBe(true);
    expect(textDecision.allow).toBe(true);
    expect(textDecision.busy).toBe(true);
    expect(commandDecision.allow).toBe(true);
    expect(detachDecision.allow).toBe(true);
    expect(blockedCommand.allow).toBe(false);
    expect(blockedCommand.reason).toBe("command_not_allowed");
  });

  it("allows valid permission callback while busy and blocks other inputs", () => {
    deps.foregroundSessionState.markBusy("session-1", "D:\\Projects\\Repo");
    startInteractionForTest(deps.interactionManager, {
      kind: "permission",
      expectedInput: "callback",
    });

    const callbackDecision = resolveInteractionGuardDecision(
      createContext({ callbackData: "permission:allow:123" }), deps,
    );
    const textDecision = resolveInteractionGuardDecision(createContext({ text: "hello" }), deps);

    expect(callbackDecision.allow).toBe(true);
    expect(callbackDecision.busy).toBe(true);
    expect(textDecision.allow).toBe(false);
    expect(textDecision.reason).toBe("expected_callback");
    expect(textDecision.busy).toBe(true);
  });

  it("does not allow rename callback to bypass busy state", () => {
    deps.foregroundSessionState.markBusy("session-1", "D:\\Projects\\Repo");
    startInteractionForTest(deps.interactionManager, {
      kind: "rename",
      expectedInput: "text",
    });

    const decision = resolveInteractionGuardDecision(
      createContext({ callbackData: "rename:cancel" }), deps,
    );

    expect(decision.allow).toBe(false);
    expect(decision.busy).toBe(true);
  });
});
