import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("node:worker_threads", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:worker_threads")>();
  return {
    ...actual,
    // Run the real worker from source so the test doesn't need a prior build.
    Worker: class extends actual.Worker {
      constructor(entry: URL, options: import("node:worker_threads").WorkerOptions) {
        super(new URL(entry.href.replace(/\.js$/, ".ts")), {
          ...options,
          execArgv: ["--experimental-strip-types"],
        });
      }
    },
  };
});

const mockSynthesizeSpeech = vi.hoisted(() => vi.fn());

vi.mock("../../../src/utils/logger.js", () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock("@google-cloud/text-to-speech", () => {
  const instance = { synthesizeSpeech: mockSynthesizeSpeech };
  return {
    __esModule: true,
    default: {
      TextToSpeechClient: function () {
        return instance;
      },
    },
    TextToSpeechClient: function () {
      return instance;
    },
  };
});

const mockEdgeSynth = vi.hoisted(() => vi.fn());
vi.mock("../../../src/app/services/edge-tts.js", () => ({
  synthesizeWithEdgeTts: mockEdgeSynth,
}));

const mockTts = vi.hoisted(() => ({
  apiUrl: "",
  apiKey: "",
  provider: "openai" as string,
  model: "gpt-4o-mini-tts",
  voice: "alloy",
  responseFormat: "mp3" as "mp3" | "wav",
}));

vi.mock("../../../src/config.js", () => ({
  config: {
    tts: mockTts,
    telegram: { token: "test", allowedUserId: 0, proxyUrl: "" },
    opencode: {
      apiUrl: "http://localhost:4096",
      username: "opencode",
      password: "",
      model: { provider: "test", modelId: "test" },
    },
    server: { logLevel: "error" },
    bot: {
      sessionsListLimit: 10,
      projectsListLimit: 10,
      commandsListLimit: 10,
      taskLimit: 10,
      locale: "en",
      serviceMessagesIntervalSec: 5,
      responseStreaming: true,
      messageFormatMode: "markdown",
    },
    files: { maxFileSizeKb: 100 },
    stt: {
      apiUrl: "",
      apiKey: "",
      model: "whisper-large-v3-turbo",
      language: "",
    },
  },
}));

import {
  isTtsConfigured,
  synthesizeSpeech,
  stripMarkdownForSpeech,
  extractLanguageCode,
  _resetGoogleClient,
} from "../../../src/app/services/tts-service.js";
import { defined } from "../../helpers/defined.js";

describe("isTtsConfigured", () => {
  beforeEach(() => {
    mockTts.apiUrl = "";
    mockTts.apiKey = "";
    mockTts.provider = "openai";
  });

  it("returns false when OpenAI credentials are missing", () => {
    mockTts.apiUrl = "https://api.openai.com/v1";
    expect(isTtsConfigured()).toBe(false);
  });

  it("returns true when OpenAI credentials are set", () => {
    mockTts.apiUrl = "https://api.openai.com/v1";
    mockTts.apiKey = "sk-test-key";
    expect(isTtsConfigured()).toBe(true);
  });

  it("returns false for google provider without GOOGLE_APPLICATION_CREDENTIALS", () => {
    mockTts.provider = "google";
    delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
    expect(isTtsConfigured()).toBe(false);
  });

  it("returns true for google provider with GOOGLE_APPLICATION_CREDENTIALS", () => {
    mockTts.provider = "google";
    process.env.GOOGLE_APPLICATION_CREDENTIALS = "/path/to/key.json";
    expect(isTtsConfigured()).toBe(true);
    delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
  });

  it("returns true when ElevenLabs credentials are set", () => {
    mockTts.provider = "elevenlabs";
    mockTts.apiUrl = "https://api.elevenlabs.io/v1";
    mockTts.apiKey = "xi-test-key";
    expect(isTtsConfigured()).toBe(true);
  });

  it("returns true for edge provider (no credentials required)", () => {
    mockTts.provider = "edge";
    mockTts.apiUrl = "";
    mockTts.apiKey = "";
    expect(isTtsConfigured()).toBe(true);
  });
});

describe("stripMarkdownForSpeech", () => {
  it("strips bold markers", () => {
    expect(stripMarkdownForSpeech("this is **bold** text")).toBe("this is bold text");
  });

  it("strips italic markers", () => {
    expect(stripMarkdownForSpeech("this is *italic* text")).toBe("this is italic text");
  });

  it("strips bold+italic markers", () => {
    expect(stripMarkdownForSpeech("this is ***both*** text")).toBe("this is both text");
  });

  it("strips inline code backticks", () => {
    expect(stripMarkdownForSpeech("run `npm install` now")).toBe("run npm install now");
  });

  it("strips fenced code blocks but keeps content", () => {
    const input = "before\n```js\nconst x = 1\n```\nafter";
    expect(stripMarkdownForSpeech(input)).toBe("before\nconst x = 1\nafter");
  });

  it("strips strikethrough", () => {
    expect(stripMarkdownForSpeech("this is ~~deleted~~ text")).toBe("this is deleted text");
  });

  it("extracts link text and drops URL", () => {
    expect(stripMarkdownForSpeech("click [here](https://example.com) now")).toBe("click here now");
  });

  it("strips heading markers", () => {
    expect(stripMarkdownForSpeech("## Title")).toBe("Title");
    expect(stripMarkdownForSpeech("### Subtitle")).toBe("Subtitle");
  });

  it("strips blockquote markers", () => {
    expect(stripMarkdownForSpeech("> quoted text")).toBe("quoted text");
  });

  it("strips unordered list markers", () => {
    expect(stripMarkdownForSpeech("- item one\n* item two")).toBe("item one\nitem two");
  });

  it("strips ordered list markers", () => {
    expect(stripMarkdownForSpeech("1. first\n2. second")).toBe("first\nsecond");
  });

  it("strips HTML tags", () => {
    expect(stripMarkdownForSpeech("see <code>this</code>")).toBe("see this");
    expect(stripMarkdownForSpeech("see <em>this</em> now")).toBe("see this now");
  });

  it("preserves angle brackets that are not HTML-like", () => {
    expect(stripMarkdownForSpeech("check 2 < 3")).toBe("check 2 < 3");
  });

  it("collapses excessive whitespace", () => {
    expect(stripMarkdownForSpeech("too   many   spaces")).toBe("too many spaces");
  });

  it("handles complex markdown from LLM output", () => {
    const input =
      "## Result\n\nThe **answer** is `42`. See [docs](https://example.com) for details.\n\n> Important note\n\n- Point one\n- Point two";
    const result = stripMarkdownForSpeech(input);
    expect(result).not.toContain("**");
    expect(result).not.toContain("`");
    expect(result).not.toContain("##");
    expect(result).not.toContain("[docs]");
    expect(result).not.toContain("(https:");
    expect(result).not.toContain("> ");
    expect(result).not.toContain("- ");
    expect(result).toContain("answer");
    expect(result).toContain("42");
    expect(result).toContain("docs");
  });
});

describe("extractLanguageCode", () => {
  it("extracts de-DE from German voice names", () => {
    expect(extractLanguageCode("de-DE-Neural2-B")).toBe("de-DE");
    expect(extractLanguageCode("de-DE-Studio-C")).toBe("de-DE");
    expect(extractLanguageCode("de-DE-Chirp3-HD-Aoede")).toBe("de-DE");
  });

  it("extracts en-US from English voice names", () => {
    expect(extractLanguageCode("en-US-Studio-O")).toBe("en-US");
    expect(extractLanguageCode("en-US-Neural2-F")).toBe("en-US");
  });

  it("extracts 3-letter language codes like cmn-CN and yue-HK", () => {
    expect(extractLanguageCode("cmn-CN-Wavenet-A")).toBe("cmn-CN");
    expect(extractLanguageCode("yue-HK-Standard-A")).toBe("yue-HK");
  });

  it("falls back to en-US for unrecognized patterns", () => {
    expect(extractLanguageCode("unknown")).toBe("en-US");
  });
});

describe("synthesizeSpeech (OpenAI)", () => {
  beforeEach(() => {
    mockTts.apiUrl = "https://api.openai.com/v1";
    mockTts.apiKey = "sk-test-key";
    mockTts.provider = "openai";
    mockTts.model = "gpt-4o-mini-tts";
    mockTts.voice = "alloy";
    mockTts.responseFormat = "mp3";
    vi.restoreAllMocks();
  });

  it("throws with provider-specific message when not configured", async () => {
    mockTts.apiKey = "";

    await expect(synthesizeSpeech("hello")).rejects.toThrow("TTS_API_URL and TTS_API_KEY");
  });

  it("strips markdown before sending to TTS", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(Uint8Array.from([1, 2, 3]), {
        status: 200,
        headers: { "Content-Type": "audio/mpeg" },
      }),
    );

    await synthesizeSpeech("Hello **bold** world");

    const body = JSON.parse(String(defined(fetchSpy.mock.calls[0]?.[1])?.body));
    expect(body.input).toBe("Hello bold world");
  });

  it("sends correct request and returns audio bytes", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(Uint8Array.from([1, 2, 3]), {
        status: 200,
        headers: { "Content-Type": "audio/mpeg" },
      }),
    );

    const result = await synthesizeSpeech("Hello world");

    expect(result.filename).toBe("assistant-reply.mp3");
    expect(result.mimeType).toBe("audio/mpeg");
    expect(result.buffer).toEqual(Buffer.from([1, 2, 3]));

    expect(fetchSpy).toHaveBeenCalledOnce();
    const call = defined(fetchSpy.mock.calls[0]);
    const [url, options] = call;
    expect(url).toBe("https://api.openai.com/v1/audio/speech");
    expect(options?.method).toBe("POST");
    expect((options?.headers as Record<string, string>)["Authorization"]).toBe(
      "Bearer sk-test-key",
    );
    expect((options?.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
    expect(JSON.parse(String(options?.body))).toEqual({
      model: "gpt-4o-mini-tts",
      voice: "alloy",
      input: "Hello world",
      response_format: "mp3",
    });
  });

  it("asks for WAV and returns it encoded as MP3 when responseFormat is wav", async () => {
    mockTts.responseFormat = "wav";
    const wav = pcm16Wav(24000, 24000);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(new Uint8Array(wav), { status: 200, headers: { "Content-Type": "audio/wav" } }),
    );

    const result = await synthesizeSpeech("Hello world");

    const [, options] = defined(fetchSpy.mock.calls[0]);
    expect(JSON.parse(String(options?.body)).response_format).toBe("wav");
    expect(result.filename).toBe("assistant-reply.mp3");
    expect(result.mimeType).toBe("audio/mpeg");
    expect(result.buffer.length).toBeGreaterThan(1000);
    expect(result.buffer.length).toBeLessThan(wav.length / 4);
    // An MPEG audio frame sync, not a RIFF header.
    expect(result.buffer[0]).toBe(0xff);
    expect((result.buffer[1] ?? 0) & 0xe0).toBe(0xe0);
  });

  it("encodes the same audio when odd-length metadata contains a fake data header", async () => {
    mockTts.responseFormat = "wav";
    const wav = pcm16Wav(24000, 2400);
    const junk = Buffer.alloc(18);
    junk.write("JUNK", 0);
    junk.writeUInt32LE(9, 4);
    junk.write("data", 8);
    const wavWithJunk = Buffer.concat([wav.subarray(0, 36), junk, wav.subarray(36)]);
    wavWithJunk.writeUInt32LE(wavWithJunk.length - 8, 4);
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(new Uint8Array(wav)))
      .mockResolvedValueOnce(new Response(new Uint8Array(wavWithJunk)));

    const original = await synthesizeSpeech("Hello world");
    const withMetadata = await synthesizeSpeech("Hello world");

    expect(withMetadata.buffer).toEqual(original.buffer);
  });

  it("encodes stereo extensible PCM16 with the same samples as standard PCM16", async () => {
    mockTts.responseFormat = "wav";
    const wav = pcm16Wav(48000, 4800, 2);
    const extension = Buffer.from("16001000030000000100000000001000800000aa00389b71", "hex");
    const extensible = Buffer.concat([wav.subarray(0, 36), extension, wav.subarray(36)]);
    extensible.writeUInt32LE(extensible.length - 8, 4);
    extensible.writeUInt32LE(40, 16);
    extensible.writeUInt16LE(0xfffe, 20);
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(new Uint8Array(wav)))
      .mockResolvedValueOnce(new Response(new Uint8Array(extensible)));

    const original = await synthesizeSpeech("Hello world");
    const withExtension = await synthesizeSpeech("Hello world");

    expect(withExtension.buffer).toEqual(original.buffer);
  });

  it("rejects a reply that is not a PCM16 WAV when responseFormat is wav", async () => {
    mockTts.responseFormat = "wav";
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(Uint8Array.from([1, 2, 3]), { status: 200 }),
    );

    await expect(synthesizeSpeech("Hello world")).rejects.toThrow("not a PCM16 WAV");
  });

  it.each([
    ["wrong WAVE signature", (wav: Buffer) => wav.write("AVI ", 8)],
    ["truncated RIFF", (wav: Buffer) => wav.writeUInt32LE(wav.length, 4)],
    ["short format chunk", (wav: Buffer) => wav.writeUInt32LE(14, 16)],
    ["non-PCM format", (wav: Buffer) => wav.writeUInt16LE(3, 20)],
    ["unsupported channel count", (wav: Buffer) => wav.writeUInt16LE(0, 22)],
    ["invalid sample rate", (wav: Buffer) => wav.writeUInt32LE(0, 24)],
    ["inconsistent block alignment", (wav: Buffer) => wav.writeUInt16LE(4, 32)],
    ["data extending beyond RIFF", (wav: Buffer) => wav.writeUInt32LE(wav.length, 40)],
    ["partial PCM frame", (wav: Buffer) => wav.writeUInt32LE(4799, 40)],
  ] as const)("rejects an invalid WAV with %s", async (_description, corrupt) => {
    mockTts.responseFormat = "wav";
    const wav = pcm16Wav(24000, 2400);
    corrupt(wav);
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(new Uint8Array(wav)));

    await expect(synthesizeSpeech("Hello world")).rejects.toThrow("not a PCM16 WAV");
  });

  it("cancels a WAV response with an oversized Content-Length before reading it", async () => {
    mockTts.responseFormat = "wav";
    const pull = vi.fn();
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>({ pull, cancel }, { highWaterMark: 0 });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(stream, { headers: { "Content-Length": String(32 * 1024 * 1024 + 1) } }),
    );

    await expect(synthesizeSpeech("Hello world")).rejects.toThrow("byte limit");
    expect(pull).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledOnce();
  });

  it.each([undefined, "100"])(
    "cancels an oversized WAV stream with Content-Length %s",
    async (length) => {
      mockTts.responseFormat = "wav";
      const chunk = new Uint8Array(8 * 1024 * 1024);
      const cancel = vi.fn();
      let chunksSent = 0;
      const stream = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            if (chunksSent === 5) {
              controller.close();
            } else {
              controller.enqueue(chunk);
              chunksSent++;
            }
          },
          cancel,
        },
        { highWaterMark: 0 },
      );
      vi.spyOn(globalThis, "fetch").mockResolvedValue(
        new Response(stream, length ? { headers: { "Content-Length": length } } : undefined),
      );

      await expect(synthesizeSpeech("Hello world")).rejects.toThrow("byte limit");
      expect(cancel).toHaveBeenCalledOnce();
    },
  );

  it("throws on non-OK HTTP response", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("Bad request", {
        status: 400,
        statusText: "Bad Request",
      }),
    );

    await expect(synthesizeSpeech("Hello world")).rejects.toThrow(
      "TTS API returned HTTP 400: Bad request",
    );
  });
});

