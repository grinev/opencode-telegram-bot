import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readProjectFolderConfig } from "../src/runtime/project-folder-config.js";

async function loadConfigModule() {
  vi.resetModules();
  return import("../src/config.js");
}

async function loadOpencodeEnvResolvers() {
  const module = await loadConfigModule();
  return {
    resolveOpencodeServerMode: module.resolveOpencodeServerMode,
    resolveOpencodeApiUrl: module.resolveOpencodeApiUrl,
  };
}

async function loadConfig() {
  const module = await loadConfigModule();
  return module.config;
}

beforeEach(() => {
  vi.stubEnv("OPENCODE_SERVER_MODE", "");
});

describe("project folder environment", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("reads a trimmed list of absolute or home-relative paths in server syntax", async () => {
    vi.stubEnv("PROJECT_FOLDERS_INCLUDE", " ~/work, ,/missing/repo,C:/Missing,");
    vi.stubEnv("PROJECT_FOLDERS_EXCLUDE", "~,\\\\server\\share\\private");
    vi.stubEnv("PROJECTS_EXCLUDED_PATHS", "/legacy");
    const config = await loadConfig();
    expect(config.projectFolders.include).toEqual([path.join(os.homedir(), "work"), "/missing/repo", "C:/Missing"]);
    expect(config.projectFolders.exclude).toEqual([os.homedir(), "\\\\server\\share\\private"]);
    expect(config.bot.excludedProjectPaths).toEqual([]);
  });

  it("retains the legacy exclusions only when the new variable is absent", async () => {
    vi.stubEnv("PROJECTS_EXCLUDED_PATHS", "/legacy");
    vi.stubEnv("PROJECT_FOLDERS_EXCLUDE", undefined);
    expect((await loadConfig()).bot.excludedProjectPaths).toEqual(["/legacy"]);
    vi.stubEnv("PROJECT_FOLDERS_EXCLUDE", "");
    expect((await loadConfig()).bot.excludedProjectPaths).toEqual([]);
  });

  it.each([
    ["PROJECT_FOLDERS_INCLUDE", "C:drive-relative"],
    ["PROJECT_FOLDERS_EXCLUDE", "../relative"],
  ] as const)("rejects an invalid path in %s during configuration parsing", (variable, entry) => {
    expect(() => readProjectFolderConfig({ [variable]: `/valid,${entry}` }, "en")).toThrow(
      `${variable}: ${entry}`,
    );
  });
});

