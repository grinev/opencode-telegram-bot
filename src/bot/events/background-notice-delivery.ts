import { getShowBackgroundSessionNotifications } from "../../app/stores/settings-store.js";
import { config } from "../../config.js";
import { opencodeClient } from "../../opencode/client.js";
import { formatSessionTitle } from "../../app/formatters/session-title-formatter.js";
import {
  getLegacyProjectFolderExclusion,
  hasProjectFolderFilter,
  isProjectFolderAllowed,
} from "../../app/services/project-folder-filter.js";
import { fetchSessionTitle } from "../../app/services/session-service.js";
import { wasSessionReplyShown } from "../../app/services/session-reply-read-service.js";
import { loadRecentSessionDirectories } from "../../app/services/recent-sessions-service.js";
import { t } from "../../i18n/index.js";
import { logger } from "../../utils/logger.js";
import type { BackgroundSessionNotification } from "../../app/managers/background-session-manager.js";
import { resolveProjectName } from "../menus/project-name.js";
import { buildBackgroundSessionOpenKeyboard } from "../menus/session-selection-menu.js";
import type { SessionTargetPolicy, TelegramEventDelivery } from "./telegram-event-delivery.js";

const noticeMessageKeys = {
  assistant_response: "background.assistant_response",
  question_asked: "background.question_asked",
  permission_asked: "background.permission_asked",
  context_compacted: "context.background_success",
} as const;

/** The project label `/recent` would show for this folder among the folders it lists now. */
async function resolveProjectLabel(directory: string): Promise<string> {
  try {
    const directories = await loadRecentSessionDirectories(config.bot.sessionsListLimit);
    return resolveProjectName(
      directory,
      directories.includes(directory) ? directories : [...directories, directory],
    );
  } catch (error) {
    logger.debug(
      `[BackgroundNotice] Could not load the recent projects for ${directory}; using the folder name:`,
      error,
    );
    return resolveProjectName(directory, [directory]);
  }
}

async function resolveCompactionSessionTitle(
  notification: BackgroundSessionNotification,
  directory: string,
): Promise<string> {
  const remembered = notification.sessionTitle?.trim() ?? "";
  const title = await fetchSessionTitle({ id: notification.sessionId, title: remembered, directory });
  return formatSessionTitle(title.trim());
}

async function resolveNoticeSession({
  sessionId,
  sessionDirectory,
  directoryHint,
}: BackgroundSessionNotification) {
  const directory = directoryHint ?? sessionDirectory;
  try {
    const { data, error } = await opencodeClient.session.get({
      sessionID: sessionId,
      ...(directory ? { directory } : {}),
    });
    if (!error && data?.id === sessionId) return data;
    logger.debug(`[BackgroundNotice] Could not confirm session ${sessionId}:`, error);
  } catch (error) {
    logger.debug(`[BackgroundNotice] Could not confirm session ${sessionId}:`, error);
  }
  return undefined;
}

async function formatBackgroundSessionNotification(
  notification: BackgroundSessionNotification,
  sessionDirectory: string | undefined,
  confirmedTitle: string | undefined,
): Promise<string | undefined> {
  const directory = sessionDirectory?.trim();
  if (!directory) {
    logger.warn(`[BackgroundNotice] No source directory for ${notification.sessionId}`);
    return undefined;
  }
  const [session, project] = await Promise.all([
    confirmedTitle === undefined
      ? resolveCompactionSessionTitle(notification, directory)
      : formatSessionTitle(confirmedTitle.trim()),
    resolveProjectLabel(directory),
  ]);
  return t(noticeMessageKeys[notification.kind], { project, session });
}

/** Sends a background-session notice to the destination of its own session. */
export function createBackgroundNoticeDelivery(
  policy: SessionTargetPolicy,
  delivery: TelegramEventDelivery,
): (
  notification: BackgroundSessionNotification,
  isCurrent?: () => boolean,
  onSelected?: () => void,
) => Promise<void> {
  return async (notification, isCurrent = () => true, onSelected) => {
    const compaction = notification.kind === "context_compacted";
    const canNotify = () => {
      if (!isCurrent()) return false;
      if (policy.isForegroundSession(notification.sessionId)) {
        onSelected?.();
        return false;
      }
      return (
        getShowBackgroundSessionNotifications() &&
        (notification.completedAt === undefined ||
          !wasSessionReplyShown(notification.sessionId, notification.completedAt))
      );
    };

    if (!canNotify()) return;
    const destination = policy.getDestination(notification.sessionId);
    if (!destination) return;

    const isExcluded = getLegacyProjectFolderExclusion();
    const requiresOwnFolder = hasProjectFolderFilter();
    let directory = notification.sessionDirectory;
    if (!requiresOwnFolder && directory?.trim() && isExcluded?.(directory)) return;

    let confirmedTitle: string | undefined;
    if (requiresOwnFolder || !compaction || (isExcluded && !directory?.trim())) {
      const session = await resolveNoticeSession(notification);
      if (!canNotify()) return;
      // Absence of a parent is evidence only on a full session record, not in SSE metadata.
      if (!compaction && (!session || session.parentID)) return;
      if (requiresOwnFolder && (!session || !isProjectFolderAllowed(session.directory))) return;
      if (session?.directory?.trim()) directory = session.directory;
      confirmedTitle = session?.title ?? (compaction ? undefined : (notification.sessionTitle ?? ""));
    }
    if (isExcluded && (!directory?.trim() || isExcluded(directory))) return;
    if (compaction && !requiresOwnFolder && !isExcluded && !directory?.trim()) {
      directory = notification.directoryHint;
    }
    const text = await formatBackgroundSessionNotification(notification, directory, confirmedTitle);
    if (!canNotify() || !text) return;
    await delivery.sendText(destination, text, {
      reply_markup: buildBackgroundSessionOpenKeyboard(notification.sessionId, notification.kind),
    });
  };
}
