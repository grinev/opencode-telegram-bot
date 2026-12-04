import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Context } from "grammy";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

const flushPendingPromptMock = vi.hoisted(() => vi.fn());

vi.mock("../../../src/bot/handlers/message-merger.js", () => ({
  flushPendingPrompt: flushPendingPromptMock,
  __resetMessageMergerForTests: vi.fn(),
}));

import {
  handleDocumentMessage,
  type DocumentHandlerDeps,
} from "../../../src/bot/handlers/document-handler.js";

vi.mock("../../../src/app/services/document-extractor-service.js", () => ({
  isDocExtractorConfigured: vi.fn(),
  extractDocument: vi.fn(),
}));
import { t } from "../../../src/i18n/index.js";
import { isDocExtractorConfigured } from "../../../src/app/services/document-extractor-service.js";
import { MAX_FILE_SIZE_BYTES } from "../../../src/app/services/file-download-service.js";
import { MAX_QUEUED_MEDIA_BYTES, promptQueue } from "../../../src/app/managers/prompt-queue-manager.js";
import { foregroundSessionState } from "../../../src/app/managers/foreground-session-state-manager.js";
import * as settingsStore from "../../../src/app/stores/settings-store.js";

function createDocumentContext(overrides: Partial<Context["message"]> = {}): {
  ctx: Context;
  replyMock: ReturnType<typeof vi.fn>;
} {
  const replyMock = vi.fn().mockResolvedValue({ message_id: 101 });

  const ctx = {
    chat: { id: 777 },
    message: {
      document: {
        file_id: "doc-file-id",
        file_unique_id: "unique-id",
        file_name: "test.txt",
        mime_type: "text/plain",
        file_size: 1024,
      },
      caption: "",
      ...overrides,
    },
    reply: replyMock,
    api: {
      getFile: vi.fn().mockResolvedValue({
        file_path: "documents/test.txt",
        file_size: 1024,
      }),
    },
  } as unknown as Context;

  return { ctx, replyMock };
}

function createDocumentDeps(overrides: Partial<DocumentHandlerDeps> = {}): {
  deps: DocumentHandlerDeps;
  processPromptMock: ReturnType<typeof vi.fn>;
  downloadMock: ReturnType<typeof vi.fn>;
  getCapabilitiesMock: ReturnType<typeof vi.fn>;
  getStoredModelMock: ReturnType<typeof vi.fn>;
} {
  const processPromptMock = vi.fn().mockResolvedValue(true);
  const downloadMock = vi.fn().mockResolvedValue({
    buffer: Buffer.from("file content here"),
    filePath: "documents/test.txt",
  });
  const getCapabilitiesMock = vi.fn().mockResolvedValue({
    input: { pdf: true, image: true },
  });
  const getStoredModelMock = vi.fn().mockReturnValue({
    providerID: "test-provider",
    modelID: "test-model",
  });

  const deps: DocumentHandlerDeps = {
    bot: {} as DocumentHandlerDeps["bot"],
    ensureEventSubscription: vi.fn().mockResolvedValue(undefined),
    downloadFile: downloadMock,
    getModelCapabilities: getCapabilitiesMock,
    getStoredModel: getStoredModelMock,
    processPrompt: (ctx, input, promptDeps) =>
      input.fileParts.length > 0
        ? processPromptMock(ctx, input.text, promptDeps, input.fileParts)
        : processPromptMock(ctx, input.text, promptDeps),
    ...overrides,
  };

  return { deps, processPromptMock, downloadMock, getCapabilitiesMock, getStoredModelMock };
}