describe("synthesizeSpeech (Google)", () => {
  beforeEach(() => {
    mockTts.provider = "google";
    mockTts.voice = "en-US-Studio-O";
    process.env.GOOGLE_APPLICATION_CREDENTIALS = "/path/to/key.json";
    _resetGoogleClient();
    mockSynthesizeSpeech.mockResolvedValue([{ audioContent: Buffer.from([4, 5, 6]) }]);
  });

  afterEach(() => {
    mockSynthesizeSpeech.mockReset();
    delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
  });

  it("sends correct parameters to Google TTS", async () => {
    mockTts.voice = "";
    const result = await synthesizeSpeech("Hello world");

    expect(mockSynthesizeSpeech).toHaveBeenCalledOnce();
    const callArgs = defined(mockSynthesizeSpeech.mock.calls[0]);
    expect(defined(callArgs[0]).input).toEqual({ text: "Hello world" });
    expect(defined(callArgs[0]).voice).toEqual({ languageCode: "en-US", name: "en-US-Studio-O" });
    expect(defined(callArgs[0]).audioConfig).toEqual({ audioEncoding: "MP3" });

    expect(result.filename).toBe("assistant-reply.mp3");
    expect(result.mimeType).toBe("audio/mpeg");
    expect(result.buffer).toEqual(Buffer.from([4, 5, 6]));
  });

  it("passes timeout option to Google SDK", async () => {
    await synthesizeSpeech("Hello");

    const callArgs = defined(mockSynthesizeSpeech.mock.calls[0]);
    expect(callArgs[1]).toHaveProperty("timeout");
    expect(defined(callArgs[1]).timeout).toBe(60_000);
  });

  it("handles Uint8Array audioContent from Google SDK", async () => {
    const uint8 = new Uint8Array([10, 20, 30]);
    mockSynthesizeSpeech.mockResolvedValue([{ audioContent: uint8 }]);

    const result = await synthesizeSpeech("test");

    expect(result.buffer).toEqual(Buffer.from([10, 20, 30]));
  });

  it("throws on empty audio response", async () => {
    mockSynthesizeSpeech.mockResolvedValue([{ audioContent: Buffer.alloc(0) }]);

    await expect(synthesizeSpeech("test")).rejects.toThrow("empty audio response");
  });

  it("strips markdown before sending to Google TTS", async () => {
    await synthesizeSpeech("Hello **bold** and `code`");

    const callArgs = defined(mockSynthesizeSpeech.mock.calls[0]);
    expect(defined(callArgs[0]).input).toEqual({ text: "Hello bold and code" });
  });
});

