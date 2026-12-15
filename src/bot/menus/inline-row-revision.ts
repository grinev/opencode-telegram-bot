import { randomBytes } from "node:crypto";

/** An index only identifies a row within the keyboard that displayed it. */
export function newInlineRowRevision(): string {
  return randomBytes(6).toString("hex");
}

export function readInlineRowIndex(value: string, revision: unknown): number | undefined {
  if (typeof revision !== "string" || !value.startsWith(`${revision}:`)) return undefined;
  const index = value.slice(revision.length + 1);
  return /^\d+$/.test(index) ? Number(index) : undefined;
}
