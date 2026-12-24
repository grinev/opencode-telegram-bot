import path from "node:path";
import type { ModelInfo } from "../types/model.js";
import type { ProjectInfo } from "../types/project.js";
import type { SessionDirectoryCacheInfo, SessionInfo } from "../types/session.js";
import { cloneScheduledTask, type ScheduledTask } from "../types/scheduled-task.js";
import type {
  OutputMode,
  PromptQueueMode,
  ResponseStreamingMode,
  ScheduledTaskSessionIgnoreInfo,
  SessionReplyReadState,
  Settings,
  TodoSnapshotInfo,
} from "../types/settings.js";
import { config } from "../../config.js";
import { getRuntimePaths } from "../../runtime/paths.js";
import { logger } from "../../utils/logger.js";

function cloneScheduledTasks(tasks: ScheduledTask[] | undefined): ScheduledTask[] | undefined {
  return tasks?.map((task) => cloneScheduledTask(task));
}

function cloneScheduledTaskSessionIgnores(
  ignores: ScheduledTaskSessionIgnoreInfo[] | undefined,
): ScheduledTaskSessionIgnoreInfo[] | undefined {
  return ignores?.map((ignore) => ({ ...ignore }));
}

function cloneSessionReplyReadState(
  state: SessionReplyReadState | undefined,
): SessionReplyReadState | undefined {
  if (!state) return undefined;
  return {
    baselineAt: state.baselineAt,
    sessions: Object.fromEntries(
      Object.entries(state.sessions ?? {}).map(([sessionId, position]) => [
        sessionId,
        {
          ...position,
          ...(position.subscriptions && {
            subscriptions: position.subscriptions.map((subscription) => ({ ...subscription })),
          }),
          ...(position.inbox && {
            inbox: Object.fromEntries(
              Object.entries(position.inbox).map(([id, pickup]) => [
                id,
                pickup && { ...pickup },
              ]),
            ),
          }),
        },
      ]),
    ),
  };
}

function getSettingsFilePath(): string {
  return getRuntimePaths().settingsFilePath;
}

function getSettingsBackupFilePath(): string {
  return `${getSettingsFilePath()}.bak`;
}

// Set when settings were recovered from the backup: the target file still holds
// the damaged content, so rotating it into the backup would destroy the only
// good copy. Cleared by the first successful write.
let skipNextBackupRotation = false;

