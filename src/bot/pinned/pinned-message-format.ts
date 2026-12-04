import { getDateLocale, t } from "../../i18n/index.js";
import type { OpenAiQuota } from "../../app/services/openai-quota-service.js";

export function formatTokenCount(count: number): string {
  if (count >= 1000000) {
    return `${(count / 1000000).toFixed(1)}M`;
  }

  if (count >= 1000) {
    return `${Math.round(count / 1000)}K`;
  }

  return count.toString();
}

export function formatModelDisplayName(
  providerID?: string | null,
  modelID?: string | null,
  variant?: string | null,
): string {
  if (providerID && modelID) {
    const name = `${providerID}/${modelID}`;
    if (variant) {
      return `${name} (${variant})`;
    }

    return name;
  }

  return t("pinned.unknown");
}

export function formatContextLine(tokensUsed: number, tokensLimit?: number | null): string {
  const safeLimit = typeof tokensLimit === "number" && tokensLimit > 0 ? tokensLimit : null;
  const percentage = safeLimit ? Math.round((tokensUsed / safeLimit) * 100) : 0;

  return t("pinned.line.context", {
    used: formatTokenCount(tokensUsed),
    limit: safeLimit ? formatTokenCount(safeLimit) : t("pinned.unknown"),
    percent: percentage,
  });
}

export function formatCostLine(cost: number): string {
  return t("pinned.line.cost", { cost: `$${cost.toFixed(2)}` });
}

export function formatOpenAiQuota(quota: OpenAiQuota | null): string[] {
  if (!quota || quota.status !== "available") {
    return [t("pinned.openai_quota_unavailable"), "https://chatgpt.com/settings/usage"];
  }
  return ([ ["5h", quota.fiveHour], ["7d", quota.weekly] ] as const).map(([window, value]) => {
    if (!value) return `OpenAI ${window}: ${t("pinned.unknown")}`;
    const reset = value.resetAt === null ? t("pinned.unknown") : new Intl.DateTimeFormat(getDateLocale(), {
      timeZone: "Asia/Tehran", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
    }).format(new Date(value.resetAt));
    return t("pinned.openai_quota_window", { window, used: Math.round(value.used * 10) / 10, remaining: Math.round(value.remaining * 10) / 10, reset });
  });
}
