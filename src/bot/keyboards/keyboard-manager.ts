import { GrammyError, type Api } from "grammy";
import { createMainKeyboard } from "./main-reply-keyboard.js";
import { getQueuedPromptButtonLabels } from "./queued-prompt-button.js";
import { getStoredAgent } from "../../app/services/agent-selection-service.js";
import { getStoredModel } from "../../app/services/model-selection-service.js";
import { formatVariantForButton } from "../../app/services/variant-selection-service.js";
import { getShowConnectionNotices } from "../../app/stores/settings-store.js";
import type { ModelInfo } from "../../app/types/model.js";
import { logger } from "../../utils/logger.js";
import type { ContextInfo, KeyboardState } from "./keyboard-types.js";
import { t } from "../../i18n/index.js";
import type { GoalManager } from "../../app/managers/goal-manager.js";
import { getGoalButtonLabels } from "./goal-button.js";
import { getDashboardSelection } from "./dashboard-button.js";
import type { SessionInfo } from "../../app/types/session.js";
import type { SessionStatusCounts } from "../../app/managers/session-counts-manager.js";
import {
  getTelegramRetryAfterMs,
  isUnsentTelegramNetworkError,
} from "../../utils/telegram-rate-limit-retry.js";

function sessionTitle(session: SessionInfo): string {
  return session.title.replace(/\s+/gu, " ").trim() || t("dashboard.button.unnamed_session");
}

function isSameSession(session: SessionInfo, expected: SessionInfo): boolean {
  return session.id === expected.id && session.directory === expected.directory;
}

interface OpenCodeConnection {
  revision: number;
  pid: number | undefined;
}

function isSameConnection(previous: OpenCodeConnection | null, connection: OpenCodeConnection): boolean {
  return previous?.revision === connection.revision && previous.pid === connection.pid;
}

export interface OpenCodeConnectionStatus {
  checkedAt: number;
  connection: OpenCodeConnection | null;
}

type StartupNotice =
  | { kind: "idle" | "collecting" | "settled" }
  | {
      kind: "pending";
      isAttached: (session: SessionInfo) => boolean;
      suppressed?: { checkedAt: number; connection: OpenCodeConnection | null };
    };

/**
 * Keyboard Manager - manages Reply Keyboard state and updates
 */
export class KeyboardManager {
  constructor(private readonly goalManager?: GoalManager) {}

  public getGoalLabels(): string[] {
    return this.goalManager ? getGoalButtonLabels(this.goalManager) : [];
  }
  private state: KeyboardState | null = null;

  private api: Api | null = null;
  private chatId: number | null = null;
  private updateQueue: Promise<void> = Promise.resolve();
  private dashboardTitleUpdate: ReturnType<typeof setTimeout> | undefined;
  private lastCompletedTitleUpdate: ReturnType<typeof setTimeout> | undefined;
  private dashboardTitleUpdateSuppressible = false;
  private startupNotice: StartupNotice = { kind: "idle" };
  private observedOpenCodeStatus: (OpenCodeConnectionStatus & { silent: boolean }) | null = null;
  private lastOpenCodeConnection: OpenCodeConnection | null = null;
  private sessionCounts: SessionStatusCounts | null = null;

  /**
   * Initialize the keyboard manager with Telegram API and chat ID
   * Loads initial state from settings/config
   */
  public initialize(api: Api, chatId: number): void {
    this.api = api;
    this.chatId = chatId;

    // Initialize state from settings/config on first call
    if (!this.state) {
      const currentModel = getStoredModel();
      this.state = {
        currentAgent: getStoredAgent(),
        currentModel: currentModel,
        contextInfo: null,
        variantName: formatVariantForButton(currentModel.variant || "default"),
      };
      logger.debug(
        `[KeyboardManager] Initialized with agent="${this.state.currentAgent}", model="${this.state.currentModel.providerID}/${this.state.currentModel.modelID}", variant="${currentModel.variant || "default"}", chatId=${chatId}`,
      );
    } else {
      logger.debug("[KeyboardManager] Already initialized, updating chatId:", chatId);
    }
  }

  /**
   * Update current agent
   */
  public updateAgent(agent: string): void {
    if (!this.state) {
      logger.warn("[KeyboardManager] Cannot update agent: not initialized");
      return;
    }
    this.state.currentAgent = agent;
    logger.debug(`[KeyboardManager] Agent updated: ${agent}`);
  }

