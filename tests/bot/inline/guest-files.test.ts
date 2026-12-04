import { beforeEach, describe, expect, it, vi } from "vitest";
import { GUEST_FILE_MAX_BYTES, prepareGuestFiles } from "../../../src/bot/inline/guest-files.js";

const mocked = vi.hoisted(() => ({
  downloadTelegramFileMock: vi.fn(),
  getModelCapabilitiesMock: vi.fn(),
  extractDocumentMock: vi.fn(),
  isDocExtractorConfiguredMock: vi.fn(() => false),
  isSttConfiguredMock: vi.fn(() => false),
  transcribeAudioMock: vi.fn(),
  prepareVideoMock: vi.fn(),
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

vi.mock("../../../src/app/services/file-download-service.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../../src/app/services/file-download-service.js")>();
  return {
    ...original,
    downloadTelegramFile: mocked.downloadTelegramFileMock,
  };
});

vi.mock("../../../src/app/services/model-capabilities-service.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../../src/app/services/model-capabilities-service.js")>();
  return {
    ...original,
    getModelCapabilities: mocked.getModelCapabilitiesMock,
  };
});

vi.mock("../../../src/app/services/document-extractor-service.js", () => ({
  extractDocument: mocked.extractDocumentMock,
  isDocExtractorConfigured: mocked.isDocExtractorConfiguredMock,
}));

vi.mock("../../../src/app/services/stt-service.js", () => ({
  isSttConfigured: mocked.isSttConfiguredMock,
  transcribeAudio: mocked.transcribeAudioMock,
}));

vi.mock("../../../src/app/services/video-preparation-service.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../../src/app/services/video-preparation-service.js")>();
  return {
    ...original,
    prepareVideo: mocked.prepareVideoMock,
  };
});

const MODEL = { providerID: "opencode", modelID: "m" };

