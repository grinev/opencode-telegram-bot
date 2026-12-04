import { opencodeServerVersion, opencodeV2Client } from "../../opencode/client.js";
import fetch from "node-fetch";
import { Agent } from "node:https";

const USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const CACHE_MS = 60_000;
// Scope IPv4 to this endpoint: an unreachable IPv6 route can otherwise time out
// even though the same active Codex login works over IPv4.
let usageAgent: Agent | undefined;

export interface QuotaWindow {
  used: number;
  remaining: number;
  resetAt: number | null;
}
export interface OpenAiQuota {
  status: "available" | "unsupported" | "unavailable";
  fiveHour: QuotaWindow | null;
  weekly: QuotaWindow | null;
  fetchedAt: number;
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null ? value as Record<string, unknown> : null;
}

/** Window positions vary by plan. Only the declared duration identifies 5h/7d. */
export function parseOpenAiQuota(payload: unknown, now = Date.now()): OpenAiQuota {
  const limits = record(record(payload)?.rate_limit);
  const result: OpenAiQuota = { status: "unavailable", fiveHour: null, weekly: null, fetchedAt: now };
  for (const value of [limits?.primary_window, limits?.secondary_window]) {
    const window = record(value);
    if (!window || typeof window.used_percent !== "number" || !Number.isFinite(window.used_percent)) continue;
    const used = Math.min(100, Math.max(0, window.used_percent));
    const absolute = typeof window.reset_at === "number" && Number.isFinite(window.reset_at) && window.reset_at > 0 ? window.reset_at * 1000 : null;
    const relative = typeof window.reset_after_seconds === "number" && Number.isFinite(window.reset_after_seconds) && window.reset_after_seconds >= 0 ? now + window.reset_after_seconds * 1000 : null;
    const parsed = { used, remaining: 100 - used, resetAt: absolute ?? relative };
    if (window.limit_window_seconds === 18_000) result.fiveHour = parsed;
    if (window.limit_window_seconds === 604_800) result.weekly = parsed;
  }
  if (result.fiveHour || result.weekly) result.status = "available";
  return result;
}

let cached: { credential: string; quota: OpenAiQuota } | null = null;
let inFlight: Promise<OpenAiQuota> | null = null;

/** Read-only: do not refresh/rotate credentials or change the active login. */
export async function getOpenAiQuota(): Promise<OpenAiQuota> {
  const unknown = (): OpenAiQuota => ({ status: "unavailable", fiveHour: null, weekly: null, fetchedAt: Date.now() });
  if (opencodeServerVersion !== "v2") return unknown();
  if (inFlight) return inFlight;
  inFlight = (async () => {
    try {
      const { data: credential, error } = await opencodeV2Client.credential.activeOpenAi();
      if (error || !credential) { cached = null; return unknown(); }
      if (cached?.credential === credential.id && Date.now() - cached.quota.fetchedAt < CACHE_MS) return cached.quota;
      // New SIWC grants authorize inference, not the legacy Codex usage API.
      if (credential.direct) {
        const quota = { ...unknown(), status: "unsupported" as const };
        cached = { credential: credential.id, quota };
        return quota;
      }
      const headers: Record<string, string> = { Authorization: `Bearer ${credential.access}`, Accept: "application/json" };
      try {
        const claims = record(JSON.parse(Buffer.from(credential.access.split(".")[1] ?? "", "base64url").toString("utf8")));
        const account = record(claims?.["https://api.openai.com/auth"])?.chatgpt_account_id;
        if (typeof account === "string" && account) headers["ChatGPT-Account-Id"] = account;
      } catch { /* An opaque token can still be accepted by the usage endpoint. */ }
      let quota = unknown();
      // Retry one transient transport/server failure. An authorization failure
      // must stay unknown, never switch accounts or reuse old percentages.
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const response = await fetch(USAGE_URL, {
            headers,
            agent: (usageAgent ??= new Agent({ family: 4, keepAlive: true })),
            timeout: 15_000,
            size: 1024 * 1024,
          });
          if (!response.ok && response.status >= 500 && attempt === 0) continue;
          quota = response.ok ? parseOpenAiQuota(await response.json()) : unknown();
          break;
        } catch {
          quota = unknown();
        }
      }
      cached = { credential: credential.id, quota };
      return quota;
    } catch {
      // Never log credential-bearing errors, response bodies or stale percentages.
      cached = null;
      return unknown();
    }
  })();
  try { return await inFlight; } finally { inFlight = null; }
}

export function resetOpenAiQuotaCache(): void { cached = null; inFlight = null; }
