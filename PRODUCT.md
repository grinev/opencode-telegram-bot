# OpenCode Telegram Bot

Telegram bot client for OpenCode that lets you run and monitor coding tasks on your local machine from Telegram.

> Project concept and boundaries are documented in [`CONCEPT.md`](./CONCEPT.md).
> Proposed changes that alter the core interaction model should be discussed before implementation.

## Concept

The app works as a bridge between Telegram and a locally running OpenCode server:

- You send prompts from Telegram
- The bot forwards them to OpenCode
- The app listens to OpenCode SSE events
- Results are aggregated and sent back in Telegram-friendly format

No public inbound ports are required for normal usage.

## Target Usage Scenario

1. The user works on a project locally with OpenCode (Desktop/TUI).
2. They finish the local session and leave the computer.
3. Later, while away, they run this bridge service and connect via Telegram.
4. They choose an existing session or create a new one.
5. They send coding tasks and receive periodic progress updates.
6. They receive completed assistant responses in chat and continue the workflow asynchronously.

## Functional Requirements

### OpenCode server management

- Check OpenCode server status (running / not running)
- Start OpenCode server from the app (`opencode serve`)
- Stop OpenCode server from the app
- Optionally monitor and auto-restart a local OpenCode server

### Project management

- Fetch available projects from OpenCode API (name + path)
- Select and switch projects
- Persist selected project between restarts (`settings.json`)

### Session management

- Fetch last N sessions (name + date)
- Select an existing session and automatically follow its live updates
- Switching to an existing session adopts the agent, model, and variant it last ran with
- Create a new session
- Use OpenCode-generated session title (based on conversation)

### Task handling

- Send text prompts to OpenCode
- Session guidance explains background shell work, completion notifications, and scoped delegation to available subagents without changing account-wide settings
- Session guidance delegates suitable independent work to verified zero-cost OpenCode models by task difficulty; OpenAI use is limited to GPT-6.1 Sol with low/medium/high reasoning, without automatically changing the primary session model
- Free-model selection compares actual input capabilities, implementation/reasoning quality, tool reliability, context limits and measured responsiveness; reuse relevant results and use identical small probes when needed rather than making name-based rankings
- Accept voice/audio messages, transcribe via Whisper-compatible STT API, and forward recognized text as prompts
- Accept videos, animations, video notes and video documents (including albums); on V2 use local FFmpeg/ffprobe and timestamped images because its transport does not forward raw video, within the shared 20 MiB download cap and per-batch frame/time budgets
- Accept ZIP, DVP and DPA documents from the owner, including document albums, up to 20 MiB per file; store the original bytes privately for tool access instead of opening or extracting them automatically
- Interrupt current task (ESC equivalent)
- Optionally queue text, transcribed voice, photos, rich formatted messages with photos, supported documents, and media groups sent while a task is running; hold at most `MAX_QUEUED_PROMPTS` (5) items and 20 MiB of raw Telegram media bytes, checked from reliable `file_size` before downloads
- Handle OpenCode questions with inline options and custom text answers
- Send selected/custom answers back to OpenCode (`question.reply`)
- Handle permission requests interactively (`allow once` / `always` / `reject`)

### Result delivery

