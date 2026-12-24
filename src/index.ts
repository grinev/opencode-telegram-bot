import { resolveRuntimeMode, setRuntimeMode } from "./runtime/mode.js";
import { getUnsupportedNodeVersionMessage } from "./runtime/node-version.js";
import { redactTelegramBotToken } from "./utils/telegram-token-redaction.js";

const EXIT_RUNTIME_ERROR = 1;
const EXIT_INVALID_ARGS = 2;
const LOG_FLUSH_TIMEOUT_MS = 1000;

async function main(): Promise<void> {
  const unsupportedNodeVersion = getUnsupportedNodeVersionMessage();

  if (unsupportedNodeVersion) {
    process.stderr.write(`${redactTelegramBotToken(unsupportedNodeVersion)}\n`);
    process.exit(EXIT_RUNTIME_ERROR);
    return;
  }

  const modeResult = resolveRuntimeMode({
    defaultMode: "sources",
    argv: process.argv.slice(2),
  });

  if (modeResult.error) {
    process.stderr.write(`${redactTelegramBotToken(modeResult.error)}\n`);
    process.exit(EXIT_INVALID_ARGS);
    return;
  }

  setRuntimeMode(modeResult.mode);

  const { initializeLogger } = await import("./utils/logger.js");
  await initializeLogger();

  const { startBotApp } = await import("./app/bootstrap/start-bot-app.js");
  await startBotApp();
}

void main().catch(async (error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(redactTelegramBotToken(`Failed to start bot: ${message}\n`));

  // The file log is initialized by now; give buffered lines a bounded chance
  // to reach the file before the exit. A failed flush must not defeat the exit.
  const { flushLogger } = await import("./utils/logger.js");
  await Promise.race([
    flushLogger().catch(() => {}),
    new Promise<void>((resolve) => setTimeout(resolve, LOG_FLUSH_TIMEOUT_MS)),
  ]);
  process.exit(EXIT_RUNTIME_ERROR);
});
