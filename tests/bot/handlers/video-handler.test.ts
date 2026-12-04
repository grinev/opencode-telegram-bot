import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Context } from "grammy";

const queue = vi.hoisted(() => ({ reject: vi.fn(), enqueue: vi.fn(), flush: vi.fn(), reset: vi.fn() }));
vi.mock("../../../src/bot/handlers/prompt-queue-dispatch.js", () => ({
  rejectQueuedMediaBeforePreparation: queue.reject,
  tryEnqueuePromptIfBusy: queue.enqueue,
  __resetPromptQueueDispatchForTests: queue.reset,
}));
vi.mock("../../../src/bot/handlers/message-merger.js", () => ({
  flushPendingPrompt: queue.flush,
  __resetMessageMergerForTests: vi.fn(),
}));

const transport = vi.hoisted(() => ({ version: "v1" as "v1" | "v2" }));
vi.mock("../../../src/opencode/client.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../../src/opencode/client.js")>();
  return {
    ...original,
    get opencodeServerVersion() {
      return transport.version;
    },
  };
});

import { getTelegramVideoInput, handleVideoMessage, type VideoHandlerDeps } from "../../../src/bot/handlers/video-handler.js";
import { handleDocumentMessage } from "../../../src/bot/handlers/document-handler.js";
import { VideoPreparationError } from "../../../src/app/services/video-preparation-service.js";
import { MAX_FILE_SIZE_BYTES } from "../../../src/app/services/file-download-service.js";
import { t } from "../../../src/i18n/index.js";

function context(field = "video", media: Record<string, unknown> = {}, caption = "Check this movement") {
  return {
    chat: { id: 42 },
    message: { message_id: 7, caption, [field]: { file_id: "clip-id", file_size: 123, mime_type: "video/mp4", ...media } },
    api: {},
    reply: vi.fn().mockResolvedValue({ message_id: 8 }),
  } as unknown as Context;
}

function dependencies(overrides: Partial<VideoHandlerDeps> = {}) {
  return {
    bot: {} as VideoHandlerDeps["bot"],
    ensureEventSubscription: vi.fn().mockResolvedValue(undefined),
    getStoredModel: vi.fn(() => ({ providerID: "openai", modelID: "vision-model" })),
    getModelCapabilities: vi.fn().mockResolvedValue({ input: { image: true, video: false } }),
    downloadFile: vi.fn().mockResolvedValue({ buffer: Buffer.from("video"), filePath: "videos/clip.mp4" }),
    prepareVideo: vi.fn().mockResolvedValue({
      text: "Sampled video: 2 frames at 0.00s and 0.25s; audio not analyzed.",
      fileParts: [{ type: "file", mime: "image/jpeg", filename: "frame-1.jpg", url: "data:image/jpeg;base64,eA==" }],
    }),
    processPrompt: vi.fn().mockResolvedValue(true),
    ...overrides,
  } satisfies VideoHandlerDeps;
}