- Acknowledge received owner messages immediately with a reaction (localized text fallback), and keep typing active during silent foreground work before the first assistant token; stop it on idle, failure, or detach
- Send each completed assistant response after completion signal from SSE
- If that send fails, the reply is not sent again; when Telegram accepts sends again, the chat gets a notice that the last assistant reply was not delivered
- After a mid-session Telegram outage, the next new message is answered without restarting the app
- Compact output mode shows thinking and writing on its single progress message from the start of work; that message is removed or marked finished when the run completes
- Compact output mode shows thinking and writing on one progress message per stretch of work between replies and prompts, from the start of that stretch; the message is removed or marked finished when the reply or prompt lands, or when the run ends if nothing followed
- In full mode, show every foreground tool operation when it starts, without a timer until 20 seconds; edit its line in place as it runs and finishes, keeping parallel operations in start order. A finished call lasting at least 20 seconds shows its total duration. Subagent (`task`) operations use their cards instead of tool lines; a tool delivered as a document loses its running text line when the document arrives
- Show elapsed time for tool calls running longer than 20 seconds, updated on a timer so it keeps counting while a tool blocks without producing output; covers subagent cards and compact mode, and the total duration stays on the finished tool line. In compact mode, while several tools of one step are in flight, the progress line shows the still-running one (the most recently started if several), with that tool's timer — not a finished sibling. A finished subagent card keeps the time its whole run took. Durations use the same `· 🕒 1h 2m 3s` format as the assistant run footer
- A subagent card shows Task, Agent, and Model after a one-line `🧩 Starting task: <task>` state (`🧩 Starting task...` while the task is not known yet) that lasts until all three are known, never `Unknown` or an empty label; a subagent that ends while its card is starting gets its final line with the lines known by then. Parallel cards each carry their own subagent's Task and Agent. When OpenCode sends a variant, the Model line is `provider/id (variant)`
- Render assistant replies with native Telegram formatting: real tables with the column alignment declared in markdown, bullet lists with their nesting, block quotes that keep their nested content, headings, and syntax-highlighted code. Numbered lists and checklists keep literal markers (`1.`, ✅/🔲), because Telegram clients number a native ordered list from zero and do not draw the native checkbox at all
- Deliver reasoning as a collapsed quote that expands on tap
- Hide full model reasoning by default; optionally stream it in the thinking message when explicitly enabled
- Stream intermediate assistant/tool/thinking edits and pinned file-change updates once per second for the first minute, then slow down to 2s / 5s / 10s so long runs stay under Telegram rate limits; the interval resets when the run stops
- Split long responses into multiple Telegram messages, which is now rare: native messages hold 32768 characters instead of 4096
- Send code updates as files (size-limited)

### Session status in chat

- Keep a pinned status message in the chat; it can be turned off in `/settings` (default on)
- Show session title, project, model, context usage, and changed files; when a variant is set, the model line is `provider/id (variant)`
- Auto-update status from SSE and tool events
- For the active OpenAI account, refresh compatible Codex 5-hour/weekly quota every minute; show an explicit unavailable state and the Usage link for unsupported SIWC/API-key sign-ins (never infer subscription quota from token counts)
- Use an endpoint-scoped IPv4 connection for subscription usage so an unreachable IPv6 route does not hide a valid Codex login's quota
- Preserve pinned message ID across bot restarts

### Security

- Whitelist by Telegram user ID (one or more ids sharing a single workspace view)
- Ignore messages from non-authorized users
- Ignore updates queued while the bot was offline or unreachable, so they are not executed on startup
- Mid-session, messages older than 60 seconds after an outage are still not executed; the chat gets one notice that messages were skipped while Telegram was unreachable
- If Telegram is unreachable at startup (network error, 5xx, 429), keep retrying with a growing delay capped at 60 seconds until it answers, then start polling; a rejected or invalid token (401/404) or any other fatal startup error logs the cause and exits the process with code 1 so a supervisor can restart it

### Configuration

- Telegram bot token
- Allowed Telegram user ID(s), comma-separated
- Default model provider and model ID
- Selected project persisted in `settings.json`
- Configurable sessions list size (default: 10)
- Configurable commands list size (default: 10)
- Configurable scheduled task limit (default: 10)
- Configurable bot locale
- Telegram guidance is seeded once per session/provider/model in runtime memory, re-seeded after compaction or restart, and never stored as account-wide instructions
- Configurable visibility for thinking content and diff-file attachments
- Configurable compact output, assistant footer, pinned session dashboard, message queue, and TTS modes (`/settings`)
- Configurable opt-in display of full thinking/reasoning content
- Configurable max code file size in KB (default: 100)
- Optional STT settings for voice transcription (`STT_API_URL`, `STT_API_KEY`, `STT_MODEL`, `STT_LANGUAGE`)
- Optional TTS settings for global audio replies (`TTS_PROVIDER`, `TTS_API_URL`, `TTS_API_KEY`, `TTS_MODEL`, `TTS_VOICE`); supported providers: OpenAI-compatible, ElevenLabs, Google Cloud TTS, and Microsoft Edge TTS (no API key required)
- Optional IPv4-only mode for Telegram connectivity (`TELEGRAM_FORCE_IPV4`)

## Current Product Scope

### Bot commands

Current command set:

