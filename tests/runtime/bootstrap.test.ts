import fs from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import dotenv from "dotenv";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildEnvFileContent,
  ensureRuntimeConfigForStart,
  getWizardServerVersionDefault,
  pickServerPassword,
  validateRuntimeEnvValues,
} from "../../src/runtime/bootstrap.js";
import { t } from "../../src/i18n/index.js";
import { setRuntimeMode } from "../../src/runtime/mode.js";
import { createTestHome } from "../helpers/test-environment.js";

const ENV_EXAMPLE_CONTENT = fs.readFileSync(path.resolve(process.cwd(), ".env.example"), "utf-8");

describe("runtime/bootstrap", () => {
  it("validates required runtime env values", () => {
    const result = validateRuntimeEnvValues({
      TELEGRAM_BOT_TOKEN: "123456:abcdef",
      TELEGRAM_ALLOWED_USER_ID: "123456789",
      OPENCODE_MODEL_PROVIDER: "opencode",
      OPENCODE_MODEL_ID: "big-pickle",
    });

    expect(result).toEqual({ isValid: true });
  });

  it("fails validation when required model values are missing", () => {
    const result = validateRuntimeEnvValues({
      TELEGRAM_BOT_TOKEN: "123456:abcdef",
      TELEGRAM_ALLOWED_USER_ID: "123456789",
    });

    expect(result.isValid).toBe(false);
    expect(result.reason).toContain("OPENCODE_MODEL_PROVIDER");
  });

  it("fails validation for invalid user id", () => {
    const result = validateRuntimeEnvValues({
      TELEGRAM_BOT_TOKEN: "123456:abcdef",
      TELEGRAM_ALLOWED_USER_ID: "0",
      OPENCODE_MODEL_PROVIDER: "opencode",
      OPENCODE_MODEL_ID: "big-pickle",
    });

    expect(result.isValid).toBe(false);
    expect(result.reason).toContain("TELEGRAM_ALLOWED_USER_ID");
  });

  it("falls back to flat updates when template is unavailable", () => {
    const existingContent = [
      "CUSTOM_FLAG=enabled",
      "BOT_LOCALE=en",
      "OPENCODE_SERVER_USERNAME=old-user",
      "OPENCODE_SERVER_PASSWORD=old-password",
      "TELEGRAM_BOT_TOKEN=old",
      "TELEGRAM_ALLOWED_USER_ID=1",
      "OPENCODE_API_URL=http://localhost:4096",
      "OPENCODE_MODEL_PROVIDER=old-provider",
      "OPENCODE_MODEL_ID=old-model",
      "",
    ].join("\n");

    const updated = buildEnvFileContent(existingContent, {
      BOT_LOCALE: "ru",
      TELEGRAM_BOT_TOKEN: "new-token:value",
      TELEGRAM_ALLOWED_USER_ID: "777",
      OPENCODE_SERVER_VERSION: "v1",
      OPENCODE_SERVER_USERNAME: "new-user",
      OPENCODE_MODEL_PROVIDER: "old-provider",
      OPENCODE_MODEL_ID: "old-model",
    });

    expect(updated).toContain("CUSTOM_FLAG=enabled");
    expect(updated).toContain("OPENCODE_SERVER_USERNAME=new-user");
    expect(updated).not.toContain("OPENCODE_SERVER_PASSWORD=");
    expect(updated).toContain("BOT_LOCALE=ru");
    expect(updated).toContain("TELEGRAM_BOT_TOKEN=new-token:value");
    expect(updated).toContain("TELEGRAM_ALLOWED_USER_ID=777");
    expect(updated).toContain("OPENCODE_SERVER_VERSION=v1");
    expect(updated).not.toContain("OPENCODE_API_URL=");
    expect(updated).toContain("OPENCODE_MODEL_PROVIDER=old-provider");
    expect(updated).toContain("OPENCODE_MODEL_ID=old-model");
  });

  it("builds env from template and keeps comments and section order", () => {
    const updated = buildEnvFileContent(
      "",
      {
        BOT_LOCALE: "ru",
        TELEGRAM_BOT_TOKEN: "token:value",
        TELEGRAM_ALLOWED_USER_ID: "42",
        OPENCODE_SERVER_VERSION: "v1",
        OPENCODE_SERVER_USERNAME: "opencode",
        OPENCODE_MODEL_PROVIDER: "opencode",
        OPENCODE_MODEL_ID: "big-pickle",
      },
      ENV_EXAMPLE_CONTENT,
    );

    expect(updated).toContain("# Telegram Bot Token (from @BotFather)");
    expect(updated).toContain("TELEGRAM_BOT_TOKEN=token:value");
    expect(updated).toContain("TELEGRAM_ALLOWED_USER_ID=42");
    expect(updated).toContain("# Telegram Proxy URL (optional)");
    expect(updated).toContain("# OPENCODE_API_URL=http://localhost:4096");
    expect(updated).toContain("OPENCODE_SERVER_USERNAME=opencode");
    expect(updated).toContain("# OPENCODE_SERVER_PASSWORD=");
    expect(updated).toContain("BOT_LOCALE=ru");

    expect(updated.indexOf("# Telegram Bot Token (from @BotFather)")).toBeLessThan(
      updated.indexOf("TELEGRAM_BOT_TOKEN=token:value"),
    );
    expect(updated.indexOf("# Bot locale: supported locale code (default: en)")).toBeLessThan(
      updated.indexOf("BOT_LOCALE=ru"),
    );
  });

  it("preserves existing values for template keys outside the wizard", () => {
    const existingContent = [
      "LOG_LEVEL=debug",
      "CUSTOM_FEATURE_FLAG=true",
      "OPEN_BROWSER_ROOTS=C:/Repos, D:/Work",
      "",
    ].join("\n");

    const updated = buildEnvFileContent(
      existingContent,
      {
        BOT_LOCALE: "en",
        TELEGRAM_BOT_TOKEN: "token:value",
        TELEGRAM_ALLOWED_USER_ID: "42",
        OPENCODE_SERVER_VERSION: "v1",
        OPENCODE_SERVER_USERNAME: "opencode",
        OPENCODE_MODEL_PROVIDER: "opencode",
        OPENCODE_MODEL_ID: "big-pickle",
      },
      ENV_EXAMPLE_CONTENT,
    );

    expect(updated).toContain("LOG_LEVEL=debug");
    expect(updated).toContain("CUSTOM_FEATURE_FLAG=true");
    expect(updated).toContain("OPEN_BROWSER_ROOTS=C:/Repos, D:/Work");
    expect(updated).not.toContain("# LOG_LEVEL=info");
    expect(updated).not.toContain("# OPEN_BROWSER_ROOTS=");
  });

  it.each([undefined, ENV_EXAMPLE_CONTENT])("preserves absent and explicitly empty folder filters on setup", (template) => {
    const values = {
      BOT_LOCALE: "en",
      TELEGRAM_BOT_TOKEN: "token:value",
      TELEGRAM_ALLOWED_USER_ID: "42",
      OPENCODE_SERVER_VERSION: "v1",
      OPENCODE_SERVER_USERNAME: "opencode",
      OPENCODE_MODEL_PROVIDER: "opencode",
      OPENCODE_MODEL_ID: "big-pickle",
    } as const;
    const legacy = "PROJECTS_EXCLUDED_PATHS=/legacy\n";
    const old = dotenv.parse(buildEnvFileContent(legacy, values, template));
    const optedOut = dotenv.parse(buildEnvFileContent(`${legacy}PROJECT_FOLDERS_EXCLUDE=\n`, values, template));
    expect(old.PROJECTS_EXCLUDED_PATHS).toBe("/legacy");
    expect(old.PROJECT_FOLDERS_EXCLUDE).toBeUndefined();
    expect(optedOut.PROJECT_FOLDERS_EXCLUDE).toBe("");
  });

  it("writes the OpenCode server version chosen in the wizard", () => {
    const updated = buildEnvFileContent(
      ["OPENCODE_SERVER_VERSION=v1", ""].join("\n"),
      {
        BOT_LOCALE: "en",
        TELEGRAM_BOT_TOKEN: "token:value",
        TELEGRAM_ALLOWED_USER_ID: "42",
        OPENCODE_SERVER_VERSION: "v2",
        OPENCODE_SERVER_USERNAME: "opencode",
        OPENCODE_SERVER_PASSWORD: "service-password",
        OPENCODE_MODEL_PROVIDER: "opencode",
        OPENCODE_MODEL_ID: "big-pickle",
      },
      ENV_EXAMPLE_CONTENT,
    );

    expect(updated).toContain("OPENCODE_SERVER_VERSION=v2");
    expect(updated).not.toContain("OPENCODE_SERVER_VERSION=v1");
    expect(updated).toContain("OPENCODE_SERVER_PASSWORD=service-password");
  });

  it("offers V2 on a first setup and the saved version on a re-run", () => {
    expect(getWizardServerVersionDefault(null)).toBe("v2");
    expect(getWizardServerVersionDefault("OPENCODE_SERVER_VERSION=v2\n")).toBe("v2");
    expect(getWizardServerVersionDefault("OPENCODE_SERVER_VERSION=v1\n")).toBe("v1");
    expect(getWizardServerVersionDefault("TELEGRAM_BOT_TOKEN=token:value\n")).toBe("v1");
  });

  it("keeps the saved server password when the answer is empty", () => {
    expect(pickServerPassword("", "saved-password")).toBe("saved-password");
    expect(pickServerPassword("new-password", "saved-password")).toBe("new-password");
    expect(pickServerPassword("", undefined)).toBeUndefined();
  });

  it("keeps optional template placeholders when wizard clears previous optional values", () => {
    const existingContent = [
      "OPENCODE_API_URL=https://example.com",
      "OPENCODE_SERVER_PASSWORD=old-password",
      "",
    ].join("\n");

    const updated = buildEnvFileContent(
      existingContent,
      {
        BOT_LOCALE: "en",
        TELEGRAM_BOT_TOKEN: "token:value",
        TELEGRAM_ALLOWED_USER_ID: "42",
        OPENCODE_SERVER_VERSION: "v1",
        OPENCODE_SERVER_USERNAME: "opencode",
        OPENCODE_MODEL_PROVIDER: "opencode",
        OPENCODE_MODEL_ID: "big-pickle",
      },
      ENV_EXAMPLE_CONTENT,
    );

    expect(updated).toContain("# OPENCODE_API_URL=http://localhost:4096");
    expect(updated).toContain("# OPENCODE_SERVER_PASSWORD=");
    expect(updated).not.toContain("OPENCODE_API_URL=https://example.com");
    expect(updated).not.toContain("OPENCODE_SERVER_PASSWORD=old-password");
  });

  it("appends custom existing keys after the template", () => {
    const existingContent = ["CUSTOM_FLAG=enabled", "ANOTHER_CUSTOM=1", "LOG_LEVEL=debug", ""].join(
      "\n",
    );

    const updated = buildEnvFileContent(
      existingContent,
      {
        BOT_LOCALE: "en",
        TELEGRAM_BOT_TOKEN: "token:value",
        TELEGRAM_ALLOWED_USER_ID: "42",
        OPENCODE_SERVER_VERSION: "v1",
        OPENCODE_SERVER_USERNAME: "opencode",
        OPENCODE_MODEL_PROVIDER: "opencode",
        OPENCODE_MODEL_ID: "big-pickle",
      },
      ENV_EXAMPLE_CONTENT,
    );

    expect(updated).toContain("LOG_LEVEL=debug");
    expect(updated).toContain("CUSTOM_FLAG=enabled");
    expect(updated).toContain("ANOTHER_CUSTOM=1");
    expect(updated.lastIndexOf("# TTS_VOICE=alloy")).toBeLessThan(
      updated.lastIndexOf("CUSTOM_FLAG=enabled"),
    );
    expect(updated.trimEnd().endsWith("ANOTHER_CUSTOM=1")).toBe(true);
  });
});