describe("synthesizeSpeech (ElevenLabs)", () => {
  beforeEach(() => {
    mockTts.apiUrl = "https://api.elevenlabs.io/v1";
    mockTts.apiKey = "xi-test-key";
    mockTts.provider = "elevenlabs";
    mockTts.model = "eleven_flash_v2_5";
    mockTts.voice = "nPczCjzI2devNBz1zQrb";
    vi.restoreAllMocks();
  });

  it("throws with provider-specific message when not configured", async () => {
    mockTts.apiKey = "";

    await expect(synthesizeSpeech("hello")).rejects.toThrow(
      "TTS_API_URL and TTS_API_KEY for ElevenLabs",
    );
  });

  it("sends correct request and returns audio bytes", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(Uint8Array.from([7, 8, 9]), {
        status: 200,
        headers: { "Content-Type": "audio/mpeg" },
      }),
    );

    const result = await synthesizeSpeech("Hello **bold** world");

    expect(result.filename).toBe("assistant-reply.mp3");
    expect(result.mimeType).toBe("audio/mpeg");
    expect(result.buffer).toEqual(Buffer.from([7, 8, 9]));

    expect(fetchSpy).toHaveBeenCalledOnce();
    const call = defined(fetchSpy.mock.calls[0]);
    const [url, options] = call;
    expect(url).toBe("https://api.elevenlabs.io/v1/text-to-speech/nPczCjzI2devNBz1zQrb");
    expect(options?.method).toBe("POST");
    expect((options?.headers as Record<string, string>)["xi-api-key"]).toBe("xi-test-key");
    expect((options?.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
    expect((options?.headers as Record<string, string>)["Accept"]).toBe("audio/mpeg");
    expect(JSON.parse(String(options?.body))).toEqual({
      text: "Hello bold world",
      model_id: "eleven_flash_v2_5",
    });
  });

  it("trims trailing slashes from the API URL", async () => {
    mockTts.apiUrl = "https://api.elevenlabs.io/v1/";
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(Uint8Array.from([1]), {
        status: 200,
        headers: { "Content-Type": "audio/mpeg" },
      }),
    );

    await synthesizeSpeech("Hello world");

    expect(defined(fetchSpy.mock.calls[0]?.[0])).toBe(
      "https://api.elevenlabs.io/v1/text-to-speech/nPczCjzI2devNBz1zQrb",
    );
  });

  it("uses the ElevenLabs model fallback when model is empty", async () => {
    mockTts.model = "";
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(Uint8Array.from([1]), {
        status: 200,
        headers: { "Content-Type": "audio/mpeg" },
      }),
    );

    await synthesizeSpeech("Hello world");

    expect(JSON.parse(String(defined(fetchSpy.mock.calls[0]?.[1])?.body))).toEqual({
      text: "Hello world",
      model_id: "eleven_flash_v2_5",
    });
  });

  it("throws on non-OK HTTP response", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("Voice not found", {
        status: 404,
        statusText: "Not Found",
      }),
    );

    await expect(synthesizeSpeech("Hello world")).rejects.toThrow(
      "TTS API returned HTTP 404: Voice not found",
    );
  });
});