- `/status` - bot version, server, project, and session status
- `/language` - switch the bot UI language
- `/new` - create a new session
- `/abort` - stop the current task
- `/detach` - detach the bot from the current session without stopping it; a later command or prompt HTTP failure for that session is not posted to chat unless the bot has re-attached to it
- `/sessions` - show and switch recent sessions
- `/messages` - browse user messages in the current session
- `/settings` - change bot settings
- `/projects` - show and switch projects
- `/worktree` - show and switch existing git worktrees for the current repository
- `/task` - create a scheduled task
- `/tasklist` - browse and delete scheduled tasks
- `/rename` - rename current session
- `/inlinemodel` - show or change the fast model used for guest/lane answers
- `/allow` - grant or revoke a Telegram user (isolated personal chat session, no settings or commands)
- `/testmodels` - probe free models sequentially and report ok/failed with reasons
- `/disable` / `/enable` - master kill-switch for all bot operations
- `/deletesessions` - delete sessions (single or wipe) with confirmation
- `/restart` - restart the bot process (two-step confirmation)
- `/commands` - browse and run custom commands (plus built-ins like `init` and `review`)
- `/skills` - browse and run OpenCode skills
- `/mcps` - browse available MCP servers
- `/opencode_start` - start local OpenCode server
- `/opencode_stop` - stop local OpenCode server; available during an active request and kills the local process even if health is hung
- `/open` - add a project by browsing directories
- `/help` - show command help
- `/ls` - interactive file browser for the current project directory; a text file can be attached to the next prompt from its detail view

Model, agent, variant, and context actions are available from the persistent bottom keyboard. The context button opens window usage and the latest assistant message's token breakdown and cost when a session is idle; its inline controls close the details or open a separate compaction confirmation.

Text messages (non-commands) are treated as prompts for OpenCode only when no blocking interaction is active. Voice/audio messages are transcribed and then sent as prompts when STT is configured. When TTS mode in `/settings` is set to `all`, completed assistant replies include a generated audio file if TTS is configured. When it is set to `auto`, audio replies are sent only after voice/audio prompts.

Interaction routing rules:

- Only one interactive flow can be active at a time (inline menu, permission, question, rename, commands, skills, messages)
- While an interaction is active, unrelated input is blocked with a contextual hint
- Allowed utility commands during active interactions: `/help`, `/status`, `/abort`, `/detach`, `/opencode_stop`
- Unknown slash commands return an explicit fallback message
- Interaction flows do not expire automatically and wait for explicit completion (`answer`, `cancel`, `/abort`, `/detach`, reset/cleanup)

Model picker behavior:

- Uses OpenCode local model state (`favorite` + `recent`)
- Favorites are shown first, recent models are shown after favorites
- Models already present in favorites are not duplicated in recent
- Default configured model (`OPENCODE_MODEL_PROVIDER` + `OPENCODE_MODEL_ID`) is treated as favorite
- Models can be browsed by provider: the picker offers a providers list and a paginated model
  list per provider, with a back button on each screen (page size: `MODELS_LIST_LIMIT`)
- Picking a model opens the variant picker right after the confirmation when the model offers
  more than one selectable variant; a model with only `Default` ends at the confirmation

Agent picker behavior:

- Picking an agent applies that agent's configured model and/or variant when the agent names
  them; a field the agent does not name is left as it is. This is not a model pick and does
  not open the variant menu

### Main features already implemented

