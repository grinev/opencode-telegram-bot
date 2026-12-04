import { describe, expect, it, vi } from "vitest";
import type { Context } from "grammy";
import { promptReceiptMiddleware } from "../../../src/bot/middleware/prompt-receipt.js";

function context(text = "hello") {
  return {
    message: { message_id: 123, text },
    chat: { id: 777 },
    api: {
      sendChatAction: vi.fn().mockResolvedValue(true),
      setMessageReaction: vi.fn().mockResolvedValue(true),
    },
    reply: vi.fn().mockResolvedValue({ message_id: 124 }),
  };
}

describe("prompt receipt", () => {
  it("acknowledges content and shows typing without waiting for Telegram", async () => {
    const ctx = context();
    ctx.api.setMessageReaction.mockReturnValue(new Promise(() => {}));
    const next = vi.fn().mockResolvedValue(undefined);
    await promptReceiptMiddleware(ctx as unknown as Context, next);
    expect(next).toHaveBeenCalledOnce();
    expect(ctx.api.setMessageReaction).toHaveBeenCalledWith(777, 123, [{ type: "emoji", emoji: "👀" }]);
    expect(ctx.api.sendChatAction).toHaveBeenCalledWith(777, "typing");
    expect(ctx.reply).not.toHaveBeenCalled();
  });

  it("falls back to a receipt when reactions are unavailable, never losing the prompt", async () => {
    const ctx = context();
    ctx.api.setMessageReaction.mockRejectedValue(new Error("reaction disabled"));
    const next = vi.fn().mockResolvedValue(undefined);
    await promptReceiptMiddleware(ctx as unknown as Context, next);
    await vi.waitFor(() => expect(ctx.reply).toHaveBeenCalledOnce());
    expect(next).toHaveBeenCalledOnce();
  });

  it("feedback transport failures do not prevent prompt processing", async () => {
    const ctx = context();
    ctx.api.setMessageReaction.mockRejectedValue(new Error("offline"));
    ctx.api.sendChatAction.mockRejectedValue(new Error("offline"));
    ctx.reply.mockRejectedValue(new Error("offline"));
    const next = vi.fn().mockResolvedValue(undefined);
    await promptReceiptMiddleware(ctx as unknown as Context, next);
    await vi.waitFor(() => expect(ctx.reply).toHaveBeenCalledOnce());
    expect(next).toHaveBeenCalledOnce();
  });

  it("does not acknowledge commands or non-message updates", async () => {
    for (const text of ["/abort", ""]) {
      const ctx = context(text);
      await promptReceiptMiddleware(ctx as unknown as Context, vi.fn());
      expect(ctx.api.setMessageReaction).not.toHaveBeenCalled();
    }
  });

  it.each(["video", "animation", "video_note"])("acknowledges a captionless %s", async (field) => {
    const ctx = { ...context(""), message: { message_id: 123, [field]: { file_id: "clip" } } };
    const next = vi.fn().mockResolvedValue(undefined);
    await promptReceiptMiddleware(ctx as unknown as Context, next);
    expect(next).toHaveBeenCalledOnce();
    expect(ctx.api.setMessageReaction).toHaveBeenCalledWith(777, 123, [{ type: "emoji", emoji: "👀" }]);
  });
});
