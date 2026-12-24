import type { CommandContext, Context } from "grammy";
import type { AppContainer } from "../../app/bootstrap/app-container.js";
import { checkProjectRoot, getProjectRoot } from "../../app/services/file-browser-service.js";
import { isForegroundBusy } from "../../app/services/run-control-service.js";
import { t } from "../../i18n/index.js";
import { isContainerRuntime } from "../../runtime/container.js";
import { clearLsPathIndex, renderLsBrowseView } from "../menus/file-browser-menu.js";
import { replyBusyBlocked } from "../messages/busy-blocked-renderer.js";
import { rememberLsDirectory, resolveInitialLsDirectory } from "../callbacks/file-browser-callback-handler.js";

export type LsCommandDeps = Pick<
  AppContainer,
  "attachManager" | "foregroundSessionState" | "interactionManager"
>;

export async function lsCommand(
  ctx: CommandContext<Context>,
  deps: LsCommandDeps,
): Promise<void> {
  if (isForegroundBusy(deps)) {
    await replyBusyBlocked(ctx);
    return;
  }

  if (isContainerRuntime()) {
    await ctx.reply(t("runtime.container.command_unavailable"));
    return;
  }

  clearLsPathIndex();

  const projectRoot = getProjectRoot();
  if (!projectRoot) {
    await ctx.reply(t("bot.project_not_selected"));
    return;
  }

  const args = typeof ctx.match === "string" ? ctx.match.trim() : undefined;
  const targetDir = args || resolveInitialLsDirectory(ctx.from?.id);
  if (!targetDir) {
    await ctx.reply(t("bot.project_not_selected"));
    return;
  }

  const boundary = await checkProjectRoot(targetDir);
  if (boundary.kind !== "allowed") {
    await ctx.reply(`❌ ${t(boundary.kind === "outside" ? "ls.access_denied" : "ls.scan_error")}`);
    return;
  }

  const view = await renderLsBrowseView(targetDir);
  if ("error" in view) {
    await ctx.reply(`❌ ${view.error}`);
    return;
  }

  rememberLsDirectory(ctx.from?.id, targetDir);

  if (!view.hasActions) {
    await ctx.reply(view.text, { parse_mode: "HTML" });
    return;
  }

  const message = await ctx.reply(view.text, { parse_mode: "HTML", reply_markup: view.keyboard });
  deps.interactionManager.start({
    kind: "inline",
    expectedInput: "callback",
    metadata: {
      menuKind: "ls",
      messageId: message.message_id,
    },
  });
}