- [x] User ID whitelist access control (one or more ids sharing a single workspace view)
- [x] OpenCode server control from Telegram (`/status`, `/opencode_start`, `/opencode_stop`)
- [x] Project and session management from Telegram (`/projects`, `/worktree`, `/sessions`, `/new`)
- [x] Automatic tracking of the current OpenCode CLI session, including continuing it from Telegram, live updates, and external text input notifications
- [x] Remote task execution, interruption, and local detachment support (`/abort`, `/detach`)
- [x] Background notifications for detached/non-current sessions in the currently selected project/worktree
- [x] Telegram-friendly result delivery, including sending generated code/files when needed
- [x] Interactive question and permission handling directly in chat (buttons + custom answers)
- [x] Live pinned session status in chat (project, model with variant in parentheses when set, context usage, changed files), with an opt-out in `/settings` that defaults to on
- [x] In-chat controls for model, agent, variant, and context
- [x] Built-in and custom command catalog access (`/commands`)
- [x] Trusted local JSON commands from the persistent application home, executed without OpenCode or model tokens
- [x] Skills catalog access (`/skills`)
- [x] Scheduled task creation flow (`/task`), remembering the agent selected at creation and showing it (alongside the model) in the task confirmation and task details
- [x] Scheduled task runtime execution with deferred Telegram delivery
- [x] Scheduled task list and deletion flow (`/tasklist`)
- [x] Persistent settings between restarts (`settings.json`)
- [x] UI localization support via i18n files
- [x] Service message visibility controls (thinking content and diff-file attachments)
- [x] Sending code blocks as text files when needed
- [x] Image attachments support (send photos/screenshots from Telegram to OpenCode, including multiple files in one Telegram album)
- [x] Video attachments support with local, bounded timestamped frame sampling when the selected model cannot accept native video; no model switch or external video service required
- [x] PDF attachments support (send documents from Telegram to OpenCode)
- [x] Text file attachments support (send code/config/log files from Telegram to OpenCode)
- [x] Voice/audio transcription via Whisper-compatible APIs (OpenAI/Groq/Together and compatible providers)
- [x] Optional audio replies with `/settings` modes via OpenAI-compatible APIs
- [x] Dynamic subagent activity display during task execution
- [x] Git worktree switching and main-project status display for git repositories (`/worktree`)
- [x] Create new OpenCode projects directly from Telegram
- [x] `/mcps` command: browse available MCP servers
- [x] Optional local OpenCode server monitoring with automatic restart
- [x] Interactive project file browsing and file download from Telegram (`/ls`)
- [x] Attaching a project file from `/ls` to the next prompt as a native OpenCode file part
- [x] `/messages` command: browse session messages with revert and fork functionality
- [x] Optional message queue for text, voice, photos, rich formatted messages with photos, documents, and media groups sent while the agent is busy, managed from the bottom keyboard
- [x] Native Telegram rich message formatting for assistant replies (Bot API 10.1)
- [x] Incoming Telegram rich formatted messages (Bot API 10.1): converted to Markdown, accepted anywhere text is accepted, with photos attached and unsupported message types answered explicitly
- [x] Agent-authored in-text buttons (Bot API 10.3): `[label](btn:value)` links render as tappable buttons; a tap injects the value as the next prompt in the current session
- [x] Startup either reaches Telegram polling or the process exits: transient Telegram failures are retried in-process; a bad token or other fatal startup error exits with code 1
- [x] After a Telegram outage the bot answers again without restart; an undelivered assistant reply is not resent, and skipped stale messages are reported once

## Current Task List

Open tasks for upcoming iterations:

- [x] Model search in model switcher
- [x] Docker runtime support and deployment guide
- [x] Add a bot settings command with in-chat UI
- [x] Inline mode (REMOVED — guest mode replaces it): `@bot query` no longer works; disable Inline Mode for the bot in @BotFather
- [x] Guest mode (BotFather): answer summoned questions in groups without membership; one persistent session per chat with conversational memory, numbered/button question answers, caller must be whitelisted
- [x] Tiered access: owner commands + `/allow` user grants; granted users can use but not reconfigure; guest runs never mention the GitHub token
- [x] `/testmodels`: probe free models sequentially and report ok/failed with reasons
- [x] Guest photo support: direct photos, captioned photos, and replies on photos reach the model
- [x] Guest files under 10MB (photos, office docs, text, voice transcripts), direct or via reply
- [x] Separate fast model for guest answers (`/inlinemodel`, env defaults, main model untouched)
- [x] Automatic session compaction at a configurable context threshold (`AUTO_COMPACT_THRESHOLD_PERCENT`)
- [x] v0.26.0 hygiene: release notes, Railway docs, full env table, `/testmodels` handler tests, SOCKS file-download agent

Open backlog (not started):

- [ ] Live end-to-end verification against the deployed OpenCode server version (permission ruleset enforcement, guest file delivery)
- [ ] Selective upstream review: OTB-111 drafted-reply ordering vs guest question flow; OTB-109 already covered by the SOCKS download fix
- [ ] Non-English i18n for newer keys (`cmd.description.disable`, guest strings, restart/queue strings)
- [ ] Scheduled-delivery durability across bot restarts
- [ ] Silence the `model-test-service` 5s-timeout flake in full-suite runs