function isFileNotFound(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

async function readSettingsFileAt(filePath: string): Promise<Settings> {
  const fs = await import("fs/promises");
  const content = await fs.readFile(filePath, "utf-8");
  return JSON.parse(content) as Settings;
}

async function readSettingsFile(): Promise<Settings> {
  const settingsFilePath = getSettingsFilePath();
  const backupFilePath = getSettingsBackupFilePath();

  try {
    return await readSettingsFileAt(settingsFilePath);
  } catch (primaryError) {
    if (!isFileNotFound(primaryError)) {
      logger.warn(`[SettingsManager] Cannot read settings file ${settingsFilePath}:`, primaryError);
    }

    try {
      const backupSettings = await readSettingsFileAt(backupFilePath);
      logger.warn(`[SettingsManager] Recovered settings from backup ${backupFilePath}`);
      skipNextBackupRotation = true;
      return backupSettings;
    } catch (backupError) {
      if (isFileNotFound(primaryError) && isFileNotFound(backupError)) {
        return {};
      }

      logger.error(
        `[SettingsManager] Settings file ${settingsFilePath} and its backup ${backupFilePath} are both unusable.`,
        { primaryError, backupError },
      );
      throw new Error(
        `Cannot read settings: ${settingsFilePath} and its backup ${backupFilePath} are both unusable. ` +
          "Both files were left untouched - fix or remove them manually and start the bot again.",
      );
    }
  }
}

async function writeSettingsFileAtomically(
  settings: Settings,
  settingsFilePath: string,
): Promise<void> {
  const fs = await import("fs/promises");
  // Keep the temporary file on the same volume as the captured destination.
  const tempFilePath = `${settingsFilePath}.tmp`;

  await fs.mkdir(path.dirname(settingsFilePath), { recursive: true });

  try {
    await fs.writeFile(tempFilePath, JSON.stringify(settings, null, 2));

    if (!skipNextBackupRotation) {
      try {
        await fs.rename(settingsFilePath, `${settingsFilePath}.bak`);
      } catch (error) {
        // Nothing to back up on the very first write.
        if (!isFileNotFound(error)) {
          throw error;
        }
      }
    }

    await fs.rename(tempFilePath, settingsFilePath);
    skipNextBackupRotation = false;
  } catch (error) {
    await fs.rm(tempFilePath, { force: true }).catch(() => {
      // Best-effort cleanup of the temporary file.
    });
    throw error;
  }
}

let settingsWriteQueue: Promise<void> = Promise.resolve();

function writeSettingsFile(settings: Settings, confirmed = false): Promise<void> {
  const settingsFilePath = getSettingsFilePath();
  const write = settingsWriteQueue.then(() => writeSettingsFileAtomically(settings, settingsFilePath));
  settingsWriteQueue = write.catch((err: unknown) => {
    logger.error("[SettingsManager] Error writing settings file:", err);
  });
  return confirmed ? write : settingsWriteQueue;
}

// Awaits the writes queued at the moment of the call; writes queued later are not
// covered. That is enough for shutdown, where everything able to write is already
// stopped. The queue never rejects - writeSettingsFile handles its own errors.
export function flushSettings(): Promise<void> {
  return settingsWriteQueue;
}

let currentSettings: Settings = {};
let onSelectionChange: (() => void) | undefined;

export function setSelectionChangeListener(listener?: () => void): void {
  onSelectionChange = listener;
}

export function getCurrentProject(): ProjectInfo | undefined {
  return currentSettings.currentProject;
}

export function setCurrentProject(projectInfo: ProjectInfo): void {
  const previous = currentSettings.currentProject;
  currentSettings.currentProject = projectInfo;
  void writeSettingsFile(currentSettings);
  if (previous?.id !== projectInfo.id || previous.worktree !== projectInfo.worktree) {
    onSelectionChange?.();
  }
}

export function clearProject(): void {
  currentSettings.currentProject = undefined;
  void writeSettingsFile(currentSettings);
  onSelectionChange?.();
}

export function getCurrentSession(): SessionInfo | undefined {
  return currentSettings.currentSession;
}

export function setCurrentSession(sessionInfo: SessionInfo): void {
  const previous = currentSettings.currentSession;
  currentSettings.currentSession = sessionInfo;
  void writeSettingsFile(currentSettings);
  if (previous?.id !== sessionInfo.id || previous.directory !== sessionInfo.directory) {
    onSelectionChange?.();
  }
}

export function clearSession(): void {
  const previous = currentSettings.currentSession;
  currentSettings.currentSession = undefined;
  void writeSettingsFile(currentSettings);
  if (previous) onSelectionChange?.();
}

export type TtsMode = "off" | "all" | "auto";

export function getTtsMode(): TtsMode {
  return currentSettings.ttsMode ?? "off";
}

export function setTtsMode(mode: TtsMode): void {
  currentSettings.ttsMode = mode;
  void writeSettingsFile(currentSettings);
}

function isOutputMode(value: unknown): value is OutputMode {
  return value === "full" || value === "compact" || value === "minimal";
}

function resolveOutputMode(mode: unknown, legacy: unknown): OutputMode | undefined {
  if (isOutputMode(mode)) return mode;
  if (typeof legacy === "boolean") return legacy ? "compact" : "full";
  return undefined;
}

export function getOutputMode(): OutputMode {
  return resolveOutputMode(currentSettings.outputMode, currentSettings.compactOutputMode) ?? "full";
}

export function setOutputMode(mode: OutputMode): void {
  currentSettings.outputMode = mode;
  delete currentSettings.compactOutputMode;
  void writeSettingsFile(currentSettings);
}

export function getDeleteCompactProgressOnFinish(): boolean {
  return currentSettings.deleteCompactProgressOnFinish ?? false;
}

export function setDeleteCompactProgressOnFinish(enabled: boolean): void {
  currentSettings.deleteCompactProgressOnFinish = enabled;
  void writeSettingsFile(currentSettings);
}

export function getShowThinkingContent(): boolean {
  return currentSettings.showThinkingContent ?? true;
}

export function setShowThinkingContent(enabled: boolean): void {
  currentSettings.showThinkingContent = enabled;
  void writeSettingsFile(currentSettings);
}

export function getShowAssistantRunFooter(): boolean {
  return currentSettings.showAssistantRunFooter ?? true;
}

export function setShowAssistantRunFooter(enabled: boolean): void {
  currentSettings.showAssistantRunFooter = enabled;
  void writeSettingsFile(currentSettings);
}

export function getShowBackgroundSessionNotifications(): boolean {
  return currentSettings.showBackgroundSessionNotifications ?? true;
}

export function setShowBackgroundSessionNotifications(enabled: boolean): void {
  currentSettings.showBackgroundSessionNotifications = enabled;
  void writeSettingsFile(currentSettings);
}

export function getShowConnectionNotices(): boolean {
  return currentSettings.showConnectionNotices ?? true;
}

export function setShowConnectionNotices(enabled: boolean): void {
  currentSettings.showConnectionNotices = enabled;
  void writeSettingsFile(currentSettings);
}

export type { OutputMode, PromptQueueMode, ResponseStreamingMode };

export function getResponseStreamingMode(): ResponseStreamingMode {
  const mode = currentSettings.responseStreamingMode;
  return mode === "draft" || mode === "off" ? mode : "edit";
}

export function setResponseStreamingMode(mode: ResponseStreamingMode): void {
  currentSettings.responseStreamingMode = mode;
  void writeSettingsFile(currentSettings);
}

export function getSendDiffFileAttachments(): boolean {
  return currentSettings.sendDiffFileAttachments ?? true;
}

export function setSendDiffFileAttachments(enabled: boolean): void {
  currentSettings.sendDiffFileAttachments = enabled;
  void writeSettingsFile(currentSettings);
}

/**
 * The message queue mode in effect for the configured OpenCode server. V1 keeps its
 * released On/Off boolean (off by default); V2 stores its own mode (steer by default),
 * so neither version's choice moves the other's.
 */
export function getPromptQueueMode(): PromptQueueMode {
  if (config.opencode.serverVersion === "v2") {
    return currentSettings.promptQueueMode ?? "steer";
  }

  return currentSettings.promptQueueEnabled === true ? "queue" : "off";
}

export function setPromptQueueMode(mode: PromptQueueMode): void {
  if (config.opencode.serverVersion === "v2") {
    currentSettings.promptQueueMode = mode;
  } else {
    currentSettings.promptQueueEnabled = mode !== "off";
  }
  void writeSettingsFile(currentSettings);
}

export function getCurrentAgent(): string | undefined {
  return currentSettings.currentAgent;
}

export function setCurrentAgent(agentName: string): void {
  currentSettings.currentAgent = agentName;
  void writeSettingsFile(currentSettings);
}

export function clearCurrentAgent(): void {
  currentSettings.currentAgent = undefined;
  void writeSettingsFile(currentSettings);
}

export function getCurrentModel(): ModelInfo | undefined {
  return currentSettings.currentModel;
}

export function setCurrentModel(modelInfo: ModelInfo): void {
  currentSettings.currentModel = modelInfo;
  void writeSettingsFile(currentSettings);
}

export function clearCurrentModel(): void {
  currentSettings.currentModel = undefined;
  void writeSettingsFile(currentSettings);
}

export function getLastTodoSnapshot(): TodoSnapshotInfo | undefined {
  const info = currentSettings.lastTodoSnapshot;
  return info ? { ...info } : undefined;
}

export function setLastTodoSnapshot(info: TodoSnapshotInfo): Promise<void> {
  currentSettings.lastTodoSnapshot = { ...info };
  return writeSettingsFile(currentSettings);
}

export function getSessionDirectoryCache(): SessionDirectoryCacheInfo | undefined {
  return currentSettings.sessionDirectoryCache;
}

export function setSessionDirectoryCache(cache: SessionDirectoryCacheInfo): Promise<void> {
  currentSettings.sessionDirectoryCache = cache;
  return writeSettingsFile(currentSettings);
}

export function clearSessionDirectoryCache(): void {
  currentSettings.sessionDirectoryCache = undefined;
  void writeSettingsFile(currentSettings);
}

export function getScheduledTasks(): ScheduledTask[] {
  return cloneScheduledTasks(currentSettings.scheduledTasks) ?? [];
}

export function setScheduledTasks(tasks: ScheduledTask[]): Promise<void> {
  currentSettings.scheduledTasks = cloneScheduledTasks(tasks);
  return writeSettingsFile(currentSettings);
}

export function setScheduledTasksConfirmed(tasks: ScheduledTask[]): Promise<void> {
  const settingsFilePath = getSettingsFilePath();
  const write = settingsWriteQueue.then(async () => {
    await writeSettingsFileAtomically(
      { ...currentSettings, scheduledTasks: cloneScheduledTasks(tasks) },
      settingsFilePath,
    );
    currentSettings.scheduledTasks = cloneScheduledTasks(tasks);
  });
  settingsWriteQueue = write.catch((error: unknown) => {
    logger.error("[SettingsManager] Error writing scheduled tasks:", error);
  });
  return write;
}

export function getScheduledTaskSessionIgnores(): ScheduledTaskSessionIgnoreInfo[] {
  return cloneScheduledTaskSessionIgnores(currentSettings.scheduledTaskSessionIgnores) ?? [];
}

export function setScheduledTaskSessionIgnores(
  ignores: ScheduledTaskSessionIgnoreInfo[],
  confirmed = false,
): Promise<void> {
  currentSettings.scheduledTaskSessionIgnores = cloneScheduledTaskSessionIgnores(ignores);
  return writeSettingsFile(currentSettings, confirmed);
}

export function getSessionReplyReadState(): SessionReplyReadState | undefined {
  return cloneSessionReplyReadState(currentSettings.sessionReplyReadState);
}

export function setSessionReplyReadState(state: SessionReplyReadState, confirmed = false): Promise<void> {
  currentSettings.sessionReplyReadState = cloneSessionReplyReadState(state);
  return writeSettingsFile(currentSettings, confirmed);
}

export function __resetSettingsForTests(): void {
  currentSettings = {};
  onSelectionChange = undefined;
  skipNextBackupRotation = false;
}

const VALID_TTS_MODES: readonly TtsMode[] = ["off", "all", "auto"];
const VALID_STREAMING_MODES: readonly ResponseStreamingMode[] = ["edit", "draft", "off"];

function applyInitialSettingsPreset(preset: Record<string, unknown>): void {
  const knownKeys = new Set([
    "ttsMode",
    "outputMode",
    "compactOutputMode",
    "deleteCompactProgressOnFinish",
    "showThinkingContent",
    "showAssistantRunFooter",
    "pinnedDashboardEnabled",
    "showBackgroundSessionNotifications",
    "showConnectionNotices",
    "responseStreamingMode",
    "sendDiffFileAttachments",
    "promptQueueEnabled",
  ]);

  for (const [key, value] of Object.entries(preset)) {
    if (!knownKeys.has(key)) {
      throw new Error(
        `INITIAL_SETTINGS_PRESET: unknown key "${key}". Supported keys: ${[...knownKeys].join(", ")}.`,
      );
    }
    if (key === "ttsMode") {
      if (typeof value !== "string" || !VALID_TTS_MODES.includes(value as TtsMode)) {
        throw new Error(
          `INITIAL_SETTINGS_PRESET: invalid value for "ttsMode"; expected one of ${VALID_TTS_MODES.join(", ")}.`,
        );
      }
      if (currentSettings.ttsMode === undefined) {
        currentSettings.ttsMode = value as TtsMode;
      }
    } else if (key === "outputMode") {
      if (!isOutputMode(value)) {
        throw new Error(
          'INITIAL_SETTINGS_PRESET: invalid value for "outputMode"; expected one of full, compact, minimal.',
        );
      }
    } else if (key === "responseStreamingMode") {
      if (
        typeof value !== "string" ||
        !VALID_STREAMING_MODES.includes(value as ResponseStreamingMode)
      ) {
        throw new Error(
          `INITIAL_SETTINGS_PRESET: invalid value for "responseStreamingMode"; expected one of ${VALID_STREAMING_MODES.join(", ")}.`,
        );
      }
      if (currentSettings.responseStreamingMode === undefined) {
        currentSettings.responseStreamingMode = value as ResponseStreamingMode;
      }
    } else {
      if (typeof value !== "boolean") {
        throw new Error(`INITIAL_SETTINGS_PRESET: "${key}" must be a boolean.`);
      }
      switch (key) {
        case "deleteCompactProgressOnFinish":
          if (currentSettings.deleteCompactProgressOnFinish === undefined)
            currentSettings.deleteCompactProgressOnFinish = value;
          break;
        case "showThinkingContent":
          if (currentSettings.showThinkingContent === undefined)
            currentSettings.showThinkingContent = value;
          break;
        case "showAssistantRunFooter":
          if (currentSettings.showAssistantRunFooter === undefined)
            currentSettings.showAssistantRunFooter = value;
          break;
        case "pinnedDashboardEnabled":
          // Accept the documented legacy preset without applying it.
          break;
        case "showBackgroundSessionNotifications":
          if (currentSettings.showBackgroundSessionNotifications === undefined)
            currentSettings.showBackgroundSessionNotifications = value;
          break;
        case "showConnectionNotices":
          if (currentSettings.showConnectionNotices === undefined)
            currentSettings.showConnectionNotices = value;
          break;
        case "sendDiffFileAttachments":
          if (currentSettings.sendDiffFileAttachments === undefined)
            currentSettings.sendDiffFileAttachments = value;
          break;
        case "promptQueueEnabled":
          if (currentSettings.promptQueueEnabled === undefined)
            currentSettings.promptQueueEnabled = value;
          break;
      }
    }
  }
  if (resolveOutputMode(currentSettings.outputMode, currentSettings.compactOutputMode) === undefined) {
    currentSettings.outputMode = resolveOutputMode(preset.outputMode, preset.compactOutputMode);
  }
}

export async function loadSettings(): Promise<void> {
  const loadedSettings = (await readSettingsFile()) as Settings & {
    serverProcess?: unknown;
    toolMessagesIntervalSec?: unknown;
  };

  let requiresRewrite = false;

  if ("toolMessagesIntervalSec" in loadedSettings) {
    delete loadedSettings.toolMessagesIntervalSec;
    requiresRewrite = true;
  }

  if ("serverProcess" in loadedSettings) {
    delete loadedSettings.serverProcess;
    requiresRewrite = true;
  }

  // Migrate old ttsEnabled boolean to new ttsMode
  if ("ttsEnabled" in loadedSettings) {
    const oldEnabled = (loadedSettings as Record<string, unknown>).ttsEnabled;
    loadedSettings.ttsMode = oldEnabled === true ? "all" : "off";
    delete (loadedSettings as Record<string, unknown>).ttsEnabled;
    requiresRewrite = true;
  }

  currentSettings = loadedSettings;
  currentSettings.scheduledTasks = cloneScheduledTasks(loadedSettings.scheduledTasks) ?? [];
  currentSettings.scheduledTaskSessionIgnores =
    cloneScheduledTaskSessionIgnores(loadedSettings.scheduledTaskSessionIgnores) ?? [];
  for (const ignore of currentSettings.scheduledTaskSessionIgnores) {
    if (ignore.retainedForReplyBell === undefined) {
      ignore.retainedForReplyBell = true;
      requiresRewrite = true;
    }
  }

  if (
    typeof loadedSettings.sessionReplyReadState?.baselineAt !== "number" ||
    typeof loadedSettings.sessionReplyReadState.sessions !== "object" ||
    loadedSettings.sessionReplyReadState.sessions === null ||
    Array.isArray(loadedSettings.sessionReplyReadState.sessions)
  ) {
    currentSettings.sessionReplyReadState = { baselineAt: Date.now(), sessions: {} };
    requiresRewrite = true;
  } else {
    for (const [id, position] of Object.entries(loadedSettings.sessionReplyReadState.sessions)) {
      if (!position || typeof position !== "object" || Array.isArray(position)) {
        delete loadedSettings.sessionReplyReadState.sessions[id];
        requiresRewrite = true;
      } else if (
        !position.subscriptions?.length && position.unreadAt !== undefined
      ) {
        delete position.unreadAt;
        requiresRewrite = true;
      }
    }
  }

  applyInitialSettingsPreset(config.bot.initialSettingsPreset);

  if (requiresRewrite) {
    void writeSettingsFile(currentSettings);
  }
}