describe("opencode server mode", () => {
  beforeEach(() => {
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "test-telegram-token");
    vi.stubEnv("TELEGRAM_ALLOWED_USER_ID", "123456789");
    vi.stubEnv("OPENCODE_MODEL_PROVIDER", "test-provider");
    vi.stubEnv("OPENCODE_MODEL_ID", "test-model");
    vi.stubEnv("OPENCODE_SERVER_VERSION", "v2");
    vi.stubEnv("OPENCODE_API_URL", "");
    vi.stubEnv("OPENCODE_SERVER_MODE", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    delete process.env.OPENCODE_SERVER_MODE;
    delete process.env.OPENCODE_SERVER_VERSION;
    delete process.env.OPENCODE_API_URL;
    delete process.env.OPENCODE_SERVER_PASSWORD;
  });

  it("treats an unset or empty V2 mode as service and keeps the default URL", async () => {
    const config = await loadConfig();

    expect(config.opencode.serverMode).toBe("service");
    expect(config.opencode.apiUrl).toBe("http://127.0.0.1:49374");
  });

  it("treats whitespace-only mode as service", async () => {
    vi.stubEnv("OPENCODE_SERVER_MODE", "   ");

    const config = await loadConfig();

    expect(config.opencode.serverMode).toBe("service");
  });

  it("accepts standalone when the URL is explicit", async () => {
    vi.stubEnv("OPENCODE_SERVER_MODE", "Standalone");
    vi.stubEnv("OPENCODE_API_URL", "http://127.0.0.1:4097");

    const config = await loadConfig();

    expect(config.opencode.serverMode).toBe("standalone");
    expect(config.opencode.apiUrl).toBe("http://127.0.0.1:4097");
  });

  it("refuses standalone without an explicit URL and does not mention a password", async () => {
    vi.stubEnv("OPENCODE_SERVER_PASSWORD", "secret-password");
    const { resolveOpencodeApiUrl } = await loadOpencodeEnvResolvers();

    expect(() => resolveOpencodeApiUrl("v2", "standalone")).toThrow(/OPENCODE_API_URL/);
    try {
      resolveOpencodeApiUrl("v2", "standalone");
    } catch (error) {
      expect(String(error)).not.toContain("secret-password");
    }
  });

  it("refuses an unknown V2 mode instead of falling through to service", async () => {
    vi.stubEnv("OPENCODE_SERVER_PASSWORD", "secret-password");
    const { resolveOpencodeServerMode } = await loadOpencodeEnvResolvers();
    vi.stubEnv("OPENCODE_SERVER_MODE", "banana");

    expect(() => resolveOpencodeServerMode("v2")).toThrow(/OPENCODE_SERVER_MODE/);
    try {
      resolveOpencodeServerMode("v2");
    } catch (error) {
      const message = String(error);
      expect(message).not.toContain("secret-password");
      expect(message).not.toContain("banana");
    }
  });

  it("ignores an unknown mode on V1 and keeps the V1 URL default", async () => {
    vi.stubEnv("OPENCODE_SERVER_VERSION", "v1");
    vi.stubEnv("OPENCODE_SERVER_MODE", "banana");

    const config = await loadConfig();

    expect(config.opencode.serverVersion).toBe("v1");
    expect(config.opencode.serverMode).toBe("service");
    expect(config.opencode.apiUrl).toBe("http://localhost:4096");
  });
});

describe("TTS response format", () => {
  beforeEach(() => {
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "test-telegram-token");
    vi.stubEnv("TELEGRAM_ALLOWED_USER_ID", "123456789");
    vi.stubEnv("OPENCODE_MODEL_PROVIDER", "test-provider");
    vi.stubEnv("OPENCODE_MODEL_ID", "test-model");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    [" WaV ", "wav"],
    ["mp3", "mp3"],
    ["", "mp3"],
    ["flac", "mp3"],
  ])("reads TTS_RESPONSE_FORMAT=%j as %s", async (value, expected) => {
    vi.stubEnv("TTS_RESPONSE_FORMAT", value);

    const config = await loadConfig();

    expect(config.tts.responseFormat).toBe(expected);
  });
});