  /**
   * Update current model
   */
  public updateModel(model: ModelInfo): void {
    if (!this.state) {
      logger.warn("[KeyboardManager] Cannot update model: not initialized");
      return;
    }
    this.state.currentModel = model;
    this.state.variantName = formatVariantForButton(model.variant || "default");
    logger.debug(
      `[KeyboardManager] Model updated: ${model.providerID}/${model.modelID}, variant: ${model.variant || "default"}`,
    );
  }

  /**
   * Update current variant
   */
  public updateVariant(variantId: string): void {
    if (!this.state) {
      logger.warn("[KeyboardManager] Cannot update variant: not initialized");
      return;
    }
    this.state.variantName = formatVariantForButton(variantId);
    logger.debug(`[KeyboardManager] Variant updated: ${variantId}`);
  }

  /**
   * Update context information
   */
  public updateContext(tokensUsed: number, tokensLimit: number): void {
    if (!this.state) {
      logger.warn("[KeyboardManager] Cannot update context: not initialized");
      return;
    }
    this.state.contextInfo = { tokensUsed, tokensLimit };
    logger.debug(`[KeyboardManager] Context updated: ${tokensUsed}/${tokensLimit}`);
  }

  /**
   * Clear context information
   */
  public clearContext(): void {
    this.cancelDashboardTitleUpdate();
    if (!this.state) {
      logger.warn("[KeyboardManager] Cannot clear context: not initialized");
      return;
    }
    this.state.contextInfo = null;
    logger.debug("[KeyboardManager] Context cleared");
  }

  /**
   * Get current context info
   */
  public getContextInfo(): ContextInfo | null {
    return this.state?.contextInfo ?? null;
  }

  /** Store the latest status counts; the next keyboard build renders them. */
  public updateSessionCounts(counts: SessionStatusCounts | null): void {
    this.sessionCounts = counts ? { ...counts } : null;
  }

  /**
   * Build keyboard with current state
   */
  private buildKeyboard() {
    if (!this.state) {
      logger.warn("[KeyboardManager] Cannot build keyboard: not initialized");
      // Return a minimal keyboard as fallback
      return createMainKeyboard("build", { providerID: "", modelID: "" }, undefined);
    }
    return createMainKeyboard(
      this.state.currentAgent,
      this.state.currentModel,
      this.state.contextInfo ?? undefined,
      this.state.variantName,
      getQueuedPromptButtonLabels(),
      this.getGoalLabels(),
      this.sessionCounts,
    );
  }

  /** The startup notice carries any selection changes made by the initial restore. */
  public beginStartup(): void {
    this.startupNotice = { kind: "collecting" };
    this.observedOpenCodeStatus = null;
    this.lastOpenCodeConnection = null;
  }

  public observesOpenCodeConnection(): boolean {
    return this.startupNotice.kind !== "idle";
  }

  public sendStartupUpdate(
    chatId: number,
    status: OpenCodeConnectionStatus,
    isAttached: (session: SessionInfo) => boolean,
  ): Promise<void> {
    this.observeOpenCodeStatus(status, true);
    this.startupNotice = getShowConnectionNotices()
      ? { kind: "pending", isAttached }
      : {
          kind: "pending",
          isAttached,
          suppressed: { checkedAt: status.checkedAt, connection: status.connection },
        };
    this.cancelDashboardTitleUpdate();
    return this.flushConnectionNotices(chatId);
  }

  public sendOpenCodeConnectionUpdate(
    chatId: number,
    status: OpenCodeConnectionStatus,
    silent: boolean,
  ): Promise<void> {
    if (!status.connection || !this.observesOpenCodeConnection()) return Promise.resolve();
    this.observeOpenCodeStatus(status, silent || !getShowConnectionNotices());
    return this.flushConnectionNotices(chatId);
  }

  private observeOpenCodeStatus(status: OpenCodeConnectionStatus, silent: boolean): void {
    const previous = this.observedOpenCodeStatus;
    if (previous && status.checkedAt < previous.checkedAt) return;
    const alreadyCovered =
      previous?.silent && status.connection && isSameConnection(previous.connection, status.connection);
    const next = { ...status, silent: silent || !!alreadyCovered };
    this.observedOpenCodeStatus = next;
    if (this.startupNotice.kind === "pending" && this.startupNotice.suppressed && next.silent) {
      this.startupNotice = {
        ...this.startupNotice,
        suppressed: { checkedAt: next.checkedAt, connection: next.connection },
      };
    }
  }

