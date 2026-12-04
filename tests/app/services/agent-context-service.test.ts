import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildDefaultContextNote,
  DEFAULT_AGENT_CONTEXT_NOTE,
  stripAgentContext,
  withAgentContext,
  prepareAgentContext,
  resetAgentContext,
} from "../../../src/app/services/agent-context-service.js";

describe("agent-context-service", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    resetAgentContext();
  });

  it("prepends the default note to user text", () => {
    vi.stubEnv("AGENT_CONTEXT_NOTE", "");
    vi.stubEnv("GH_TOKEN", "");

    expect(withAgentContext("do X")).toBe(`[Note: ${buildDefaultContextNote()}]\ndo X`);
  });

  it("returns text untouched when disabled", () => {
    vi.stubEnv("AGENT_CONTEXT_NOTE", "off");

    expect(withAgentContext("do X")).toBe("do X");
  });

  it("uses a custom note when provided", () => {
    vi.stubEnv("AGENT_CONTEXT_NOTE", "custom ctx");

    expect(withAgentContext("do X")).toBe("[Note: custom ctx]\ndo X");
  });

  it("keeps the legacy default with the GitHub sentence", () => {
    expect(DEFAULT_AGENT_CONTEXT_NOTE).toContain("GH_TOKEN");
  });

  it("mentions GitHub push only when GH_TOKEN is set", () => {
    vi.stubEnv("GH_TOKEN", "");
    expect(buildDefaultContextNote()).not.toContain("GH_TOKEN");

    vi.stubEnv("GH_TOKEN", "ghp_test");
    expect(buildDefaultContextNote()).toContain("GH_TOKEN");
  });

  it("hides the GitHub sentence when github is false", () => {
    vi.stubEnv("GH_TOKEN", "ghp_test");
    expect(buildDefaultContextNote({ github: false })).not.toContain("GH_TOKEN");
    expect(withAgentContext("do X", undefined, { github: false })).toBe(
      `[Note: ${buildDefaultContextNote({ github: false })}]\ndo X`,
    );
  });

  it("strips an injected leading note", () => {
    expect(stripAgentContext("[Note: anything here]\ndo X")).toBe("do X");
    expect(stripAgentContext("[Note: a]\n[Note: b]\ndo X")).toBe("do X");
    expect(stripAgentContext("do X")).toBe("do X");
    expect(stripAgentContext("[Note: only a note]")).toBe("");
  });

  it("advertises rich message authoring capabilities to the model", () => {
    const note = buildDefaultContextNote();

    expect(note).toContain("callback_data");
    expect(note).toContain("core.telegram.org/bots/api");
  });

  it("tells the model to deliver file content, not bare paths", () => {
    const note = buildDefaultContextNote();

    expect(note).toContain("cannot open local file paths");
    expect(note).toContain("always write them with your file tools");
    expect(note).toContain("never becomes a downloadable file");
  });

  it("explains non-blocking background work and scoped subagent delegation", () => {
    const note = buildDefaultContextNote();
    expect(note).toContain("shell tool's background mode");
    expect(note).toContain("completion notifications");
    expect(note).toContain("Do not poll or sleep");
    expect(note).toContain("available subagents");
    expect(note).toContain("higher-priority instructions and tool permissions");
    expect(note).toContain("never claim success before its completion is verified");
  });

  it("requires difficulty-based free OpenCode subagents without changing the primary model", () => {
    const note = buildDefaultContextNote();
    expect(note).toContain("zero-cost models from the OpenCode provider");
    expect(note).toContain("according to task difficulty");
    expect(note).toContain("verify their zero pricing");
    expect(note).toContain("without changing the primary session's model");
    expect(note).toContain("instead of silently selecting a paid or disallowed model");
  });

  it("limits OpenAI delegation to GPT-6.1 Sol with reasoning no higher than high", () => {
    const note = buildDefaultContextNote();
    expect(note).toContain("only openai/gpt-6.1-sol is allowed");
    expect(note).toContain("reasoning low, medium, or high");
    expect(note).toContain("never xhigh or max");
    expect(note).toContain("never other OpenAI models or fast/ultrafast variants");
  });

  it("requires task-relevant model comparisons instead of name-based or unmeasured rankings", () => {
    const note = buildDefaultContextNote();
    expect(note).toContain("Compare suitable free OpenCode models against the actual task requirements");
    expect(note).toContain("input modalities");
    expect(note).toContain("tool-use reliability");
    expect(note).toContain("context/output limits");
    expect(note).toContain("measured responsiveness");
    expect(note).toContain("small identical task-relevant probes");
    expect(note).toContain("verify their answers");
    expect(note).toContain("cannot accept the required inputs is not a suitable choice");
    expect(note).toContain("actual OpenCode attachment transport");
    expect(note).toContain("V2 currently does not forward raw video");
  });

  const scope = { sessionID: "ses-one", directory: "/workspace", providerID: "openai", modelID: "gpt-test" };

  it("sends guidance once per session/model after acceptance, not on every message", () => {
    vi.stubEnv("AGENT_CONTEXT_NOTE", "telegram guidance");
    const first = prepareAgentContext("first", scope);
    expect(first.text).toBe("[Note: telegram guidance]\nfirst");
    first.commit();
    expect(prepareAgentContext("second", scope).text).toBe("second");
  });

  it("does not suppress context after an unaccepted/failed prompt", () => {
    vi.stubEnv("AGENT_CONTEXT_NOTE", "telegram guidance");
    prepareAgentContext("failed", scope);
    expect(prepareAgentContext("retry", scope).text).toContain("[Note:");
  });

  it("isolates models, directories and sessions without account-level persistence", () => {
    vi.stubEnv("AGENT_CONTEXT_NOTE", "telegram guidance");
    prepareAgentContext("first", scope).commit();
    for (const changed of [{ modelID: "another" }, { providerID: "another" }, { sessionID: "ses-two" }, { directory: "/other" }]) {
      expect(prepareAgentContext("hello", { ...scope, ...changed }).text).toContain("[Note:");
    }
  });

  it("seeds once again after compaction and after runtime reset", () => {
    vi.stubEnv("AGENT_CONTEXT_NOTE", "telegram guidance");
    prepareAgentContext("first", scope).commit();
    resetAgentContext(scope.sessionID);
    expect(prepareAgentContext("after compact", scope).text).toContain("[Note:");
    prepareAgentContext("again", scope).commit();
    resetAgentContext();
    expect(prepareAgentContext("after restart", scope).text).toContain("[Note:");
  });

  it("preserves environment capability and non-secret host guidance", () => {
    vi.stubEnv("GH_TOKEN", "available");
    vi.stubEnv("VERCEL_TOKEN", "available");
    vi.stubEnv("AGENT_HOST_NOTE", "Hosted on the authorized SSH server; sudo uses the separately supplied password.");
    const note = buildDefaultContextNote();
    expect(note).toContain("VERCEL_TOKEN");
    expect(note).toContain("authorized SSH server");
    expect(note).not.toContain("available available");
  });
});