describe("synthesizeSpeech (Edge)", () => {
  beforeEach(() => {
    mockTts.provider = "edge";
    mockTts.voice = "en-US-EmmaMultilingualNeural";
    mockTts.apiUrl = "";
    mockTts.apiKey = "";
    mockEdgeSynth.mockReset();
    vi.restoreAllMocks();
  });

  it("delegates to synthesizeWithEdgeTts and returns mp3 bytes", async () => {
    mockEdgeSynth.mockResolvedValue(Buffer.from([1, 2, 3, 4]));

    const result = await synthesizeSpeech("Hello **bold** world");

    expect(mockEdgeSynth).toHaveBeenCalledOnce();
    const call = defined(mockEdgeSynth.mock.calls[0]);
    const [text, options] = call;
    // Markdown is stripped before being passed to the provider.
    expect(text).toBe("Hello bold world");
    expect(options.voice).toBe("en-US-EmmaMultilingualNeural");

    expect(result.filename).toBe("assistant-reply.mp3");
    expect(result.mimeType).toBe("audio/mpeg");
    expect(result.buffer).toEqual(Buffer.from([1, 2, 3, 4]));
  });

  it("throws when Edge returns an empty audio buffer", async () => {
    mockEdgeSynth.mockResolvedValue(Buffer.alloc(0));

    await expect(synthesizeSpeech("Hello")).rejects.toThrow("empty audio response");
  });

  it("propagates upstream Edge errors", async () => {
    mockEdgeSynth.mockRejectedValue(new Error("Edge TTS: no audio received"));

    await expect(synthesizeSpeech("Hello")).rejects.toThrow("no audio received");
  });
});

/** One PCM16 WAV of a 440 Hz tone. */
function pcm16Wav(sampleRate: number, samples: number, channels = 1): Buffer {
  const frameSize = channels * 2;
  const wav = Buffer.alloc(44 + samples * frameSize);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(channels, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * frameSize, 28);
  wav.writeUInt16LE(frameSize, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(samples * frameSize, 40);
  for (let i = 0; i < samples; i++) {
    const sample = Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / sampleRate));
    for (let channel = 0; channel < channels; channel++) {
      wav.writeInt16LE(sample, 44 + i * frameSize + channel * 2);
    }
  }
  return wav;
}
