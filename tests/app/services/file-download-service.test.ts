import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Api } from "grammy";
import { Agent as HttpsAgent } from "https";
import { HttpsProxyAgent } from "https-proxy-agent";
import { SocksProxyAgent } from "socks-proxy-agent";
import {
  toDataUri,
  formatFileSize,
  isFileSizeAllowed,
  isTextFileName,
  isTextMimeType,
} from "../../../src/app/services/file-download-service.js";
import { defined } from "../../helpers/defined.js";

const nodeFetchMock = vi.hoisted(() => vi.fn());

vi.mock("node-fetch", () => ({
  default: nodeFetchMock,
}));

describe("app/services/file-download-service", () => {
  describe("toDataUri", () => {
    it("converts buffer to base64 data URI with correct MIME type", () => {
      const buffer = Buffer.from("Hello, World!");
      const dataUri = toDataUri(buffer, "text/plain");

      expect(dataUri).toBe("data:text/plain;base64,SGVsbG8sIFdvcmxkIQ==");
    });

    it("handles image MIME types", () => {
      const buffer = Buffer.from([0x89, 0x50, 0x4e, 0x47]); // PNG magic number
      const dataUri = toDataUri(buffer, "image/png");

      expect(dataUri).toMatch(/^data:image\/png;base64,/);
      expect(dataUri).toBe("data:image/png;base64,iVBORw==");
    });

    it("handles empty buffer", () => {
      const buffer = Buffer.from([]);
      const dataUri = toDataUri(buffer, "application/octet-stream");

      expect(dataUri).toBe("data:application/octet-stream;base64,");
    });
  });

  describe("isFileSizeAllowed", () => {
    it("returns true when file size is within limit", () => {
      expect(isFileSizeAllowed(100 * 1024, 200)).toBe(true); // 100KB < 200KB
      expect(isFileSizeAllowed(1024, 1)).toBe(true); // exactly at limit
    });

    it("returns false when file size exceeds limit", () => {
      expect(isFileSizeAllowed(300 * 1024, 200)).toBe(false); // 300KB > 200KB
      expect(isFileSizeAllowed(1025, 1)).toBe(false); // just over limit
    });

    it("returns true when file size is undefined (unknown)", () => {
      expect(isFileSizeAllowed(undefined, 100)).toBe(true);
    });
  });

  describe("formatFileSize", () => {
    it("formats bytes correctly", () => {
      expect(formatFileSize(0)).toBe("0B");
      expect(formatFileSize(500)).toBe("500B");
      expect(formatFileSize(1023)).toBe("1023B");
    });

    it("formats kilobytes correctly", () => {
      expect(formatFileSize(1024)).toBe("1.0KB");
      expect(formatFileSize(1536)).toBe("1.5KB");
      expect(formatFileSize(10240)).toBe("10.0KB");
    });

    it("formats megabytes correctly", () => {
      expect(formatFileSize(1024 * 1024)).toBe("1.0MB");
      expect(formatFileSize(2.5 * 1024 * 1024)).toBe("2.5MB");
      expect(formatFileSize(10 * 1024 * 1024)).toBe("10.0MB");
    });
  });

  describe("isTextMimeType", () => {
    it("returns true for text/* MIME types", () => {
      expect(isTextMimeType("text/plain")).toBe(true);
      expect(isTextMimeType("text/markdown")).toBe(true);
      expect(isTextMimeType("text/html")).toBe(true);
      expect(isTextMimeType("text/css")).toBe(true);
      expect(isTextMimeType("text/javascript")).toBe(true);
      expect(isTextMimeType("text/x-python")).toBe(true);
      expect(isTextMimeType("text/csv")).toBe(true);
    });

    it("returns true for whitelisted application/* types", () => {
      expect(isTextMimeType("application/json")).toBe(true);
      expect(isTextMimeType("application/xml")).toBe(true);
      expect(isTextMimeType("application/javascript")).toBe(true);
      expect(isTextMimeType("application/x-yaml")).toBe(true);
      expect(isTextMimeType("application/sql")).toBe(true);
    });

    it("returns false for other application/* types", () => {
      expect(isTextMimeType("application/pdf")).toBe(false);
      expect(isTextMimeType("application/zip")).toBe(false);
      expect(isTextMimeType("application/octet-stream")).toBe(false);
      expect(isTextMimeType("application/msword")).toBe(false);
    });

    it("returns false for image/* types", () => {
      expect(isTextMimeType("image/png")).toBe(false);
      expect(isTextMimeType("image/jpeg")).toBe(false);
      expect(isTextMimeType("image/gif")).toBe(false);
    });

    it("returns false for undefined", () => {
      expect(isTextMimeType(undefined)).toBe(false);
    });

    it("returns false for empty string", () => {
      expect(isTextMimeType("")).toBe(false);
    });

    it("returns true for unknown MIME with known code file extension", () => {
      expect(isTextMimeType("application/octet-stream", "component.svelte")).toBe(true);
      expect(isTextMimeType("application/octet-stream", "App.vue")).toBe(true);
      expect(isTextMimeType("application/octet-stream", "main.tsx")).toBe(true);
      expect(isTextMimeType("application/octet-stream", "server.go")).toBe(true);
      expect(isTextMimeType("application/octet-stream", "script.py")).toBe(true);
    });

    it("returns false for unknown MIME with unknown extension", () => {
      expect(isTextMimeType("application/octet-stream", "file.xyz")).toBe(false);
      expect(isTextMimeType("application/octet-stream", "archive.7z")).toBe(false);
    });

    it("returns false for unknown MIME without filename", () => {
      expect(isTextMimeType("application/octet-stream")).toBe(false);
    });

    it("returns false for undefined MIME even with known extension", () => {
      expect(isTextMimeType(undefined, "file.svelte")).toBe(false);
    });

    it("handles files with multiple dots correctly", () => {
      expect(isTextMimeType("application/octet-stream", "Component.test.svelte")).toBe(true);
      expect(isTextMimeType("application/octet-stream", "some.file.with.dots.py")).toBe(true);
    });

    it("handles files with no extension", () => {
      expect(isTextMimeType("application/octet-stream", "Dockerfile")).toBe(false);
    });
  });

  describe("isTextFileName", () => {
    it("accepts source files by extension", () => {
      expect(isTextFileName("index.ts")).toBe(true);
      expect(isTextFileName("app.js")).toBe(true);
      expect(isTextFileName("package.json")).toBe(true);
      expect(isTextFileName("notes.txt")).toBe(true);
      expect(isTextFileName("main.py")).toBe(true);
    });

    it("accepts known extensionless files and dotfiles", () => {
      expect(isTextFileName("Makefile")).toBe(true);
      expect(isTextFileName("Dockerfile")).toBe(true);
      expect(isTextFileName(".env.example")).toBe(true);
      expect(isTextFileName(".gitignore")).toBe(true);
    });

    it("is case-insensitive for extensionless names", () => {
      expect(isTextFileName("MAKEFILE")).toBe(true);
      expect(isTextFileName("dockerfile")).toBe(true);
    });

    it("accepts a full path by looking only at the base name", () => {
      expect(isTextFileName("D:\\Repo\\src\\bot\\index.ts")).toBe(true);
      expect(isTextFileName("/repo/src/Makefile")).toBe(true);
    });

    it("rejects binary files", () => {
      expect(isTextFileName("logo.png")).toBe(false);
      expect(isTextFileName("app.exe")).toBe(false);
      expect(isTextFileName("archive.zip")).toBe(false);
      expect(isTextFileName("doc.pdf")).toBe(false);
    });

    it("rejects unknown extensionless files", () => {
      expect(isTextFileName("mystery")).toBe(false);
      expect(isTextFileName("")).toBe(false);
    });
  });
});

