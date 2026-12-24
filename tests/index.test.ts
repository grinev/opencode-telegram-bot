import { expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  initializeLogger: vi.fn(),
  flushLogger: vi.fn(),
  startBotApp: vi.fn(),
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("../src/utils/logger.js", () => mocks);
vi.mock("../src/app/bootstrap/start-bot-app.js", () => ({ startBotApp: mocks.startBotApp }));

it("masks a source entry-point startup failure before printing it to stderr", async () => {
  const token = "123456789:synthetic_StartupTokenForTests";
  vi.stubEnv("TELEGRAM_BOT_TOKEN", token);
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
  mocks.flushLogger.mockResolvedValueOnce(undefined);
  mocks.startBotApp.mockRejectedValueOnce(
    new Error(`request to https://telegram.example.test/bot${token}/getMe failed`),
  );

  await import("../src/index.js");
  await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));

  expect(stderr).toHaveBeenCalledExactlyOnceWith(
    "Failed to start bot: request to https://telegram.example.test/bot***/getMe failed\n",
  );
  expect(mocks.flushLogger).toHaveBeenCalledOnce();
});