describe("config boolean env parsing", () => {
  beforeEach(() => {
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "test-telegram-token");
    vi.stubEnv("TELEGRAM_ALLOWED_USER_ID", "123456789");
    vi.stubEnv("OPENCODE_MODEL_PROVIDER", "test-provider");
    vi.stubEnv("OPENCODE_MODEL_ID", "test-model");
    vi.stubEnv("OPENCODE_AUTO_RESTART_ENABLED", "");
    vi.stubEnv("OPENCODE_MONITOR_INTERVAL_SEC", "");
  });

  it("tracks background sessions by default", async () => {
    vi.stubEnv("TRACK_BACKGROUND_SESSIONS", "");

    const config = await loadConfig();

    expect(config.bot.trackBackgroundSessions).toBe(true);
  });

  it("parses falsy values for background session tracking", async () => {
    vi.stubEnv("TRACK_BACKGROUND_SESSIONS", "off");

    const config = await loadConfig();

    expect(config.bot.trackBackgroundSessions).toBe(false);
  });

  it("falls back to enabled background session tracking on invalid value", async () => {
    vi.stubEnv("TRACK_BACKGROUND_SESSIONS", "banana");

    const config = await loadConfig();

    expect(config.bot.trackBackgroundSessions).toBe(true);
  });

  it("uses markdown as default message format mode", async () => {
    vi.stubEnv("MESSAGE_FORMAT_MODE", "");

    const config = await loadConfig();

    expect(config.bot.messageFormatMode).toBe("markdown");
  });

  it("returns an empty list when PROJECTS_EXCLUDED_PATHS is not set", async () => {
    vi.stubEnv("PROJECTS_EXCLUDED_PATHS", "");

    const config = await loadConfig();

    expect(config.bot.excludedProjectPaths).toEqual([]);
  });

  it("parses PROJECTS_EXCLUDED_PATHS as a comma-separated path list", async () => {
    vi.stubEnv(
      "PROJECTS_EXCLUDED_PATHS",
      "/home/user/repo-a,/home/user/repo-b,/home/user/repo-c",
    );

    const config = await loadConfig();

    expect(config.bot.excludedProjectPaths).toEqual([
      "/home/user/repo-a",
      "/home/user/repo-b",
      "/home/user/repo-c",
    ]);
  });

  it("trims whitespace and drops empty entries from PROJECTS_EXCLUDED_PATHS", async () => {
    vi.stubEnv("PROJECTS_EXCLUDED_PATHS", "  /home/user/repo-a , ,/home/user/repo-b  ");

    const config = await loadConfig();

    expect(config.bot.excludedProjectPaths).toEqual(["/home/user/repo-a", "/home/user/repo-b"]);
  });

  it("parses markdown message format mode", async () => {
    vi.stubEnv("MESSAGE_FORMAT_MODE", "MARKDOWN");

    const config = await loadConfig();

    expect(config.bot.messageFormatMode).toBe("markdown");
  });

  it("parses raw message format mode", async () => {
    vi.stubEnv("MESSAGE_FORMAT_MODE", "raw");

    const config = await loadConfig();

    expect(config.bot.messageFormatMode).toBe("raw");
  });

  it("falls back to markdown on invalid message format mode", async () => {
    vi.stubEnv("MESSAGE_FORMAT_MODE", "html");

    const config = await loadConfig();

    expect(config.bot.messageFormatMode).toBe("markdown");
  });

  it("returns an empty preset when INITIAL_SETTINGS_PRESET is not set", async () => {
    vi.stubEnv("INITIAL_SETTINGS_PRESET", "");

    const config = await loadConfig();

    expect(config.bot.initialSettingsPreset).toEqual({});
  });

  it("parses a valid INITIAL_SETTINGS_PRESET JSON object", async () => {
    vi.stubEnv(
      "INITIAL_SETTINGS_PRESET",
      '{"showAssistantRunFooter":false,"compactOutputMode":true}',
    );

    const config = await loadConfig();

    expect(config.bot.initialSettingsPreset).toEqual({
      showAssistantRunFooter: false,
      compactOutputMode: true,
    });
  });

  it("throws when INITIAL_SETTINGS_PRESET contains invalid JSON", async () => {
    const { parseInitialSettingsPreset } = await loadConfigModule();
    vi.stubEnv("INITIAL_SETTINGS_PRESET", "{not valid json}");

    expect(() => parseInitialSettingsPreset()).toThrow(/invalid JSON/);
  });

  it("throws when INITIAL_SETTINGS_PRESET is a JSON array", async () => {
    const { parseInitialSettingsPreset } = await loadConfigModule();
    vi.stubEnv("INITIAL_SETTINGS_PRESET", '["not","an","object"]');

    expect(() => parseInitialSettingsPreset()).toThrow(/must be a JSON object/);
  });

  it("throws when INITIAL_SETTINGS_PRESET is a JSON scalar", async () => {
    const { parseInitialSettingsPreset } = await loadConfigModule();
    vi.stubEnv("INITIAL_SETTINGS_PRESET", "true");

    expect(() => parseInitialSettingsPreset()).toThrow(/must be a JSON object/);
  });

  it("parses supported locale from BOT_LOCALE", async () => {
    vi.stubEnv("BOT_LOCALE", "fr");

    const config = await loadConfig();

    expect(config.bot.locale).toBe("fr");
  });

  it("normalizes regional locale tags", async () => {
    vi.stubEnv("BOT_LOCALE", "ru-RU");

    const config = await loadConfig();

    expect(config.bot.locale).toBe("ru");
  });

  it("falls back to default locale on unsupported value", async () => {
    vi.stubEnv("BOT_LOCALE", "xx");

    const config = await loadConfig();

    expect(config.bot.locale).toBe("en");
  });

  it("uses default task limit when TASK_LIMIT is missing", async () => {
    vi.stubEnv("TASK_LIMIT", "");

    const config = await loadConfig();

    expect(config.bot.taskLimit).toBe(10);
  });

  it("uses default scheduled task execution timeout when SCHEDULED_TASK_EXECUTION_TIMEOUT_MINUTES is missing", async () => {
    vi.stubEnv("SCHEDULED_TASK_EXECUTION_TIMEOUT_MINUTES", "");

    const config = await loadConfig();

    expect(config.bot.scheduledTaskExecutionTimeoutMinutes).toBe(120);
  });

  it("uses default bash tool display length when env is missing", async () => {
    vi.stubEnv("BASH_TOOL_DISPLAY_MAX_LENGTH", "");

    const config = await loadConfig();

    expect(config.bot.bashToolDisplayMaxLength).toBe(128);
  });

  it("parses BASH_TOOL_DISPLAY_MAX_LENGTH as a positive integer", async () => {
    vi.stubEnv("BASH_TOOL_DISPLAY_MAX_LENGTH", "256");

    const config = await loadConfig();

    expect(config.bot.bashToolDisplayMaxLength).toBe(256);
  });

  it("falls back to default bash tool display length on invalid value", async () => {
    vi.stubEnv("BASH_TOOL_DISPLAY_MAX_LENGTH", "zero");

    const config = await loadConfig();

    expect(config.bot.bashToolDisplayMaxLength).toBe(128);
  });

  it("parses TASK_LIMIT as a positive integer", async () => {
    vi.stubEnv("TASK_LIMIT", "25");

    const config = await loadConfig();

    expect(config.bot.taskLimit).toBe(25);
  });

  it("parses SCHEDULED_TASK_EXECUTION_TIMEOUT_MINUTES as a positive integer", async () => {
    vi.stubEnv("SCHEDULED_TASK_EXECUTION_TIMEOUT_MINUTES", "180");

    const config = await loadConfig();

    expect(config.bot.scheduledTaskExecutionTimeoutMinutes).toBe(180);
  });

  it("falls back to default task limit on invalid TASK_LIMIT", async () => {
    vi.stubEnv("TASK_LIMIT", "zero");

    const config = await loadConfig();

    expect(config.bot.taskLimit).toBe(10);
  });

  it("falls back to default scheduled task execution timeout on invalid value", async () => {
    vi.stubEnv("SCHEDULED_TASK_EXECUTION_TIMEOUT_MINUTES", "zero");

    const config = await loadConfig();

    expect(config.bot.scheduledTaskExecutionTimeoutMinutes).toBe(120);
  });

  it("uses disabled OpenCode auto-restart by default", async () => {
    const config = await loadConfig();

    expect(config.opencode.autoRestartEnabled).toBe(false);
  });

  it("parses OPENCODE_AUTO_RESTART_ENABLED as a boolean", async () => {
    vi.stubEnv("OPENCODE_AUTO_RESTART_ENABLED", "true");

    const config = await loadConfig();

    expect(config.opencode.autoRestartEnabled).toBe(true);
  });

  it("uses 300 seconds as default OpenCode monitor interval", async () => {
    const config = await loadConfig();

    expect(config.opencode.monitorIntervalSec).toBe(300);
  });

  it("parses OPENCODE_MONITOR_INTERVAL_SEC as a positive integer", async () => {
    vi.stubEnv("OPENCODE_MONITOR_INTERVAL_SEC", "600");

    const config = await loadConfig();

    expect(config.opencode.monitorIntervalSec).toBe(600);
  });

  it("falls back to default OpenCode monitor interval on invalid value", async () => {
    vi.stubEnv("OPENCODE_MONITOR_INTERVAL_SEC", "zero");

    const config = await loadConfig();

    expect(config.opencode.monitorIntervalSec).toBe(300);
  });

  it("keeps TTS credentials unset when dedicated vars are missing", async () => {
    vi.stubEnv("STT_API_URL", "https://api.openai.com/v1");
    vi.stubEnv("STT_API_KEY", "sk-test-key");
    vi.stubEnv("TTS_PROVIDER", "");
    vi.stubEnv("TTS_API_URL", "");
    vi.stubEnv("TTS_API_KEY", "");
    vi.stubEnv("TTS_MODEL", "");
    vi.stubEnv("TTS_VOICE", "");

    const config = await loadConfig();

    expect(config.tts.apiUrl).toBe("");
    expect(config.tts.apiKey).toBe("");
    expect(config.tts.model).toBe("gpt-4o-mini-tts");
    expect(config.tts.voice).toBe("alloy");
  });

  it("reads TTS_NOTE_PROMPT from the environment", async () => {
    vi.stubEnv("TTS_NOTE_PROMPT", "Keep the reply concise.");
    expect((await loadConfig()).tts.notePrompt).toBe("Keep the reply concise.");
    vi.stubEnv("TTS_NOTE_PROMPT", "false");
    expect((await loadConfig()).tts.notePrompt).toBe("false");
  });

  it("accepts ElevenLabs as a TTS provider", async () => {
    vi.stubEnv("TTS_PROVIDER", "elevenlabs");
    vi.stubEnv("TTS_API_URL", "https://api.elevenlabs.io/v1");
    vi.stubEnv("TTS_API_KEY", "xi-test-key");
    vi.stubEnv("TTS_MODEL", "eleven_flash_v2_5");
    vi.stubEnv("TTS_VOICE", "nPczCjzI2devNBz1zQrb");

    const config = await loadConfig();

    expect(config.tts.provider).toBe("elevenlabs");
    expect(config.tts.apiUrl).toBe("https://api.elevenlabs.io/v1");
    expect(config.tts.apiKey).toBe("xi-test-key");
    expect(config.tts.model).toBe("eleven_flash_v2_5");
    expect(config.tts.voice).toBe("nPczCjzI2devNBz1zQrb");
  });

  it("uses ElevenLabs defaults for ElevenLabs TTS", async () => {
    vi.stubEnv("TTS_PROVIDER", "elevenlabs");
    vi.stubEnv("TTS_MODEL", "");
    vi.stubEnv("TTS_VOICE", "");

    const config = await loadConfig();

    expect(config.tts.model).toBe("eleven_flash_v2_5");
    expect(config.tts.voice).toBe("21m00Tcm4TlvDq8ikWAM");
  });
});

