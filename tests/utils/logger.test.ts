import fs from "node:fs/promises";
import path from "node:path";
import { inspect } from "node:util";
import { HttpError } from "grammy";
import { describe, expect, it, vi } from "vitest";
import { setRuntimeMode } from "../../src/runtime/mode.js";
import { createTestHome } from "../helpers/test-environment.js";
import { defined } from "../helpers/defined.js";

async function createTempHome(): Promise<string> {
  return createTestHome("opencode-telegram-bot-logger-");
}

async function loadLoggerModule() {
  vi.resetModules();
  return import("../../src/utils/logger.js");
}

describe("utils/logger", () => {
  it("uses info level until LOG_LEVEL is loaded into env", async () => {
    const consoleLogMock = vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.stubEnv("LOG_LEVEL", "");

    const { logger, __resetLoggerForTests } = await loadLoggerModule();

    logger.debug("before env");
    expect(consoleLogMock).not.toHaveBeenCalled();

    vi.stubEnv("LOG_LEVEL", "debug");
    logger.debug("after env");

    expect(consoleLogMock).toHaveBeenCalledOnce();
    __resetLoggerForTests();
  });

  it("flushes buffered lines to the file through the public flushLogger", async () => {
    const tempHome = await createTempHome();
    const consoleLogMock = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const consoleWarnMock = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-11T12:34:56.000Z"));
    vi.stubEnv("LOG_LEVEL", "info");
    vi.stubEnv("OPENCODE_TELEGRAM_HOME", tempHome);
    setRuntimeMode("sources");

    const { initializeLogger, logger, flushLogger, __resetLoggerForTests } =
      await loadLoggerModule();

    await initializeLogger();
    logger.info("line before flush");
    logger.warn("second line");
    await flushLogger();

    const expectedPath = path.join(tempHome, "logs", `bot-2026-04-11_12-34-56_${process.pid}.log`);
    const content = await fs.readFile(expectedPath, "utf-8");
    expect(content).toContain("[INFO] line before flush");
    expect(content).toContain("[WARN] second line");
    expect(consoleLogMock).toHaveBeenCalledTimes(1);
    expect(consoleWarnMock).toHaveBeenCalledTimes(1);

    __resetLoggerForTests();
  });

  it("writes one log file per launch in sources mode", async () => {
    const tempHome = await createTempHome();
    const consoleLogMock = vi.spyOn(console, "log").mockImplementation(() => undefined);

    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-11T12:34:56.000Z"));
    vi.stubEnv("LOG_LEVEL", "info");
    vi.stubEnv("OPENCODE_TELEGRAM_HOME", tempHome);
    setRuntimeMode("sources");

    const {
      initializeLogger,
      logger,
      getLogFilePath,
      __flushLoggerForTests,
      __resetLoggerForTests,
    } = await loadLoggerModule();

    await initializeLogger();
    logger.info("sources log", { scope: "test" });
    await __flushLoggerForTests();

    const expectedPath = path.join(tempHome, "logs", `bot-2026-04-11_12-34-56_${process.pid}.log`);
    expect(getLogFilePath()).toBe(expectedPath);

    const content = await fs.readFile(expectedPath, "utf-8");
    expect(content).toContain("[INFO] sources log { scope: 'test' }");
    expect(consoleLogMock).toHaveBeenCalledOnce();

    __resetLoggerForTests();
  });

  it("reuses the same launch log file on repeated initialization in sources mode", async () => {
    const tempHome = await createTempHome();

    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-11T12:34:56.000Z"));
    vi.stubEnv("LOG_LEVEL", "info");
    vi.stubEnv("OPENCODE_TELEGRAM_HOME", tempHome);
    setRuntimeMode("sources");

    const {
      initializeLogger,
      getLogFilePath,
      logger,
      __flushLoggerForTests,
      __resetLoggerForTests,
    } = await loadLoggerModule();

    await initializeLogger();
    const firstPath = getLogFilePath();

    vi.setSystemTime(new Date("2026-04-11T12:35:01.000Z"));
    await initializeLogger();
    logger.info("same file");
    await __flushLoggerForTests();

    const secondPath = getLogFilePath();
    const logFiles = (await fs.readdir(path.join(tempHome, "logs"))).sort();

    expect(secondPath).toBe(firstPath);
    expect(logFiles).toEqual([`bot-2026-04-11_12-34-56_${process.pid}.log`]);

    __resetLoggerForTests();
  });

  it("writes installed mode logs into the daily file", async () => {
    const tempHome = await createTempHome();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-11T12:34:56.000Z"));
    vi.stubEnv("LOG_LEVEL", "info");
    vi.stubEnv("OPENCODE_TELEGRAM_HOME", tempHome);
    setRuntimeMode("installed");

    const {
      initializeLogger,
      logger,
      getLogFilePath,
      __flushLoggerForTests,
      __resetLoggerForTests,
    } = await loadLoggerModule();

    await initializeLogger();
    logger.info("first line");
    logger.warn("second line");
    await __flushLoggerForTests();

    const expectedPath = path.join(tempHome, "logs", "bot-2026-04-11.log");
    expect(getLogFilePath()).toBe(expectedPath);

    const content = await fs.readFile(expectedPath, "utf-8");
    expect(content).toContain("[INFO] first line");
    expect(content).toContain("[WARN] second line");

    __resetLoggerForTests();
  });

  it("rotates installed mode logs when the date changes", async () => {
    const tempHome = await createTempHome();
    const logsDirPath = path.join(tempHome, "logs");

    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-11T23:59:59.000Z"));
    vi.stubEnv("LOG_LEVEL", "info");
    vi.stubEnv("LOG_RETENTION", "10");
    vi.stubEnv("OPENCODE_TELEGRAM_HOME", tempHome);
    setRuntimeMode("installed");

    const {
      initializeLogger,
      logger,
      getLogFilePath,
      __flushLoggerForTests,
      __resetLoggerForTests,
    } = await loadLoggerModule();

    await initializeLogger();
    logger.info("before midnight");
    await __flushLoggerForTests();

    const firstPath = path.join(logsDirPath, "bot-2026-04-11.log");
    expect(getLogFilePath()).toBe(firstPath);

    vi.setSystemTime(new Date("2026-04-12T00:00:01.000Z"));
    logger.info("after midnight");
    logger.warn("same new day");
    await __flushLoggerForTests();

    const secondPath = path.join(logsDirPath, "bot-2026-04-12.log");
    expect(getLogFilePath()).toBe(secondPath);

    const firstContent = await fs.readFile(firstPath, "utf-8");
    const secondContent = await fs.readFile(secondPath, "utf-8");
    const logFiles = (await fs.readdir(logsDirPath)).sort();

    expect(firstContent).toContain("[INFO] before midnight");
    expect(firstContent).not.toContain("after midnight");
    expect(secondContent).toContain("[INFO] after midnight");
    expect(secondContent).toContain("[WARN] same new day");
    expect(logFiles).toEqual(["bot-2026-04-11.log", "bot-2026-04-12.log"]);

    __resetLoggerForTests();
  });

  it("cleans up old installed logs after date rotation", async () => {
    const tempHome = await createTempHome();
    const logsDirPath = path.join(tempHome, "logs");

    await fs.mkdir(logsDirPath, { recursive: true });
    await Promise.all([
      fs.writeFile(path.join(logsDirPath, "bot-2026-04-09.log"), "old\n"),
      fs.writeFile(path.join(logsDirPath, "bot-2026-04-10.log"), "old\n"),
      fs.writeFile(path.join(logsDirPath, "notes.txt"), "keep\n"),
    ]);

    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-11T23:59:59.000Z"));
    vi.stubEnv("LOG_LEVEL", "info");
    vi.stubEnv("LOG_RETENTION", "2");
    vi.stubEnv("OPENCODE_TELEGRAM_HOME", tempHome);
    setRuntimeMode("installed");

    const { initializeLogger, logger, __flushLoggerForTests, __resetLoggerForTests } =
      await loadLoggerModule();

    await initializeLogger();
    logger.info("before midnight");
    await __flushLoggerForTests();

    vi.setSystemTime(new Date("2026-04-12T00:00:01.000Z"));
    logger.info("after midnight");
    await __flushLoggerForTests();

    const remainingFiles = (await fs.readdir(logsDirPath)).sort();
    expect(remainingFiles).toEqual(["bot-2026-04-11.log", "bot-2026-04-12.log", "notes.txt"]);

    __resetLoggerForTests();
  });

  it("keeps only the latest launch log files in sources mode", async () => {
    const tempHome = await createTempHome();
    const logsDirPath = path.join(tempHome, "logs");

    await fs.mkdir(logsDirPath, { recursive: true });
    await Promise.all([
      fs.writeFile(path.join(logsDirPath, "bot-2026-04-08_01-00-00_1.log"), "old\n"),
      fs.writeFile(path.join(logsDirPath, "bot-2026-04-09_01-00-00_1.log"), "old\n"),
      fs.writeFile(path.join(logsDirPath, "bot-2026-04-10_01-00-00_1.log"), "old\n"),
      fs.writeFile(path.join(logsDirPath, "custom.log"), "keep\n"),
    ]);

    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-11T12:34:56.000Z"));
    vi.stubEnv("LOG_RETENTION", "2");
    vi.stubEnv("OPENCODE_TELEGRAM_HOME", tempHome);
    setRuntimeMode("sources");

    const { initializeLogger, __flushLoggerForTests, __resetLoggerForTests } =
      await loadLoggerModule();

    await initializeLogger();
    await __flushLoggerForTests();

    const remainingFiles = (await fs.readdir(logsDirPath)).sort();
    expect(remainingFiles).toEqual([
      `bot-2026-04-10_01-00-00_1.log`,
      `bot-2026-04-11_12-34-56_${process.pid}.log`,
      "custom.log",
    ]);

    __resetLoggerForTests();
  });

  it("keeps only the latest daily log files in installed mode", async () => {
    const tempHome = await createTempHome();
    const logsDirPath = path.join(tempHome, "logs");

    await fs.mkdir(logsDirPath, { recursive: true });
    await Promise.all([
      fs.writeFile(path.join(logsDirPath, "bot-2026-04-08.log"), "old\n"),
      fs.writeFile(path.join(logsDirPath, "bot-2026-04-09.log"), "old\n"),
      fs.writeFile(path.join(logsDirPath, "bot-2026-04-10.log"), "old\n"),
      fs.writeFile(path.join(logsDirPath, "notes.txt"), "keep\n"),
    ]);

    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-11T12:34:56.000Z"));
    vi.stubEnv("LOG_RETENTION", "2");
    vi.stubEnv("OPENCODE_TELEGRAM_HOME", tempHome);
    setRuntimeMode("installed");

    const { initializeLogger, __flushLoggerForTests, __resetLoggerForTests } =
      await loadLoggerModule();

    await initializeLogger();
    await __flushLoggerForTests();

    const remainingFiles = (await fs.readdir(logsDirPath)).sort();
    expect(remainingFiles).toEqual(["bot-2026-04-10.log", "bot-2026-04-11.log", "notes.txt"]);

    __resetLoggerForTests();
  });

  it("keeps file logging but stops console writes after an EPIPE", async () => {
    const tempHome = await createTempHome();
    const consoleLogMock = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const consoleWarnMock = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const consoleErrorMock = vi.spyOn(console, "error").mockImplementation(() => undefined);

    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-11T12:34:56.000Z"));
    vi.stubEnv("LOG_LEVEL", "info");
    vi.stubEnv("OPENCODE_TELEGRAM_HOME", tempHome);
    setRuntimeMode("sources");

    const { initializeLogger, logger, flushLogger, __resetLoggerForTests } =
      await loadLoggerModule();

    await initializeLogger();
    logger.info("before pipe break");
    process.stderr.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
    logger.warn("after pipe break");
    logger.error("still logging to file");
    await flushLogger();

    const expectedPath = path.join(tempHome, "logs", `bot-2026-04-11_12-34-56_${process.pid}.log`);
    const content = await fs.readFile(expectedPath, "utf-8");
    expect(content).toContain("[INFO] before pipe break");
    expect(content).toContain("[WARN] after pipe break");
    expect(content).toContain("[ERROR] still logging to file");
    expect(consoleLogMock).toHaveBeenCalledTimes(1);
    expect(consoleWarnMock).not.toHaveBeenCalled();
    expect(consoleErrorMock).not.toHaveBeenCalled();

    __resetLoggerForTests();
    consoleLogMock.mockRestore();
    consoleWarnMock.mockRestore();
    consoleErrorMock.mockRestore();
  });

  it("re-throws non-EPIPE errors and does not mark console as broken", async () => {
    const tempHome = await createTempHome();
    const consoleLogMock = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const consoleWarnMock = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const consoleErrorMock = vi.spyOn(console, "error").mockImplementation(() => undefined);

    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-11T12:34:56.000Z"));
    vi.stubEnv("LOG_LEVEL", "info");
    vi.stubEnv("OPENCODE_TELEGRAM_HOME", tempHome);
    setRuntimeMode("sources");

    const { initializeLogger, logger, __resetLoggerForTests } =
      await loadLoggerModule();

    await initializeLogger();
    logger.info("before non-EPIPE");

    // Emit a non-EPIPE error (EIO)
    const eioError = Object.assign(new Error("write EIO"), { code: "EIO" });
    let thrown = false;
    try {
      process.stderr.emit("error", eioError);
    } catch (e) {
      thrown = true;
      expect(e).toBe(eioError);
    }

    expect(thrown).toBe(true);

    // Console should NOT be marked as broken
    logger.warn("after non-EPIPE");
    await expect(consoleWarnMock).toHaveBeenCalled();

    __resetLoggerForTests();
    consoleLogMock.mockRestore();
    consoleWarnMock.mockRestore();
    consoleErrorMock.mockRestore();
  });

  it("reportLoggerInternalError does not write to stderr after EPIPE", async () => {
    const tempHome = await createTempHome();
    const consoleErrorMock = vi.spyOn(console, "error").mockImplementation(() => undefined);

    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-11T12:34:56.000Z"));
    vi.stubEnv("LOG_LEVEL", "info");
    vi.stubEnv("OPENCODE_TELEGRAM_HOME", tempHome);
    setRuntimeMode("sources");

    const { initializeLogger, logger, flushLogger, __resetLoggerForTests } =
      await loadLoggerModule();

    await initializeLogger();
    logger.info("before pipe break");
    process.stderr.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));

    // Logger error after EPIPE should not write to stderr (console is broken)
    logger.error("after pipe break - logger error");
    await flushLogger();

    // Console.error should not have been called after EPIPE
    expect(consoleErrorMock).not.toHaveBeenCalled();

    __resetLoggerForTests();
    consoleErrorMock.mockRestore();
  });

  it("masks raw strings, Error stacks and nested diagnostics in console and file logs", async () => {
    const token = "123456789:synthetic_LoggerTokenForTests";
    vi.stubEnv("TELEGRAM_BOT_TOKEN", token);
    vi.stubEnv("OPENCODE_TELEGRAM_HOME", await createTempHome());
    vi.stubEnv("FORCE_COLOR", "0");
    setRuntimeMode("sources");
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { initializeLogger, logger, flushLogger, getLogFilePath, __resetLoggerForTests } =
      await loadLoggerModule();
    try {
      await initializeLogger();
      const error = new Error(
        `request to https://telegram.example.test/bot${token}/getUpdates failed: ECONNREFUSED`,
      );
      const nested = { taskId: "test-task", errors: [new HttpError("getUpdates failed", error)] };
      const cycle = { nested, self: {} };
      cycle.self = cycle;
      logger.error("Bare token:", token);
      logger.error("Network failure:", error);
      logger.error("Task failure:", cycle);
      logger.error("Custom inspection:", { [inspect.custom]: () => `token: ${token}` });
      await flushLogger();

      const file = await fs.readFile(defined(getLogFilePath() ?? undefined), "utf-8");
      for (const output of [consoleError.mock.calls.flat().join("\n"), file]) {
        expect(output).not.toContain(token);
        expect(output).toContain("Bare token: ***");
        expect(output).toContain(
          "https://telegram.example.test/bot***/getUpdates failed: ECONNREFUSED",
        );
        expect(output).toContain("test-task");
        expect(output).toContain("[Circular");
        expect(output).toContain("Custom inspection: token: ***");
      }
      expect(error.message).toContain(token);
    } finally {
      __resetLoggerForTests();
      consoleError.mockRestore();
    }
  });

  it("keeps console formatting and masks the final expanded string", async () => {
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { logger } = await loadLoggerModule();
    vi.stubEnv("LOG_LEVEL", "info");
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "synthetic-token");
    try {
      logger.warn("formatted %s %d %%", "synthetic-token", 42);
      logger.warn("ordinary %s %d %%", "word", 42);
      expect(consoleWarn.mock.calls).toEqual([
        [expect.stringMatching(/\[WARN\] formatted \*\*\* 42 %$/)],
        [expect.stringMatching(/\[WARN\] ordinary word 42 %$/)],
      ]);
    } finally {
      consoleWarn.mockRestore();
    }
  });

  it("masks internal log setup failures on stderr", async () => {
    const token = "synthetic-log-token";
    const tempHome = await createTempHome();
    await fs.writeFile(path.join(tempHome, "logs"), "");
    vi.stubEnv("OPENCODE_TELEGRAM_HOME", tempHome);
    vi.stubEnv("TELEGRAM_BOT_TOKEN", token);
    setRuntimeMode("sources");
    const { initializeLogger, __resetLoggerForTests } = await loadLoggerModule();
    const mkdir = vi.spyOn(fs, "mkdir").mockRejectedValueOnce(new Error(`EACCES: ${token}`));
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      await initializeLogger();
      expect(stderr).toHaveBeenCalledWith(
        expect.stringContaining("[LOGGER] Failed to initialize file logging"),
      );
      expect(stderr.mock.calls.flat().join("\n")).toContain("EACCES: ***");
      expect(stderr.mock.calls.flat().join("\n")).not.toContain(token);
    } finally {
      __resetLoggerForTests();
      mkdir.mockRestore();
      stderr.mockRestore();
    }
  });
});
