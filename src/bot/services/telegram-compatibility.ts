import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { getRuntimePaths } from "../../runtime/paths.js";

export type TelegramCompatibilityKey = "richText" | "liveUpdates";
type Preferences = Partial<Record<TelegramCompatibilityKey, boolean>>;

function readPreferences(file: string): Preferences {
  try {
    const value = JSON.parse(readFileSync(file, "utf8")) as Preferences | null;
    return { ...(typeof value?.richText === "boolean" && { richText: value.richText }),
      ...(typeof value?.liveUpdates === "boolean" && { liveUpdates: value.liveUpdates }) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
}

function preferencesFile(): string {
  return join(getRuntimePaths().appHome, "telegram-compatibility.json");
}

function enabled(key: TelegramCompatibilityKey): boolean {
  try { return readPreferences(preferencesFile())[key] ?? true; }
  catch { return true; }
}

export const useRichText = (): boolean => enabled("richText");
export const useLiveUpdates = (): boolean => enabled("liveUpdates");

export function setTelegramCompatibility(key: TelegramCompatibilityKey, value: boolean): void {
  writePreferences({ [key]: value });
}

export function enableTelegramLegacyMode(): void {
  writePreferences({ richText: false, liveUpdates: false });
}

function writePreferences(preferences: Preferences): void {
  const file = preferencesFile();
  const current = readPreferences(file);
  mkdirSync(getRuntimePaths().appHome, { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify({ ...current, ...preferences }), { flag: "wx", mode: 0o600 });
    renameSync(temp, file);
  } catch (error) {
    try { unlinkSync(temp); } catch { /* nothing to clean up */ }
    throw error;
  }
}