describe("downloadTelegramFile reverse-proxy wiring", () => {
  beforeEach(() => {
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "bot-token-xyz");
    vi.stubEnv("TELEGRAM_ALLOWED_USER_ID", "123456789");
    vi.stubEnv("OPENCODE_MODEL_PROVIDER", "test-provider");
    vi.stubEnv("OPENCODE_MODEL_ID", "test-model");
    vi.stubEnv("TELEGRAM_PROXY_URL", "");
    vi.stubEnv("TELEGRAM_API_ROOT", "");
    vi.stubEnv("TELEGRAM_PROXY_SECRET", "");
    vi.stubEnv("TELEGRAM_FORCE_IPV4", "");
    nodeFetchMock.mockReset();
  });

  function makeApiStub(): Api {
    return {
      getFile: vi.fn().mockResolvedValue({
        file_path: "voice/sample.ogg",
        file_size: 100,
      }),
    } as unknown as Api;
  }

  function makeFetchStub(): ReturnType<typeof vi.fn> {
    return nodeFetchMock.mockResolvedValue({
      ok: true,
      headers: { get: () => null },
      arrayBuffer: () => Promise.resolve(new ArrayBuffer(8)),
    });
  }

  async function loadDownloadModule() {
    vi.resetModules();
    return import("../../../src/app/services/file-download-service.js");
  }

  it("uses api.telegram.org as the file URL base when TELEGRAM_API_ROOT is unset", async () => {
    const fetchMock = makeFetchStub();
    vi.stubGlobal("fetch", fetchMock);

    const { downloadTelegramFile } = await loadDownloadModule();
    await downloadTelegramFile(makeApiStub(), "fid");

    const call = defined(fetchMock.mock.calls[0]);
    const [url] = call;
    expect(url).toBe("https://api.telegram.org/file/botbot-token-xyz/voice/sample.ogg");
  });

  it("uses TELEGRAM_API_ROOT as the file URL base when set", async () => {
    vi.stubEnv("TELEGRAM_API_ROOT", "https://tg-proxy.example.com");
    const fetchMock = makeFetchStub();
    vi.stubGlobal("fetch", fetchMock);

    const { downloadTelegramFile } = await loadDownloadModule();
    await downloadTelegramFile(makeApiStub(), "fid");

    const call = defined(fetchMock.mock.calls[0]);
    const [url] = call;
    expect(url).toBe("https://tg-proxy.example.com/file/botbot-token-xyz/voice/sample.ogg");
  });

  it("reads the file from disk when a local Bot API server returns its path", async () => {
    vi.stubEnv("TELEGRAM_API_ROOT", "http://127.0.0.1:8081");
    const dir = await mkdtemp(path.join(os.tmpdir(), "local-bot-api-"));
    const filePath = path.join(dir, "file_1.pdf");
    await writeFile(filePath, "pdf bytes");
    const api = {
      getFile: vi.fn().mockResolvedValue({ file_path: filePath, file_size: 9 }),
    } as unknown as Api;

    try {
      const { downloadTelegramFile, fetchTelegramFileSource } = await loadDownloadModule();

      await expect(downloadTelegramFile(api, "fid")).resolves.toEqual({
        buffer: Buffer.from("pdf bytes"),
        filePath,
      });
      await expect(fetchTelegramFileSource(api, "fid")).resolves.toBe(filePath);
      expect(nodeFetchMock).not.toHaveBeenCalled();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("leaves the size limit to the server only with a custom API root", async () => {
    const cloud = await loadDownloadModule();
    expect(cloud.exceedsTelegramDownloadLimit(cloud.MAX_FILE_SIZE_BYTES)).toBe(false);
    expect(cloud.exceedsTelegramDownloadLimit(cloud.MAX_FILE_SIZE_BYTES + 1)).toBe(true);

    vi.stubEnv("TELEGRAM_API_ROOT", "http://127.0.0.1:8081");
    const local = await loadDownloadModule();
    expect(local.exceedsTelegramDownloadLimit(local.MAX_FILE_SIZE_BYTES + 1)).toBe(false);
  });

  it("normalizes a trailing slash so the URL has no double slash", async () => {
    vi.stubEnv("TELEGRAM_API_ROOT", "https://tg-proxy.example.com/");
    const fetchMock = makeFetchStub();
    vi.stubGlobal("fetch", fetchMock);

    const { downloadTelegramFile } = await loadDownloadModule();
    await downloadTelegramFile(makeApiStub(), "fid");

    const call = defined(fetchMock.mock.calls[0]);
    const [url] = call;
    expect(url).toBe("https://tg-proxy.example.com/file/botbot-token-xyz/voice/sample.ogg");
  });

  it("does not send X-Proxy-Secret when TELEGRAM_PROXY_SECRET is unset", async () => {
    vi.stubEnv("TELEGRAM_API_ROOT", "https://tg-proxy.example.com");
    const fetchMock = makeFetchStub();
    vi.stubGlobal("fetch", fetchMock);

    const { downloadTelegramFile } = await loadDownloadModule();
    await downloadTelegramFile(makeApiStub(), "fid");

    const call = defined(fetchMock.mock.calls[0]);
    const [, init] = call;
    const headers = (init as { headers?: Record<string, string> } | undefined)?.headers;
    expect(headers?.["X-Proxy-Secret"]).toBeUndefined();
  });

  it("sends X-Proxy-Secret on the file fetch when TELEGRAM_PROXY_SECRET is set", async () => {
    vi.stubEnv("TELEGRAM_API_ROOT", "https://tg-proxy.example.com");
    vi.stubEnv("TELEGRAM_PROXY_SECRET", "secret-abc");
    const fetchMock = makeFetchStub();
    vi.stubGlobal("fetch", fetchMock);

    const { downloadTelegramFile } = await loadDownloadModule();
    await downloadTelegramFile(makeApiStub(), "fid");

    const call = defined(fetchMock.mock.calls[0]);
    const [, init] = call;
    const headers = (init as { headers?: Record<string, string> } | undefined)?.headers;
    expect(headers?.["X-Proxy-Secret"]).toBe("secret-abc");
  });

  it("does not configure a fetch agent for direct downloads by default", async () => {
    const fetchMock = makeFetchStub();
    vi.stubGlobal("fetch", fetchMock);

    const { downloadTelegramFile } = await loadDownloadModule();
    await downloadTelegramFile(makeApiStub(), "fid");

    const call = defined(fetchMock.mock.calls[0]);
    const [, init] = call;
    expect((init as { agent?: unknown } | undefined)?.agent).toBeUndefined();
  });

  it("uses an IPv4 HTTPS agent for direct downloads when TELEGRAM_FORCE_IPV4 is enabled", async () => {
    vi.stubEnv("TELEGRAM_FORCE_IPV4", "true");
    const fetchMock = makeFetchStub();
    vi.stubGlobal("fetch", fetchMock);

    const { downloadTelegramFile } = await loadDownloadModule();
    await downloadTelegramFile(makeApiStub(), "fid");

    const call = defined(fetchMock.mock.calls[0]);
    const [, init] = call;
    const agent = (init as { agent?: unknown } | undefined)?.agent;
    expect(agent).toBeInstanceOf(HttpsAgent);
    expect((agent as HttpsAgent).options.family).toBe(4);
  });

  async function downloadAgent(proxyUrl: string, forceIpv4 = false): Promise<unknown> {
    vi.stubEnv("TELEGRAM_PROXY_URL", proxyUrl);
    if (forceIpv4) {
      vi.stubEnv("TELEGRAM_FORCE_IPV4", "true");
    }
    const fetchMock = makeFetchStub();
    vi.stubGlobal("fetch", fetchMock);

    const { downloadTelegramFile } = await loadDownloadModule();
    await downloadTelegramFile(makeApiStub(), "fid");

    const call = defined(fetchMock.mock.calls[0]);
    const [, init] = call;
    return (init as { agent?: unknown } | undefined)?.agent;
  }

  it("uses a SOCKS agent for a socks5h proxy URL", async () => {
    const agent = await downloadAgent("socks5h://127.0.0.1:1080");

    expect(agent).toBeInstanceOf(SocksProxyAgent);
    expect(agent).not.toBeInstanceOf(HttpsProxyAgent);
  });

  it("uses a SOCKS agent for socks4 and socks5 proxy URLs", async () => {
    const socks4 = await downloadAgent("socks4://127.0.0.1:1080");
    const socks5 = await downloadAgent("socks5://127.0.0.1:1080");

    expect(socks4).toBeInstanceOf(SocksProxyAgent);
    expect(socks5).toBeInstanceOf(SocksProxyAgent);
    expect(socks4).not.toBeInstanceOf(HttpsProxyAgent);
    expect(socks5).not.toBeInstanceOf(HttpsProxyAgent);
  });

  it("keeps an HTTP proxy agent for http and https proxy URLs", async () => {
    const httpAgent = await downloadAgent("http://proxy.example.com:8080");
    const httpsAgent = await downloadAgent("https://proxy.example.com:8443");

    expect(httpAgent).toBeInstanceOf(HttpsProxyAgent);
    expect(httpsAgent).toBeInstanceOf(HttpsProxyAgent);
    expect(httpAgent).not.toBeInstanceOf(SocksProxyAgent);
    expect(httpsAgent).not.toBeInstanceOf(SocksProxyAgent);
  });

  it("passes a SOCKS proxy URL with userinfo through unrewritten", async () => {
    const agent = await downloadAgent("socks5h://user:secret@proxy.example.com:1080");

    expect(agent).toBeInstanceOf(SocksProxyAgent);
    expect((agent as SocksProxyAgent).proxy).toEqual(
      expect.objectContaining({
        host: "proxy.example.com",
        port: 1080,
        userId: "user",
        password: "secret",
      }),
    );
  });

  it("prefers the proxy agent over the IPv4 agent when both are configured", async () => {
    const agent = await downloadAgent("socks5h://127.0.0.1:1080", true);

    expect(agent).toBeInstanceOf(SocksProxyAgent);
    expect(agent).not.toBeInstanceOf(HttpsAgent);
  });

  it("retries a download when the TLS connection fails before it is established", async () => {
    vi.useFakeTimers();
    const tlsError = Object.assign(
      new Error("Client network socket disconnected before secure TLS connection was established"),
      { code: "ECONNRESET" },
    );
    nodeFetchMock.mockRejectedValueOnce(tlsError).mockResolvedValueOnce({
      ok: true,
      headers: { get: () => null },
      arrayBuffer: () => Promise.resolve(new ArrayBuffer(8)),
    });

    try {
      const { downloadTelegramFile } = await loadDownloadModule();
      const downloadPromise = downloadTelegramFile(makeApiStub(), "fid");
      await vi.advanceTimersByTimeAsync(1000);

      await expect(downloadPromise).resolves.toEqual(
        expect.objectContaining({ filePath: "voice/sample.ogg" }),
      );
      expect(nodeFetchMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["https://api.telegram.org", "https://telegram.example.test/custom"])(
    "redacts the bot token from %s download errors without changing the fetch URL",
    async (root) => {
      vi.stubEnv("TELEGRAM_API_ROOT", root);
      const url = `${root}/file/botbot-token-xyz/voice/sample.ogg`;
      nodeFetchMock.mockRejectedValueOnce(
        Object.assign(new Error(`request to ${url} failed`), { code: "CERT_HAS_EXPIRED" }),
      );

      const { downloadTelegramFile } = await loadDownloadModule();
      const error = await downloadTelegramFile(makeApiStub(), "fid").catch(
        (downloadError: unknown) => downloadError,
      );
      expect(nodeFetchMock).toHaveBeenCalledExactlyOnceWith(url, expect.any(Object));
      expect(error).toMatchObject({
        code: "CERT_HAS_EXPIRED",
        message: `request to ${root}/file/bot***/voice/sample.ogg failed`,
      });
      expect((error as Error).stack).not.toContain("bot-token-xyz");
    },
  );

  it.each([
    {
      status: 429,
      statusText: "Too Many Requests",
      retryAfter: "2",
      delayMs: 2000,
    },
    { status: 502, statusText: "Bad Gateway", retryAfter: null, delayMs: 1000 },
  ])(
    "retries a transient $status response",
    async ({ status, statusText, retryAfter, delayMs }) => {
      vi.useFakeTimers();
      nodeFetchMock.mockResolvedValueOnce({
        ok: false,
        status,
        statusText,
        headers: { get: (name: string) => (name === "retry-after" ? retryAfter : null) },
      });
      nodeFetchMock.mockResolvedValueOnce({
        ok: true,
        headers: { get: () => null },
        arrayBuffer: () => Promise.resolve(new ArrayBuffer(8)),
      });

      try {
        const { downloadTelegramFile } = await loadDownloadModule();
        const downloadPromise = downloadTelegramFile(makeApiStub(), "fid");
        await vi.advanceTimersByTimeAsync(delayMs);

        await expect(downloadPromise).resolves.toEqual(
          expect.objectContaining({ filePath: "voice/sample.ogg" }),
        );
        expect(nodeFetchMock).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("retries when reading a successful response body is interrupted", async () => {
    vi.useFakeTimers();
    const reset = Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
    nodeFetchMock.mockResolvedValueOnce({
      ok: true,
      headers: { get: () => null },
      arrayBuffer: () => Promise.reject(reset),
    });
    nodeFetchMock.mockResolvedValueOnce({
      ok: true,
      headers: { get: () => null },
      arrayBuffer: () => Promise.resolve(new ArrayBuffer(8)),
    });

    try {
      const { downloadTelegramFile } = await loadDownloadModule();
      const downloadPromise = downloadTelegramFile(makeApiStub(), "fid");
      await vi.advanceTimersByTimeAsync(1000);

      await expect(downloadPromise).resolves.toEqual(
        expect.objectContaining({ filePath: "voice/sample.ogg" }),
      );
      expect(nodeFetchMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
