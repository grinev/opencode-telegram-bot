import { isRecord } from "../../utils/type-guards.js";

interface UsageMeter {
  percent: number;
  limited: boolean;
  resetsAt: number;
}

export interface UsageLimits {
  workspaceName?: string;
  rolling: UsageMeter;
  weekly: UsageMeter;
  monthly: UsageMeter;
}

function parseMeter(value: unknown): UsageMeter {
  if (isRecord(value)) {
    const { percent, limited, resetsAt } = value;
    if (
      typeof percent === "number" &&
      Number.isFinite(percent) &&
      percent >= 0 &&
      percent <= 100 &&
      typeof limited === "boolean" &&
      typeof resetsAt === "number" &&
      Number.isFinite(resetsAt)
    ) {
      return { percent, limited, resetsAt };
    }
  }
  throw new Error("Invalid OpenCode usage meter");
}

export function parseUsageLimits(payload: unknown): UsageLimits | null {
  if (!isRecord(payload)) throw new Error("Invalid OpenCode usage response");
  const { data } = payload;
  if (data === null) return null;
  if (!isRecord(data) || Array.isArray(data)) {
    throw new Error("Invalid OpenCode usage data");
  }

  const { go, workspace } = data;
  if (go === undefined) return null;
  if (!isRecord(go)) throw new Error("Invalid OpenCode Go limits");

  return {
    ...(isRecord(workspace) && typeof workspace.name === "string"
      ? { workspaceName: workspace.name }
      : {}),
    rolling: parseMeter(go.rolling),
    weekly: parseMeter(go.weekly),
    monthly: parseMeter(go.monthly),
  };
}
