import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import dotenv from "dotenv";

// Only behavioral settings from the bot config belong here. Keep service
// credentials/destinations, storage locations and stand controls out.
const allowed = new Set([
  "PROJECT_FOLDERS_INCLUDE",
  "PROJECT_FOLDERS_EXCLUDE",
  "PROJECTS_EXCLUDED_PATHS",
  "OPEN_BROWSER_ROOTS",
  "SESSIONS_LIST_LIMIT",
  "MESSAGES_LIST_LIMIT",
  "PROJECTS_LIST_LIMIT",
  "COMMANDS_LIST_LIMIT",
  "MODELS_LIST_LIMIT",
  "TASK_LIMIT",
  "SCHEDULED_TASK_EXECUTION_TIMEOUT_MINUTES",
  "SCHEDULED_TASK_DISABLE_NOTIFICATION",
  "BASH_TOOL_DISPLAY_MAX_LENGTH",
  "TRACK_BACKGROUND_SESSIONS",
  "MESSAGE_FORMAT_MODE",
  "MESSAGE_MERGE_WINDOW_MS",
  "INITIAL_SETTINGS_PRESET",
  "CODE_FILE_MAX_SIZE_KB",
  "OUTGOING_DOCUMENT_MAX_SIZE_MB",
  "FILE_INBOX_RETENTION_DAYS",
  "OPENCODE_MODEL_PROVIDER",
  "OPENCODE_MODEL_ID",
  "OPENCODE_AUTO_RESTART_ENABLED",
  "OPENCODE_MONITOR_INTERVAL_SEC",
  "STT_MODEL",
  "STT_LANGUAGE",
  "STT_REQUEST_FORMAT",
  "STT_NOTE_PROMPT",
  "TTS_MODEL",
  "TTS_VOICE",
  "TTS_RESPONSE_FORMAT",
]);

const quotedValue = /^(?:"(?:\\"|[^"])*"|'(?:\\'|[^'])*'|`(?:\\`|[^`])*`)\s*(?:#.*)?$/u;
const envName = /^[A-Za-z_][A-Za-z0-9_]*$/u;

function readInput(path, label) {
  try {
    const stat = statSync(path, { bigint: true });
    if (stat.isFile()) {
      return { stat, bytes: readFileSync(path) };
    }
  } catch {
    // Keep diagnostics free of file contents.
  }
  throw new Error(`${label} must be an existing, readable file: ${path}`);
}

function getStandValue(values, name) {
  if (process.platform !== "win32") return values.get(name);
  for (const [key, value] of values) {
    if (key.toUpperCase() === name) return value;
  }
}

function decodeScenario(bytes) {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error("Scenario env must be valid UTF-8.");
  }
}

function readOverrides(content) {
  const overrides = new Map();
  for (const [index, raw] of content.split(/\r\n?|\n/u).entries()) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const unset = /^unset\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:#.*)?$/u.exec(line);
    const assignment = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/u.exec(line);
    const name = unset?.[1] ?? assignment?.[1];
    if (!name || line.includes("\0")) {
      throw new Error(`Scenario line ${index + 1}: expected VAR=value or unset VAR.`);
    }
    if (!allowed.has(name)) {
      throw new Error(`Scenario line ${index + 1}: ${name} is not allowed in a scenario.`);
    }
    if (unset) {
      overrides.set(name, undefined);
      continue;
    }
    const value = assignment[2];
    if (/^["'`]/u.test(value) && !quotedValue.test(value)) {
      throw new Error(`Scenario line ${index + 1}: expected a single-line quoted value.`);
    }
    overrides.set(name, dotenv.parse(line)[name]);
  }
  return overrides;
}

function renderEnv(values) {
  const lines = [];
  for (const [name, value] of values) {
    const line = [value, `'${value}'`, `"${value}"`, `\`${value}\``]
      .map((candidate) => `${name}=${candidate}`)
      .find((candidate) => dotenv.parse(candidate)[name] === value);
    if (line === undefined) throw new Error(`Cannot write ${name} to the runtime .env.`);
    lines.push(line);
  }
  const content = `${lines.join("\n")}\n`;
  const parsed = dotenv.parse(content);
  if (
    Object.keys(parsed).length !== values.size ||
    [...values].some(([name, value]) => parsed[name] !== value)
  ) {
    throw new Error("Cannot write the merged runtime .env without changing its values.");
  }
  return content;
}

function writeRuntimeEnv(root, content, inputs) {
  let home = root;
  for (const part of [".tmp", "e2e", "home"]) {
    home = join(home, part);
    const existing = lstatSync(home, { throwIfNoEntry: false });
    if (existing && !existing.isDirectory()) {
      throw new Error(`Runtime .env requires a directory without links: ${home}`);
    }
    if (!existing) mkdirSync(home);
  }
  const destination = join(home, ".env");
  const existing = lstatSync(destination, { bigint: true, throwIfNoEntry: false });
  if (existing && !existing.isFile()) {
    throw new Error("Cannot replace the runtime .env: destination is not a regular file.");
  }
  if (existing && inputs.some(({ dev, ino }) => existing.dev === dev && existing.ino === ino)) {
    throw new Error("Cannot replace the runtime .env: it is also an input file.");
  }
  const stage = mkdtempSync(join(home, ".scenario-env-"));
  try {
    const stagedEnv = join(stage, ".env");
    writeFileSync(stagedEnv, content, { mode: 0o600, flag: "wx" });
    renameSync(stagedEnv, destination);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

try {
  const root = realpathSync(new URL("../", import.meta.url));
  const base = readInput(join(root, "e2e", ".env"), "Base e2e/.env");
  const scenario = readInput(process.argv[2], "Scenario env");
  const values = new Map(Object.entries(dotenv.parse(base.bytes)));
  const declaredVersion =
    getStandValue(values, "OPENCODE_SERVER_VERSION") ?? process.env.OPENCODE_SERVER_VERSION;
  const version = declaredVersion?.trim().toLowerCase() === "v2" ? "v2" : "v1";
  const hasProxy = getStandValue(values, "TELEGRAM_PROXY_URL") ? "set" : "";
  const apiRoot = getStandValue(values, "TELEGRAM_API_ROOT") ?? "";
  if (/[\r\n]/u.test(apiRoot)) throw new Error("Base TELEGRAM_API_ROOT must be a single line.");
  const keysToClear = new Set([
    ...allowed,
    ...[...values.keys()].filter((name) => envName.test(name)),
  ]);
  for (const [name, value] of readOverrides(decodeScenario(scenario.bytes))) {
    if (process.platform === "win32") {
      // dotenv populates a case-insensitive process environment on Windows.
      for (const baseName of values.keys()) {
        if (baseName.toUpperCase() === name) values.delete(baseName);
      }
    } else {
      values.delete(name);
    }
    if (value !== undefined) values.set(name, value);
  }
  writeRuntimeEnv(root, renderEnv(values), [base.stat, scenario.stat]);
  // Only the launchers consume this output. Windows PowerShell may decode
  // stdout in a legacy code page, so keep the metadata ASCII and nonempty.
  process.stdout.write(
    [
      version,
      `proxy:${hasProxy}`,
      `api-root:${Buffer.from(apiRoot, "utf8").toString("base64")}`,
      ...keysToClear,
      "",
    ].join("\n"),
  );
} catch (error) {
  process.stderr.write(`E2E scenario env: ${error.message}\n`);
  process.exitCode = 1;
}