  private hasConnectionNoticeToFlush(): boolean {
    if (this.startupNotice.kind === "pending") return true;
    const connection = this.observedOpenCodeStatus?.connection;
    return (
      this.startupNotice.kind === "settled" &&
      !!connection &&
      !isSameConnection(this.lastOpenCodeConnection, connection)
    );
  }

  private settleObservedConnectionNotice(): void {
    const observed = this.observedOpenCodeStatus;
    if (!observed || !this.hasConnectionNoticeToFlush()) return;
    if (this.startupNotice.kind === "pending") {
      const suppressed = this.startupNotice.suppressed;
      this.startupNotice = { kind: "settled" };
      this.lastOpenCodeConnection =
        suppressed && observed.checkedAt > suppressed.checkedAt
          ? suppressed.connection
          : observed.connection;
      return;
    }
    this.lastOpenCodeConnection = observed.connection;
  }

  public suppressPendingConnectionNotices(): void {
    if (this.startupNotice.kind === "pending") {
      this.startupNotice = {
        ...this.startupNotice,
        suppressed: {
          checkedAt: this.observedOpenCodeStatus?.checkedAt ?? performance.now(),
          connection: this.observedOpenCodeStatus?.connection ?? null,
        },
      };
    }
    if (this.observedOpenCodeStatus) {
      this.observedOpenCodeStatus = { ...this.observedOpenCodeStatus, silent: true };
    }
  }

  public flushConnectionNotices(chatId: number): Promise<void> {
    if (!this.hasConnectionNoticeToFlush()) return Promise.resolve();
    if (!getShowConnectionNotices()) {
      this.suppressPendingConnectionNotices();
      if (!this.api) {
        this.settleObservedConnectionNotice();
        return Promise.resolve();
      }
    }
    return this.enqueueKeyboardTask(chatId, async (api, targetChatId) => {
      const observed = this.observedOpenCodeStatus;
      if (!observed || !this.hasConnectionNoticeToFlush()) return;
      if (!getShowConnectionNotices()) {
        this.settleObservedConnectionNotice();
        return;
      }
      if (this.startupNotice.kind === "pending") {
        if (this.startupNotice.suppressed) {
          this.settleObservedConnectionNotice();
          return;
        }
        const { session } = getDashboardSelection();
        let detail = t("keyboard.no_session");
        if (!observed.connection) {
          detail = t("keyboard.startup_opencode_failed");
        } else if (session) {
          detail = t(
            this.startupNotice.isAttached(session)
              ? "dashboard.keyboard.restored"
              : "keyboard.startup_session_not_restored",
            { title: sessionTitle(session) },
          );
        }
        if (!(await this.tryConnectionNotice(api, targetChatId, `${t("keyboard.startup")}\n${detail}`))) {
          return;
        }
        this.startupNotice = { kind: "settled" };
      } else if (!observed.silent) {
        const text = t(
          this.lastOpenCodeConnection ? "keyboard.opencode_reconnected" : "keyboard.opencode_connected",
        );
        if (!(await this.tryConnectionNotice(api, targetChatId, text))) return;
      }
      this.lastOpenCodeConnection = observed.connection;
    });
  }

  /** Keep a rejected notice pending when it can safely be sent again. */
  private async tryConnectionNotice(api: Api, chatId: number, text: string): Promise<boolean> {
    try {
      await api.sendMessage(chatId, text, { reply_markup: this.buildKeyboard() });
      return true;
    } catch (error) {
      logger.warn("[KeyboardManager] Failed to send connection notice:", error);
      // A transport failure after the request was sent could already have delivered it.
      return (
        !isUnsentTelegramNetworkError(error) &&
        !(error instanceof GrammyError && getTelegramRetryAfterMs(error) !== null)
      );
    }
  }