describe("bot/handlers/video-handler", () => {
  beforeEach(() => {
    transport.version = "v1";
    queue.reject.mockResolvedValue(false);
    queue.enqueue.mockResolvedValue(false);
  });

  it.each(["video", "animation", "video_note"])("accepts Telegram %s messages", async (field) => {
    const ctx = context(field);
    const deps = dependencies();
    await handleVideoMessage(ctx, deps);
    expect(deps.downloadFile).toHaveBeenCalledWith(ctx.api, "clip-id");
    expect(deps.prepareVideo).toHaveBeenCalledWith(
      Buffer.from("video"),
      expect.objectContaining({
        filename: "video-7.mp4",
        allowNativeVideo: true,
        framePrefix: "video-7",
      }),
    );
    expect(deps.processPrompt).toHaveBeenCalledWith(ctx, expect.objectContaining({
      text: expect.stringContaining("Check this movement\n\nSampled video"),
      fileParts: [expect.objectContaining({ mime: "image/jpeg" })],
    }), deps);
    expect(ctx.reply).toHaveBeenCalledWith(t("bot.video_processing"));
    expect(queue.flush).toHaveBeenCalledWith(42);
  });

  it("routes a video sent as a document through the same preparation pipeline", async () => {
    const ctx = context("document", { mime_type: "application/octet-stream", file_name: "reference.MOV" });
    const deps = dependencies();
    await handleDocumentMessage(ctx, deps);
    expect(deps.prepareVideo).toHaveBeenCalledWith(expect.any(Buffer), expect.objectContaining({ filename: "reference.MOV" }));
    expect(deps.processPrompt).toHaveBeenCalledOnce();
  });

  it("lets the preparation service infer a MIME type Telegram omitted", async () => {
    const ctx = context("video", { mime_type: undefined, file_name: "clip.webm" });
    const deps = dependencies();
    await handleVideoMessage(ctx, deps);
    expect(deps.prepareVideo).toHaveBeenCalledWith(
      Buffer.from("video"),
      expect.objectContaining({ filename: "clip.webm", mime: "" }),
    );
  });

  it("recognizes GIF documents as animations rather than still photos", () => {
    expect(getTelegramVideoInput(context("document", { mime_type: "image/gif", file_name: "motion.gif" }))).toMatchObject({ filename: "motion.gif" });
  });

  it("does not intercept unrelated documents", async () => {
    const ctx = context("document", { mime_type: "application/pdf", file_name: "notes.pdf" });
    const deps = dependencies();
    expect(getTelegramVideoInput(ctx)).toBeNull();
    await handleVideoMessage(ctx, deps);
    expect(deps.downloadFile).not.toHaveBeenCalled();
  });

  it("samples frames on V2 even when the model advertises video input", async () => {
    transport.version = "v2";
    const ctx = context();
    const deps = dependencies({
      getModelCapabilities: vi.fn().mockResolvedValue({ input: { image: true, video: true } }),
    });
    await handleVideoMessage(ctx, deps);
    expect(deps.prepareVideo).toHaveBeenCalledWith(
      Buffer.from("video"),
      expect.objectContaining({
        allowNativeVideo: false,
        framePrefix: "video-7",
      }),
    );
    expect(deps.processPrompt).toHaveBeenCalledOnce();
  });

  it("rejects a V2 video-only model before downloading raw bytes", async () => {
    transport.version = "v2";
    const ctx = context();
    const deps = dependencies({
      getModelCapabilities: vi.fn().mockResolvedValue({ input: { video: true } }),
    });
    await handleVideoMessage(ctx, deps);
    expect(ctx.reply).toHaveBeenCalledWith(t("bot.video_model_unsupported"));
    expect(deps.downloadFile).not.toHaveBeenCalled();
    expect(deps.prepareVideo).not.toHaveBeenCalled();
    expect(deps.processPrompt).toHaveBeenCalledWith(
      ctx,
      { text: "Check this movement", fileParts: [], photos: [] },
      deps,
    );
  });

  it("rejects oversized metadata before downloading or preparing the video", async () => {
    const ctx = context("video", { file_size: MAX_FILE_SIZE_BYTES + 1 });
    const deps = dependencies();
    await handleVideoMessage(ctx, deps);
    expect(deps.downloadFile).not.toHaveBeenCalled();
    expect(deps.prepareVideo).not.toHaveBeenCalled();
    expect(ctx.reply).toHaveBeenCalledWith(t("bot.video_too_large"));
  });

  it("checks busy queue admission before expensive processing", async () => {
    queue.reject.mockResolvedValue(true);
    const ctx = context();
    const deps = dependencies();
    await handleVideoMessage(ctx, deps);
    expect(queue.reject).toHaveBeenCalledWith(ctx, 123);
    expect(deps.downloadFile).not.toHaveBeenCalled();
    expect(deps.prepareVideo).not.toHaveBeenCalled();
  });

  it("queues prepared frames with their original media byte count", async () => {
    queue.enqueue.mockResolvedValue(true);
    const ctx = context();
    const deps = dependencies();
    await handleVideoMessage(ctx, deps);
    expect(queue.enqueue).toHaveBeenCalledWith(ctx, expect.objectContaining({ mediaBytes: 5, fileParts: expect.any(Array) }));
    expect(deps.processPrompt).not.toHaveBeenCalled();
  });

  it("retains the caption for models that cannot read either videos or frames", async () => {
    const ctx = context();
    const deps = dependencies({ getModelCapabilities: vi.fn().mockResolvedValue({ input: {} }) });
    await handleVideoMessage(ctx, deps);
    expect(ctx.reply).toHaveBeenCalledWith(t("bot.video_model_unsupported"));
    expect(deps.downloadFile).not.toHaveBeenCalled();
    expect(deps.processPrompt).toHaveBeenCalledWith(ctx, { text: "Check this movement", fileParts: [], photos: [] }, deps);
  });

  it("does not send an empty prompt when the model has no visual capabilities", async () => {
    const ctx = context("video", {}, "");
    const deps = dependencies({ getModelCapabilities: vi.fn().mockResolvedValue(null) });
    await handleVideoMessage(ctx, deps);
    expect(deps.processPrompt).not.toHaveBeenCalled();
  });

  it.each([
    ["processor_unavailable", "bot.video_processor_unavailable"],
    ["processing_failed", "bot.video_processing_error"],
    ["too_large", "bot.video_too_large"],
    ["unsupported_model", "bot.video_model_unsupported"],
  ] as const)("reports %s without sending a false successful attachment", async (code, key) => {
    const ctx = context();
    const deps = dependencies({
      prepareVideo: vi.fn().mockRejectedValue(new VideoPreparationError(code, "test failure")),
    });
    await handleVideoMessage(ctx, deps);
    expect(ctx.reply).toHaveBeenCalledWith(t(key));
    expect(deps.processPrompt).not.toHaveBeenCalled();
  });
});
