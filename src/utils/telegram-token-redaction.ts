import { inspect } from "node:util";

const TOKEN_PATH_SEGMENT = /\/bot\d+(?::|%3[aA])[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/g;
const TOKEN_IN_ARGUMENT = /(?<![A-Za-z0-9_-])\d+:[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/g;

export function redactTelegramBotToken(
  text: string,
  token = process.env.TELEGRAM_BOT_TOKEN,
): string {
  const withoutTokenPaths = text.replace(TOKEN_PATH_SEGMENT, "/bot***");
  return token ? withoutTokenPaths.replaceAll(token, "***") : withoutTokenPaths;
}

export function redactTelegramArgumentError(text: string, token?: string): string {
  return redactTelegramBotToken(text, token).replace(TOKEN_IN_ARGUMENT, "***");
}

function copyDiagnostic(
  error: unknown,
  token: string | undefined,
  seen: WeakMap<object, Error>,
): Error {
  const redact = (text: string): string => redactTelegramBotToken(text, token);
  if (typeof error !== "object" || error === null) {
    return new Error(redact(String(error)));
  }

  const previous = seen.get(error);
  if (previous) {
    return previous;
  }

  const message: unknown = Reflect.get(error, "message");
  const copy = new Error(redact(typeof message === "string" ? message : inspect(error)));
  seen.set(error, copy);

  for (const field of [
    "name",
    "stack",
    "code",
    "errno",
    "status",
    "statusText",
    "type",
    "input",
  ] as const) {
    const value: unknown = Reflect.get(error, field);
    if (typeof value === "string" || typeof value === "number") {
      Reflect.set(copy, field, typeof value === "string" ? redact(value) : value);
    }
  }
  for (const field of ["cause", "error"] as const) {
    const nested: unknown = Reflect.get(error, field);
    if (nested !== undefined) {
      Object.defineProperty(copy, field, {
        configurable: true,
        writable: true,
        enumerable: field === "error",
        value: copyDiagnostic(nested, token, seen),
      });
    }
  }
  const errors: unknown = Reflect.get(error, "errors");
  if (Array.isArray(errors)) {
    Reflect.set(
      copy,
      "errors",
      errors.map((nested) => copyDiagnostic(nested, token, seen)),
    );
  }
  return copy;
}

export function copyRedactedTelegramError(error: unknown, token?: string): Error {
  try {
    return copyDiagnostic(error, token, new WeakMap());
  } catch {
    return new Error("Telegram error details unavailable");
  }
}

export function redactTelegramError(error: unknown, token?: string): unknown {
  if (typeof error === "string") {
    return redactTelegramBotToken(error, token);
  }
  if (typeof error !== "object" || error === null) {
    return error;
  }

  try {
    const diagnostic = inspect(error, {
      colors: false,
      showHidden: true,
      depth: null,
      maxArrayLength: null,
      maxStringLength: null,
    });
    if (redactTelegramBotToken(diagnostic, token) === diagnostic) {
      return error;
    }
  } catch {
    // If inspection fails, do not let an uninspected value escape to debug output.
  }
  return copyRedactedTelegramError(error, token);
}