describe("runtime/bootstrap installed configuration", () => {
  let tempHome: string;
  let stdinTtyDescriptor: PropertyDescriptor | undefined;
  let stdoutTtyDescriptor: PropertyDescriptor | undefined;

  beforeEach(async () => {
    tempHome = await createTestHome("opencode-telegram-bootstrap-");
    stdinTtyDescriptor = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    stdoutTtyDescriptor = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: false });
    Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: false });
    vi.stubEnv("OPENCODE_TELEGRAM_HOME", tempHome);
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "123456:process-token");
    vi.stubEnv("TELEGRAM_ALLOWED_USER_ID", "123456789");
    vi.stubEnv("OPENCODE_MODEL_PROVIDER", "process-provider");
    vi.stubEnv("OPENCODE_MODEL_ID", "process-model");
    vi.stubEnv("OPENCODE_API_URL", "");
    vi.stubEnv("BOT_LOCALE", "en");
    setRuntimeMode("installed");
  });

  afterEach(async () => {
    if (stdinTtyDescriptor) {
      Object.defineProperty(process.stdin, "isTTY", stdinTtyDescriptor);
    } else {
      Reflect.deleteProperty(process.stdin, "isTTY");
    }
    if (stdoutTtyDescriptor) {
      Object.defineProperty(process.stdout, "isTTY", stdoutTtyDescriptor);
    } else {
      Reflect.deleteProperty(process.stdout, "isTTY");
    }
    vi.unstubAllEnvs();
    delete process.env.OPENCODE_TELEGRAM_RUNTIME_MODE;
    await rm(tempHome, { recursive: true, force: true });
  });

  it("accepts required values from process.env without an .env file", async () => {
    await ensureRuntimeConfigForStart();

    expect(fs.existsSync(path.join(tempHome, ".env"))).toBe(false);
    expect(fs.existsSync(path.join(tempHome, "settings.json"))).toBe(false);
  });

  it("fails installed startup on invalid project folder config instead of opening the wizard", async () => {
    vi.stubEnv("PROJECT_FOLDERS_EXCLUDE", undefined);
    vi.stubEnv("BOT_LOCALE", undefined);
    await writeFile(path.join(tempHome, ".env"), "BOT_LOCALE=ru\nPROJECT_FOLDERS_EXCLUDE=relative\n");
    await expect(ensureRuntimeConfigForStart()).rejects.toThrow(
      t("config.project_folder_invalid_path", { variable: "PROJECT_FOLDERS_EXCLUDE", path: "relative" }, "ru"),
    );
    vi.stubEnv("PROJECT_FOLDERS_EXCLUDE", "");
    await expect(ensureRuntimeConfigForStart()).resolves.toBeUndefined();
  });

  it("merges .env values with process.env taking precedence", async () => {
    delete process.env.OPENCODE_MODEL_PROVIDER;
    delete process.env.OPENCODE_MODEL_ID;
    await writeFile(
      path.join(tempHome, ".env"),
      [
        "TELEGRAM_BOT_TOKEN=",
        "TELEGRAM_ALLOWED_USER_ID=invalid",
        "OPENCODE_MODEL_PROVIDER=file-provider",
        "OPENCODE_MODEL_ID=file-model",
        "",
      ].join("\n"),
      "utf-8",
    );

    await ensureRuntimeConfigForStart();

    expect(fs.existsSync(path.join(tempHome, "settings.json"))).toBe(false);
  });

  it("rejects an invalid process.env value even when .env is valid", async () => {
    vi.stubEnv("TELEGRAM_ALLOWED_USER_ID", "invalid");
    await writeFile(
      path.join(tempHome, ".env"),
      [
        "TELEGRAM_BOT_TOKEN=123456:file-token",
        "TELEGRAM_ALLOWED_USER_ID=42",
        "OPENCODE_MODEL_PROVIDER=file-provider",
        "OPENCODE_MODEL_ID=file-model",
        "",
      ].join("\n"),
      "utf-8",
    );

    await expect(ensureRuntimeConfigForStart()).rejects.toThrow(
      "Interactive wizard requires a TTY terminal",
    );
    expect(fs.existsSync(path.join(tempHome, "settings.json"))).toBe(false);
  });

  it("does not create settings.json when a readable backup exists", async () => {
    const backupPath = path.join(tempHome, "settings.json.bak");
    const backupContent = JSON.stringify({ currentProject: "proj-1" });
    await writeFile(backupPath, backupContent, "utf-8");

    await ensureRuntimeConfigForStart();

    expect(fs.existsSync(path.join(tempHome, "settings.json"))).toBe(false);
    await expect(readFile(backupPath, "utf-8")).resolves.toBe(backupContent);
  });

  it("does not create settings.json when the backup is unreadable", async () => {
    const backupPath = path.join(tempHome, "settings.json.bak");
    const backupContent = '{"currentProject":';
    await writeFile(backupPath, backupContent, "utf-8");

    await ensureRuntimeConfigForStart();

    expect(fs.existsSync(path.join(tempHome, "settings.json"))).toBe(false);
    await expect(readFile(backupPath, "utf-8")).resolves.toBe(backupContent);
  });

  it("wizard saved copy names the env file and not settings.json", () => {
    const message = t("runtime.wizard.saved", { envPath: path.join(tempHome, ".env") });

    expect(message).toContain(path.join(tempHome, ".env"));
    expect(message).not.toMatch(/settings\.json/);
  });

  it("masks the wizard token in the saved diagnostic without changing the saved token", async () => {
    const token = "123456789:synthetic_WizardTokenForTests";
    Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: true });
    Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: true });
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const visibleAnswers = ["en", "42", "v1", "", ""];
    const hiddenAnswers = [token, ""];
    vi.doMock("node:readline", () => ({
      default: {
        createInterface: () => ({
          question: (_prompt: string, callback: (answer: string) => void) => {
            queueMicrotask(() => callback(hiddenAnswers.shift() ?? ""));
          },
          close: vi.fn(),
        }),
      },
    }));
    vi.doMock("node:readline/promises", () => ({
      createInterface: () => ({
        question: async () => visibleAnswers.shift(),
        close: vi.fn(),
      }),
    }));
    // Inject a token-bearing saved-path diagnostic without using ':' in a real filesystem path.
    vi.doMock("../../src/i18n/index.js", async (importOriginal) => {
      const actual = await importOriginal<typeof import("../../src/i18n/index.js")>();
      const translate: typeof actual.t = (key, ...args) =>
        key === "runtime.wizard.saved" ? `Configuration saved: ${token}\n` : actual.t(key, ...args);
      return { ...actual, t: translate };
    });
    try {
      vi.resetModules();
      const { runConfigWizardCommand } = await import("../../src/runtime/bootstrap.js");
      await runConfigWizardCommand();

      expect(stdout).toHaveBeenCalledWith("Configuration saved: ***\n");
      expect(stdout.mock.calls.flat().join("\n")).not.toContain(token);
      const saved = dotenv.parse(await readFile(path.join(tempHome, ".env"), "utf-8"));
      expect(saved.TELEGRAM_BOT_TOKEN).toBe(token);
    } finally {
      vi.doUnmock("node:readline");
      vi.doUnmock("node:readline/promises");
      vi.doUnmock("../../src/i18n/index.js");
    }
  });
});