describe("bot/inline/guest-files", () => {
  beforeEach(() => {
    transport.version = "v1";
    mocked.downloadTelegramFileMock.mockReset().mockResolvedValue({ buffer: Buffer.from("data") });
    mocked.getModelCapabilitiesMock.mockReset().mockResolvedValue({ input: {} });
    mocked.extractDocumentMock.mockReset();
    mocked.isDocExtractorConfiguredMock.mockReset().mockReturnValue(false);
    mocked.isSttConfiguredMock.mockReset().mockReturnValue(false);
    mocked.transcribeAudioMock.mockReset();
    mocked.prepareVideoMock.mockReset().mockResolvedValue({
      text: "Sampled video frames",
      fileParts: [{
        type: "file",
        mime: "image/jpeg",
        filename: "video-1-frame-01.jpg",
        url: "data:image/jpeg;base64,eA==",
      }],
    });
  });

  it("flags video skipped for models without video input", async () => {
    const result = await prepareGuestFiles({} as never, MODEL, [
      { kind: "document", fileId: "v1", mime: "video/mp4", filename: "a.mp4" },
    ]);

    expect(result.videoUnsupported).toBe(true);
    expect(result.fileParts).toEqual([]);
    expect(result.prependText).toBe("");
  });

  it("sends video natively on V1 when the model supports it", async () => {
    mocked.getModelCapabilitiesMock.mockResolvedValue({ input: { video: true } });
    mocked.prepareVideoMock.mockResolvedValue({
      text: "Video attachment: a.mp4",
      fileParts: [{ type: "file", mime: "video/mp4", filename: "a.mp4", url: "data:video/mp4;base64,eA==" }],
    });

    const result = await prepareGuestFiles({} as never, MODEL, [
      { kind: "document", fileId: "v1", mime: "video/mp4", filename: "a.mp4" },
    ]);

    expect(mocked.prepareVideoMock).toHaveBeenCalledWith(
      Buffer.from("data"),
      expect.objectContaining({ allowNativeVideo: true, framePrefix: "video-1" }),
    );
    expect(result.videoUnsupported).toBe(false);
    expect(result.fileParts).toHaveLength(1);
    expect(result.fileParts[0]).toMatchObject({ type: "file", mime: "video/mp4" });
  });

  it("samples guest video frames on V2 even when the model advertises video input", async () => {
    transport.version = "v2";
    mocked.getModelCapabilitiesMock.mockResolvedValue({ input: { image: true, video: true } });

    const result = await prepareGuestFiles({} as never, MODEL, [
      { kind: "document", fileId: "v1", mime: "video/mp4", filename: "a.mp4" },
    ]);

    expect(mocked.prepareVideoMock).toHaveBeenCalledWith(
      Buffer.from("data"),
      expect.objectContaining({
        allowNativeVideo: false,
        maxFrames: 24,
        attachmentOffset: 0,
        framePrefix: "video-1",
        deadline: expect.any(Number),
      }),
    );
    expect(result.videoUnsupported).toBe(false);
    expect(result.fileParts[0]).toMatchObject({ mime: "image/jpeg" });
  });

  it("rejects a V2 video-only guest video before downloading it", async () => {
    transport.version = "v2";
    mocked.getModelCapabilitiesMock.mockResolvedValue({ input: { video: true } });

    const result = await prepareGuestFiles({} as never, MODEL, [
      { kind: "document", fileId: "v1", mime: "video/mp4", filename: "a.mp4" },
    ]);

    expect(mocked.downloadTelegramFileMock).not.toHaveBeenCalled();
    expect(mocked.prepareVideoMock).not.toHaveBeenCalled();
    expect(result.videoUnsupported).toBe(true);
    expect(result.fileParts).toEqual([]);
  });

  it("shares one frame budget and deadline across guest videos and offsets after photos", async () => {
    mocked.getModelCapabilitiesMock.mockResolvedValue({ input: { image: true } });
    mocked.prepareVideoMock.mockImplementation(
      async (
        _buffer: Buffer,
        options: { framePrefix: string; attachmentOffset: number },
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

    const result = await prepareGuestFiles({} as never, MODEL, [
      { kind: "photo", fileId: "p1" },
      { kind: "document", fileId: "v1", mime: "video/mp4", filename: "a.mp4" },
      { kind: "document", fileId: "v2", mime: "video/webm", filename: "b.webm" },
    ]);

    const calls = mocked.prepareVideoMock.mock.calls as unknown as Array<
      [Buffer, { framePrefix: string; maxFrames: number; attachmentOffset: number; deadline: number }]
    >;
    expect(calls).toHaveLength(2);
    expect(calls.map(([, options]) => options.framePrefix)).toEqual(["video-2", "video-3"]);
    expect(calls.map(([, options]) => options.attachmentOffset)).toEqual([1, 3]);
    expect(calls.reduce((total, [, options]) => total + options.maxFrames, 0)).toBe(24);
    expect(calls[0]?.[1].deadline).toBe(calls[1]?.[1].deadline);
    expect(result.videoUnsupported).toBe(false);
    expect(result.fileParts).toHaveLength(5);
    expect(result.prependText).toContain("Sampled video-2");
    expect(result.prependText).toContain("Sampled video-3");
  });

  it("enforces the guest byte cap on downloaded video bytes", async () => {
    mocked.getModelCapabilitiesMock.mockResolvedValue({ input: { image: true } });
    mocked.downloadTelegramFileMock.mockResolvedValue({
      buffer: Buffer.alloc(GUEST_FILE_MAX_BYTES + 1),
    });

    const result = await prepareGuestFiles({} as never, MODEL, [
      { kind: "document", fileId: "v1", mime: "video/mp4", filename: "a.mp4", fileSize: 1 },
    ]);

    expect(mocked.prepareVideoMock).not.toHaveBeenCalled();
    expect(result.videoUnsupported).toBe(false);
    expect(result.fileParts).toEqual([]);
  });

  it("flags videoUnsupported only for an unsupported model, not processor failures", async () => {
    mocked.getModelCapabilitiesMock.mockResolvedValue({ input: { image: true } });
    const { VideoPreparationError } = await import(
      "../../../src/app/services/video-preparation-service.js"
    );

    mocked.prepareVideoMock.mockRejectedValueOnce(
      new VideoPreparationError("processing_failed", "test failure"),
    );
    const processingFailure = await prepareGuestFiles({} as never, MODEL, [
      { kind: "document", fileId: "v1", mime: "video/mp4", filename: "a.mp4" },
    ]);
    expect(processingFailure.videoUnsupported).toBe(false);

    mocked.prepareVideoMock.mockRejectedValueOnce(
      new VideoPreparationError("unsupported_model", "test failure"),
    );
    const unsupported = await prepareGuestFiles({} as never, MODEL, [
      { kind: "document", fileId: "v1", mime: "video/mp4", filename: "a.mp4" },
    ]);
    expect(unsupported.videoUnsupported).toBe(true);
  });

  it("skips oversized files", async () => {
    const result = await prepareGuestFiles({} as never, MODEL, [
      { kind: "photo", fileId: "p1", fileSize: 11 * 1024 * 1024 },
    ]);

    expect(result.fileParts).toEqual([]);
    expect(mocked.downloadTelegramFileMock).not.toHaveBeenCalled();
  });
});