describe("bot/handlers/document", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    flushPendingPromptMock.mockClear();
    promptQueue.__resetForTests();
    foregroundSessionState.__resetForTests();
  });

  it("rejects oversized queued image documents before downloading", async () => {
    vi.spyOn(settingsStore, "getPromptQueueMode").mockReturnValue("queue");
    foregroundSessionState.markBusy("session-1", "/repo");
    const { ctx } = createDocumentContext({
      document: {
        file_id: "image-file-id",
        file_unique_id: "image-unique-id",
        file_name: "image.png",
        mime_type: "image/png",
        file_size: MAX_QUEUED_MEDIA_BYTES + 1,
      },
    });
    const { deps, downloadMock, processPromptMock } = createDocumentDeps();

    await handleDocumentMessage(ctx, deps);

    expect(downloadMock).not.toHaveBeenCalled();
    expect(processPromptMock).not.toHaveBeenCalled();
    expect(promptQueue.mediaSize()).toBe(0);
  });

  it("rejects oversized queued PDFs before downloading", async () => {
    vi.spyOn(settingsStore, "getPromptQueueMode").mockReturnValue("queue");
    foregroundSessionState.markBusy("session-1", "/repo");
    const { ctx } = createDocumentContext({
      document: {
        file_id: "pdf-file-id",
        file_unique_id: "pdf-unique-id",
        file_name: "large.pdf",
        mime_type: "application/pdf",
        file_size: MAX_QUEUED_MEDIA_BYTES + 1,
      },
    });
    const { deps, downloadMock, processPromptMock } = createDocumentDeps();

    await handleDocumentMessage(ctx, deps);

    expect(downloadMock).not.toHaveBeenCalled();
    expect(processPromptMock).not.toHaveBeenCalled();
    expect(promptQueue.mediaSize()).toBe(0);
  });

  it("rejects queued documents with an unknown media size", async () => {
    vi.spyOn(settingsStore, "getPromptQueueMode").mockReturnValue("queue");
    foregroundSessionState.markBusy("session-1", "/repo");
    const { ctx } = createDocumentContext({
      document: {
        file_id: "unknown-file-id",
        file_unique_id: "unknown-unique-id",
        file_name: "unknown.png",
        mime_type: "image/png",
      },
    });
    const { deps, downloadMock } = createDocumentDeps();

    await handleDocumentMessage(ctx, deps);

    expect(downloadMock).not.toHaveBeenCalled();
    expect(promptQueue.mediaSize()).toBe(0);
  });

  describe("text files", () => {
    it("reserves raw source bytes when a text file is queued", async () => {
      vi.spyOn(settingsStore, "getPromptQueueMode").mockReturnValue("queue");
      foregroundSessionState.markBusy("session-1", "/repo");
      const { ctx } = createDocumentContext();
      const { deps, downloadMock, processPromptMock } = createDocumentDeps();

      await handleDocumentMessage(ctx, deps);

      expect(downloadMock).toHaveBeenCalledOnce();
      expect(processPromptMock).not.toHaveBeenCalled();
      expect(promptQueue.list()).toEqual([
        expect.objectContaining({
          mediaBytes: 1024,
        }),
      ]);
      expect(promptQueue.mediaSize()).toBe(1024);
    });

    it("downloads and sends text file content as prompt", async () => {
      const { ctx, replyMock } = createDocumentContext();
      const { deps, processPromptMock, downloadMock } = createDocumentDeps();

      await handleDocumentMessage(ctx, deps);

      expect(flushPendingPromptMock).toHaveBeenCalledWith(777);
      expect(replyMock).toHaveBeenCalledWith(t("bot.file_downloading"));
      expect(downloadMock).toHaveBeenCalled();
      expect(processPromptMock).toHaveBeenCalledWith(
        ctx,
        "--- Content of test.txt ---\nfile content here\n--- End of file ---\n\n",
        deps,
      );
    });

    it("includes caption in prompt after file content", async () => {
      const { ctx } = createDocumentContext({ caption: "Please review this file" });
      const { deps, processPromptMock } = createDocumentDeps();

      await handleDocumentMessage(ctx, deps);

      expect(processPromptMock).toHaveBeenCalledWith(
        ctx,
        expect.stringContaining("Please review this file"),
        deps,
      );
    });

    it("rejects text file larger than limit", async () => {
      const { ctx, replyMock } = createDocumentContext({
        document: {
          file_id: "doc-file-id",
          file_unique_id: "unique-id",
          file_name: "large.txt",
          mime_type: "text/plain",
          file_size: 200 * 1024, // 200KB
        },
      });
      const { deps, processPromptMock, downloadMock } = createDocumentDeps();

      await handleDocumentMessage(ctx, deps);

      expect(replyMock).toHaveBeenCalledWith(t("bot.text_file_too_large", { maxSizeKb: "100" }));
      expect(downloadMock).not.toHaveBeenCalled();
      expect(processPromptMock).not.toHaveBeenCalled();
    });

    it("rejects text file whose actual bytes exceed the limit despite metadata", async () => {
      const { ctx, replyMock } = createDocumentContext({
        document: {
          file_id: "doc-file-id",
          file_unique_id: "unique-id",
          file_name: "lying.txt",
          mime_type: "text/plain",
          file_size: 500,
        },
      });
      const { deps, processPromptMock, downloadMock } = createDocumentDeps();
      downloadMock.mockResolvedValueOnce({
        buffer: Buffer.alloc(200 * 1024, "x"),
        filePath: "documents/lying.txt",
      });

      await handleDocumentMessage(ctx, deps);

      expect(replyMock).toHaveBeenCalledWith(t("bot.text_file_too_large", { maxSizeKb: "100" }));
      expect(processPromptMock).not.toHaveBeenCalled();
    });

    it("accepts application/json as text file", async () => {
      const { ctx, replyMock } = createDocumentContext({
        document: {
          file_id: "doc-file-id",
          file_unique_id: "unique-id",
          file_name: "config.json",
          mime_type: "application/json",
          file_size: 500,
        },
      });
      const { deps, processPromptMock } = createDocumentDeps();

      await handleDocumentMessage(ctx, deps);

      expect(replyMock).toHaveBeenCalledWith(t("bot.file_downloading"));
      expect(processPromptMock).toHaveBeenCalled();
    });

    it("accepts application/xml as text file", async () => {
      const { ctx, replyMock } = createDocumentContext({
        document: {
          file_id: "doc-file-id",
          file_unique_id: "unique-id",
          file_name: "data.xml",
          mime_type: "application/xml",
          file_size: 500,
        },
      });
      const { deps, processPromptMock } = createDocumentDeps();

      await handleDocumentMessage(ctx, deps);

      expect(replyMock).toHaveBeenCalledWith(t("bot.file_downloading"));
      expect(processPromptMock).toHaveBeenCalled();
    });

    it("accepts application/javascript as text file", async () => {
      const { ctx, replyMock } = createDocumentContext({
        document: {
          file_id: "doc-file-id",
          file_unique_id: "unique-id",
          file_name: "script.js",
          mime_type: "application/javascript",
          file_size: 500,
        },
      });
      const { deps, processPromptMock } = createDocumentDeps();

      await handleDocumentMessage(ctx, deps);

      expect(replyMock).toHaveBeenCalledWith(t("bot.file_downloading"));
      expect(processPromptMock).toHaveBeenCalled();
    });
  });

  describe("PDF files", () => {
    it("downloads and sends PDF when model supports it", async () => {
      const { ctx, replyMock } = createDocumentContext({
        document: {
          file_id: "pdf-file-id",
          file_unique_id: "pdf-unique-id",
          file_name: "document.pdf",
          mime_type: "application/pdf",
          file_size: 5000,
        },
      });
      const { deps, processPromptMock, downloadMock } = createDocumentDeps();

      await handleDocumentMessage(ctx, deps);

      expect(replyMock).toHaveBeenCalledWith(t("bot.file_downloading"));
      expect(downloadMock).toHaveBeenCalled();
      expect(processPromptMock).toHaveBeenCalledWith(
        ctx,
        "",
        deps,
        expect.arrayContaining([
          expect.objectContaining({ type: "file", mime: "application/pdf" }),
        ]),
      );
    });

    it("shows error when model does not support PDF", async () => {
      const { ctx, replyMock } = createDocumentContext({
        document: {
          file_id: "pdf-file-id",
          file_unique_id: "pdf-unique-id",
          file_name: "document.pdf",
          mime_type: "application/pdf",
          file_size: 5000,
        },
      });
      const { deps, processPromptMock } = createDocumentDeps({
        getModelCapabilities: vi.fn().mockResolvedValue({
          input: { pdf: false },
        }),
      });

      await handleDocumentMessage(ctx, deps);

      expect(replyMock).toHaveBeenCalledWith(t("bot.model_no_pdf"));
      expect(processPromptMock).not.toHaveBeenCalled();
    });

    it("sends caption-only when model does not support PDF but caption exists", async () => {
      const { ctx } = createDocumentContext({
        document: {
          file_id: "pdf-file-id",
          file_unique_id: "pdf-unique-id",
          file_name: "document.pdf",
          mime_type: "application/pdf",
          file_size: 5000,
        },
        caption: "Summarize this document",
      });
      const { deps, processPromptMock } = createDocumentDeps({
        getModelCapabilities: vi.fn().mockResolvedValue({
          input: { pdf: false },
        }),
      });

      await handleDocumentMessage(ctx, deps);

      expect(processPromptMock).toHaveBeenCalledWith(ctx, "Summarize this document", deps);
    });
  });

  describe("image files", () => {
    it("downloads and sends image documents when model supports images", async () => {
      const { ctx, replyMock } = createDocumentContext({
        document: {
          file_id: "image-file-id",
          file_unique_id: "image-unique-id",
          file_name: "photo.png",
          mime_type: "image/png",
          file_size: 5000,
        },
        caption: "Describe this image",
      });
      const { deps, processPromptMock, downloadMock } = createDocumentDeps();

      await handleDocumentMessage(ctx, deps);

      expect(replyMock).toHaveBeenCalledWith(t("bot.file_downloading"));
      expect(downloadMock).toHaveBeenCalled();
      expect(processPromptMock).toHaveBeenCalledWith(
        ctx,
        "Describe this image",
        deps,
        expect.arrayContaining([
          expect.objectContaining({
            type: "file",
            mime: "image/png",
            filename: "photo.png",
            url: expect.stringMatching(/^data:image\/png;base64,/),
          }),
        ]),
      );
    });

    it("shows error when model does not support images", async () => {
      const { ctx, replyMock } = createDocumentContext({
        document: {
          file_id: "image-file-id",
          file_unique_id: "image-unique-id",
          file_name: "photo.png",
          mime_type: "image/png",
          file_size: 5000,
        },
      });
      const { deps, processPromptMock, downloadMock } = createDocumentDeps({
        getModelCapabilities: vi.fn().mockResolvedValue({
          input: { image: false },
        }),
      });

      await handleDocumentMessage(ctx, deps);

      expect(replyMock).toHaveBeenCalledWith(t("bot.photo_model_no_image"));
      expect(downloadMock).not.toHaveBeenCalled();
      expect(processPromptMock).not.toHaveBeenCalled();
    });

    it("sends caption-only when model does not support images but caption exists", async () => {
      const { ctx } = createDocumentContext({
        document: {
          file_id: "image-file-id",
          file_unique_id: "image-unique-id",
          file_name: "photo.png",
          mime_type: "image/png",
          file_size: 5000,
        },
        caption: "Describe this image",
      });
      const { deps, processPromptMock, downloadMock } = createDocumentDeps({
        getModelCapabilities: vi.fn().mockResolvedValue({
          input: { image: false },
        }),
      });

      await handleDocumentMessage(ctx, deps);

      expect(downloadMock).not.toHaveBeenCalled();
      expect(processPromptMock).toHaveBeenCalledWith(ctx, "Describe this image", deps);
    });
  });

  describe("document extraction via DOC_EXTRACTOR_URL", () => {
    beforeEach(() => {
      vi.mocked(isDocExtractorConfigured).mockReturnValue(true);
    });

    it("extracts and sends PDF text when model does not support PDF and extractor is configured", async () => {
      const { ctx, replyMock } = createDocumentContext({
        document: {
          file_id: "pdf-file-id",
          file_unique_id: "pdf-unique-id",
          file_name: "document.pdf",
          mime_type: "application/pdf",
          file_size: 5000,
        },
      });
      const { deps, processPromptMock, downloadMock } = createDocumentDeps({
        getModelCapabilities: vi.fn().mockResolvedValue({
          input: { pdf: false },
        }),
      });

      const { extractDocument: extractDoc } = await import("../../../src/app/services/document-extractor-service.js");
      vi.mocked(extractDoc).mockResolvedValue({ text: "Extracted PDF content" });

      await handleDocumentMessage(ctx, deps);

      expect(replyMock).toHaveBeenCalledWith(t("bot.file_downloading"));
      expect(downloadMock).toHaveBeenCalled();
      expect(extractDoc).toHaveBeenCalledWith(
        expect.any(Buffer),
        "application/pdf",
        "document.pdf",
      );
      expect(processPromptMock).toHaveBeenCalledWith(
        ctx,
        expect.stringContaining("Extracted PDF content"),
        deps,
      );
    });

    it("rejects extracted text larger than the text file limit", async () => {
      const { ctx, replyMock } = createDocumentContext({
        document: {
          file_id: "pdf-file-id",
          file_unique_id: "pdf-unique-id",
          file_name: "huge.pdf",
          mime_type: "application/pdf",
          file_size: 5000,
        },
      });
      const { deps, processPromptMock } = createDocumentDeps({
        getModelCapabilities: vi.fn().mockResolvedValue({
          input: { pdf: false },
        }),
      });

      const { extractDocument: extractDoc } = await import("../../../src/app/services/document-extractor-service.js");
      vi.mocked(extractDoc).mockResolvedValue({ text: "x".repeat(200 * 1024) });

      await handleDocumentMessage(ctx, deps);

      expect(replyMock).toHaveBeenCalledWith(t("bot.text_file_too_large", { maxSizeKb: "100" }));
      expect(processPromptMock).not.toHaveBeenCalled();
    });

    it("extracts DOCX when model does not support PDF input", async () => {
      const { ctx } = createDocumentContext({
        document: {
          file_id: "docx-file-id",
          file_unique_id: "docx-unique-id",
          file_name: "report.docx",
          mime_type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
          file_size: 5000,
        },
      });
      const { deps, processPromptMock } = createDocumentDeps({
        getModelCapabilities: vi.fn().mockResolvedValue({
          input: { pdf: false },
        }),
      });

      const { extractDocument: extractDoc } = await import("../../../src/app/services/document-extractor-service.js");
      vi.mocked(extractDoc).mockResolvedValue({ text: "DOCX content" });

      await handleDocumentMessage(ctx, deps);

      expect(extractDoc).toHaveBeenCalledWith(
        expect.any(Buffer),
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "report.docx",
      );
      expect(processPromptMock).toHaveBeenCalledWith(
        ctx,
        expect.stringContaining("DOCX content"),
        deps,
      );
    });

    it("shows extraction error and falls back to caption", async () => {
      const { ctx, replyMock } = createDocumentContext({
        document: {
          file_id: "pdf-file-id",
          file_unique_id: "pdf-unique-id",
          file_name: "document.pdf",
          mime_type: "application/pdf",
          file_size: 5000,
        },
        caption: "Summarize this",
      });
      const { deps, processPromptMock } = createDocumentDeps({
        getModelCapabilities: vi.fn().mockResolvedValue({
          input: { pdf: false },
        }),
      });

      const { extractDocument: extractDoc } = await import("../../../src/app/services/document-extractor-service.js");
      vi.mocked(extractDoc).mockRejectedValue(new Error("API unreachable"));

      await handleDocumentMessage(ctx, deps);

      expect(replyMock).toHaveBeenCalledWith(t("bot.document_extraction_error"));
      expect(processPromptMock).toHaveBeenCalledWith(ctx, "Summarize this", deps);
    });

    it("shows extraction error without fallback when no caption", async () => {
      const { ctx, replyMock } = createDocumentContext({
        document: {
          file_id: "pdf-file-id",
          file_unique_id: "pdf-unique-id",
          file_name: "document.pdf",
          mime_type: "application/pdf",
          file_size: 5000,
        },
        caption: "",
      });
      const { deps, processPromptMock } = createDocumentDeps({
        getModelCapabilities: vi.fn().mockResolvedValue({
          input: { pdf: false },
        }),
      });

      const { extractDocument: extractDoc } = await import("../../../src/app/services/document-extractor-service.js");
      vi.mocked(extractDoc).mockRejectedValue(new Error("API unreachable"));

      await handleDocumentMessage(ctx, deps);

      expect(replyMock).toHaveBeenCalledWith(t("bot.document_extraction_error"));
      expect(processPromptMock).not.toHaveBeenCalled();
    });

    it("shows model_no_pdf when extractor is not configured", async () => {
      vi.mocked(isDocExtractorConfigured).mockReturnValue(false);

      const { ctx, replyMock } = createDocumentContext({
        document: {
          file_id: "pdf-file-id",
          file_unique_id: "pdf-unique-id",
          file_name: "document.pdf",
          mime_type: "application/pdf",
          file_size: 5000,
        },
        caption: "Summarize",
      });
      const { deps, processPromptMock } = createDocumentDeps({
        getModelCapabilities: vi.fn().mockResolvedValue({
          input: { pdf: false },
        }),
      });

      await handleDocumentMessage(ctx, deps);

      expect(replyMock).toHaveBeenCalledWith(t("bot.model_no_pdf"));
      expect(processPromptMock).toHaveBeenCalledWith(ctx, "Summarize", deps);
    });
  });

  describe("binary files", () => {
    it.each([
      ["archive.zip", "application/zip", ".zip"],
      ["../project.DVP", "application/octet-stream", ".dvp"],
      ["project.dpa", "text/plain", ".dpa"],
      [undefined, "application/x-zip-compressed", ".zip"],
    ])("stages %s unchanged and passes a local path instead of a file part", async (name, mime, ext) => {
      const home = await mkdtemp(join(tmpdir(), "tg-binary-test-"));
      vi.stubEnv("OPENCODE_TELEGRAM_HOME", home);
      try {
        const bytes = Buffer.from([0x50, 0x4b, 0x00, 0xff]);
        const { ctx } = createDocumentContext({
          document: {
            file_id: "binary-file-id",
            file_unique_id: "binary-unique-id",
            ...(name === undefined ? {} : { file_name: name }),
            mime_type: mime,
            file_size: bytes.length,
          },
          caption: "Inspect this file",
        });
        const { deps, downloadMock, processPromptMock, getCapabilitiesMock } = createDocumentDeps();
        downloadMock.mockResolvedValueOnce({ buffer: bytes, filePath: "telegram-file-path" });

        await handleDocumentMessage(ctx, deps);

        expect(getCapabilitiesMock).not.toHaveBeenCalled();
        expect(processPromptMock).toHaveBeenCalledWith(ctx, expect.any(String), deps);
        const prompt = String(processPromptMock.mock.calls[0]?.[1]);
        expect(prompt).toContain("Inspect this file");
        expect(prompt).toContain(JSON.stringify(name || `file${ext}`));
        const reference = prompt.match(/^Local path: (.+)\.$/m)?.[1];
        expect(reference).toBeDefined();
        const filePath: string = JSON.parse(reference!);
        expect(dirname(dirname(filePath))).toBe(join(home, "run", "incoming-uploads"));
        expect(basename(filePath)).toBe(`file${ext}`);
        expect(await readFile(filePath)).toEqual(bytes);
        if (process.platform !== "win32") {
          expect((await stat(filePath)).mode & 0o777).toBe(0o600);
        }
      } finally {
        vi.unstubAllEnvs();
        await rm(home, { recursive: true, force: true });
      }
    });

    it("rejects over-limit ZIPs before requesting a Telegram download", async () => {
      const { ctx, replyMock } = createDocumentContext({
        document: {
          file_id: "binary-file-id",
          file_unique_id: "binary-unique-id",
          file_name: "archive.zip",
          file_size: MAX_FILE_SIZE_BYTES + 1,
        },
      });
      const { deps, downloadMock, processPromptMock } = createDocumentDeps();

      await handleDocumentMessage(ctx, deps);

      expect(replyMock).toHaveBeenCalledWith(t("bot.file_too_large", { maxSizeMb: 20 }));
      expect(downloadMock).not.toHaveBeenCalled();
      expect(processPromptMock).not.toHaveBeenCalled();
    });

    it("does not forward a binary whose actual bytes exceed the limit", async () => {
      const { ctx, replyMock } = createDocumentContext({
        document: {
          file_id: "binary-file-id",
          file_unique_id: "binary-unique-id",
          file_name: "archive.zip",
          file_size: 1,
        },
      });
      const { deps, downloadMock, processPromptMock } = createDocumentDeps();
      downloadMock.mockResolvedValueOnce({ buffer: Buffer.alloc(MAX_FILE_SIZE_BYTES + 1) });

      await handleDocumentMessage(ctx, deps);

      expect(replyMock).toHaveBeenCalledWith(t("bot.file_download_error"));
      expect(processPromptMock).not.toHaveBeenCalled();
    });
  });

  describe("unsupported file types", () => {
    it("shows error for unsupported MIME types", async () => {
      const { ctx, replyMock } = createDocumentContext({
        document: {
          file_id: "rar-file-id",
          file_unique_id: "rar-unique-id",
          file_name: "archive.rar",
          mime_type: "application/vnd.rar",
          file_size: 5000,
        },
      });
      const { deps, processPromptMock, downloadMock } = createDocumentDeps();

      await handleDocumentMessage(ctx, deps);

      expect(replyMock).toHaveBeenCalledWith(t("bot.file_type_unsupported"));
      expect(downloadMock).not.toHaveBeenCalled();
      expect(processPromptMock).not.toHaveBeenCalled();
    });
  });

  describe("error handling", () => {
    it("shows download error when file download fails", async () => {
      const { ctx, replyMock } = createDocumentContext();
      const { deps } = createDocumentDeps({
        downloadFile: vi.fn().mockRejectedValue(new Error("Network error")),
      });

      await handleDocumentMessage(ctx, deps);

      expect(replyMock).toHaveBeenCalledWith(t("bot.file_download_error"));
    });
  });

  describe("missing document", () => {
    it("returns early when no document in message", async () => {
      const ctx = { chat: { id: 777 }, message: {} } as unknown as Context;
      const { deps, processPromptMock } = createDocumentDeps();

      await handleDocumentMessage(ctx, deps);

      expect(processPromptMock).not.toHaveBeenCalled();
    });
  });
});