describe("config telegram reverse-proxy", () => {
  beforeEach(() => {
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "test-telegram-token");
    vi.stubEnv("TELEGRAM_ALLOWED_USER_ID", "123456789");
    vi.stubEnv("OPENCODE_MODEL_PROVIDER", "test-provider");
    vi.stubEnv("OPENCODE_MODEL_ID", "test-model");
    delete process.env.TELEGRAM_PROXY_URL;
    delete process.env.TELEGRAM_API_ROOT;
    delete process.env.TELEGRAM_PROXY_SECRET;
    delete process.env.TELEGRAM_FORCE_IPV4;
  });

  // Drive buildTelegramConfig directly: re-importing the whole config module to
  // observe a top-level throw turned out to be flaky under vitest (the module
  // evaluation error propagates through the module loader rather than as a
  // simple promise rejection). The exported builder is the unit under test.
  async function loadBuilder() {
    const module = await import("../src/config.js");
    return module.buildTelegramConfig;
  }

  it("leaves apiRoot and proxySecret empty when neither env var is set", async () => {
    const buildTelegramConfig = await loadBuilder();
    const telegram = buildTelegramConfig();

    expect(telegram.apiRoot).toBe("");
    expect(telegram.proxySecret).toBe("");
  });

  it("disables forced IPv4 by default", async () => {
    const buildTelegramConfig = await loadBuilder();

    expect(buildTelegramConfig().forceIpv4).toBe(false);
  });

  it("parses TELEGRAM_FORCE_IPV4 as a boolean", async () => {
    vi.stubEnv("TELEGRAM_FORCE_IPV4", "true");
    const buildTelegramConfig = await loadBuilder();

    expect(buildTelegramConfig().forceIpv4).toBe(true);
  });

  it("allows TELEGRAM_FORCE_IPV4 together with reverse proxy settings", async () => {
    vi.stubEnv("TELEGRAM_API_ROOT", "https://tg-proxy.example.com");
    vi.stubEnv("TELEGRAM_PROXY_SECRET", "shared-secret");
    vi.stubEnv("TELEGRAM_FORCE_IPV4", "true");
    const buildTelegramConfig = await loadBuilder();

    const telegram = buildTelegramConfig();
    expect(telegram.apiRoot).toBe("https://tg-proxy.example.com");
    expect(telegram.proxySecret).toBe("shared-secret");
    expect(telegram.forceIpv4).toBe(true);
  });

  it("strips a trailing slash from TELEGRAM_API_ROOT", async () => {
    vi.stubEnv("TELEGRAM_API_ROOT", "https://tg-proxy.example.com/");
    const buildTelegramConfig = await loadBuilder();

    expect(buildTelegramConfig().apiRoot).toBe("https://tg-proxy.example.com");
  });

  it("strips multiple trailing slashes from TELEGRAM_API_ROOT", async () => {
    vi.stubEnv("TELEGRAM_API_ROOT", "https://tg-proxy.example.com///");
    const buildTelegramConfig = await loadBuilder();

    expect(buildTelegramConfig().apiRoot).toBe("https://tg-proxy.example.com");
  });

  it("preserves TELEGRAM_API_ROOT that has no trailing slash", async () => {
    vi.stubEnv("TELEGRAM_API_ROOT", "https://tg-proxy.example.com");
    const buildTelegramConfig = await loadBuilder();

    expect(buildTelegramConfig().apiRoot).toBe("https://tg-proxy.example.com");
  });

  it("accepts TELEGRAM_API_ROOT together with TELEGRAM_PROXY_SECRET", async () => {
    vi.stubEnv("TELEGRAM_API_ROOT", "https://tg-proxy.example.com");
    vi.stubEnv("TELEGRAM_PROXY_SECRET", "shared-secret");
    const buildTelegramConfig = await loadBuilder();

    const telegram = buildTelegramConfig();
    expect(telegram.apiRoot).toBe("https://tg-proxy.example.com");
    expect(telegram.proxySecret).toBe("shared-secret");
  });

  it("allows TELEGRAM_PROXY_URL alone without TELEGRAM_API_ROOT", async () => {
    vi.stubEnv("TELEGRAM_PROXY_URL", "socks5://forward.example.com:1080");
    const buildTelegramConfig = await loadBuilder();

    const telegram = buildTelegramConfig();
    expect(telegram.proxyUrl).toBe("socks5://forward.example.com:1080");
    expect(telegram.apiRoot).toBe("");
  });

  it("rejects TELEGRAM_PROXY_URL combined with TELEGRAM_API_ROOT", async () => {
    vi.stubEnv("TELEGRAM_PROXY_URL", "socks5://forward.example.com:1080");
    vi.stubEnv("TELEGRAM_API_ROOT", "https://tg-proxy.example.com");
    const buildTelegramConfig = await loadBuilder();

    expect(() => buildTelegramConfig()).toThrow(/cannot be used together/i);
  });

  it("rejects TELEGRAM_PROXY_SECRET without TELEGRAM_API_ROOT", async () => {
    vi.stubEnv("TELEGRAM_PROXY_SECRET", "shared-secret");
    const buildTelegramConfig = await loadBuilder();

    expect(() => buildTelegramConfig()).toThrow(/TELEGRAM_PROXY_SECRET requires TELEGRAM_API_ROOT/);
  });
});

