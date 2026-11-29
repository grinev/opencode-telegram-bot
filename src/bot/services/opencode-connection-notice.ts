import type { AppContainer } from "../../app/bootstrap/app-container.js";
import { opencodeServerVersion, probeOpencodeServer } from "../../opencode/client.js";
import type { OpenCodeConnectionStatus } from "../keyboards/keyboard-manager.js";

export async function readOpenCodeConnection(
  { opencodeReadyLifecycle }: Pick<AppContainer, "opencodeReadyLifecycle">,
): Promise<OpenCodeConnectionStatus> {
  const checkedAt = performance.now();
  const revision = opencodeReadyLifecycle.connectionRevision;
  const probe = await probeOpencodeServer(opencodeServerVersion);
  const connection = probe.kind === "found" && revision === opencodeReadyLifecycle.connectionRevision
    ? { revision, pid: probe.pid }
    : null;
  return { checkedAt, connection };
}

export async function updateOpenCodeConnectionNotice(
  chatId: number,
  { keyboardManager, opencodeReadyLifecycle }: Pick<
    AppContainer,
    "keyboardManager" | "opencodeReadyLifecycle"
  >,
  silent = opencodeReadyLifecycle.startingManually,
): Promise<void> {
  if (!keyboardManager.observesOpenCodeConnection()) return;
  const status = await readOpenCodeConnection({ opencodeReadyLifecycle });
  await keyboardManager.sendOpenCodeConnectionUpdate(
    chatId,
    status,
    silent || opencodeReadyLifecycle.startingManually,
  );
}