  public sendRestoredSelectionUpdate(chatId: number, restoredSession?: SessionInfo): Promise<void> {
    if (
      !getShowConnectionNotices() ||
      this.startupNotice.kind === "collecting" ||
      this.startupNotice.kind === "pending"
    ) {
      return Promise.resolve();
    }
    if (!restoredSession) {
      if (this.dashboardTitleUpdateSuppressible) {
        this.cancelDashboardTitleUpdate();
      }
      const pendingLiveTitleUpdate = !this.dashboardTitleUpdateSuppressible
        ? this.dashboardTitleUpdate
        : undefined;
      return this.enqueueKeyboardUpdate(chatId, (session) => {
        if (!getShowConnectionNotices()) return undefined;
        if (pendingLiveTitleUpdate && this.lastCompletedTitleUpdate === pendingLiveTitleUpdate) {
          return undefined;
        }
        this.cancelDashboardTitleUpdate();
        return session
          ? t("keyboard.updated", { title: sessionTitle(session) })
          : `📋 ${t("keyboard.no_session")}`;
      });
    }
    return this.enqueueKeyboardUpdate(chatId, (session) =>
      getShowConnectionNotices() && session && isSameSession(session, restoredSession)
        ? `📋 ${t("dashboard.keyboard.restored", { title: sessionTitle(session) })}`
        : undefined,
    );
  }

  public sendKeyboardUpdate(chatId?: number): Promise<void> {
    this.cancelDashboardTitleUpdate();
    return this.enqueueKeyboardUpdate(chatId, (session) =>
      session ? t("keyboard.updated", { title: sessionTitle(session) }) : `📋 ${t("keyboard.no_session")}`,
    );
  }

  /** Batch rapid title changes; a normal keyboard update can deliver the new title sooner. */
  public scheduleDashboardTitleUpdate(
    chatId: number,
    options?: { isConnectionNotice?: boolean },
  ): void {
    const isConnectionNotice = options?.isConnectionNotice ?? false;
    if (
      this.startupNotice.kind === "collecting" ||
      this.startupNotice.kind === "pending" ||
      !this.api
    ) {
      return;
    }
    if (isConnectionNotice && !getShowConnectionNotices()) return;
    if (this.dashboardTitleUpdate) {
      if (!isConnectionNotice) {
        this.dashboardTitleUpdateSuppressible = false;
      }
      return;
    }
    this.dashboardTitleUpdateSuppressible = isConnectionNotice;
    const timer = setTimeout(() => {
      void this.enqueueKeyboardUpdate(
        chatId,
        (session) => {
          if (this.dashboardTitleUpdate !== timer) return;
          const suppressible = this.dashboardTitleUpdateSuppressible;
          this.dashboardTitleUpdate = undefined;
          this.dashboardTitleUpdateSuppressible = false;
          if (suppressible && !getShowConnectionNotices()) return;
          if (session) return t("rename.success", { title: sessionTitle(session) });
        },
        () => {
          this.lastCompletedTitleUpdate = timer;
        },
      );
    }, 1000);
    this.dashboardTitleUpdate = timer;
    timer.unref();
  }

  private cancelDashboardTitleUpdate(): void {
    clearTimeout(this.dashboardTitleUpdate);
    this.dashboardTitleUpdate = undefined;
    this.dashboardTitleUpdateSuppressible = false;
  }

  /** Serialize notices and use the selection and keyboard current at send time. */
  private enqueueKeyboardUpdate(
    chatId: number | undefined,
    getText: (session: SessionInfo | undefined) => string | undefined,
    onSent?: () => void,
  ): Promise<void> {
    return this.enqueueKeyboardTask(chatId, async (api, targetChatId) => {
      const text = getText(getDashboardSelection().session);
      if (text) {
        await api.sendMessage(targetChatId, text, { reply_markup: this.buildKeyboard() });
        onSent?.();
      }
    });
  }

  private enqueueKeyboardTask(
    chatId: number | undefined,
    send: (api: Api, targetChatId: number) => Promise<void>,
  ): Promise<void> {
    const api = this.api;
    const targetChatId = chatId ?? this.chatId;
    if (!api || targetChatId === null) return Promise.resolve();
    const task = this.updateQueue.then(async () => {
      try {
        await send(api, targetChatId);
      } catch (error) {
        logger.warn("[KeyboardManager] Failed to send keyboard update:", error);
      }
    });
    this.updateQueue = task;
    return task;
  }

  /**
   * Update keyboard without sending a message (for use in existing messages)
   * Returns undefined if not initialized (caller should handle this)
   */
  public getKeyboard() {
    if (!this.state) {
      logger.warn("[KeyboardManager] Cannot get keyboard: not initialized");
      return undefined;
    }
    return this.buildKeyboard();
  }

  /**
   * Get current keyboard state
   * Returns undefined if not initialized
   */
  public getState(): KeyboardState | undefined {
    return this.state ?? undefined;
  }

  /**
   * Check if keyboard manager is initialized
   */
  public isInitialized(): boolean {
    return this.state !== null;
  }
}
