import { spawn } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// The launchers run from a temporary copy of e2e/ with a fake .env and a stub
// bot. No test starts a real bot or talks to Telegram or OpenCode.

const E2E_DIR = resolve(__dirname, "../../e2e");
const BASE_ENV = "TELEGRAM_BOT_TOKEN=123456:TEST-token-value\nTELEGRAM_ALLOWED_USER_ID=1\n";
const SUPPORTED = "socks, socks4, socks4a, socks5, socks5h, http, https";
const SCENARIO_FILE = "folder scenario.env";
const TEST_HOME = join(".tmp", "e2e", "home");
const scenarioBase = [
  BASE_ENV.trimEnd(),
  "OPENCODE_SERVER_VERSION=v1",
  "OPENCODE_API_URL=http://fixture.invalid",
  "PROJECT_FOLDERS_INCLUDE=/base",
  "PROJECT_FOLDERS_EXCLUDE=/base/private",
  "PROJECTS_EXCLUDED_PATHS=/legacy",
  "LOG_LEVEL=info",
  "",
].join("\n");
const observedKeys = [
  "TELEGRAM_BOT_TOKEN",
  "OPENCODE_SERVER_VERSION",
  "OPENCODE_SERVER_MODE",
  "OPENCODE_SERVER_PASSWORD",
  "OPENCODE_BIN_PATH",
  "PROJECT_FOLDERS_INCLUDE",
  "PROJECT_FOLDERS_EXCLUDE",
  "PROJECTS_EXCLUDED_PATHS",
  "MESSAGE_FORMAT_MODE",
];

interface Launcher {
  name: string;
  script: string;
  enabled: boolean;
  forwardProxy: (scheme: string) => string[];
  faultProxy: string;
  scenario: string;
  skipBuild: string;
  version: string;
  command: (scriptPath: string, args: string[]) => [string, string[]];
}

const LAUNCHERS: Launcher[] = [
  {
    name: "PowerShell",
    script: "run-test-bot.ps1",
    enabled: process.platform === "win32",
    forwardProxy: (scheme) => ["-ForwardProxy", scheme],
    faultProxy: "-FaultProxy",
    scenario: "-ScenarioEnv",
    skipBuild: "-SkipBuild",
    version: "-OpencodeVersion",
    command: (scriptPath, args) => [
      "powershell.exe",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", scriptPath, ...args],
    ],
  },
  {
    name: "shell",
    script: "run-test-bot.sh",
    enabled: process.platform !== "win32",
    forwardProxy: (scheme) => ["--forward-proxy", scheme],
    faultProxy: "--fault-proxy",
    scenario: "--scenario-env",
    skipBuild: "--skip-build",
    version: "--opencode-version",
    command: (scriptPath, args) => ["bash", [scriptPath, ...args]],
  },
];