describe("config OpenCode server version", () => {
  beforeEach(() => {
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "test-telegram-token");
    vi.stubEnv("TELEGRAM_ALLOWED_USER_ID", "123456789");
    vi.stubEnv("OPENCODE_MODEL_PROVIDER", "test-provider");
    vi.stubEnv("OPENCODE_MODEL_ID", "test-model");
    vi.stubEnv("OPENCODE_API_URL", "");
    vi.stubEnv("OPENCODE_SERVER_VERSION", "");
  });

  it("uses V1 and the V1 default URL when the version is not set", async () => {
    const config = await loadConfig();

    expect(config.opencode.serverVersion).toBe("v1");
    expect(config.opencode.apiUrl).toBe("http://localhost:4096");
  });

  it("uses the V2 default URL when V2 is selected", async () => {
    vi.stubEnv("OPENCODE_SERVER_VERSION", " V2 ");

    const config = await loadConfig();

    expect(config.opencode.serverVersion).toBe("v2");
    expect(config.opencode.apiUrl).toBe("http://127.0.0.1:49374");
  });

  it("keeps an explicit API URL whatever the version", async () => {
    vi.stubEnv("OPENCODE_SERVER_VERSION", "v2");
    vi.stubEnv("OPENCODE_API_URL", "http://127.0.0.1:4096");

    const config = await loadConfig();

    expect(config.opencode.apiUrl).toBe("http://127.0.0.1:4096");
  });

  it("falls back to V1 on an unrecognised version", async () => {
    vi.stubEnv("OPENCODE_SERVER_VERSION", "2");

    const config = await loadConfig();

    expect(config.opencode.serverVersion).toBe("v1");
  });
});

