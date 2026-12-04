import { describe, expect, it, vi } from "vitest";
import type { Bot } from "grammy";
import type { Event } from "@opencode-ai/sdk/v2";
import { summaryAggregator } from "../../../src/app/managers/summary-aggregation-manager.js";

describe("foreground typing feedback", () => {
  it("does not pretend to type while waiting for a user answer", async () => {
    vi.useFakeTimers();
    const sendChatAction = vi.fn().mockResolvedValue(true);
    summaryAggregator.setBotAndChatId({ api: { sendChatAction } } as unknown as Bot, 777);
    summaryAggregator.setSession("typing-session");
    summaryAggregator.setTypingIndicatorEnabled(true);
    summaryAggregator.startTypingIndicator();
    summaryAggregator.processEvent({ type: "question.asked", properties: { id: "question-1", sessionID: "typing-session", questions: [] } } as unknown as Event);
    await vi.advanceTimersByTimeAsync(8000);
    expect(sendChatAction).toHaveBeenCalledOnce();
  });

  it("does not stop typing when a busy session finishes consuming the user's text", async () => {
    vi.useFakeTimers();
    const sendChatAction = vi.fn().mockResolvedValue(true);
    summaryAggregator.setBotAndChatId({ api: { sendChatAction } } as unknown as Bot, 777);
    summaryAggregator.setSession("typing-session");
    summaryAggregator.setTypingIndicatorEnabled(true);
    summaryAggregator.processEvent({ type: "session.status", properties: { sessionID: "typing-session", status: { type: "busy" } } } as Event);
    summaryAggregator.processEvent({ type: "message.updated", properties: { info: { id: "user-message", sessionID: "typing-session", role: "user", time: { created: Date.now() } } } } as unknown as Event);
    summaryAggregator.processEvent({ type: "message.part.updated", properties: { part: { id: "user-text", messageID: "user-message", sessionID: "typing-session", type: "text", text: "hello" } } } as unknown as Event);
    await vi.advanceTimersByTimeAsync(8000);
    expect(sendChatAction).toHaveBeenCalledTimes(3);
    summaryAggregator.stopTypingIndicator();
  });

  it("keeps typing alive while busy, before any assistant text, then stops at idle", async () => {
    vi.useFakeTimers();
    const sendChatAction = vi.fn().mockResolvedValue(true);
    summaryAggregator.setBotAndChatId({ api: { sendChatAction } } as unknown as Bot, 777);
    summaryAggregator.setSession("typing-session");
    summaryAggregator.setTypingIndicatorEnabled(true);
    summaryAggregator.processEvent({ type: "session.status", properties: { sessionID: "typing-session", status: { type: "busy" } } } as Event);
    expect(sendChatAction).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(12000);
    expect(sendChatAction).toHaveBeenCalledTimes(4);
    summaryAggregator.processEvent({ type: "session.idle", properties: { sessionID: "typing-session" } } as Event);
    await vi.advanceTimersByTimeAsync(8000);
    expect(sendChatAction).toHaveBeenCalledTimes(4);
  });

  it("ignores other sessions and stops on session errors", async () => {
    vi.useFakeTimers();
    const sendChatAction = vi.fn().mockResolvedValue(true);
    summaryAggregator.setBotAndChatId({ api: { sendChatAction } } as unknown as Bot, 777);
    summaryAggregator.setSession("typing-session");
    summaryAggregator.setTypingIndicatorEnabled(true);
    summaryAggregator.processEvent({ type: "session.status", properties: { sessionID: "other", status: { type: "busy" } } } as Event);
    expect(sendChatAction).not.toHaveBeenCalled();
    summaryAggregator.startTypingIndicator();
    summaryAggregator.startTypingIndicator();
    expect(sendChatAction).toHaveBeenCalledOnce();
    summaryAggregator.processEvent({ type: "session.error", properties: { sessionID: "typing-session", error: { name: "UnknownError", data: { message: "failure" } } } } as Event);
    await vi.advanceTimersByTimeAsync(8000);
    expect(sendChatAction).toHaveBeenCalledOnce();
  });
});