let root = "";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "run-test-bot-test-"));
  mkdirSync(join(root, "e2e"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function launch(
  launcher: Launcher,
  args: string[],
  options: { env?: string; inherited?: Record<string, string> } = {},
): Promise<{ code: number | null; output: string }> {
  const scriptPath = join(root, "e2e", launcher.script);
  copyFileSync(join(E2E_DIR, launcher.script), scriptPath);
  if (options.env !== undefined) {
    writeFileSync(join(root, "e2e", ".env"), options.env);
  }

  return run(launcher.command(scriptPath, args), options.inherited);
}

function run(
  [command, commandArgs]: [string, string[]],
  inherited: NodeJS.ProcessEnv = {},
): Promise<{ code: number | null; output: string }> {
  const env = { ...process.env };
  const isolatedKeys = new Set([...observedKeys, "TELEGRAM_PROXY_URL", "TELEGRAM_API_ROOT"]);
  for (const name of Object.keys(env)) {
    if (isolatedKeys.has(process.platform === "win32" ? name.toUpperCase() : name))
      delete env[name];
  }
  Object.assign(env, inherited);
  const child = spawn(command, commandArgs, { cwd: root, env });
  let output = "";
  child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
  child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
  return new Promise((resolveRun, rejectRun) => {
    child.on("error", rejectRun);
    child.on("close", (code) => resolveRun({ code, output }));
  });
}

function prepareScenarioFixture() {
  const require = createRequire(import.meta.url);
  const dotenvDir = dirname(require.resolve("dotenv/package.json"));
  mkdirSync(join(root, "node_modules"));
  cpSync(dotenvDir, join(root, "node_modules", "dotenv"), { recursive: true });
  copyFileSync(
    join(E2E_DIR, "prepare-scenario-env.mjs"),
    join(root, "e2e", "prepare-scenario-env.mjs"),
  );
  writeFileSync(join(root, "e2e", ".env.example"), BASE_ENV);
  mkdirSync(join(root, "dist"));
  writeFileSync(
    join(root, "dist", "index.js"),
    `const {config} = require("dotenv");
const {join} = require("node:path");
const {writeFileSync} = require("node:fs");
config({path: join(process.env.OPENCODE_TELEGRAM_HOME, ".env"), quiet: true});
const keys = ${JSON.stringify(observedKeys)};
writeFileSync("observed.json", JSON.stringify(Object.fromEntries(keys.map(key => [key, process.env[key]]))));`,
  );
  mkdirSync(join(root, "config", "opencode"), { recursive: true });
  writeFileSync(
    join(root, "config", "opencode", "service.json"),
    JSON.stringify({ password: "fixture-password" }),
  );
}

function readObservedEnv(): Record<string, string> {
  return JSON.parse(readFileSync(join(root, "observed.json"), "utf8")) as Record<string, string>;
}

/** PowerShell wraps error records at the console width, even mid-word. */
function expectMessage(output: string, message: string) {
  expect(output.replace(/\s/g, "")).toContain(message.replace(/\s/g, ""));
}

function expectStoppedBeforeBuild(result: { code: number | null; output: string }) {
  expect(result.code).not.toBe(0);
  expect(result.output).not.toContain("Building...");
  expect(existsSync(join(root, ".tmp", "e2e", "forward-proxy"))).toBe(false);
}

for (const launcher of LAUNCHERS) {
  describe.runIf(launcher.enabled)(`${launcher.name} launcher forward-proxy mode`, () => {
    it.each(["ftp", "SOCKS5"])("rejects the scheme %s before anything starts", async (scheme) => {
      const result = await launch(launcher, launcher.forwardProxy(scheme));

      expectMessage(result.output, `scheme '${scheme}'. Supported: ${SUPPORTED}.`);
      expectStoppedBeforeBuild(result);
      expect(existsSync(join(root, "e2e", ".env"))).toBe(false);
      expect(existsSync(join(root, ".tmp"))).toBe(false);
    });

    it("rejects the combination with the fault proxy", async () => {
      const result = await launch(
        launcher,
        [...launcher.forwardProxy("socks5h"), launcher.faultProxy],
        { env: BASE_ENV },
      );

      expectMessage(result.output, "cannot be combined with");
      expectStoppedBeforeBuild(result);
    });

    it.each(["TELEGRAM_PROXY_URL=socks5://10.0.0.1:1080", "TELEGRAM_API_ROOT=https://relay.test"])(
      "rejects %s set in e2e/.env",
      async (line) => {
        const name = line.split("=")[0];

        const result = await launch(launcher, launcher.forwardProxy("http"), {
          env: `${BASE_ENV}${line}\n`,
        });

        expectMessage(
          result.output,
          `cannot be used while ${name} is set in e2e/.env or the environment.`,
        );
        expectStoppedBeforeBuild(result);
      },
    );

    it.each(["TELEGRAM_PROXY_URL", "TELEGRAM_API_ROOT"])(
      "rejects %s inherited from the environment",
      async (name) => {
        const result = await launch(launcher, launcher.forwardProxy("socks4a"), {
          env: BASE_ENV,
          inherited: { [name]: "http://127.0.0.1:9" },
        });

        expectMessage(
          result.output,
          `cannot be used while ${name} is set in e2e/.env or the environment.`,
        );
        expectStoppedBeforeBuild(result);
      },
    );
  });

  describe.runIf(launcher.enabled)(`${launcher.name} launcher scenario env`, () => {
    beforeEach(prepareScenarioFixture);

    it.each(["v1", "v2"])(
      "applies empty and quoted values for %s and restores the base on the next launch",
      async (version) => {
        const scenario = [
          "# Windows line endings and a hash inside a quoted value",
          'PROJECT_FOLDERS_INCLUDE="/new path/#fixtures" # keep the hash',
          "PROJECT_FOLDERS_EXCLUDE=/discarded",
          "PROJECT_FOLDERS_EXCLUDE=",
          "",
        ].join("\r\n");
        const scenarioPath = join(root, SCENARIO_FILE);
        const runtimeEnv = join(root, TEST_HOME, ".env");
        writeFileSync(scenarioPath, scenario);
        writeFileSync(join(root, ".env"), "working config\n");

        const result = await launch(
          launcher,
          [launcher.skipBuild, launcher.version, version, launcher.scenario, SCENARIO_FILE],
          {
            env: scenarioBase,
            inherited: {
              PROJECT_FOLDERS_EXCLUDE: "/from-shell",
              PROJECTS_EXCLUDED_PATHS: "/stale-legacy",
              MESSAGE_FORMAT_MODE: "raw",
              XDG_CONFIG_HOME: join(root, "config"),
              OPENCODE_BIN_PATH: "caller-bin",
            },
          },
        );

        expect(result.code, result.output).toBe(0);
        const observed = readObservedEnv();
        expect(observed).toMatchObject({
          OPENCODE_SERVER_VERSION: version,
          OPENCODE_BIN_PATH: "caller-bin",
          PROJECT_FOLDERS_INCLUDE: "/new path/#fixtures",
          PROJECT_FOLDERS_EXCLUDE: "",
          PROJECTS_EXCLUDED_PATHS: "/legacy",
          TELEGRAM_BOT_TOKEN: "123456:TEST-token-value",
        });
        if (version === "v2") {
          expect(observed).toMatchObject({
            OPENCODE_SERVER_MODE: "standalone",
            OPENCODE_SERVER_PASSWORD: "fixture-password",
          });
        }
        expect(observed).not.toHaveProperty("MESSAGE_FORMAT_MODE");
        if (process.platform !== "win32") expect(statSync(runtimeEnv).mode & 0o777).toBe(0o600);
        expect(readFileSync(scenarioPath, "utf8")).toBe(scenario);
        expect(readFileSync(join(root, "e2e", ".env"), "utf8")).toBe(scenarioBase);
        expect(readFileSync(join(root, ".env"), "utf8")).toBe("working config\n");

        const baseline = await launch(launcher, [launcher.skipBuild]);

        expect(baseline.code, baseline.output).toBe(0);
        expect(readFileSync(runtimeEnv, "utf8")).toBe(scenarioBase);
        expect(readObservedEnv()).toMatchObject({
          OPENCODE_SERVER_VERSION: "v1",
          PROJECT_FOLDERS_INCLUDE: "/base",
          PROJECT_FOLDERS_EXCLUDE: "/base/private",
        });
      },
    );

    it("removes both a base and an inherited value when explicitly unset", async () => {
      writeFileSync(join(root, SCENARIO_FILE), "unset PROJECT_FOLDERS_EXCLUDE\n");

      const result = await launch(
        launcher,
        [launcher.skipBuild, launcher.scenario, SCENARIO_FILE],
        {
          env: scenarioBase,
          inherited: { PROJECT_FOLDERS_EXCLUDE: "/inherited" },
        },
      );

      expect(result.code, result.output).toBe(0);
      expect(readObservedEnv()).toMatchObject({
        PROJECT_FOLDERS_INCLUDE: "/base",
        PROJECTS_EXCLUDED_PATHS: "/legacy",
      });
      expect(readObservedEnv()).not.toHaveProperty("PROJECT_FOLDERS_EXCLUDE");
      expect(readFileSync(join(root, TEST_HOME, ".env"), "utf8")).not.toContain(
        "PROJECT_FOLDERS_EXCLUDE=",
      );
    });

    it("uses the parsed base version for standalone setup when the version flag is omitted", async () => {
      writeFileSync(join(root, SCENARIO_FILE), "PROJECT_FOLDERS_INCLUDE=/fixtures\n");

      const result = await launch(
        launcher,
        [launcher.skipBuild, launcher.scenario, SCENARIO_FILE],
        {
          env: scenarioBase.replace(
            "OPENCODE_SERVER_VERSION=v1",
            'export OPENCODE_SERVER_VERSION=" V2 "',
          ),
          inherited: { OPENCODE_SERVER_VERSION: "v1", XDG_CONFIG_HOME: join(root, "config") },
        },
      );

      expect(result.code, result.output).toBe(0);
      expect(readObservedEnv()).toMatchObject({
        OPENCODE_SERVER_VERSION: "v2",
        OPENCODE_SERVER_MODE: "standalone",
        OPENCODE_SERVER_PASSWORD: "fixture-password",
      });
    });

    it("still rejects the fault proxy when the parsed base sets a forward proxy", async () => {
      writeFileSync(join(root, SCENARIO_FILE), "PROJECT_FOLDERS_INCLUDE=/fixtures\n");

      const result = await launch(
        launcher,
        [launcher.faultProxy, launcher.scenario, SCENARIO_FILE],
        {
          env: `${scenarioBase}export TELEGRAM_PROXY_URL=socks5://proxy.test\n`,
        },
      );

      expectMessage(result.output, "cannot be used while e2e/.env sets TELEGRAM_PROXY_URL");
      expectStoppedBeforeBuild(result);
      expect(existsSync(join(root, ".tmp", "e2e", "fault-proxy"))).toBe(false);
    });

    it("rejects a newline-only upstream instead of starting the fault proxy with a default", async () => {
      writeFileSync(join(root, SCENARIO_FILE), "PROJECT_FOLDERS_INCLUDE=/fixtures\n");

      const result = await launch(
        launcher,
        [launcher.faultProxy, launcher.scenario, SCENARIO_FILE],
        {
          env: `${scenarioBase}TELEGRAM_API_ROOT="\\n"\n`,
        },
      );

      expectMessage(result.output, "Base TELEGRAM_API_ROOT must be a single line");
      expectStoppedBeforeBuild(result);
      expect(existsSync(join(root, ".tmp", "e2e", "fault-proxy"))).toBe(false);
    });

    it("passes the exact Unicode base upstream to the fault proxy", async () => {
      const upstream = "https://münich.example";
      const env = `\uFEFF${scenarioBase}TELEGRAM_API_ROOT=${upstream}\n`;
      writeFileSync(join(root, SCENARIO_FILE), "PROJECT_FOLDERS_INCLUDE=/fixtures\n");
      let result: Awaited<ReturnType<typeof launch>>;
      if (process.platform === "win32") {
        writeFileSync(join(root, "e2e", ".env"), env);
        copyFileSync(join(E2E_DIR, launcher.script), join(root, "e2e", launcher.script));
        const caller = join(root, "proxy-caller.ps1");
        writeFileSync(
          caller,
          `function Start-Process($FilePath, $ArgumentList, $WindowStyle) {
    $json = ConvertTo-Json -Compress -InputObject $ArgumentList
    [IO.File]::WriteAllText('proxy-args.json', $json)
}
function Invoke-RestMethod($Uri, $TimeoutSec) {}
& .\\e2e\\run-test-bot.ps1 -SkipBuild -FaultProxy -ScenarioEnv '${SCENARIO_FILE}'
`,
        );
        result = await run([
          "powershell.exe",
          ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", caller],
        ]);
      } else {
        writeFileSync(
          join(root, "e2e", "fault-proxy.mjs"),
          `import {renameSync, writeFileSync} from "node:fs";
writeFileSync("proxy-args.tmp", JSON.stringify(process.argv.slice(2)));
renameSync("proxy-args.tmp", "proxy-args.json");`,
        );
        writeFileSync(
          join(root, "proxy-readiness.cjs"),
          `global.fetch = async () => ({ok: require("node:fs").existsSync("proxy-args.json")});`,
        );
        result = await launch(
          launcher,
          [launcher.skipBuild, launcher.faultProxy, launcher.scenario, SCENARIO_FILE],
          { env, inherited: { NODE_OPTIONS: "--require ./proxy-readiness.cjs" } },
        );
      }

      expect(result.code, result.output).toBe(0);
      const args = JSON.parse(readFileSync(join(root, "proxy-args.json"), "utf8")) as string[];
      const upstreamIndex = args.indexOf("--upstream");
      expect(upstreamIndex).toBeGreaterThanOrEqual(0);
      expect(args[upstreamIndex + 1]?.replace(/^"|"$/g, "")).toBe(upstream);
    });

    it.each([
      ["export TELEGRAM_BOT_TOKEN=do-not-log", "TELEGRAM_BOT_TOKEN is not allowed"],
      ["unset OPENCODE_API_URL", "OPENCODE_API_URL is not allowed"],
      ["telegram_bot_token=do-not-log", "telegram_bot_token is not allowed"],
      ["PATH=do-not-log", "PATH is not allowed"],
      ["TTS_PROVIDER=edge", "TTS_PROVIDER is not allowed"],
      ["TELEGRAM_BOT_TOKEN: do-not-log", "expected VAR=value or unset VAR"],
      ['PROJECT_FOLDERS_INCLUDE="do-not-log', "expected a single-line quoted value"],
    ])("rejects %s without replacing the runtime file", async (input, message) => {
      writeFileSync(join(root, SCENARIO_FILE), `PROJECT_FOLDERS_INCLUDE=/valid\n${input}\n`);
      mkdirSync(join(root, TEST_HOME), { recursive: true });
      const runtimeEnv = join(root, TEST_HOME, ".env");
      writeFileSync(runtimeEnv, "previous .env\n");

      const result = await launch(launcher, [launcher.scenario, SCENARIO_FILE], { env: BASE_ENV });

      expectMessage(result.output, message);
      expectStoppedBeforeBuild(result);
      expect(result.output).not.toContain("do-not-log");
      expect(readFileSync(runtimeEnv, "utf8")).toBe("previous .env\n");
    });

    it.each([false, true])(
      "rejects a missing or non-file scenario (directory: %s)",
      async (dir) => {
        if (dir) mkdirSync(join(root, SCENARIO_FILE));

        const result = await launch(launcher, [launcher.scenario, SCENARIO_FILE], {
          env: BASE_ENV,
        });

        expectMessage(result.output, "Scenario env must be an existing, readable file");
        expectStoppedBeforeBuild(result);
        expect(existsSync(join(root, TEST_HOME, ".env"))).toBe(false);
      },
    );

    it("rejects invalid UTF-8 before replacing the runtime file", async () => {
      const invalid = Buffer.from('PROJECT_FOLDERS_INCLUDE="/caf\xe9"\n', "latin1");
      writeFileSync(join(root, SCENARIO_FILE), invalid);
      mkdirSync(join(root, TEST_HOME), { recursive: true });
      const runtimeEnv = join(root, TEST_HOME, ".env");
      writeFileSync(runtimeEnv, "previous .env\n");

      const result = await launch(launcher, [launcher.scenario, SCENARIO_FILE], { env: BASE_ENV });

      expectMessage(result.output, "Scenario env must be valid UTF-8");
      expectStoppedBeforeBuild(result);
      expect(readFileSync(runtimeEnv, "utf8")).toBe("previous .env\n");
      expect(readFileSync(join(root, SCENARIO_FILE))).toEqual(invalid);
    });

    it("only bootstraps a missing base when no scenario was requested", async () => {
      writeFileSync(join(root, SCENARIO_FILE), "PROJECT_FOLDERS_INCLUDE=/valid\n");

      const result = await launch(launcher, [launcher.scenario, SCENARIO_FILE]);

      expectMessage(result.output, "Base e2e/.env must be an existing, readable file");
      expectStoppedBeforeBuild(result);
      expect(existsSync(join(root, "e2e", ".env"))).toBe(false);

      const baseline = await launch(launcher, []);

      expectStoppedBeforeBuild(baseline);
      expect(readFileSync(join(root, "e2e", ".env"), "utf8")).toBe(BASE_ENV);
    });

    it("rejects a runtime .env linked to the scenario input", async () => {
      const scenario = "PROJECT_FOLDERS_INCLUDE=/fixtures\n";
      const scenarioPath = join(root, SCENARIO_FILE);
      const runtimeEnv = join(root, TEST_HOME, ".env");
      writeFileSync(scenarioPath, scenario);
      mkdirSync(join(root, TEST_HOME), { recursive: true });
      linkSync(scenarioPath, runtimeEnv);

      const result = await launch(launcher, [launcher.scenario, SCENARIO_FILE], { env: BASE_ENV });

      expectMessage(result.output, "it is also an input file");
      expectStoppedBeforeBuild(result);
      expect(readFileSync(scenarioPath, "utf8")).toBe(scenario);
      expect(readFileSync(runtimeEnv, "utf8")).toBe(scenario);
    });

    it("does not follow a linked test home", async () => {
      writeFileSync(join(root, SCENARIO_FILE), "PROJECT_FOLDERS_INCLUDE=/fixtures\n");
      const outside = join(root, "other-home");
      mkdirSync(outside);
      writeFileSync(join(outside, ".env"), "outside config\n");
      mkdirSync(join(root, ".tmp", "e2e"), { recursive: true });
      symlinkSync(outside, join(root, TEST_HOME), "junction");

      const result = await launch(launcher, [launcher.scenario, SCENARIO_FILE], { env: BASE_ENV });

      expectMessage(result.output, "requires a directory without links");
      expectStoppedBeforeBuild(result);
      expect(readFileSync(join(outside, ".env"), "utf8")).toBe("outside config\n");
    });

    it("fails safely when the runtime path is not a regular file", async () => {
      writeFileSync(join(root, SCENARIO_FILE), "PROJECT_FOLDERS_INCLUDE=/fixtures\n");
      const runtimeEnv = join(root, TEST_HOME, ".env");
      mkdirSync(runtimeEnv, { recursive: true });
      writeFileSync(join(runtimeEnv, "keep"), "unchanged");

      const result = await launch(launcher, [launcher.scenario, SCENARIO_FILE], { env: BASE_ENV });

      expectMessage(result.output, "destination is not a regular file");
      expectStoppedBeforeBuild(result);
      expect(readFileSync(join(runtimeEnv, "keep"), "utf8")).toBe("unchanged");
      expect(readdirSync(join(root, TEST_HOME))).toEqual([".env"]);
    });
  });
}

describe.runIf(process.platform === "win32")("PowerShell scenario caller environment", () => {
  it("restores inherited keys after a successful launch and a failing preflight in the same shell", async () => {
    prepareScenarioFixture();
    writeFileSync(join(root, "e2e", ".env"), scenarioBase);
    writeFileSync(join(root, SCENARIO_FILE), "unset PROJECT_FOLDERS_EXCLUDE\n");
    copyFileSync(join(E2E_DIR, "run-test-bot.ps1"), join(root, "e2e", "run-test-bot.ps1"));
    const caller = join(root, "caller.ps1");
    writeFileSync(
      caller,
      `$env:project_folders_exclude = '/from-caller'
$env:LOG_LEVEL = 'caller-level'
$env:OPENCODE_TELEGRAM_HOME = 'caller-home'
Remove-Item Env:TELEGRAM_API_ROOT -ErrorAction SilentlyContinue
Remove-Item Env:TELEGRAM_PROXY_URL -ErrorAction SilentlyContinue
function Assert-Restored {
    $empty = [Environment]::GetEnvironmentVariables().GetEnumerator() |
        Where-Object { $_.Key -ieq 'PROJECT_FOLDERS_INCLUDE' }
    if ($env:PROJECT_FOLDERS_EXCLUDE -cne '/from-caller' -or
        $env:LOG_LEVEL -cne 'caller-level' -or
        $env:OPENCODE_TELEGRAM_HOME -cne 'caller-home' -or
        $null -eq $empty -or $empty.Value -cne '') {
        throw 'Caller environment was not restored.'
    }
}
Assert-Restored
& .\\e2e\\run-test-bot.ps1 -SkipBuild -ScenarioEnv '${SCENARIO_FILE}'
Assert-Restored
$env:TELEGRAM_API_ROOT = 'https://relay.test'
try {
    & .\\e2e\\run-test-bot.ps1 -ForwardProxy http -ScenarioEnv '${SCENARIO_FILE}'
} catch {
    Write-Output $_.Exception.Message
}
Assert-Restored
Write-Output 'Caller environment restored after both launches.'
`,
    );

    const result = await run(
      ["powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", caller]],
      { project_folders_include: "" },
    );

    expect(result.code, result.output).toBe(0);
    expect(readObservedEnv()).not.toHaveProperty("PROJECT_FOLDERS_EXCLUDE");
    expectMessage(result.output, "cannot be used while TELEGRAM_API_ROOT is set");
    expectMessage(result.output, "Caller environment restored after both launches.");
  });
});
