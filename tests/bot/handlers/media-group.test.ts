import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Context, NextFunction } from "grammy";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const flushPendingPromptMock = vi.hoisted(() => vi.fn());

vi.mock("../../../src/bot/handlers/message-merger.js", () => ({
  flushPendingPrompt: flushPendingPromptMock,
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

import {
  MediaGroupAttachmentHandler,
  type MediaGroupHandlerDeps,
} from "../../../src/bot/handlers/media-group-handler.js";
import { t } from "../../../src/i18n/index.js";
import { VideoPreparationError } from "../../../src/app/services/video-preparation-service.js";
import { MAX_FILE_SIZE_BYTES } from "../../../src/app/services/file-download-service.js";
import { promptQueue } from "../../../src/app/managers/prompt-queue-manager.js";
import { MAX_QUEUED_MEDIA_BYTES } from "../../../src/app/managers/prompt-queue-manager.js";
import { foregroundSessionState } from "../../../src/app/managers/foreground-session-state-manager.js";
import * as settingsStore from "../../../src/app/stores/settings-store.js";

function createBaseContext(message: Record<string, unknown>): {
  ctx: Context;
  replyMock: ReturnType<typeof vi.fn>;
} {
  const replyMock = vi.fn().mockResolvedValue({ message_id: 100 });

  const ctx = {
    chat: { id: 777 },
    message: {
      media_group_id: "album-1",
      caption: "",
      ...message,
    },
    reply: replyMock,
    api: {},
  } as unknown as Context;

  return { ctx, replyMock };
}

function createDocumentContext(options: {
  messageId: number;
  fileId: string;
  filename: string;
  mimeType: string;
  caption?: string;
  fileSize?: number;
}): { ctx: Context; replyMock: ReturnType<typeof vi.fn> } {
  return createBaseContext({
    message_id: options.messageId,
    caption: options.caption || "",
    document: {
      file_id: options.fileId,
      file_unique_id: `${options.fileId}-unique`,
      file_name: options.filename,
      mime_type: options.mimeType,
      file_size: options.fileSize ?? 1024,
    },
  });
}

function createPhotoContext(options: {
  messageId: number;
  smallFileId: string;
  largeFileId: string;
  fileSize?: number;
  caption?: string;
}): { ctx: Context; replyMock: ReturnType<typeof vi.fn> } {
  return createBaseContext({
    message_id: options.messageId,
    caption: options.caption || "",
    photo: [
      {
        file_id: options.smallFileId,
        file_unique_id: `${options.smallFileId}-unique`,
        width: 320,
        height: 240,
      },
      {
        file_id: options.largeFileId,
        file_unique_id: `${options.largeFileId}-unique`,
        width: 1280,
        height: 960,
        file_size: options.fileSize ?? 1024,
      },
    ],
  });
}

function createUnsupportedMediaContext(messageId: number): {
  ctx: Context;
  replyMock: ReturnType<typeof vi.fn>;
} {
  return createBaseContext({
    message_id: messageId,
    sticker: {
      file_id: "sticker-file-id",
      file_unique_id: "sticker-unique",
      width: 1280,
      height: 720,
      duration: 5,
    },
  });
}

function createDeps(overrides: Partial<MediaGroupHandlerDeps> = {}): {
  deps: MediaGroupHandlerDeps;
  processPromptMock: ReturnType<typeof vi.fn>;
  downloadMock: ReturnType<typeof vi.fn>;
  getCapabilitiesMock: ReturnType<typeof vi.fn>;
} {
  const processPromptMock = vi.fn().mockResolvedValue(true);
  const downloadMock = vi.fn(async (_api: Context["api"], fileId: string) => ({
    buffer: Buffer.from(`content:${fileId}`),
    filePath: `documents/${fileId}`,
  }));
  const getCapabilitiesMock = vi.fn().mockResolvedValue({
    input: { image: true, pdf: true },
  });

  const deps: MediaGroupHandlerDeps = {
    bot: {} as MediaGroupHandlerDeps["bot"],
    ensureEventSubscription: vi.fn().mockResolvedValue(undefined),
    downloadFile: downloadMock,
    getModelCapabilities: getCapabilitiesMock,
    getStoredModel: vi.fn(() => ({ providerID: "test-provider", modelID: "test-model" })),
    processPrompt: (ctx, input, promptDeps) =>
      processPromptMock(ctx, input.text, promptDeps, input.fileParts),
    ...overrides,
  };

  return { deps, processPromptMock, downloadMock, getCapabilitiesMock };
}

async function addToHandler(handler: MediaGroupAttachmentHandler, ctx: Context): Promise<void> {
  const next = vi.fn() as unknown as NextFunction;
  await handler.handle(ctx, next);
  expect(next).not.toHaveBeenCalled();
}

describe("bot/handlers/media-group", () => {
  beforeEach(() => {
    transport.version = "v1";
    vi.restoreAllMocks();
    flushPendingPromptMock.mockClear();
    promptQueue.__resetForTests();
    foregroundSessionState.__resetForTests();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("sends multiple image documents as one prompt", async () => {
    const first = createDocumentContext({
      messageId: 10,
      fileId: "image-1",
      filename: "first.png",
      mimeType: "image/png",
    });
    const second = createDocumentContext({
      messageId: 11,
      fileId: "image-2",
      filename: "second.png",
      mimeType: "image/png",
      caption: "What is on these images?",
    });
    const { deps, processPromptMock } = createDeps();
    const handler = new MediaGroupAttachmentHandler(deps, { debounceMs: 10_000 });

    await addToHandler(handler, first.ctx);
    await addToHandler(handler, second.ctx);
    await handler.flushAll();

    expect(flushPendingPromptMock).toHaveBeenCalledWith(777);
    expect(first.replyMock).toHaveBeenCalledWith(t("bot.files_downloading"));
    expect(processPromptMock).toHaveBeenCalledTimes(1);
    expect(processPromptMock).toHaveBeenCalledWith(
      first.ctx,
      "What is on these images?",
      deps,
      [
        expect.objectContaining({
          type: "file",
          mime: "image/png",
          filename: "first.png",
          url: expect.stringMatching(/^data:image\/png;base64,/),
        }),
        expect.objectContaining({
          type: "file",
          mime: "image/png",
          filename: "second.png",
          url: expect.stringMatching(/^data:image\/png;base64,/),
        }),
      ],
    );
  });

  it("queues an album as one item while the agent is busy", async () => {
    vi.spyOn(settingsStore, "getPromptQueueMode").mockReturnValue("queue");
    foregroundSessionState.markBusy("session-1", "/repo");
    const first = createPhotoContext({
      messageId: 20,
      smallFileId: "small-1",
      largeFileId: "large-1",
      caption: "Compare these photos",
    });
    const second = createPhotoContext({
      messageId: 21,
      smallFileId: "small-2",
      largeFileId: "large-2",
    });
    const { deps, processPromptMock } = createDeps();
    const handler = new MediaGroupAttachmentHandler(deps, { debounceMs: 10_000 });

    await addToHandler(handler, first.ctx);
    await addToHandler(handler, second.ctx);
    await handler.flushAll();

    expect(processPromptMock).not.toHaveBeenCalled();
    expect(promptQueue.size()).toBe(1);
    expect(promptQueue.list()[0]).toEqual(
      expect.objectContaining({
        displayText: "Compare these photos",
        fileParts: [
          expect.objectContaining({ filename: "photo-20.jpg" }),
          expect.objectContaining({ filename: "photo-21.jpg" }),
        ],
      }),
    );
  });

  it("rejects an oversized busy album before downloading any item", async () => {
    vi.spyOn(settingsStore, "getPromptQueueMode").mockReturnValue("queue");
    foregroundSessionState.markBusy("session-1", "/repo");
    const first = createPhotoContext({
      messageId: 20,
      smallFileId: "small-1",
      largeFileId: "large-1",
      fileSize: MAX_QUEUED_MEDIA_BYTES,
    });
    const second = createPhotoContext({
      messageId: 21,
      smallFileId: "small-2",
      largeFileId: "large-2",
      fileSize: 1,
    });
    const { deps, downloadMock, processPromptMock } = createDeps();
    const handler = new MediaGroupAttachmentHandler(deps, { debounceMs: 10_000 });

    await addToHandler(handler, first.ctx);
    await addToHandler(handler, second.ctx);
    await handler.flushAll();

    expect(downloadMock).not.toHaveBeenCalled();
    expect(processPromptMock).not.toHaveBeenCalled();
    expect(promptQueue.mediaSize()).toBe(0);
  });

  it("uses the largest photo from each media group item", async () => {
    const first = createPhotoContext({
      messageId: 20,
      smallFileId: "small-1",
      largeFileId: "large-1",
      caption: "Compare these photos",
    });
    const second = createPhotoContext({
      messageId: 21,
      smallFileId: "small-2",
      largeFileId: "large-2",
    });
    const { deps, processPromptMock, downloadMock } = createDeps();
    const handler = new MediaGroupAttachmentHandler(deps, { debounceMs: 10_000 });

    await addToHandler(handler, first.ctx);
    await addToHandler(handler, second.ctx);
    await handler.flushAll();

    expect(downloadMock).toHaveBeenCalledWith(first.ctx.api, "large-1");
    expect(downloadMock).toHaveBeenCalledWith(second.ctx.api, "large-2");
    expect(processPromptMock).toHaveBeenCalledWith(
      first.ctx,
      "Compare these photos",
      deps,
      [
        expect.objectContaining({ mime: "image/jpeg", filename: "photo-20.jpg" }),
        expect.objectContaining({ mime: "image/jpeg", filename: "photo-21.jpg" }),
      ],
    );
  });

  it("combines image, PDF, and text documents into one prompt", async () => {
    const image = createDocumentContext({
      messageId: 30,
      fileId: "image-file",
      filename: "screen.png",
      mimeType: "image/png",
    });
    const pdf = createDocumentContext({
      messageId: 31,
      fileId: "pdf-file",
      filename: "spec.pdf",
      mimeType: "application/pdf",
    });
    const text = createDocumentContext({
      messageId: 32,
      fileId: "text-file",
      filename: "notes.txt",
      mimeType: "text/plain",
      caption: "Summarize everything",
    });
    const { deps, processPromptMock } = createDeps();
    const handler = new MediaGroupAttachmentHandler(deps, { debounceMs: 10_000 });

    await addToHandler(handler, image.ctx);
    await addToHandler(handler, pdf.ctx);
    await addToHandler(handler, text.ctx);
    await handler.flushAll();

    expect(processPromptMock).toHaveBeenCalledWith(
      image.ctx,
      "--- Content of notes.txt ---\ncontent:text-file\n--- End of file ---\n\nSummarize everything",
      deps,
      [
        expect.objectContaining({ mime: "image/png", filename: "screen.png" }),
        expect.objectContaining({ mime: "application/pdf", filename: "spec.pdf" }),
      ],
    );
  });

  it("keeps captions in message order", async () => {
    const laterMessage = createDocumentContext({
      messageId: 42,
      fileId: "image-later",
      filename: "later.png",
      mimeType: "image/png",
      caption: "Second caption",
    });
    const earlierMessage = createDocumentContext({
      messageId: 41,
      fileId: "image-earlier",
      filename: "earlier.png",
      mimeType: "image/png",
      caption: "First caption",
    });
    const { deps, processPromptMock } = createDeps();
    const handler = new MediaGroupAttachmentHandler(deps, { debounceMs: 10_000 });

    await addToHandler(handler, laterMessage.ctx);
    await addToHandler(handler, earlierMessage.ctx);
    await handler.flushAll();

    expect(processPromptMock).toHaveBeenCalledWith(
      earlierMessage.ctx,
      "First caption\n\nSecond caption",
      deps,
      expect.any(Array),
    );
  });

  it("stages binary documents in an album and submits one prompt with the caption", async () => {
    const home = await mkdtemp(join(tmpdir(), "tg-binary-album-test-"));
    vi.stubEnv("OPENCODE_TELEGRAM_HOME", home);
    try {
      transport.version = "v2";
      const first = createDocumentContext({
        messageId: 55,
        fileId: "archive",
        filename: "archive.zip",
        mimeType: "application/zip",
        caption: "Compare these files",
      });
      const second = createDocumentContext({
        messageId: 56,
        fileId: "project",
        filename: "project.dpa",
        mimeType: "application/octet-stream",
      });
      const { deps, processPromptMock, getCapabilitiesMock } = createDeps();
      const handler = new MediaGroupAttachmentHandler(deps, { debounceMs: 10_000 });

      await addToHandler(handler, first.ctx);
      await addToHandler(handler, second.ctx);
      await handler.flushAll();

      expect(getCapabilitiesMock).not.toHaveBeenCalled();
      expect(processPromptMock).toHaveBeenCalledExactlyOnceWith(
        first.ctx,
        expect.any(String),
        deps,
        [],
      );
      const prompt = String(processPromptMock.mock.calls[0]?.[1]);
      expect(prompt).toContain("Compare these files");
      const paths: string[] = Array.from(prompt.matchAll(/^Local path: (.+)\.$/gm), (match) =>
        JSON.parse(match[1]!),
      );
      expect(paths).toHaveLength(2);
      expect(await Promise.all(paths.map((file) => readFile(file, "utf-8")))).toEqual([
        "content:archive",
        "content:project",
      ]);
    } finally {
      vi.unstubAllEnvs();
      await rm(home, { recursive: true, force: true });
    }
  });

  it("rejects the whole media group when any file is unsupported", async () => {
    const image = createDocumentContext({
      messageId: 50,
      fileId: "image-file",
      filename: "screen.png",
      mimeType: "image/png",
    });
    const archive = createDocumentContext({
      messageId: 51,
      fileId: "archive-file",
      filename: "archive.rar",
      mimeType: "application/vnd.rar",
    });
    const { deps, processPromptMock, downloadMock } = createDeps();
    const handler = new MediaGroupAttachmentHandler(deps, { debounceMs: 10_000 });

    await addToHandler(handler, image.ctx);
    await addToHandler(handler, archive.ctx);
    await handler.flushAll();

    expect(image.replyMock).toHaveBeenCalledWith(t("bot.media_group_not_processed"));
    expect(downloadMock).not.toHaveBeenCalled();
    expect(processPromptMock).not.toHaveBeenCalled();
  });

  it("rejects the whole media group when the model lacks image support", async () => {
    const image = createDocumentContext({
      messageId: 60,
      fileId: "image-file",
      filename: "screen.png",
      mimeType: "image/png",
    });
    const { deps, processPromptMock, downloadMock } = createDeps({
      getModelCapabilities: vi.fn().mockResolvedValue({ input: { image: false, pdf: true } }),
    });
    const handler = new MediaGroupAttachmentHandler(deps, { debounceMs: 10_000 });

    await addToHandler(handler, image.ctx);
    await handler.flushAll();

    expect(image.replyMock).toHaveBeenCalledWith(t("bot.media_group_not_processed"));
    expect(downloadMock).not.toHaveBeenCalled();
    expect(processPromptMock).not.toHaveBeenCalled();
  });

  it("rejects unsupported non-document media in a media group", async () => {
    const unsupported = createUnsupportedMediaContext(70);
    const { deps, processPromptMock, downloadMock } = createDeps();
    const handler = new MediaGroupAttachmentHandler(deps, { debounceMs: 10_000 });

    await addToHandler(handler, unsupported.ctx);
    await handler.flushAll();

    expect(unsupported.replyMock).toHaveBeenCalledWith(t("bot.message_type_unsupported"));
    expect(downloadMock).not.toHaveBeenCalled();
    expect(processPromptMock).not.toHaveBeenCalled();
  });

  it("processes valid siblings instead of dropping the album for one unsupported sticker", async () => {
    const photo = createPhotoContext({
      messageId: 71,
      smallFileId: "photo-small",
      largeFileId: "photo-large",
    });
    const video = createUnsupportedMediaContext(72);
    const { deps, processPromptMock, downloadMock } = createDeps();
    const handler = new MediaGroupAttachmentHandler(deps, { debounceMs: 10_000 });

    await addToHandler(handler, photo.ctx);
    await addToHandler(handler, video.ctx);
    await handler.flushAll();

    // The unsupported sibling is reported...
    expect(video.replyMock).toHaveBeenCalledWith(t("bot.message_type_unsupported"));
    // ...but the photo is still processed instead of being discarded.
    expect(downloadMock).toHaveBeenCalledTimes(1);
    expect(processPromptMock).toHaveBeenCalledTimes(1);
  });

  it("prepares a video and photo together as one timestamped prompt", async () => {
    const video = createBaseContext({
      message_id: 73,
      caption: "Compare the movement",
      video: { file_id: "video-id", file_name: "motion.mp4", mime_type: "video/mp4", file_size: 2048 },
    });
    const photo = createPhotoContext({ messageId: 72, smallFileId: "small", largeFileId: "photo-id" });
    const prepareVideoMock = vi.fn().mockResolvedValue({
      text: "Video motion.mp4: sampled at 0.00s and 1.00s; no audio.",
      fileParts: [
        { type: "file", mime: "image/jpeg", filename: "frame-1.jpg", url: "data:image/jpeg;base64,eA==" },
        { type: "file", mime: "image/jpeg", filename: "frame-2.jpg", url: "data:image/jpeg;base64,eA==" },
      ],
    });
    const { deps, processPromptMock } = createDeps({ prepareVideo: prepareVideoMock });
    const handler = new MediaGroupAttachmentHandler(deps, { debounceMs: 10_000 });
    await addToHandler(handler, photo.ctx);
    await addToHandler(handler, video.ctx);
    await handler.flushAll();
    expect(prepareVideoMock).toHaveBeenCalledWith(
      Buffer.from("content:video-id"),
      expect.objectContaining({
        filename: "motion.mp4",
        allowNativeVideo: true,
        maxFrames: 24,
        // The photo was appended before the video, so frames start at global part 2.
        attachmentOffset: 1,
        framePrefix: "video-73",
        deadline: expect.any(Number),
      }),
    );
    expect(processPromptMock).toHaveBeenCalledWith(photo.ctx, expect.stringContaining("0.00s and 1.00s"), deps, [
      expect.objectContaining({ filename: "photo-72.jpg" }),
      expect.objectContaining({ filename: "frame-1.jpg" }),
      expect.objectContaining({ filename: "frame-2.jpg" }),
    ]);
  });

  it("prepares a video document in an album instead of sending unsupported raw bytes", async () => {
    const video = createDocumentContext({ messageId: 75, fileId: "video-doc", filename: "reference.webm", mimeType: "application/octet-stream" });
    const prepareVideoMock = vi.fn().mockResolvedValue({ text: "Sampled video reference", fileParts: [{ type: "file", mime: "image/jpeg", filename: "sample.jpg", url: "data:image/jpeg;base64,eA==" }] });
    const { deps, processPromptMock } = createDeps({ prepareVideo: prepareVideoMock });
    const handler = new MediaGroupAttachmentHandler(deps, { debounceMs: 10_000 });
    await addToHandler(handler, video.ctx);
    await handler.flushAll();
    expect(prepareVideoMock).toHaveBeenCalledOnce();
    expect(processPromptMock).toHaveBeenCalledWith(video.ctx, "Sampled video reference", deps, [expect.objectContaining({ mime: "image/jpeg" })]);
  });

  it("shares one frame budget and deadline across multiple album videos", async () => {
    const first = createBaseContext({
      message_id: 80,
      video: { file_id: "video-a", file_name: "a.mp4", mime_type: "video/mp4", file_size: 2048 },
    });
    const second = createBaseContext({
      message_id: 81,
      video: { file_id: "video-b", file_name: "b.mp4", mime_type: "video/mp4", file_size: 2048 },
    });
    const prepareVideoMock = vi.fn().mockImplementation(
      async (
        _buffer: Buffer,
        options: { framePrefix: string; maxFrames: number; attachmentOffset: number },
      ) => ({
        text: `Sampled ${options.framePrefix}`,
        fileParts: [1, 2].map((frame) => ({
          type: "file" as const,
          mime: "image/jpeg",
          filename: `${options.framePrefix}-frame-${frame}.jpg`,
          url: "data:image/jpeg;base64,eA==",
        })),
      }),
    );
    const { deps, processPromptMock } = createDeps({ prepareVideo: prepareVideoMock });
    const handler = new MediaGroupAttachmentHandler(deps, { debounceMs: 10_000 });

    await addToHandler(handler, first.ctx);
    await addToHandler(handler, second.ctx);
    await handler.flushAll();

    const calls = prepareVideoMock.mock.calls as unknown as Array<
      [Buffer, { framePrefix: string; maxFrames: number; attachmentOffset: number; deadline: number }]
    >;
    expect(calls).toHaveLength(2);
    expect(calls.map(([, options]) => options.framePrefix)).toEqual(["video-80", "video-81"]);
    expect(calls.map(([, options]) => options.attachmentOffset)).toEqual([0, 2]);
    expect(calls.reduce((total, [, options]) => total + options.maxFrames, 0)).toBe(24);
    expect(calls[0]?.[1].deadline).toBe(calls[1]?.[1].deadline);
    expect(processPromptMock).toHaveBeenCalledWith(
      first.ctx,
      expect.stringContaining("Sampled video-80"),
      deps,
      [
        expect.objectContaining({ filename: "video-80-frame-1.jpg" }),
        expect.objectContaining({ filename: "video-80-frame-2.jpg" }),
        expect.objectContaining({ filename: "video-81-frame-1.jpg" }),
        expect.objectContaining({ filename: "video-81-frame-2.jpg" }),
      ],
    );
  });

  it("samples album frames on V2 even when the model advertises video input", async () => {
    transport.version = "v2";
    const video = createBaseContext({
      message_id: 82,
      video: { file_id: "video-id", file_name: "motion.mp4", mime_type: "video/mp4", file_size: 2048 },
    });
    const prepareVideoMock = vi.fn().mockResolvedValue({
      text: "Sampled frames",
      fileParts: [{ type: "file", mime: "image/jpeg", filename: "frame.jpg", url: "data:image/jpeg;base64,eA==" }],
    });
    const { deps, processPromptMock } = createDeps({
      prepareVideo: prepareVideoMock,
      getModelCapabilities: vi.fn().mockResolvedValue({ input: { image: true, video: true } }),
    });
    const handler = new MediaGroupAttachmentHandler(deps, { debounceMs: 10_000 });

    await addToHandler(handler, video.ctx);
    await handler.flushAll();

    expect(prepareVideoMock).toHaveBeenCalledWith(
      Buffer.from("content:video-id"),
      expect.objectContaining({ allowNativeVideo: false, framePrefix: "video-82" }),
    );
    expect(processPromptMock).toHaveBeenCalledOnce();
  });

  it("rejects a V2 video-only album before downloading raw bytes", async () => {
    transport.version = "v2";
    const video = createBaseContext({
      message_id: 83,
      video: { file_id: "video-id", file_name: "motion.mp4", mime_type: "video/mp4", file_size: 2048 },
    });
    const { deps, processPromptMock, downloadMock } = createDeps({
      getModelCapabilities: vi.fn().mockResolvedValue({ input: { video: true } }),
    });
    const handler = new MediaGroupAttachmentHandler(deps, { debounceMs: 10_000 });

    await addToHandler(handler, video.ctx);
    await handler.flushAll();

    expect(video.replyMock).toHaveBeenCalledWith(t("bot.video_model_unsupported"));
    expect(downloadMock).not.toHaveBeenCalled();
    expect(processPromptMock).not.toHaveBeenCalled();
  });

  it("rejects an oversized video album before downloading it", async () => {
    const video = createBaseContext({
      message_id: 79,
      video: {
        file_id: "video-id",
        file_name: "huge.mp4",
        mime_type: "video/mp4",
        file_size: MAX_FILE_SIZE_BYTES + 1,
      },
    });
    const { deps, processPromptMock, downloadMock } = createDeps();
    const handler = new MediaGroupAttachmentHandler(deps, { debounceMs: 10_000 });
    await addToHandler(handler, video.ctx);
    await handler.flushAll();
    expect(video.replyMock).toHaveBeenCalledWith(t("bot.video_too_large"));
    expect(downloadMock).not.toHaveBeenCalled();
    expect(processPromptMock).not.toHaveBeenCalled();
  });

  it("reports that the model cannot read a video album", async () => {
    const video = createBaseContext({
      message_id: 76,
      video: { file_id: "video-id", file_name: "motion.mp4", mime_type: "video/mp4", file_size: 2048 },
    });
    const photo = createPhotoContext({ messageId: 77, smallFileId: "small", largeFileId: "photo-id" });
    const { deps, processPromptMock, downloadMock } = createDeps({
      getModelCapabilities: vi.fn().mockResolvedValue({ input: {} }),
    });
    const handler = new MediaGroupAttachmentHandler(deps, { debounceMs: 10_000 });
    await addToHandler(handler, video.ctx);
    await addToHandler(handler, photo.ctx);
    await handler.flushAll();
    expect(video.replyMock).toHaveBeenCalledWith(t("bot.video_model_unsupported"));
    expect(downloadMock).not.toHaveBeenCalled();
    expect(processPromptMock).not.toHaveBeenCalled();
  });

  it.each([
    ["processor_unavailable", "bot.video_processor_unavailable"],
    ["too_large", "bot.video_too_large"],
    ["processing_failed", "bot.video_processing_error"],
  ] as const)("reports a %s video failure in an album", async (code, key) => {
    const video = createBaseContext({
      message_id: 78,
      video: { file_id: "video-id", file_name: "motion.mp4", mime_type: "video/mp4", file_size: 2048 },
    });
    const { deps, processPromptMock } = createDeps({
      prepareVideo: vi.fn().mockRejectedValue(new VideoPreparationError(code, "test failure")),
    });
    const handler = new MediaGroupAttachmentHandler(deps, { debounceMs: 10_000 });
    await addToHandler(handler, video.ctx);
    await handler.flushAll();
    expect(video.replyMock).toHaveBeenCalledWith(t(key));
    expect(processPromptMock).not.toHaveBeenCalled();
  });

  it("waits for the debounce window before sending the prompt", async () => {
    vi.useFakeTimers();
    const image = createDocumentContext({
      messageId: 80,
      fileId: "image-file",
      filename: "screen.png",
      mimeType: "image/png",
    });
    const { deps, processPromptMock } = createDeps();
    const handler = new MediaGroupAttachmentHandler(deps, { debounceMs: 500 });

    await addToHandler(handler, image.ctx);
    expect(processPromptMock).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(499);
    expect(processPromptMock).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(processPromptMock).toHaveBeenCalledTimes(1);
  });
});
