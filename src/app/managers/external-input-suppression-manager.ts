const TEXT_SUPPRESSION_TTL_MS = 60_000;

interface SuppressionEntry {
  text: string;
  createdAt: number;
}

function normalizeExternalUserInputText(text: string): string {
  return text.replace(/\r\n/g, "\n").trim();
}

let activeSuppressionManager: ExternalUserInputSuppressionManager | null = null;

export function setActiveExternalUserInputSuppressionManager(
  manager: ExternalUserInputSuppressionManager | null,
): void {
  activeSuppressionManager = manager;
}

export function getActiveExternalUserInputSuppressionManager(): ExternalUserInputSuppressionManager | null {
  return activeSuppressionManager;
}

export class ExternalUserInputSuppressionManager {
  private entriesBySession = new Map<string, SuppressionEntry[]>();
  private inboxIdsBySession = new Map<string, Set<string>>();

  register(sessionId: string, text: string, now: number = Date.now()): void {
    const normalizedText = normalizeExternalUserInputText(text);
    if (!sessionId || !normalizedText) {
      return;
    }

    this.prune(now);

    const sessionEntries = this.entriesBySession.get(sessionId) ?? [];
    sessionEntries.push({ text: normalizedText, createdAt: now });
    this.entriesBySession.set(sessionId, sessionEntries);
  }

  consume(sessionId: string, text: string, now: number = Date.now()): boolean {
    const normalizedText = normalizeExternalUserInputText(text);
    if (!sessionId || !normalizedText) {
      return false;
    }

    this.prune(now);

    const sessionEntries = this.entriesBySession.get(sessionId);
    if (!sessionEntries?.length) {
      return false;
    }

    const entryIndex = sessionEntries.findIndex((entry) => entry.text === normalizedText);
    if (entryIndex < 0) {
      return false;
    }

    sessionEntries.splice(entryIndex, 1);
    if (sessionEntries.length === 0) {
      this.entriesBySession.delete(sessionId);
    }

    return true;
  }

  clearText(sessionId: string, text: string, now: number = Date.now()): void {
    const normalizedText = normalizeExternalUserInputText(text);
    if (!sessionId || !normalizedText) {
      return;
    }

    this.prune(now);

    const sessionEntries = this.entriesBySession.get(sessionId);
    if (!sessionEntries?.length) {
      return;
    }

    const entryIndex = sessionEntries.findIndex((entry) => entry.text === normalizedText);
    if (entryIndex < 0) {
      return;
    }

    sessionEntries.splice(entryIndex, 1);
    if (sessionEntries.length === 0) {
      this.entriesBySession.delete(sessionId);
    }
  }

  registerInbox(sessionId: string, inboxId: string): void {
    if (!sessionId || !inboxId) {
      return;
    }

    const sessionInboxIds = this.inboxIdsBySession.get(sessionId) ?? new Set<string>();
    sessionInboxIds.add(inboxId);
    this.inboxIdsBySession.set(sessionId, sessionInboxIds);
  }

  consumeInbox(sessionId: string, inboxId: string): boolean {
    const sessionInboxIds = this.inboxIdsBySession.get(sessionId);
    if (!sessionInboxIds?.delete(inboxId)) {
      return false;
    }

    if (sessionInboxIds.size === 0) {
      this.inboxIdsBySession.delete(sessionId);
    }

    return true;
  }

  clearInbox(sessionId: string, inboxId: string): void {
    this.consumeInbox(sessionId, inboxId);
  }

  clearAll(): void {
    this.entriesBySession.clear();
    this.inboxIdsBySession.clear();
  }

  private prune(now: number): void {
    for (const [sessionId, sessionEntries] of this.entriesBySession.entries()) {
      const activeEntries = sessionEntries.filter(
        (entry) => now - entry.createdAt <= TEXT_SUPPRESSION_TTL_MS,
      );
      if (activeEntries.length === 0) {
        this.entriesBySession.delete(sessionId);
        continue;
      }

      this.entriesBySession.set(sessionId, activeEntries);
    }
  }
}
