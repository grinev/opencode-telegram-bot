# OpenCode Telegram Bot

[![npm version](https://img.shields.io/npm/v/@grinev/opencode-telegram-bot)](https://www.npmjs.com/package/@grinev/opencode-telegram-bot)
[![npm downloads](https://img.shields.io/npm/dm/@grinev/opencode-telegram-bot)](https://www.npmjs.com/package/@grinev/opencode-telegram-bot)
[![CI](https://github.com/grinev/opencode-telegram-bot/actions/workflows/ci.yml/badge.svg)](https://github.com/grinev/opencode-telegram-bot/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22.14-brightgreen)](https://nodejs.org)
[![Follow updates](https://img.shields.io/badge/-Follow%20updates-333333?logo=x)](https://x.com/grin_rus)
[![Community](https://img.shields.io/badge/Community-Telegram-26A5E4?logo=telegram&logoColor=white)](https://t.me/+Fj_IyKRi6-41MGUy)

OpenCode Telegram Bot is a secure Telegram client for [OpenCode](https://opencode.ai) CLI that runs on your local machine.

Run AI coding tasks, monitor progress, switch models, and manage sessions from your phone.

No open ports, no exposed APIs. The bot communicates with your local OpenCode server and the Telegram Bot API only.

Platforms: macOS, Windows, Linux

Languages: English (`en`), العربية (`ar`), Deutsch (`de`), Español (`es`), Français (`fr`), Bahasa Indonesia (`id`), Italiano (`it`), 日本語 (`ja`), 한국어 (`ko`), Polski (`pl`), Português (Brasil) (`pt`), Русский (`ru`), Türkçe (`tr`), 简体中文 (`zh`)

<p align="center">
  <img src="assets/screencast.gif" width="45%" alt="OpenCode Telegram Bot screencast" />
</p>

> Two tools I built help me keep this project moving:
>
> - [Boardown](https://github.com/grinev/boardown) — a task board for planning work and tracking tasks in plain Markdown files.
> - [Stepan](https://github.com/grinev/stepan) — a tool for defining and running repeatable, step-by-step development workflows.

## Features

- **OpenCode V2 support** — works with the new OpenCode V2 as well as the classic V1; for setup details, see [Old and New OpenCode Versions](#old-and-new-opencode-versions)
- **Remote coding** — send prompts to OpenCode from anywhere, receive complete results with code sent as files
- **Session management** — create new sessions or continue existing ones, search sessions by title or ID in `/sessions`, and find projects by name in `/projects`
- **Track live session** — follow a live OpenCode CLI session; see [Track Existing Session](#track-existing-session)
- **Background session notifications** — get short notifications for replies, questions, permission requests, and successful detached manual compaction across projects and worktrees on the connected OpenCode server. They arrive even when no project is selected. Turn them off in `/settings` (default on). The button opens the session in its own project or worktree
- **Live status** — pinned message with current project/worktree, model, context usage, and changed files list, updated in real time
- **Model switching** — pick models from OpenCode favorites and recent history directly in the chat (favorites are shown first), or browse all models by provider
- **Agent modes** — switch between Plan and Build modes on the fly
- **Subagent activity** — watch live subagent progress in chat, including the current task, agent, model (with variant when set), and active tool step
- **Custom Commands** — browse and search OpenCode custom commands (and built-ins like `init`/`review`) by name or description in `/commands`, then run them with confirmation
- **Skills Catalog** — browse and search OpenCode skills by name or description in `/skills`, then run them immediately or with arguments in the next message
- **Session goals (V2)** — `/goal` asks for the objective in a separate text message and confirms automatic work and token spending. Start and Continue use the selected agent, model and variant, including in a fresh session before any ordinary prompt. The bottom keyboard keeps its short objective and Pause, Continue or Delete below queued messages. Pause stops future continuations; `/abort` also interrupts the current turn. To create another goal, stop and delete the old one first
- **Interactive Q&A** — answer agent questions and approve permissions via inline buttons
- **Runtime settings** — use `/settings` to change runtime preferences; see [Runtime Settings](#runtime-settings)
- **Voice prompts** — send voice/audio messages, transcribe them via a Whisper-compatible API, and optionally enable spoken replies in `/settings`
- **File attachments** — send images, PDF documents, and text-based files to OpenCode, including multiple files in one Telegram album
- **Images in replies** — project-relative Markdown images such as `![Chart](./chart.png)` appear as native photos inside the assistant's reply, including replay and scheduled results, on V1/V2 without shared storage
- **Math in replies** — `$...$` appears as native inline LaTeX in formatted assistant replies, including scheduled results; display equations still appear as separate math blocks
- **Reply documents** — ordinary project-relative Markdown links such as `[Report](./report.pdf)` deliver files after the complete reply text, in link order, before the footer, including replay and scheduled results. Files are read through OpenCode on V1/V2, including Docker without shared storage. V2 and V1 binary files keep their original bytes; V1 text files contain the server's trimmed text, without leading/trailing whitespace or the final newline. Code, bare paths and external URLs do not attach files; `![alt](path)` remains a photo. `OUTGOING_DOCUMENT_MAX_SIZE_MB` limits these documents and `/ls` downloads independently of code/diff and incoming-file limits. Raw mode is unchanged
- **Scheduled tasks** — schedule prompts to run later or on a recurring interval; see [Scheduled Tasks](#scheduled-tasks)
- **Message queue** — messages sent while the agent is busy are held and sent one by one afterwards (Queue) or, on OpenCode V2, steered into the running task (Steer); each waiting message is a bottom-keyboard button you can tap to withdraw it; `/detach` leaves waiting messages to the session they were sent to
- **Session dashboard** — the 📋 button shows the current project and session on the bottom keyboard. Tap it for a fresh snapshot of context, session cost and changed files, and tap Close to remove it without changing the session. The bot does not pin dashboards automatically; old pins can be removed manually.
- **Context control** — tap the bottom 📊 button to see context usage and the latest assistant message's tokens and cost; compact from the details with an inline confirmation
- **Input flow control** — when an interactive flow is active, the bot accepts only relevant input to keep context consistent and avoid accidental actions
- **Git worktree switching** — browse and switch between existing git worktrees for the current repository with `/worktree`
- **Security** — strict user ID whitelist; no one else can access your bot, even if they find it
- **Localization** — UI localization is supported for multiple languages (`BOT_LOCALE`)
- **Docker support** — run the bot as a container while OpenCode stays on the host; see [Docker Deployment](#docker-deployment)
- **Interactive file browser** — use `/ls` to browse files and directories inside the current project, open subdirectories, go back, and download files by tapping them
- **Attach a file to your next prompt** — tap **📎 Attach to next prompt** on a text file in `/ls`, and it is sent to OpenCode together with your next message, once

Planned features currently in development are listed in [Current Task List](PRODUCT.md#current-task-list).

## Prerequisites

- **Node.js 22.14+** — [download](https://nodejs.org)
- **OpenCode** — install from [opencode.ai](https://opencode.ai) or [GitHub](https://github.com/sst/opencode)
- **Telegram Bot** — you'll create one during setup (takes 1 minute)

## Quick Start

### 1. Create a Telegram Bot

1. Open [@BotFather](https://t.me/BotFather) in Telegram and send `/newbot`
2. Follow the prompts to choose a name and username
3. Copy the **bot token** you receive (e.g. `123456:ABC-DEF1234...`)

You'll also need your **Telegram User ID** — send any message to [@userinfobot](https://t.me/userinfobot) and it will reply with your numeric ID.

### 2. Start OpenCode Server

Run the OpenCode server on the same machine where the bot runs:

```bash
opencode serve
```

> The bot connects to the local OpenCode API at `http://localhost:4096` by default. For OpenCode V2, see [Old and New OpenCode Versions](#old-and-new-opencode-versions).

> After the bot is configured, you can also start and stop the local OpenCode server from Telegram with `/opencode_start` and `/opencode_stop`.

### 3. Install & Run

The fastest way — run directly with `npx`:

```bash
npx @grinev/opencode-telegram-bot@latest
```

> **Note:** This README tracks the `main` branch, which may include unreleased changes. The latest npm release may not include every feature described here yet. See [recent commits on `main`](https://github.com/grinev/opencode-telegram-bot/commits/main).

> Quick start is for npm usage. You do not need to clone this repository. If you run this command from the source directory (repository root), it may fail with `opencode-telegram: not found`. To run from sources, use the [Development](#development) section.

If required configuration is not supplied through process environment variables or an `.env` file, an interactive wizard will guide you through setup. It asks for interface language first, then your bot token, user ID, the OpenCode version (V1 or V2; V2 is offered on a first setup, a re-run offers the saved one), the OpenCode API URL (its default follows the version), and the OpenCode server credentials: the username, and a password that is optional for V1 and required for V2 (see [Old and New OpenCode Versions](#old-and-new-opencode-versions) for where to get it; on a re-run, Enter keeps the saved password). After that, you're ready to go. Open your bot in Telegram and start sending tasks.

#### Alternative: Global Install

```bash
npm install -g @grinev/opencode-telegram-bot
opencode-telegram start
```

`start` runs in the foreground by default. This is the recommended mode for `systemd`, Docker, local debugging, and other external process managers.

To run the bot in the built-in background mode instead:

```bash
opencode-telegram start --daemon
opencode-telegram status
opencode-telegram stop
```

> Built-in daemon mode is intended for standalone npm installs without an external supervisor. For `systemd`, `pm2`, or Docker, keep using `opencode-telegram start` without `--daemon`.

For Linux `systemd` setup, see [`docs/LINUX_SYSTEMD_SETUP.md`](./docs/LINUX_SYSTEMD_SETUP.md).

To reconfigure at any time:

```bash
opencode-telegram config
```

## Supported Platforms

| Platform | Status                                       |
| -------- | -------------------------------------------- |
| macOS    | Fully supported                              |
| Windows  | Fully supported                              |
| Linux    | Fully supported (tested on Ubuntu 24.04 LTS) |

## Bot Commands

| Command           | Description                                             |
| ----------------- | ------------------------------------------------------- |
| `/status`         | Bot version, server health, current project, session, and model info |
| `/usage`          | Show current OpenCode Go usage limits and reset times (V2 only) |
| `/new`            | Create a new session                                    |
| `/abort`          | Abort the current task                                  |
| `/detach`         | Detach from the current session without stopping it     |
| `/sessions`       | Browse, search by title or ID, and switch sessions        |
| `/recent`         | Browse recent sessions across projects and worktrees and attach directly. 🔔 marks an unseen reply after a Telegram send or after opening a running session in Telegram; known scheduled-task sessions do not show it. |
| `/messages`       | Browse user messages, revert or fork from a previous state     |
| `/projects`       | Browse, search by name, and switch OpenCode projects      |
| `/worktree`       | Switch between existing git worktrees                   |
| `/open`           | Add a project by browsing directories                   |
| `/ls`             | List directory contents, then tap to open or download   |
| `/settings`       | Change bot settings                                     |
| `/rename`         | Rename the current session                              |
| `/commands`       | Browse, search by name or description, and run custom commands |
| `/skills`         | Browse, search by name or description, and run OpenCode skills |
| `/mcps`           | Browse and toggle MCP servers                           |
| `/task`           | Create a scheduled task                                 |
| `/tasklist`       | Browse, delete and enable or disable recurring scheduled tasks |
| `/opencode_start` | Start the local OpenCode server on the bot machine      |
| `/opencode_stop`  | Stop the local OpenCode server, including during a run  |
| `/opencode_update` | Update the local CLI. On V1, send `/opencode_update confirm` to allow a possible upgrade to V2. Check compatibility before restarting the server. |
| `/reload`         | Reload the OpenCode configuration without restarting the server (V2 only) |
| `/goal`           | Enter a goal in the next message; view it and pause, continue or delete it from the bottom keyboard (V2 only) |
| `/help`           | Show available commands                                 |

Any regular text message is sent as a prompt to the coding agent only when no blocking interaction is active. Voice/audio messages are transcribed and then sent as prompts when STT is configured.

When the current project is a git repository, `/worktree` shows the existing worktrees for that repository. Status and pinned updates display the main project path with the active branch, and show a separate `Worktree` line when a linked worktree is selected.

## Message History, Revert, and Fork

The `/messages` command displays all user messages in the current session, sorted by time (newest first). Select a message to view its full text and access the **Revert** and **Fork** actions.

**Revert** rolls back the session state to the selected message, discarding all subsequent messages and agent responses. This is useful when you want to retry a different approach from a specific point in the conversation.

**Fork** creates a new session that branches from the selected message. The original session remains unchanged, and you can continue working in the new forked session. This is useful when you want to explore an alternative approach without losing the original conversation history.

## Scheduled Tasks

Scheduled tasks let you prepare prompts in advance and run them automatically later or on a recurring schedule. This is useful for periodic checks, routine code maintenance, or tasks you want OpenCode to execute while you are away from your computer. Use `/task` to create a scheduled task and `/tasklist` to review or delete existing ones. Recurring tasks can also be disabled and re-enabled without deleting them; missed runs are not replayed.

- Each task is created from the currently selected OpenCode project, model, and agent
- The agent is fixed when the task is created and every run uses it; it is shown in the creation confirmation and in the task details in `/tasklist`
- Tasks run outside your active chat session, so they do not interrupt or affect the current session flow
- A task that needs an answer or permission stops instead of waiting. The Telegram error and bot log show the questions and their options, or the permission name and requested patterns. Long errors are shortened to fit in one Telegram message.
- The minimum recurring interval is 5 minutes
- If a recurring task is still running when its next interval arrives, the bot does not start a parallel copy of the same task and does not replay missed intervals later
- By default, the bot waits up to 120 minutes for one scheduled task run; change this with `SCHEDULED_TASK_EXECUTION_TIMEOUT_MINUTES` if needed
- Up to 10 scheduled tasks can exist at once by default; change this with `TASK_LIMIT` in your `.env`

### Conditional silence

To skip delivery when there is nothing to report, put the condition in the task's prompt yourself. The bot does not append instructions or change the stored prompt. For example:

```text
Check the project for new dependency security advisories. Report new findings.
If there are no new findings, reply with exactly: [SILENT]
```

For successful once and recurring tasks, `[SILENT]` suppresses the entire result: no completion heading, response body, attachments, footer, or replacement notice. The run still succeeds: once tasks are removed as usual, and recurring tasks keep their normal run count and next scheduled run. Suppressed results are not queued for later delivery, even while another session is busy.

Matching is intentionally soft: the marker can be the whole response, a standalone first or last nonblank line, or a literal prefix such as `[SILENT]No changes`. Case and outer whitespace are ignored. Whole-response and edge-line candidates accept surrounding Unicode punctuation (except square brackets), so `**[SILENT]**` works; these candidates must be at most 64 characters before punctuation is stripped. A literal prefix has no response-length limit. Backticks and code fences are not stripped, malformed brackets are not repaired, and no other marker or short-response threshold is supported.

A mere mention such as `No changes. [SILENT]` is delivered normally. Errors and empty-response errors keep their existing handling. Ordinary chat replies are unaffected.

This is different from `SCHEDULED_TASK_DISABLE_NOTIFICATION` or notification-sound muting in `/settings`: muting still delivers messages, while `[SILENT]` skips delivery entirely.

## Track Existing Session

After you create a new session, select an existing one, or let the bot auto-create one from your first prompt, the bot automatically starts tracking that session. It follows live events from the same OpenCode session, shows external text input sent from another client, and lets you continue the same session from Telegram.

With **OpenCode V2** this works out of the box: all clients (TUI, desktop, web) connect to one background service, so just point the bot to it (see [Old and New OpenCode Versions](#old-and-new-opencode-versions)) and select or create the same session in Telegram.

With **OpenCode V1** the console OpenCode instance must be started on the same port the bot connects to. By default, OpenCode starts on a random port, so use one of the setups below.

- **Single TUI, simplest setup** — start OpenCode on a fixed port: `opencode --port 4096`
- Point the bot to `http://127.0.0.1:4096`, then select or create the same session in Telegram
- **Multiple TUI clients, shared backend** — start one backend: `opencode serve --port 4096`
- In each terminal client, connect with: `opencode attach http://127.0.0.1:4096`
- In the bot, select or create the same session to start tracking it automatically

## Old and New OpenCode Versions

The bot works with both the classic OpenCode V1 (`opencode-ai`) and the new OpenCode V2 (`@opencode/cli`). Their server APIs differ and the bot does not detect the version, so set `OPENCODE_SERVER_VERSION` (`v1` by default, or `v2`); changing it needs a bot restart.

|             | V1                      | V2                                                                   |
| ----------- | ----------------------- | -------------------------------------------------------------------- |
| Server      | `opencode serve`        | background service (`opencode serve --service`) by default; `opencode serve` without `--service` when `OPENCODE_SERVER_MODE=standalone` |
| Default URL | `http://localhost:4096` | `http://127.0.0.1:49374` (service). Standalone has no default: set `OPENCODE_API_URL` |
| Password    | optional                | required: `opencode service get password`, or `OPENCODE_SERVER_PASSWORD` for a standalone server |

Set `OPENCODE_API_URL` (host and port, no `/api` suffix) if the server runs elsewhere. Sessions are not shared between the versions. A wrong password or a server of the other version shows up as an error in the bot log.

`/opencode_start` and auto-restart run `opencode serve --port <port>` on V1 and, on V2, the background server (`opencode serve --service --port <port>`) unless `OPENCODE_SERVER_MODE=standalone`. Standalone runs `opencode serve --port <port>` without `--service` on an explicit `OPENCODE_API_URL` and does not connect to a registered server on another port. The port is taken from `OPENCODE_API_URL`. The bot refuses to start a server and logs the reason if the password is rejected, if the server or the local `opencode` is the other version, or, in service mode, if another V2 background server already runs on a different port. An unknown mode, or standalone without `OPENCODE_API_URL`, refuses bot startup instead. With both versions installed, the bot starts whichever one the `opencode` command runs. V1 ignores `OPENCODE_SERVER_MODE`.

## Configuration

### Localization

- Supported locales: `en`, `ar`, `de`, `es`, `fr`, `id`, `it`, `ja`, `ko`, `pl`, `pt`, `ru`, `tr`, `zh`
- The setup wizard asks for language first
- You can change locale later with `BOT_LOCALE`

### Local JSON Commands

Trusted local commands live in `<appHome>/local-commands/`, one JSON file per command. The filename becomes the command name, so `quota.json` appears as `/quota` in Telegram’s command menu after the bot restarts:

```json
{
  "description": "Show provider quota limits",
  "exec": "node /home/you/bin/quota.js",
  "allowWhenBusy": true
}
```

`description` and `exec` are required; `description` is a single line of at most 256 characters. Extra fields are ignored. Commands run through the platform shell with the bot’s OS permissions and inherited environment, from `<appHome>`; treat every file in this directory as trusted code. They receive no Telegram text or attachments, never invoke OpenCode, time out after 30 seconds, and are not listed in `/help` or `/commands`. `allowWhenBusy` defaults to `false`; it permits a command while OpenCode is working but never during an active bot interaction.

### Environment Variables

Configuration can be provided through process environment variables or an `.env` file. Process environment values take precedence. When installed via npm, the configuration wizard handles any missing required values and stores the generated `.env` file in your platform's app data directory:

- **macOS:** `~/Library/Application Support/opencode-telegram-bot/.env`
- **Windows:** `%APPDATA%\opencode-telegram-bot\.env`
- **Linux:** `~/.config/opencode-telegram-bot/.env`

| Variable                                   | Description                                                                                                           | Required | Default                  |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------- | :------: | ------------------------ |
| `TELEGRAM_BOT_TOKEN`                       | Bot token from @BotFather                                                                                             |   Yes    | —                        |
| `TELEGRAM_ALLOWED_USER_ID`                 | Your numeric Telegram user ID                                                                                         |   Yes    | —                        |
| `TELEGRAM_PROXY_URL`                       | SOCKS or HTTP(S) forward proxy for Telegram Bot API calls and file downloads                                         |    No    | —                        |
| `TELEGRAM_API_ROOT`                        | Custom Telegram Bot API root URL (e.g. nginx reverse-proxying `api.telegram.org`); applied to API calls and file downloads | No | `https://api.telegram.org` |
| `TELEGRAM_PROXY_SECRET`                    | Shared secret sent as `X-Proxy-Secret` header on every Bot API request and file download (used with `TELEGRAM_API_ROOT`) | No | —                        |
| `TELEGRAM_FORCE_IPV4`                      | Force IPv4 for direct Telegram API and file requests; useful when IPv6 DNS works but outbound IPv6 is broken           |    No    | `false`                  |
| `OPENCODE_SERVER_VERSION`                  | OpenCode server API version: `v1` or `v2`; must match the server you run; set by the setup wizard                     |    No    | `v1`                     |
| `OPENCODE_SERVER_MODE`                     | V2 only: `service` (default) or `standalone`. Standalone needs `OPENCODE_API_URL` and does not follow a registered server. V1 ignores it. An unknown value refuses startup |    No    | `service`                |
| `OPENCODE_BIN_PATH`                        | Absolute executable path for OpenCode on Linux/macOS; takes precedence over PATH and standard install-directory discovery |    No    | —                        |
| `OPENCODE_API_URL`                         | OpenCode server URL                                                                                                   |    No    | `http://localhost:4096` (V1), `http://127.0.0.1:49374` (V2) |
| `OPENCODE_AUTO_RESTART_ENABLED`            | Automatically restart a local OpenCode server when health-checks fail                                                 |    No    | `false`                  |
| `OPENCODE_MONITOR_INTERVAL_SEC`            | Health monitor interval in seconds when OpenCode auto-restart is enabled                                              |    No    | `300`                    |
| `OPENCODE_SERVER_USERNAME`                 | Server auth username                                                                                                  |    No    | `opencode`               |
| `OPENCODE_SERVER_PASSWORD`                 | Server auth password (needed for V2, see [Old and New OpenCode Versions](#old-and-new-opencode-versions))                                   |    No    | —                        |
| `OPENCODE_MODEL_PROVIDER`                  | Default model provider                                                                                                |   Yes    | `opencode`               |
| `OPENCODE_MODEL_ID`                        | Default model ID                                                                                                      |   Yes    | `big-pickle`             |
| `BOT_LOCALE`                               | Bot UI language (supported locale code, e.g. `en`, `ar`, `de`, `es`, `fr`, `id`, `it`, `ja`, `ko`, `pl`, `pt`, `ru`, `tr`, `zh`)  |    No    | `en`                     |
| `SESSIONS_LIST_LIMIT`                      | Sessions per page in `/sessions` and maximum sessions in `/recent`                                                    |    No    | `10`                     |
| `MESSAGES_LIST_LIMIT`                      | User messages per page in `/messages`                                                                                 |    No    | `10`                     |
| `PROJECTS_LIST_LIMIT`                      | Projects per page in `/projects`                                                                                      |    No    | `10`                     |
| `PROJECT_FOLDERS_INCLUDE`                 | Comma-separated folder trees to include; also the starting roots for `/open`                                         |    No    | *(unrestricted)*        |
| `PROJECT_FOLDERS_EXCLUDE`                 | Comma-separated folder trees to exclude; exclusions win over inclusions                                              |    No    | *(none)*                |
| `PROJECTS_EXCLUDED_PATHS`                  | Deprecated: exact exclusions for `/projects`, `/recent` and background notices when `PROJECT_FOLDERS_EXCLUDE` is absent |    No    | *(none)*                |
| `OPEN_BROWSER_ROOTS`                       | Deprecated: comma-separated starting roots for `/open` only when `PROJECT_FOLDERS_INCLUDE` is empty or absent        |    No    | `~` (home directory)     |
| `COMMANDS_LIST_LIMIT`                      | Items per page in `/commands` and `/skills`                                                                           |    No    | `10`                     |
| `MODELS_LIST_LIMIT`                        | Providers and provider models per page in the model picker                                                            |    No    | `10`                     |
| `TASK_LIMIT`                               | Maximum number of scheduled tasks that can exist at once                                                              |    No    | `10`                     |
| `SCHEDULED_TASK_EXECUTION_TIMEOUT_MINUTES` | Maximum time the bot waits for one scheduled task run before marking it failed                                        |    No    | `120`                    |
| `SCHEDULED_TASK_DISABLE_NOTIFICATION`      | Send scheduled task result/error messages without Telegram push notifications                                         |    No    | `false`                  |
| `BASH_TOOL_DISPLAY_MAX_LENGTH`             | Maximum displayed length for `bash` commands and `execute` code in Telegram summaries; longer ones are truncated      |    No    | `128`                    |
| `TRACK_BACKGROUND_SESSIONS`                | Track background notices across the connected OpenCode server, including with no project selected. Reply, question and permission notices require confirmed root sessions; detached manual compaction can also notify for a child |    No    | `true`                   |
| `MESSAGE_FORMAT_MODE`                      | Assistant reply formatting mode: `markdown` (native Telegram rich blocks) or `raw` (plain text)                       |    No    | `markdown`               |
| `MESSAGE_MERGE_WINDOW_MS`                  | Merge Telegram-split long text messages into one prompt after this wait window (ms); `0` disables merging             |    No    | `1500`                   |
| `INITIAL_SETTINGS_PRESET`                  | JSON object that seeds default `/settings` values on first run (keys not yet persisted); see [Runtime Settings](#runtime-settings) |    No    | `{}`                     |
| `CODE_FILE_MAX_SIZE_KB`                    | Max size (KB) for code/diff documents, incoming text files and `/ls` attach-to-prompt; not outgoing project downloads |    No    | `100`                    |
| `OUTGOING_DOCUMENT_MAX_SIZE_MB`            | Max outgoing project document size in MiB (1024 × 1024 bytes), shared by Markdown file links and `/ls` downloads; capped at 50, invalid/non-positive values use 50, exact limit allowed | No | `50` |
| `FILE_INBOX_DIR`                           | Directory for documents the model cannot ingest: the original file is saved there and its absolute path is passed to the agent; must be readable by the OpenCode server | No | `<bot home>/inbox` |
| `FILE_INBOX_RETENTION_DAYS`                | Delete locally saved uploads older than this many days; `0` keeps them forever                                         |    No    | `7`                      |
| `STT_API_URL`                              | Whisper-compatible API base URL (enables voice/audio transcription)                                                   |    No    | —                        |
| `STT_API_KEY`                              | API key for your STT provider                                                                                         |    No    | —                        |
| `STT_MODEL`                                | STT model name passed to `/audio/transcriptions`                                                                      |    No    | `whisper-large-v3-turbo` |
| `STT_LANGUAGE`                             | Optional language hint (empty = provider auto-detect)                                                                 |    No    | —                        |
| `STT_REQUEST_FORMAT`                       | STT request format: `multipart` (standard OpenAI/Groq Whisper) or `json` (base64 `input_audio` body, e.g. OpenRouter) |    No    | `multipart`              |
| `STT_NOTE_PROMPT`                          | Optional note prepended to the LLM prompt as `[Note: ...]` for voice transcriptions; empty / `false` / `0` disable it |    No    | —                        |
| `TTS_NOTE_PROMPT`                          | Optional note appended to the LLM prompt as `[Note: ...]` when the reply will be voiced; empty / `false` / `0` disable it |    No    | —                        |
| `DOC_EXTRACTOR_URL`                        | Document text extraction API URL (enables PDF/DOCX/PPTX extraction)                                                    |    No    | —                        |
| `DOC_EXTRACTOR_API_KEY`                    | API key for the document extractor (optional for self-hosted extractors)                                                |    No    | —                        |
| `TTS_PROVIDER`                             | TTS provider: `openai` for OpenAI-compatible APIs, `elevenlabs` for ElevenLabs, or `google` for Google Cloud TTS      |    No    | `openai`                 |
| `TTS_API_URL`                              | TTS API base URL for OpenAI-compatible APIs or ElevenLabs                                                             |    No    | —                        |
| `TTS_API_KEY`                              | TTS API key for OpenAI-compatible APIs or ElevenLabs                                                                  |    No    | —                        |
| `TTS_MODEL`                                | TTS model name. Passed as `model` for OpenAI-compatible APIs and `model_id` for ElevenLabs                            |    No    | `gpt-4o-mini-tts`        |
| `TTS_VOICE`                                | TTS voice name or ElevenLabs voice ID. Defaults to `alloy`, `21m00Tcm4TlvDq8ikWAM`, or `en-US-Studio-O` by provider   |    No    | provider-specific        |
| `TTS_RESPONSE_FORMAT`                      | OpenAI-compatible only: request `mp3` or `wav` (mono or stereo PCM16, 8–192 kHz, encoded to MP3 by the bot). Audio responses are limited to 32 MiB. |    No    | `mp3`                    |
| `GOOGLE_APPLICATION_CREDENTIALS`           | Path to a Google Cloud service account JSON key file for `TTS_PROVIDER=google`                                        |    No    | —                        |
| `LOG_LEVEL`                                | Log level (`debug`, `info`, `warn`, `error`)                                                                          |    No    | `info`                   |
| `LOG_RETENTION`                            | Number of log files to keep: launch files in `sources`, daily files in `installed`                                    |    No    | `10`                     |
| `BOT_HEALTH_PORT`                          | Port of the internal health endpoint (`/health`, `/health/live`, `/health/ready`) on `127.0.0.1`; `0` disables it      |    No    | off; `3100` in Docker    |

> **Keep your `.env` file private.** It contains your bot token. Never commit it to version control.

#### Project folder filters

The inclusion and exclusion lists apply to `/open`, `/projects`, `/sessions`, `/recent`, `/worktree` and background-session notices. Each entry matches the folder itself and its descendants. Use absolute paths or `~` for the bot process's home; relative entries stop startup. When the bot and OpenCode see different filesystems (including Docker or a remote server), use absolute paths as seen by OpenCode. The desktop `/open` browser still scans the bot's local filesystem.

With an inclusion list, `/open` starts at those folders; otherwise it starts at `OPEN_BROWSER_ROOTS` or the bot's home. Excluded roots are not replaced with fallbacks. The fallback roots do not restrict other commands or notices. Existing selections and live replies, questions and permissions in a followed session continue normally, but opening an ineligible folder again or creating a session there is blocked. Scheduled runs and their own replies are unaffected.

No migration is required for an existing `.env`. Leave `PROJECT_FOLDERS_EXCLUDE` unset to retain the old exact-match exclusions. Move entries from `PROJECTS_EXCLUDED_PATHS` to `PROJECT_FOLDERS_EXCLUDE` only if you also want to exclude their descendants on all covered surfaces; `PROJECT_FOLDERS_EXCLUDE=` explicitly turns off the legacy exclusions. Move `OPEN_BROWSER_ROOTS` entries to `PROJECT_FOLDERS_INCLUDE` only if you want those roots to restrict all covered surfaces, not just `/open`.

Logs are written to `./logs` when running from sources and to the runtime config directory `logs/` folder in `installed` mode. Log rotation depends on runtime mode: `sources` creates one file per bot launch, while `installed` appends to one file per day. Old log files are removed according to `LOG_RETENTION`.

### Runtime Settings

Runtime preferences are changed from `/settings` and stored in `settings.json`:

- Output mode: `full` (default) shows individual progress; `compact` shows one updating progress card per stretch of work, which can become a one-line summary; `minimal` shows only a static `⏳ Working` between visible replies and prompts. Minimal removes the message before the reply first appears, or when a prompt appears or work ends, without an activity summary. It does not change reply delivery or streaming.
- Delete progress on finish: available only in Compact, removes each progress card instead of showing its summary
- Thinking content display: available only in Full
- Assistant run footer display
- Notifications from other sessions: on by default, across projects and worktrees. Only confirmed root sessions send background notices about replies, questions and permissions. Detached manual compaction can still report success for a child session. Off silences these notices without stopping tracking; pending questions and permissions stay answerable from a TUI or Desktop.
- Startup and connection notices: on by default. Turn off to stop the "🟢 Bot started", "🔌 Connected/reconnected", and automatic reconnect session-restore messages after a restart or reconnect; the bottom keyboard still updates on the next bot message.
- Diff file attachments: available only in Full; files in the assistant reply are unaffected
- Response streaming mode: `edit` (default), `draft (experimental)`, or `off`. With `off`, each completed assistant reply is sent in full as soon as it is ready, without a preview and without waiting for the turn to end. Thinking, progress and interactive prompts are unaffected. A mode change applies to the next reply.
- Audio replies: `off`, `all`, or `auto` when TTS is configured
- Message queue: `Off`, or what happens to text, voice, photos, rich formatted messages with photos, documents, and media groups sent while the agent is busy — on OpenCode V2 `Queue` or `Steer` (the default), on V1 `On` (the bot's own queue, off by default)

With the message queue on, text, transcribed voice, photos, rich formatted messages with photos, supported documents, and media groups sent while the agent is busy are accepted instead of being turned down. At most `MAX_QUEUED_PROMPTS` (5) messages wait at a time. Waiting messages appear as buttons above the usual bottom-keyboard grid — tap one to withdraw it — and `/abort`, `/opencode_stop` or a session/project switch withdraws them all. When a waiting message is picked up, its button disappears and its text is quoted as external user input.

`/detach` does not withdraw them: they stay with the detached session and reach it as if the bot had stayed attached, with the agent and model selected at `/detach` — a message still being transcribed or downloaded included. Their buttons leave the keyboard and they no longer count toward the limit. A later session or project switch leaves them alone; `/abort` after returning to that session, or `/opencode_stop`, withdraws them. Picked up while detached, they show nothing in the chat beyond the usual background notification; back in the session before pickup, each is quoted as external user input when it starts.

On OpenCode V2 a waiting message is sent to OpenCode at once and waits in the session's inbox, not in the bot: with `Steer` the running task picks it up at its next step without starting a new run or progress stretch; with `Queue` it starts its own run once the task finishes. Nothing is held by the bot, so there is no queued-media size limit, and after a bot restart the buttons are gone while OpenCode still delivers the messages.

On OpenCode V1 the bot holds the messages itself and sends them one at a time as each run finishes. Its queue also holds at most 20 MiB of raw Telegram media bytes in total; the limit is checked from reliable Telegram `file_size` metadata before media is downloaded or prepared, while base64 data-URI expansion is not counted. Queued media without a reliable source size is refused while the task is busy.

You can seed the initial defaults for any of these settings without hard-coding them in your Docker image by setting `INITIAL_SETTINGS_PRESET` to a JSON object. Only keys not yet persisted in `settings.json` are affected — settings the user has already changed via `/settings` are left untouched:

```env
INITIAL_SETTINGS_PRESET={"showAssistantRunFooter":false,"outputMode":"minimal","ttsMode":"auto"}
```

For output mode, a saved `outputMode` wins. An older saved `compactOutputMode` still means `compact` for `true` and `full` for `false`, and takes precedence over the preset. The preset also accepts that legacy boolean when it has no `outputMode`.

For compatibility, an existing preset may still contain the boolean `pinnedDashboardEnabled`. It is accepted but has no effect.

Settings are written atomically: the new content goes to a temporary file that then replaces `settings.json`, and the previous version is kept as `settings.json.bak`. A crash during a write can never leave a truncated file — the bot falls back to the backup on the next start. If both `settings.json` and `settings.json.bak` are unreadable, the bot refuses to start instead of overwriting them, and the error names the file so you can fix or remove it manually.

### Reverse Proxy (Optional)

For environments that block `api.telegram.org` but allow your own HTTPS endpoint (corporate networks, restricted regions), you can route Bot API traffic through a reverse proxy you control. This is an alternative to the SOCKS/HTTP forward proxy configured with `TELEGRAM_PROXY_URL`.

Set `TELEGRAM_API_ROOT` to your reverse-proxy URL — both Bot API calls and file downloads (including voice/audio files) will use it. Optionally set `TELEGRAM_PROXY_SECRET` so the bot sends an `X-Proxy-Secret` header your proxy can use to authorize callers.

`.env`:

```env
TELEGRAM_API_ROOT=https://tg-proxy.yourdomain.com
TELEGRAM_PROXY_SECRET=some-long-random-string
```

Example nginx config:

```nginx
server {
    listen 443 ssl http2;
    server_name tg-proxy.yourdomain.com;

    ssl_certificate     /etc/letsencrypt/live/tg-proxy.yourdomain.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/tg-proxy.yourdomain.com/privkey.pem;

    access_log off;  # the bot token appears in URL paths
    client_max_body_size 50m;

    if ($http_x_proxy_secret != "some-long-random-string") { return 403; }

    location / {
        proxy_pass https://api.telegram.org;
        proxy_ssl_server_name on;
        proxy_set_header Host api.telegram.org;
    }
}
```

`TELEGRAM_API_ROOT` and `TELEGRAM_PROXY_URL` are alternative connectivity modes — the former picks the URL the bot connects to (a reverse proxy on your side), while the latter tunnels TCP through a forward proxy. Configure only one of them; the bot rejects using both at startup.

### Force IPv4 for Telegram (Optional)

If the bot fails during startup with errors such as `Network request for 'setMyCommands' failed` or `Network request for 'getWebhookInfo' failed`, and the same machine has broken outbound IPv6 connectivity, force direct Telegram requests to use IPv4:

```env
TELEGRAM_FORCE_IPV4=true
```

This affects direct Bot API calls and Telegram file downloads. It is not a replacement for `TELEGRAM_PROXY_URL` or `TELEGRAM_API_ROOT` when Telegram is blocked by the network.

### Voice and Audio Transcription (Optional)

If `STT_API_URL` and `STT_API_KEY` are set, the bot will:

1. Accept `voice` and `audio` Telegram messages
2. Transcribe them via `POST {STT_API_URL}/audio/transcriptions`
3. Show recognized text in chat
4. Send the recognized text to OpenCode as a normal prompt

If `STT_NOTE_PROMPT` is set to a non-empty value other than `false` or `0`, the bot prepends `[Note: ...]` to the transcription before sending it to the LLM. The recognized text shown in Telegram stays unchanged.

If TTS is configured, you can choose spoken reply behavior in `/settings`: `off` disables spoken replies, `all` adds a Telegram voice message to each assistant reply, and `auto` adds one only after voice/audio prompts. The preference is stored in `settings.json` and persists across restarts.

If `TTS_NOTE_PROMPT` is set to a non-empty value other than `false` or `0`, the bot appends `[Note: ...]` to the prompt when the reply will be voiced and TTS is configured. The note is not shown in Telegram.

OpenAI-compatible TTS configuration example:

```env
TTS_PROVIDER=openai
TTS_API_URL=https://api.openai.com/v1
TTS_API_KEY=your-tts-api-key
TTS_MODEL=gpt-4o-mini-tts
TTS_VOICE=alloy
```

ElevenLabs TTS configuration example:

```env
TTS_PROVIDER=elevenlabs
TTS_API_URL=https://api.elevenlabs.io/v1
TTS_API_KEY=your-elevenlabs-api-key
TTS_MODEL=eleven_flash_v2_5
TTS_VOICE=21m00Tcm4TlvDq8ikWAM
```

Google Cloud TTS configuration example:

```env
TTS_PROVIDER=google
TTS_VOICE=en-US-Studio-O
GOOGLE_APPLICATION_CREDENTIALS=/path/to/service-account-key.json
```

Supported provider examples (Whisper-compatible):

- **OpenAI**
  - `STT_API_URL=https://api.openai.com/v1`
  - `STT_MODEL=whisper-1`
- **Groq**
  - `STT_API_URL=https://api.groq.com/openai/v1`
  - `STT_MODEL=whisper-large-v3-turbo`
- **Together**
  - `STT_API_URL=https://api.together.xyz/v1`
  - `STT_MODEL=openai/whisper-large-v3`

If STT variables are not set, voice/audio transcription is disabled and the bot will ask you to configure STT.

### Document Text Extraction (Optional)

If `DOC_EXTRACTOR_URL` is set, the bot will extract text from PDF, DOCX, PPTX, and other document files using an external API when the current model does not natively support document input.

The API contract is:

- **Endpoint:** `POST {DOC_EXTRACTOR_URL}`
- **Content-Type:** `multipart/form-data`
- **Field:** `file` — the document binary
- **Authorization:** `Bearer {DOC_EXTRACTOR_API_KEY}` (only sent when a key is configured)
- **Response:** JSON `{ "text": "extracted content..." }`

If the extractor is not configured and the model doesn't support documents, the original file is saved locally instead (see below).

### Unsupported Documents (Local Files)

Telegram documents that cannot be passed to the model — `.zip`, `.sqlite`, `.bin`, or an office file the current model cannot ingest — are saved unchanged, and the agent gets an absolute path to the original file in the prompt. The bot does not parse, convert or extract anything from these files; the agent decides how to inspect them.

- Files are written to `FILE_INBOX_DIR` (`<bot home>/inbox` by default). Each upload gets its own directory, so the original filename is kept; directories are created with mode `700` and files with `600` on Linux and macOS.
- The prompt marks the path as a local file, never as a native model attachment.
- Saved uploads older than `FILE_INBOX_RETENTION_DAYS` (default `7`; `0` keeps them) are removed the next time a file is saved. Only directories the bot created are pruned, so other files in a shared inbox are left alone.
- The Telegram Bot API does not allow bots to download files larger than 20 MB, so such uploads are rejected with a notice and nothing is sent to OpenCode.
- Albums are handled the same way: supported items are attached natively and unsupported ones are saved locally in the same prompt.

If the bot and the OpenCode server do not share a filesystem (Docker, a remote server), mount the same directory into both and set `FILE_INBOX_DIR` to the path **as the OpenCode server sees it**. The bot cannot verify that the agent can read the path; when the directories are not shared, the agent reports back that the file is unavailable.

### Model Configuration

The model picker uses OpenCode local model state (`favorite` + `recent`):

- Favorites are shown first, then recent
- Models already in favorites are not duplicated in recent
- Current model is marked with `✅`
- Default model from `OPENCODE_MODEL_PROVIDER` + `OPENCODE_MODEL_ID` is always included in favorites

To add a model to favorites, open OpenCode TUI (`opencode`), go to model selection, and press **Cmd+F/Ctrl+F** on the model.

To pick a model that is neither a favorite nor recent, tap **🗂 Providers** in the model picker: it lists the connected providers, then the models of the selected one, both paginated by `MODELS_LIST_LIMIT`.

## Security

The bot enforces a strict **user ID whitelist**. Only the Telegram user whose numeric ID matches `TELEGRAM_ALLOWED_USER_ID` can interact with the bot. Messages from any other user are silently ignored and logged as unauthorized access attempts.

Since the bot runs locally on your machine and connects to your local OpenCode server, there is no external attack surface beyond the Telegram Bot API itself. The optional health endpoint (`BOT_HEALTH_PORT`) binds to `127.0.0.1` only and serves read-only status.

## Development

### Running from Source

```bash
git clone https://github.com/grinev/opencode-telegram-bot.git
cd opencode-telegram-bot
npm install
cp .env.example .env
# Edit .env with your bot token, user ID, and model settings
```

Build and run:

```bash
npm run dev
```

### Docker Deployment

The bot can also be run as a container using Docker and Docker Compose. The image contains **only the Telegram bot**. OpenCode stays on the host and must already be running before you start the container (`opencode serve --port 4096` on V1; for V2 see below). `/opencode_start` and `/opencode_stop` do not work from inside the container.

```bash
git clone https://github.com/grinev/opencode-telegram-bot.git
cd opencode-telegram-bot
cp .env.example .env
# Edit .env with your bot token, user ID, and model settings
```

`.env` stays on the host. It is injected at runtime and is not copied into the image.

#### Published container images

Official container images are published to GitHub Container Registry at `ghcr.io/grinev/opencode-telegram-bot` for `linux/amd64` and `linux/arm64`. Download the latest stable image with:

```bash
docker pull ghcr.io/grinev/opencode-telegram-bot:latest
```

To use a specific published release, replace `latest` with its version number (without the `v` prefix). Release candidates use their exact version tag, such as `0.27.0-rc.1`, and do not update `latest`. The Docker Compose commands below build the image locally instead of using the published image.

WAV-to-MP3 conversion uses the [LAME](https://lame.sourceforge.io/) encoder through `@breezystack/lamejs` (LGPL-3.0). The image includes its notice, the GPL and LGPL texts, and the [exact encoder source](https://codeload.github.com/gideonstele/lamejs/tar.gz/1fb0ef5fa177413107e2e107d054a9b994e3f79c) under `/app/licenses/lamejs/`.

**Linux** (OpenCode on the host at `127.0.0.1:4096`):

```bash
docker compose up -d --build
```

**macOS / Windows (Docker Desktop):** host networking does not reach OpenCode on the Windows/macOS localhost. Use the Desktop override, which talks to the host via `host.docker.internal`:

```bash
docker compose -f docker-compose.yml -f docker-compose.desktop.yml up -d --build
```

Follow logs:

```bash
docker compose logs -f opencode-bot
```

Stop:

```bash
docker compose down
```

#### Persistence

Runtime state (settings, logs, SQLite databases) is stored in a Docker named volume `opencode-bot-data` mapped to `/app/data` inside the container. The volume is created automatically on first run. It is the bot's own state, not your project files. OpenCode on the host continues to edit projects on the host disk.

#### Configuration

All configuration is provided through environment variables in the `.env` file. Compose also sets `OPENCODE_TELEGRAM_CONTAINER=1` so the bot can warn about commands that need the host filesystem or a local OpenCode process.

- `OPENCODE_API_URL` — URL of the OpenCode server. On Linux with the default compose file this is `http://127.0.0.1:4096` via `network_mode: host`. The Desktop override sets `http://host.docker.internal:4096`.
- `FILE_INBOX_DIR` — by default unsupported documents are saved to `/app/data/inbox` inside the container, a path OpenCode on the host cannot read. Bind-mount a host directory that the OpenCode server can read and set `FILE_INBOX_DIR` to it; see [Unsupported Documents](#unsupported-documents-local-files).
- `BOT_HEALTH_PORT` — the image serves a health endpoint on `127.0.0.1:3100` by default, and its `HEALTHCHECK` probes `/health/live`: the container is `unhealthy` only when the bot itself does not answer, or when the endpoint could not start (for example, the port is taken on the host under `network_mode: host`; the log says why). OpenCode being down does not make the container unhealthy — `/health` reports it as `degraded` and `/health/ready` answers `503`. Set another port in `.env` if 3100 is taken, or `0` to turn the endpoint off (the healthcheck then always passes). The endpoint is reachable from the host's loopback with the Linux compose file and only from inside the container with the Desktop override.
- **OpenCode V2 in Docker** — both compose files point to a V1 server on port 4096. For V2, set `OPENCODE_SERVER_VERSION=v2`, `OPENCODE_SERVER_PASSWORD` and `OPENCODE_API_URL` together: in `.env` on Linux (for example `http://127.0.0.1:49374`), and by changing the URL in `docker-compose.desktop.yml` on Docker Desktop to the host address the V2 server listens on.

#### Commands that are not available in Docker

These need the bot process to see host project paths or to spawn/stop `opencode` in the same machine namespace. The default image does neither, so the bot replies with a warning instead of a generic error:

- `/open` — directory browser to add a project
- `/ls` — project file browser / download / attach
- `/opencode_start`, `/opencode_stop` and `/opencode_update`
- `/worktree`

`/projects`, `/sessions`, prompts, and live updates still go through the OpenCode HTTP API and work as usual.

Port 4096 is **not** exposed by the bot image; it belongs to the OpenCode server, which runs separately. The only port the bot itself listens on is the loopback health port.

### Available Scripts

| Script                          | Description                          |
| ------------------------------- | ------------------------------------ |
| `npm run dev`                   | Build and start (development)        |
| `npm run build`                 | Compile TypeScript                   |
| `npm start`                     | Run compiled code                    |
| `npm run release:prepare`       | Bump version and seed release notes  |
| `npm run release:notes:preview` | Preview auto-generated release notes |
| `npm run lint`                  | ESLint check (zero warnings policy)  |
| `npm run typecheck`             | Type-check `src` and `tests`         |
| `npm run format`                | Format code with Prettier            |
| `npm test`                      | Run tests (Vitest)                   |
| `npm run test:coverage`         | Tests with coverage report           |

> **Note:** No file watcher or auto-restart is used. The bot maintains persistent SSE and long-polling connections — automatic restarts would break them mid-task. After making changes, restart manually with `npm run dev`.

## Troubleshooting

**Bot doesn't respond to messages**

- Make sure `TELEGRAM_ALLOWED_USER_ID` matches your actual Telegram user ID (check with [@userinfobot](https://t.me/userinfobot))
- Verify the bot token is correct

**"OpenCode server is not available"**

- Ensure an OpenCode server is running at the configured `OPENCODE_API_URL` (default: `http://localhost:4096` on V1, `http://127.0.0.1:49374` on V2)
- Check that `OPENCODE_SERVER_VERSION` matches the server you run, and on V2 that `OPENCODE_SERVER_PASSWORD` is correct (an authentication error in the bot log means a wrong password)
- For a local setup, you can start it with `opencode serve` or use `/opencode_start` in Telegram
- For VPS/systemd setups with scheduled tasks, enable `OPENCODE_AUTO_RESTART_ENABLED=true` to let the bot restart a local OpenCode server when health-checks fail
- If `OPENCODE_API_URL` points to a remote server, verify that the address is reachable from the bot machine and that the remote server is healthy

**No models in model picker**

- Add models to your OpenCode favorites: open OpenCode TUI, go to model selection, press **Ctrl+F** on desired models
- Verify `OPENCODE_MODEL_PROVIDER` and `OPENCODE_MODEL_ID` point to an available model in your setup

**Linux: permission denied errors**

- Make sure the CLI binary has execute permission: `chmod +x $(which opencode-telegram)`
- Check that the config directory is writable: `~/.config/opencode-telegram-bot/`

## Contributing

Please follow commit and release note conventions in [CONTRIBUTING.md](CONTRIBUTING.md).

## Community

Have questions, want to share your experience using the bot, or have an idea for a feature? Join the [Telegram group](https://t.me/+Fj_IyKRi6-41MGUy) for announcements and discussions, or start a thread in [GitHub Discussions](https://github.com/grinev/opencode-telegram-bot/discussions).

## Support

This project is free and open source. Development and testing run on paid AI model subscriptions, and donations go directly toward those.

If you find this bot useful, you can support it here: [Donate](https://donate.trybit.com/D9J1UVKT)

Any amount helps — thank you!

## License

[MIT](LICENSE) © Ruslan Grinev
