const DEFAULT_MAX_ERROR_DETAILS_LENGTH = 1500;
const TRUNCATION_SUFFIX = "...";

export function sliceOnSafeBoundary(value: string, end: number): string {
  // An astral code point starting one unit before the cut would be split there.
  const splitsSurrogatePair = (value.codePointAt(end - 1) ?? 0) > 0xffff;
  return value.slice(0, splitsSurrogatePair ? end - 1 : end);
}

export function clipText(value: string, maxLength: number): string {
  if (value.length <= maxLength) {
    return value;
  }

  if (maxLength <= TRUNCATION_SUFFIX.length) {
    return TRUNCATION_SUFFIX.slice(0, Math.max(0, maxLength));
  }

  return sliceOnSafeBoundary(value, maxLength - TRUNCATION_SUFFIX.length) + TRUNCATION_SUFFIX;
}

export function formatErrorDetails(
  error: unknown,
  maxLength = DEFAULT_MAX_ERROR_DETAILS_LENGTH,
): string {
  let details = "";

  if (error instanceof Error) {
    details = error.stack ?? `${error.name}: ${error.message}`;
  } else if (typeof error === "string") {
    details = error;
  } else {
    try {
      details = JSON.stringify(error, null, 2);
    } catch {
      details = String(error);
    }
  }

  const normalized = details.trim();
  if (!normalized || normalized === "{}" || normalized === "[object Object]") {
    return "unknown error";
  }

  return clipText(normalized, maxLength);
}