describe("config health port", () => {
  const inContainer = vi.fn(() => false);

  beforeEach(() => {
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "test-telegram-token");
    vi.stubEnv("TELEGRAM_ALLOWED_USER_ID", "123456789");
    vi.stubEnv("OPENCODE_MODEL_PROVIDER", "test-provider");
    vi.stubEnv("OPENCODE_MODEL_ID", "test-model");
    vi.stubEnv("BOT_HEALTH_PORT", "");
    inContainer.mockReturnValue(false);
    // Pinned so the result does not depend on a /.dockerenv on the test machine.
    vi.doMock("../src/runtime/container.js", () => ({ isContainerRuntime: inContainer }));
  });

  afterEach(() => {
    vi.doUnmock("../src/runtime/container.js");
  });

  it("is off by default outside a container", async () => {
    const config = await loadConfig();

    expect(config.health.port).toBe(0);
  });

  it("defaults to 3100 in a container", async () => {
    inContainer.mockReturnValue(true);

    const config = await loadConfig();

    expect(config.health.port).toBe(3100);
  });

  it("keeps 0 as disabled in a container", async () => {
    inContainer.mockReturnValue(true);
    vi.stubEnv("BOT_HEALTH_PORT", "0");

    const config = await loadConfig();

    expect(config.health.port).toBe(0);
  });

  it("treats a port above 65535 as unset", async () => {
    vi.stubEnv("BOT_HEALTH_PORT", "65536");

    expect((await loadConfig()).health.port).toBe(0);

    inContainer.mockReturnValue(true);
    expect((await loadConfig()).health.port).toBe(3100);
  });

  it("uses a valid explicit port", async () => {
    vi.stubEnv("BOT_HEALTH_PORT", "65535");

    const config = await loadConfig();

    expect(config.health.port).toBe(65535);
  });
});
