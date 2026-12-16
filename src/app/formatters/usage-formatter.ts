import { t } from "../../i18n/index.js";
import type { UsageLimits } from "../../opencode/v2/usage.js";

const MINUTES_PER_HOUR = 60;
const MINUTES_PER_DAY = 24 * MINUTES_PER_HOUR;
const WORKSPACE_NAME_LIMIT = 256;

function formatReset(resetsAt: number, now: number): string {
  const minutes = Math.floor((resetsAt - now) / 60_000);
  if (minutes < 1) return t("usage.reset.soon");

  const days = Math.floor(minutes / MINUTES_PER_DAY);
  const hours = Math.floor((minutes % MINUTES_PER_DAY) / MINUTES_PER_HOUR);
  const remainingMinutes = minutes % MINUTES_PER_HOUR;
  const parts: string[] = [];
  if (days) parts.push(`${days}${t("usage.unit.day")}`);
  if (hours) parts.push(`${hours}${t("usage.unit.hour")}`);
  if (!days && remainingMinutes) parts.push(`${remainingMinutes}${t("usage.unit.minute")}`);

  return t("usage.reset.in", { duration: parts.join(" ") });
}

export function formatUsageLimits(limits: UsageLimits, now = Date.now()): string {
  const lines = [t("usage.title")];
  const name = limits.workspaceName?.replace(/[\r\n\u2028\u2029]+/g, " ").trim();
  if (name) {
    const characters = Array.from(name);
    const workspaceName =
      characters.length <= WORKSPACE_NAME_LIMIT
        ? name
        : `${characters.slice(0, WORKSPACE_NAME_LIMIT - 1).join("")}…`;
    lines.push(t("usage.workspace", { name: workspaceName }));
  }

  for (const window of ["rolling", "weekly", "monthly"] as const) {
    const { percent, limited, resetsAt } = limits[window];
    lines.push(
      t(limited ? "usage.row_limited" : "usage.row", {
        window: t(`usage.window.${window}`),
        percent,
        reset: formatReset(resetsAt, now),
      }),
    );
  }
  return lines.join("\n");
}
