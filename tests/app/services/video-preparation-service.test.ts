import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExecFileOptions } from "node:child_process";
import { promises as fs, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { Model } from "@opencode-ai/sdk/v2";

const { execFileMock } = vi.hoisted(() => ({
  execFileMock:
    vi.fn<
      (
        executable: string,
        args: string[],
        options: ExecFileOptions,
        callback: (error: NodeJS.ErrnoException | null, stdout: Buffer, stderr: Buffer) => void,
      ) => void
    >(),
}));

vi.mock("node:child_process", () => ({ execFile: execFileMock }));

import {
  isVideoFile,
  prepareVideo,
  VideoPreparationError,
} from "../../../src/app/services/video-preparation-service.js";
import { MAX_FILE_SIZE_BYTES } from "../../../src/app/services/file-download-service.js";

const IMAGE_CAPABILITIES: Model["capabilities"] = {
  temperature: true,
  reasoning: false,
  attachment: true,
  toolcall: true,
  input: { text: true, audio: false, image: true, video: false, pdf: false },
  output: { text: true, audio: false, image: false, video: false, pdf: false },
  interleaved: false,
};
const VIDEO_CAPABILITIES: Model["capabilities"] = {
  ...IMAGE_CAPABILITIES,
  input: { ...IMAGE_CAPABILITIES.input, video: true },
};
const OPTIONS = { filename: "clip.mp4", mime: "video/mp4", capabilities: IMAGE_CAPABILITIES };
const INPUT = Buffer.from("downloaded video bytes");
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 2, 0xff, 0xd9]);

function metadata(duration = 12, width = 1920, height = 1080): Buffer {
  return Buffer.from(
    JSON.stringify({
      streams: [{ index: 1, codec_type: "video", width, height }],
      format: { duration: String(duration) },
    }),
  );
}

describe("video preparation", () => {
  let probeOutput: Buffer;
  let frameOutput: Buffer;
  let inputPath: string;

  beforeEach(() => {
    probeOutput = metadata();
    frameOutput = Buffer.concat(Array.from({ length: 24 }, () => JPEG));
    inputPath = "";
    vi.stubEnv("FFMPEG_PATH", "");
    vi.stubEnv("FFPROBE_PATH", "");
    vi.spyOn(fs, "access").mockRejectedValue(
      Object.assign(new Error("missing"), { code: "ENOENT" }),
    );
    execFileMock.mockImplementation((_executable, args, _options, callback) => {
      inputPath = args[args.indexOf("-i") + 1] ?? "";
      expect(readFileSync(inputPath)).toEqual(INPUT);
      if (process.platform !== "win32") {
        expect(statSync(inputPath).mode & 0o777).toBe(0o600);
        expect(statSync(path.dirname(inputPath)).mode & 0o777).toBe(0o700);
      }
      callback(null, args.includes("-of") ? probeOutput : frameOutput, Buffer.alloc(0));
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it.each<[string, string | undefined, boolean]>([
    ["video/mp4", undefined, true],
    ["VIDEO/QUICKTIME; charset=binary", undefined, true],
    ["image/gif", undefined, true],
    ...["mp4", "mov", "m4v", "webm", "mkv", "avi", "gif"].map((ext): [string, string, boolean] => [
      "application/octet-stream",
      `CLIP.${ext.toUpperCase()}`,
      true,
    ]),
    ["image/png", "clip.png", false],
    ["application/x-mpegurl", "clip.m3u8", false],
    ["application/octet-stream", "clip.mp4.exe", false],
    ["", undefined, false],
    ["text/plain", "notes.mp4", false],
  ])("recognizes video MIME %s and filename %s", (mime, filename, expected) => {
    expect(isVideoFile(mime, filename)).toBe(expected);
  });

  it("returns the original native video only when input.video is enabled", async () => {
    const result = await prepareVideo(INPUT, {
      ...OPTIONS,
      capabilities: VIDEO_CAPABILITIES,
      allowNativeVideo: true,
    });
    expect(result.fileParts).toEqual([
      {
        type: "file",
        mime: "video/mp4",
        filename: "clip.mp4",
        url: `data:video/mp4;base64,${INPUT.toString("base64")}`,
      },
    ]);
    expect(execFileMock).not.toHaveBeenCalled();
    expect(fs.access).not.toHaveBeenCalled();
  });

  it.each([
    ["application/octet-stream", "clip.MOV", "video/quicktime"],
    ["", "clip.webm", "video/webm"],
    ["image/gif", "animation.gif", "image/gif"],
  ])("uses an appropriate native MIME for %s", async (mime, filename, expected) => {
    const result = await prepareVideo(INPUT, {
      mime,
      filename,
      capabilities: VIDEO_CAPABILITIES,
      allowNativeVideo: true,
    });
    expect(result.fileParts[0]?.mime).toBe(expected);
  });

  it.each([null, { ...IMAGE_CAPABILITIES, input: { ...IMAGE_CAPABILITIES.input, image: false } }])(
    "rejects unavailable modalities before running tools",
    async (capabilities) => {
      await expect(prepareVideo(INPUT, { ...OPTIONS, capabilities })).rejects.toMatchObject({
        name: "VideoPreparationError",
        code: "unsupported_model",
      });
      expect(execFileMock).not.toHaveBeenCalled();
    },
  );

  it.each([IMAGE_CAPABILITIES, VIDEO_CAPABILITIES])(
    "enforces the original 20 MiB cap for every modality",
    async (capabilities) => {
      await expect(
        prepareVideo(Buffer.alloc(MAX_FILE_SIZE_BYTES + 1), { ...OPTIONS, capabilities }),
      ).rejects.toMatchObject({ code: "too_large" });
      expect(execFileMock).not.toHaveBeenCalled();
    },
  );

  it("accepts the exact original size limit on the native path", async () => {
    const result = await prepareVideo(Buffer.alloc(MAX_FILE_SIZE_BYTES), {
      ...OPTIONS,
      capabilities: VIDEO_CAPABILITIES,
      allowNativeVideo: true,
    });
    expect(result.fileParts).toHaveLength(1);
  });

  it("returns ordered JPEGs, duration, timestamps and a clear sampled/no-audio disclosure", async () => {
    const result = await prepareVideo(INPUT, OPTIONS);
    expect(execFileMock).toHaveBeenCalledTimes(2);
    expect(result.fileParts).toHaveLength(24);
    expect(result.fileParts[0]).toEqual({
      type: "file",
      mime: "image/jpeg",
      filename: "frame-01.jpg",
      url: `data:image/jpeg;base64,${JPEG.toString("base64")}`,
    });
    expect(result.fileParts[23]?.filename).toBe("frame-24.jpg");
    expect(result.text).toContain("Duration: 12.00 seconds");
    expect(result.text).toContain("sampled frames, not the full video");
    expect(result.text).toContain("No audio is included or transcribed");
    expect(result.text).toContain('Attachment 1 (frame-01.jpg, source "clip.mp4"): 0.00s');
    expect(result.text).toContain('Attachment 24 (frame-24.jpg, source "clip.mp4"): 11.50s');
    await expect(fs.stat(path.dirname(inputPath))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each([
    [0.1, 1],
    [1, 4],
    [2.25, 9],
    [6, 24],
    [600, 24],
  ])("samples a %ss clip with at most %s frames in one invocation", async (duration, count) => {
    probeOutput = metadata(duration);
    frameOutput = Buffer.concat(Array.from({ length: count }, () => JPEG));
    const result = await prepareVideo(INPUT, OPTIONS);
    const args = execFileMock.mock.calls[1]?.[1] ?? [];
    expect(args[args.indexOf("-frames:v") + 1]).toBe(String(count));
    expect(args[args.indexOf("-vf") + 1]).toContain(`fps=${count / duration}:`);
    expect(result.fileParts).toHaveLength(count);
    expect(execFileMock).toHaveBeenCalledTimes(2);
  });

  it("uses bounded execFile processes, a safe input allowlist and bounded JPEG dimensions", async () => {
    await prepareVideo(INPUT, { ...OPTIONS, filename: "../../-evil;$(touch nope).mp4" });
    for (const [, args, options] of execFileMock.mock.calls) {
      expect(options).toMatchObject({ shell: false, killSignal: "SIGKILL", encoding: "buffer" });
      expect(options.timeout).toBeGreaterThan(0);
      expect(options.timeout).toBeLessThanOrEqual(35_000);
      expect(args).toEqual(
        expect.arrayContaining([
          "-max_alloc",
          "67108864",
          "-threads",
          "1",
          "-max_pixels",
          "16777216",
          "-protocol_whitelist",
          "file",
          "-format_whitelist",
          "mov,matroska,webm,avi,gif",
        ]),
      );
      expect(args).not.toContain("-enable_drefs");
      expect(args).not.toContain("-use_absolute_path");
      expect(args.join(" ")).not.toContain("evil");
    }
    expect(execFileMock.mock.calls[0]?.[2].maxBuffer).toBe(64 * 1024);
    expect(execFileMock.mock.calls[1]?.[2].maxBuffer).toBe(8 * 1024 * 1024);
    const args = execFileMock.mock.calls[1]?.[1] ?? [];
    expect(args).toEqual(
      expect.arrayContaining([
        "-nostdin",
        "-xerror",
        "-map",
        "0:1",
        "-an",
        "-sn",
        "-dn",
        "-q:v",
        "5",
      ]),
    );
    expect(args[args.indexOf("-vf") + 1]).toContain("scale=w='min(800,iw)':h='min(800,ih)'");
    expect(args.at(-1)).toBe("pipe:1");
  });

  it("prefers explicit executable paths, including paths with spaces, without shell parsing", async () => {
    vi.stubEnv("FFMPEG_PATH", "/custom tools/ffmpeg");
    vi.stubEnv("FFPROBE_PATH", "/custom tools/ffprobe");
    await prepareVideo(INPUT, OPTIONS);
    expect(execFileMock.mock.calls.map((call) => call[0])).toEqual([
      "/custom tools/ffprobe",
      "/custom tools/ffmpeg",
    ]);
    expect(fs.access).not.toHaveBeenCalled();
  });

  it("prefers executable local tools and otherwise falls back to PATH", async () => {
    vi.mocked(fs.access)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("missing"));
    await prepareVideo(INPUT, OPTIONS);
    expect(execFileMock.mock.calls.map((call) => call[0])).toEqual([
      path.join(homedir(), ".local", "bin", "ffprobe"),
      "ffmpeg",
    ]);
  });

  it.each([
    ["ENOENT", "processor_unavailable"],
    ["EACCES", "processor_unavailable"],
    ["ETIMEDOUT", "processing_failed"],
    ["ERR_CHILD_PROCESS_STDIO_MAXBUFFER", "processing_failed"],
    ["1", "processing_failed"],
  ])("maps process error %s and cleans up", async (code, expected) => {
    execFileMock.mockImplementationOnce((_executable, args, _options, callback) => {
      inputPath = args[args.indexOf("-i") + 1] ?? "";
      callback(
        Object.assign(new Error("private process output"), { code }),
        Buffer.alloc(0),
        Buffer.alloc(0),
      );
    });
    await expect(prepareVideo(INPUT, OPTIONS)).rejects.toMatchObject({ code: expected });
    await expect(fs.stat(path.dirname(inputPath))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("cleans up on ffmpeg failure as well as probe failure", async () => {
    execFileMock
      .mockImplementationOnce((_executable, args, _options, callback) => {
        inputPath = args[args.indexOf("-i") + 1] ?? "";
        callback(null, probeOutput, Buffer.alloc(0));
      })
      .mockImplementationOnce((_executable, _args, _options, callback) => {
        callback(
          Object.assign(new Error("timeout"), { killed: true }),
          Buffer.alloc(0),
          Buffer.alloc(0),
        );
      });
    await expect(prepareVideo(INPUT, OPTIONS)).rejects.toMatchObject({ code: "processing_failed" });
    await expect(fs.stat(path.dirname(inputPath))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each([
    Buffer.from("not JSON"),
    Buffer.from('{"streams":[],"format":{"duration":"12"}}'),
    Buffer.from('{"streams":[{"index":0,"codec_type":"audio"}],"format":{"duration":"12"}}'),
    Buffer.from(
      '{"streams":[{"index":0,"codec_type":"video","width":100,"height":100,"disposition":{"attached_pic":1}}],"format":{"duration":"12"}}',
    ),
    metadata(0),
    metadata(-1),
    metadata(Infinity),
    metadata(12, 9000, 100),
    metadata(12, 8192, 8192),
    metadata(12, 0, 1080),
  ])("rejects corrupt, non-video and unsafe metadata without decoding", async (output) => {
    probeOutput = output;
    await expect(prepareVideo(INPUT, OPTIONS)).rejects.toMatchObject({ code: "processing_failed" });
    expect(execFileMock).toHaveBeenCalledTimes(1);
    await expect(fs.stat(path.dirname(inputPath))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each([
    Buffer.alloc(0),
    Buffer.from("invalid"),
    JPEG.subarray(0, -1),
    Buffer.concat(Array.from({ length: 25 }, () => JPEG)),
  ])("rejects empty, malformed or excessive frame output and cleans up", async (output) => {
    frameOutput = output;
    await expect(prepareVideo(INPUT, OPTIONS)).rejects.toMatchObject({ code: "processing_failed" });
    await expect(fs.stat(path.dirname(inputPath))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("enforces the total output byte cap even if a runner returns oversized output", async () => {
    frameOutput = Buffer.alloc(8 * 1024 * 1024 + 1);
    await expect(prepareVideo(INPUT, OPTIONS)).rejects.toMatchObject({ code: "processing_failed" });
    await expect(fs.stat(path.dirname(inputPath))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("keeps the subprocess time budget within the overall 45 second deadline", async () => {
    const started = Date.now();
    vi.spyOn(Date, "now")
      .mockReturnValueOnce(started)
      .mockReturnValueOnce(started)
      .mockReturnValue(started + 20_000);
    await prepareVideo(INPUT, OPTIONS);
    expect(execFileMock.mock.calls[1]?.[2].timeout).toBe(25_000);
  });

  it("does not start a decoder once the overall deadline has expired", async () => {
    const started = Date.now();
    vi.spyOn(Date, "now")
      .mockReturnValueOnce(started)
      .mockReturnValueOnce(started)
      .mockReturnValue(started + 45_001);
    await expect(prepareVideo(INPUT, OPTIONS)).rejects.toMatchObject({ code: "processing_failed" });
    expect(execFileMock).toHaveBeenCalledTimes(1);
    await expect(fs.stat(path.dirname(inputPath))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("uses typed errors for empty input and invalid attachment types", async () => {
    await expect(prepareVideo(Buffer.alloc(0), OPTIONS)).rejects.toBeInstanceOf(
      VideoPreparationError,
    );
    await expect(
      prepareVideo(INPUT, { ...OPTIONS, mime: "image/png", filename: "photo.png" }),
    ).rejects.toMatchObject({ code: "processing_failed" });
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it("samples images for a video-capable model unless raw transport support is explicitly verified", async () => {
    const result = await prepareVideo(INPUT, { ...OPTIONS, capabilities: VIDEO_CAPABILITIES });
    expect(result.fileParts).toHaveLength(24);
    expect(result.fileParts.every((part) => part.mime === "image/jpeg")).toBe(true);
  });

  it("uses unique frame names and global attachment offsets in mixed albums", async () => {
    frameOutput = Buffer.concat(Array.from({ length: 12 }, () => JPEG));
    const result = await prepareVideo(INPUT, {
      ...OPTIONS,
      maxFrames: 12,
      attachmentOffset: 3,
      framePrefix: "video-42",
    });
    expect(result.fileParts).toHaveLength(12);
    expect(result.fileParts[0]?.filename).toBe("video-42-frame-01.jpg");
    expect(result.text).toContain('Attachment 4 (video-42-frame-01.jpg, source "clip.mp4"): 0.00s');
    expect(result.text).toContain(
      'Attachment 15 (video-42-frame-12.jpg, source "clip.mp4"): 11.00s',
    );
    expect(execFileMock.mock.calls[1]?.[2].maxBuffer).toBe(4 * 1024 * 1024);
  });

  it.each(["N/A", "0", "-1"])(
    "falls back from stream duration %s to valid container duration",
    async (duration) => {
      probeOutput = Buffer.from(
        JSON.stringify({
          streams: [{ index: 1, codec_type: "video", width: 100, height: 100, duration }],
          format: { duration: "12" },
        }),
      );
      const result = await prepareVideo(INPUT, OPTIONS);
      expect(result.text).toContain("Duration: 12.00 seconds");
    },
  );

  it("honors a shared batch deadline instead of granting every clip 45 more seconds", async () => {
    const started = Date.now();
    await prepareVideo(INPUT, { ...OPTIONS, deadline: started + 1500 });
    for (const [, , options] of execFileMock.mock.calls)
      expect(options.timeout).toBeLessThanOrEqual(1500);
  });

  it("rejects an exhausted batch deadline before creating processor work", async () => {
    await expect(
      prepareVideo(INPUT, { ...OPTIONS, deadline: Date.now() - 1 }),
    ).rejects.toMatchObject({ code: "processing_failed" });
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it("does not replace successful extraction with a cleanup error", async () => {
    const remove = fs.rm.bind(fs);
    vi.spyOn(fs, "rm").mockRejectedValueOnce(new Error("file handle busy"));
    await expect(prepareVideo(INPUT, OPTIONS)).resolves.toMatchObject({
      fileParts: expect.any(Array),
    });
    await remove(path.dirname(inputPath), { recursive: true, force: true });
  });
});
