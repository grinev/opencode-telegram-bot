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

- Works with OpenCode V1 and OpenCode V2 servers; the API version is set in configuration (`OPENCODE_SERVER_VERSION`, default V1) and a server of the other version is reported in the log
- Check OpenCode server status (running / not running)
- Start OpenCode server from the app: `opencode serve` on V1, and on V2 either the registered background server (`opencode serve --service`, the default) or a separate server without `--service` when `OPENCODE_SERVER_MODE=standalone`; no start while the configured address answers with the wrong password or as the other version, or while the local `opencode` executable is the other version — the reason goes to the log. Standalone requires an explicit `OPENCODE_API_URL` and does not follow a registered server on another port
- On V2 service mode, when the configured address does not answer and OpenCode's registered V2 server runs on another port, `/opencode_start` and auto-restart connect the bot to that server instead of starting one; the connection lasts until the bot restarts, and `/opencode_stop` then stops that server. Standalone never does this
- Stop OpenCode server from the app
- Optionally monitor and auto-restart a local OpenCode server, with the same start rules

### Project management

- Fetch available projects from OpenCode API (name + path)
- Select and switch projects
- Search the `/projects` list by project name, with paginated results and the current-project marker
- Persist selected project between restarts (`settings.json`)

### Session management

- Fetch last N sessions (name + date)
- Search the current project's root sessions by title or ID in `/sessions`, with paginated results and the attached-session marker
- Select an existing session, show the last user input as a quote and the last assistant reply in full (plus the newest input still waiting for its reply), then follow its live updates
- Browse up to `SESSIONS_LIST_LIMIT` recent root sessions across projects and git worktrees with running, idle, unread reply, question and permission status (a question or permission request a subagent is waiting on counts for its root session). An idle session gets a bell only for a completed reply not yet shown in Telegram, after a Telegram prompt or command or after opening the session in Telegram while it was running. Tracking survives detaching and restarting, and ends when the reply is shown live or on opening the session. Opening idle history alone does not subscribe, desktop-only turns after the reply was shown do not ring the bell, and known scheduled-task sessions never ring it. The attached session never shows the bell; running and pending-interaction statuses take precedence. Background chat notices are independent of the bell
- Switching to an existing session adopts the agent, model, and variant it last ran with
- Create a new session
- Use OpenCode-generated session title (based on conversation); a session OpenCode has not named yet is shown as "new session" wherever the bot names a session, and `/status`, `/rename` and `/detach` name the current session with the title OpenCode has for it at that moment

### Task handling

- Send text prompts to OpenCode
- Accept voice/audio messages, transcribe via Whisper-compatible STT API, and forward recognized text as prompts
- Interrupt current task (ESC equivalent)
- Optionally accept text, transcribed voice, photos, rich formatted messages with photos, supported documents, and media groups sent while a task is running, at most `MAX_QUEUED_PROMPTS` (5) waiting at a time: on OpenCode V2 they wait in the session inbox and are steered into the running turn (Steer, the V2 default) or start their own run after it (Queue); on V1 the bot holds them, with at most 20 MiB of raw Telegram media bytes checked from reliable `file_size` before downloads; the V1 On/Off choice and the V2 mode are kept separately, so switching versions changes neither; `/detach` leaves waiting messages to the detached session, where they are sent as if the bot had stayed attached, with the agent and model selected at `/detach`
- On OpenCode V2 the waiting-message buttons follow the session inbox across an event-stream reconnect: a message picked up or withdrawn while the stream was down loses its button once it is back, without a quote; one still waiting keeps its button and its later pickup is quoted as usual
- Handle OpenCode questions with inline options and custom text answers; the custom answer button is offered only when the question accepts a custom answer
- Questions asked by a subagent of the followed session appear in the chat like the main agent's and are answered to that subagent
- A question answered or cancelled outside Telegram (OpenCode TUI, web, another client) closes the poll on screen: its buttons go and a line says it was answered or cancelled outside Telegram
- The poll's Cancel button dismisses the whole question request in OpenCode (`question.reject`), for the main agent and for a subagent alike: once OpenCode takes it the poll turns into `❌ Poll cancelled`, answers already chosen are not sent, and the agent's turn ends without a reply or footer; a Cancel that does not reach OpenCode leaves the poll answerable with a line saying so
- In a multi-select question the custom text becomes one more tickable row next to the options, and Done sends it together with the ticked options
- Send selected/custom answers back to OpenCode (`question.reply`); on V2 a tapped choice is sent as the value OpenCode expects, while the buttons and the summary show its label
- The poll's last question stays on screen until OpenCode takes the answers, then gives way to the summary; answers that do not reach OpenCode, or that OpenCode rejects, leave the poll answerable with a warning line (a choice is tapped again, a custom answer typed again after a new Custom answer tap); answers to a question OpenCode already settled close the poll as answered or cancelled outside Telegram
- A poll whose question ended before the poll reached the chat (answered or cancelled outside Telegram, `/abort`, the run ending) is not shown; one already on its way when that happened loses its buttons as it lands and gets the line of how the question ended
- A poll on screen dropped by `/abort`, `/detach`, `/opencode_stop`, `/new`, a session or project switch keeps its question text, loses its buttons and ends with `⏹ Not answered`
- Handle permission requests interactively (`allow once` / `always` / `reject`), from the main agent and from subagents of the followed session
- A permission prompt stays in the chat when it ends: its buttons go and a last line names the outcome — the decision tapped here, the decision made outside Telegram (or just that it was answered there, when OpenCode does not say how), or "not answered" when it was dropped by `/abort`, `/detach`, `/opencode_stop`, a restart of the OpenCode V2 server or the end of the run
- An answer that does not reach OpenCode leaves the prompt answerable with a warning line; tapping again sends it again
- After the event stream reconnects to the same server, prompts and polls on screen that OpenCode no longer has pending are closed as answered (or cancelled) outside Telegram; when the bot cannot tell whether the server restarted, the same line is used
- On OpenCode V2, a poll on screen when the server goes away — `/opencode_stop`, a restart outside the bot, a crash — keeps its question text, loses its buttons and ends with `⏹ Not answered`
- Starting the bot, attaching, `/sessions` and an event-stream reconnect show one prompt per distinct pending permission request (identical ones grouped) and one poll per pending question, however many of them run at once

### Result delivery

- Send each completed assistant response after completion signal from SSE
- When the assistant footer is on, every answered turn of the followed session ends with its own footer — including a turn OpenCode starts by itself after a background command or subagent ends (V2) and a prompt typed in an attached OpenCode TUI or Desktop — with that turn's agent and model and the time from its own start; on V2 the footer also shows that run's speed when every step has a stream time, as `42.3 tok/s`. A turn that is aborted or errors gets none. A turn stopped from an attached client gets the footer only when the reply had already landed, and that footer then names the interruption. A rejected permission, a cancelled poll, a server restart and `/opencode_stop` still get none. A scheduled-task success carries the same speed and no interruption mark; an errored task still has no footer
- OpenCode V2 resumes a run interrupted by a server restart (`/opencode_stop` then `/opencode_start`, a restart outside the bot, a crash and auto-restart); the chat ends the interrupted turn — its tool lines, cards and compact progress end, background ones included, no footer — and shows the resumed run as a turn OpenCode started by itself, with its own prompts, reply and footer, timed from when the bot saw it again
- In draft streaming mode, assistant text written before a question or permission prompt is sent as a message above that prompt when it appears, and is not sent again when the reply completes
- If that send fails, the reply is not sent again; when Telegram accepts sends again, the chat gets a notice that the last assistant reply was not delivered
- In edit streaming mode the chat reads in the order things happened: a reply the agent wrote before its next tool call, thinking, subagent, document, question or permission prompt sits above it, and the next tool opens a new message (in compact mode, a new progress message) below the reply
- With response streaming off, each successfully completed assistant reply is sent in full as soon as it is ready, even when the followed turn continues. Thinking, progress and interactive prompts do not wait for the reply or surface its unfinished text. Abort and error leave already delivered replies in place and never publish unfinished ones. As in draft mode, the reply notifies when the run footer is off; otherwise the reply is silent.
- After a mid-session Telegram outage, the next new message is answered without restarting the app
- Compact output mode shows thinking and writing on one progress message per stretch of work between replies and prompts, from the start of that stretch, and a tool call takes it only once its arguments are known; a subagent the main agent launches shows there as `🤖 Running Task: <task>`, named as on a subagent card; when the reply or prompt lands, or when the run ends if nothing followed, the message is removed, or turns into one line of what that stretch did — `✅ commands: 3, edits: 1, reads: 4, tools: 2, changed files: 2`, zero counts left out, failed calls included — and is removed when there is nothing to count. A message whose stretch started a background operation (OpenCode V2) stays working on that operation with its timer past the reply, prompt or end of the run, and is removed or turned into its own count line when its last background operation ends — also after `/abort` when OpenCode keeps that operation running; the turn OpenCode starts by itself afterwards gets its own progress message, as any turn does
- In full mode, show every foreground tool operation as soon as its arguments are known, already whole — never as the bare tool name while the agent is still composing the call — without a timer until 20 seconds; edit its line in place as it runs and finishes, keeping parallel operations in start order. A finished call lasting at least 20 seconds shows its total duration. Subagent (`task`) operations use their cards instead of tool lines; a tool delivered as a document loses its running text line when the document arrives. A `todowrite` call shows its checklist in a message of its own at the bottom of the chat and keeps that message updated while the call runs, with the same running mark, timer and finished duration as any tool line; when a later call delivers its snapshot, the previous message becomes exactly one collapsed `📝 todowrite (done/total)` line, a bot restart, `/start` or a session/project switch does not forget it, and only the next snapshot in the same chat collapses it. A file-changing tool (`edit`, `write`, `apply_patch`) names each file it changed on its own line with `(+N -M)`, never the patch text, on both OpenCode versions; with diff-file attachments on, each file arrives as its own document captioned with its line, and a file whose diff is over the size limit keeps its text line. A background command or subagent (OpenCode V2) keeps its running line or card, with its timer, after the turn ends and gets its finished line or `✅ Completed` with the total duration when the operation itself ends; after a session switch, `/start` or a lost event stream it stays as it was. After `/abort`, or a stop from an attached OpenCode TUI or Desktop, a background command line or subagent card OpenCode keeps running stays live, with its timer, and ends with what the operation really ended with. A run interrupted by `/abort`, an attached OpenCode TUI or Desktop, or the server leaves its running foreground lines without the `⏳`, text kept, on both OpenCode versions. A foreground line whose call ended while the event stream was down also stays as it was; the bot never shows a tool it did not see start. A `bash` command or `execute` code (OpenCode V2 Code Mode) longer than `BASH_TOOL_DISPLAY_MAX_LENGTH` shows cut to that length, ending in `...`, on tool lines, subagent cards and compact lines alike
- On OpenCode V2, a subagent launch that returns while the child is still running follows the same background rules whether or not OpenCode explicitly labels it background. A surviving nested launch keeps the original Compact progress live too, without its own message or a second task count.
- Minimal output shows one static `⏳ Working` per stretch of live foreground work. It disappears without a summary before the reply first appears, or when a question or permission prompt appears, work ends, or the session is no longer followed. Fresh work after a completed reply or settled prompt can show a new marker. It never shows thinking, tool/diff, todo, subagent or background progress separately; reply content, attachments, audio, footer and streaming stay independent, and todo counts are available in the dashboard.
- Show elapsed time for tool calls running longer than 20 seconds, updated on a timer so it keeps counting while a tool blocks without producing output; covers subagent cards and compact mode, and the total duration stays on the finished tool line. In compact mode, while several tools of one step are in flight, the progress line shows the still-running one (the most recently started if several), with that tool's timer — not a finished sibling. A finished subagent card keeps the time its whole run took. Durations use the same `· 🕒 1h 2m 3s` format as the assistant run footer
- Messages the bot composes itself — tool lines, compact progress, subagent cards, background operation lines, permission and question prompts, the dashboard, command replies, menus and notices — carry no link preview on their first send or any edit, and their URLs stay clickable; the agent's reply, thinking and a scheduled task's reply keep Telegram's link preview
- Queued-prompt pickup quotes and echoes of input from another OpenCode client in the followed session arrive silently, as do temporary session loading, automatic session creation, foreground context compaction, voice transcription and incoming photo/file download messages. Queue admission and limit replies, separate errors, run completion footers, permission and question prompts, outage recovery, other-session notices, goals and scheduled results keep their own notification rules
- A subagent card shows Task, Agent, and Model after a one-line `🧩 Starting task: <task>` state (`🧩 Starting task...` while the task is not known yet) that lasts until all three are known, never `Unknown` or an empty label; a subagent that ends while its card is starting gets its final line with the lines known by then. Parallel cards each carry their own subagent's Task and Agent. When OpenCode sends a variant, the Model line is `provider/id (variant)`. A card ends once, in place of its activity line: `✅ Completed · 🕒 <duration>` when the subagent finishes, `❌ <error>` when it fails, and `⏹ Interrupted · 🕒 <duration>` on both OpenCode versions when it is interrupted — by `/abort` (every running foreground card, right after its success reply), an attached OpenCode TUI or Desktop, or the server (a V2 restart ends running cards, background ones included, at the moment the bot sees it; a subagent OpenCode resumes gets a new card). A background card is not ended by `/abort` or an attached client's stop: it shows `⏹ Interrupted` only when OpenCode reports its subagent interrupted, and a card waiting on a background launch shows it once that launch ends. A subagent launched by another subagent gets no card of its own, at any depth: its parent's card shows `🤖 Running Task: <task>` on its activity line while it runs — the task named by the launch's description, never its prompt, and the bare `🤖 Running Task` when the launch carries no description — with the usual timer, and its questions and permission requests still appear in the chat; when the launch was in the background (OpenCode V2), the parent's card keeps that line until it ends, even past the turn and past the parent's own end, and only then shows its own final line
- Render assistant replies with native Telegram formatting: real tables with the column alignment declared in markdown, bullet lists with their nesting, block quotes that keep their nested content, headings, and syntax-highlighted code. Numbered lists and checklists keep literal markers (`1.`, ✅/🔲), because Telegram clients number a native ordered list from zero and do not draw the native checkbox at all
- In formatted assistant replies, including replay and scheduled results, a nonempty `$...$` on one line becomes native inline math. Escaped dollars, prices such as `$5 and $10`, code, table cells, and pairs that cross a Markdown formatting boundary stay text. Standalone `$$...$$` and math fences remain separate formula blocks in Rich Messages; raw output is unchanged
- Show project-relative Markdown images from finalized assistant replies as native photos in the same Rich Message, including replay and scheduled results, through OpenCode V1/V2 without a shared filesystem. Images in table cells follow the preserved table in cell order; unavailable, unsupported or oversized images become localized notices. Drafts omit images; raw output and agent instructions stay unchanged
- Ordinary project-relative Markdown file links in finalized assistant replies deliver separate documents after all reply text, in link order, before later output and the footer; replay and scheduled results also deliver them. Files are read through OpenCode without shared storage. V2 and V1 binary files retain their bytes; V1 text is returned after the server trims leading/trailing whitespace and the final newline. Images written with `![alt](path)` remain photos, not documents. Raw output is unchanged
- Deliver reasoning as a collapsed quote that expands on tap
- Hide full model reasoning by default; optionally stream it in the thinking message when explicitly enabled
- Stream intermediate assistant/tool/thinking edits once per second for the first minute, then slow down to 2s / 5s / 10s so long runs stay under Telegram rate limits; the interval resets when the run stops
- Split long responses into multiple Telegram messages, which is now rare: native messages hold 32768 characters instead of 4096
- Send code updates as files (size-limited)

### Session status in chat

- Show the current project and session as `📋 [project] session` on a persistent bottom-keyboard row below queued messages and goal controls. The row follows changes, renames and bot restarts; long project names are shortened inside the brackets, and the bot sends the full session title for Telegram to lay out
- On startup, send one `🟢 Bot started` message with the bottom keyboard and the connection or session status. Later standalone keyboard updates describe the current selection, a restored connection, or a session rename
- If the running bot detects OpenCode becoming available, its keyboard notice says `🔌 Connected to OpenCode` on the first connection or `🔌 Connection to OpenCode restored` after a loss; `/opencode_start` uses its own reply for the server connection
- Startup, connection, restored selection and reconnect title notices appear silently when startup and connection notices are enabled; live title notices and standalone keyboard refreshes are silent regardless of that setting
- Tapping the row opens a fresh dashboard at the bottom of the chat, even during a run or manual compaction, but not during a blocking interaction. An old label still opens the current selection, after refreshing the keyboard
- The dashboard shows full names, project branch/worktree and goal where applicable, and a snapshot of context usage, session cost and changed files. On V2, Files uses OpenCode's net diff from the first through the latest turn, so a later turn without edits does not clear earlier changes. Empty file lists and unavailable values are omitted; a failed V2 diff read may use the last successful list for the same attachment if OpenCode confirms the directory has not changed. Changed files sit in a collapsed quote that starts with `📄 Files: 3 (+42 -7)`, counting and summing every changed file, and expands to the same up to 10 files as before. When the session has a todo list, a collapsed quote after the cost line starts with `📝 TODO: ✅ 2 · 🔄 3 · 🔲 2` and expands to its items. Cancelled items have a `❌` marker and are excluded from the three counts. The changed files keep their space first; if the todo items do not fit, completed and cancelled items are left out first and the remainder is cut with an "… and N more" line. On V2, the bot looks back through assistant messages for the latest list within the five-second read timeout; a failed or timed-out read omits the todo section. The card is a snapshot and never updates itself. Model, agent and effort remain on the keyboard
- Close removes the current card even during another interaction, without changing the session. Opening a new card or changing or resetting the selection retires the previous one. If Telegram cannot delete it or the bot has restarted, its Close button is inactive
- The bot does not send or pin dashboards automatically; existing pins are left untouched

### Security

- Whitelist by Telegram user ID (single-user mode)
- Ignore messages from non-authorized users
- Ignore updates queued while the bot was offline or unreachable, so they are not executed on startup
- Mid-session, messages older than 60 seconds after an outage are still not executed; the chat gets one notice that messages were skipped while Telegram was unreachable
- If Telegram is unreachable at startup (network error, 5xx, 429), keep retrying with a growing delay capped at 60 seconds until it answers, then start polling; a rejected or invalid token (401/404) or any other fatal startup error logs the cause and exits the process with code 1 so a supervisor can restart it
- The bot masks the Telegram bot token in console and file logs, startup diagnostics, and Telegram connection errors, including with a custom API root

### Configuration

- Telegram bot token
- Allowed Telegram user ID
- Default model provider and model ID
- OpenCode server API version (`OPENCODE_SERVER_VERSION`: `v1` or `v2`) with a version-dependent default URL; the installed-mode setup wizard asks for it (V2 on a first setup, the saved choice on a re-run) and requires the server password for V2
- Selected project persisted in `settings.json`
- Configurable sessions list size (default: 10)
- Configurable commands list size (default: 10)
- Optional project folder trees (`PROJECT_FOLDERS_INCLUDE` and `PROJECT_FOLDERS_EXCLUDE`), with exclusions taking priority and paths interpreted as OpenCode sees them
- Configurable scheduled task limit (default: 10)
- Configurable bot locale
- Configurable visibility for thinking content and diff-file attachments
- Output mode (`/settings`) cycles full (default), compact, and minimal; thinking content and diff files are Full-only, and deleting progress on finish is Compact-only. Assistant footer, notifications from other sessions, startup and connection notices, message queue and TTS remain configurable.
- Assistant response streaming (`/settings`) cycles edit (default), draft (experimental), and off independently of output mode; changing the setting does not switch the mode of a reply already in progress
- Configurable opt-in display of full thinking/reasoning content
- Configurable max code file size in KB (default: 100)
- Configurable outgoing project document limit (`OUTGOING_DOCUMENT_MAX_SIZE_MB`, default and maximum 50 MiB), shared by Markdown documents and `/ls` downloads, separate from code/diff, incoming text and attach-to-prompt limits
- Optional STT settings for voice transcription (`STT_API_URL`, `STT_API_KEY`, `STT_MODEL`, `STT_LANGUAGE`)
- Optional TTS settings for global audio replies (`TTS_PROVIDER`, `TTS_API_URL`, `TTS_API_KEY`, `TTS_MODEL`, `TTS_VOICE`); supported providers: OpenAI-compatible, ElevenLabs, Google Cloud TTS, and Microsoft Edge TTS (no API key required)
- Optional IPv4-only mode for Telegram connectivity (`TELEGRAM_FORCE_IPV4`)
- Optional loopback health endpoint for Docker and orchestrators (`BOT_HEALTH_PORT`; off by default, `3100` in the Docker image)

## Current Product Scope

### Bot commands

Current command set:

- `/status` - bot version, server, project, and session status
- `/usage` - V2 only: show fresh OpenCode Go usage and relative reset times for the 5-hour, weekly, and monthly limits in one message, with the Console workspace name when available; uses the server's default location without needing an attached project or session
- `/new` - create a new session
- `/abort` - stop the current task and, on OpenCode V2, pause an active session goal even between turns; the reply names the pause only when one happened or the pause itself failed, and never calls a failed pause a success. Background operations OpenCode keeps running stay followed, and the success reply then says how many keep running in place of "No more messages from this run will be sent": each background command and each subagent card still running counts once, a nested launch inside its card, the same number in compact and full mode
- `/detach` - detach the bot from the current session without stopping it; messages waiting for its running task stay with it and reach it as if the bot had stayed attached (no buttons, withdrawn only by `/abort` there or `/opencode_stop`); a later command or prompt HTTP failure for that session is not posted to chat unless the bot has re-attached to it
- `/sessions` - browse, search and switch sessions in the current project
- `/recent` - show recent sessions across projects and worktrees with their status, including a bell for an unseen reply in a session tracked from Telegram, and switch directly to one. Sessions in filtered folders stay out and do not count toward the limit, even when followed
- `/messages` - browse user messages in the current session
- `/projects` - show and switch projects
- `/worktree` - show and switch existing git worktrees for the current repository
- `/settings` - change bot settings
- `/task` - create a scheduled task
- `/tasklist` - browse and delete scheduled tasks, and enable or disable individual recurring tasks
- `/rename` - rename current session
- `/commands` - browse, search by name or description, and run custom commands (plus built-ins like `init` and `review`); the server command `goal` is omitted
- `/skills` - browse, search by name or description, and run OpenCode skills
- `/opencode_start` - start local OpenCode server
- `/opencode_stop` - stop local OpenCode server; available during an active request and kills the local process even if health is hung
- `/opencode_update` - run one local `opencode upgrade` at a time; unavailable in Docker or with a remote server. V1 requires `/opencode_update confirm` because the CLI may switch to V2. Report failures and already-current versions separately. Recommend `/opencode_stop` and `/opencode_start` only after a successful update with a verified, compatible CLI version; warn when the version is unknown or requires changing `OPENCODE_SERVER_VERSION`.
- `/reload` - V2 only: reload the OpenCode configuration (config, plugins, providers and models, agents, commands, skills, MCP) for every loaded project without restarting the server; available during an active request, blocked while an interaction is on screen; the model menu reflects the reloaded providers at once
- `/goal` - V2 only: with no goal, ask for its objective in the next text message and confirm start with a warning about automatic continuation and uncapped token use; with an existing goal, show its details. No command arguments or goal replacement: pause and delete the old goal before creating another. The bottom keyboard shows the short objective and a direct Pause, Continue (with confirmation), or Delete when complete, below queued messages and above the fixed grid. Details of a paused goal offer inline Delete. Details and Pause work during a run; creation, Continue and Delete require idle. All goal controls are blocked during another interaction. Pause stops future continuations without interrupting the current turn; `/abort` pauses and interrupts. The command menu and `/help` list it; `/commands` does not. Typed on V1 it is an unknown command
- `/help` - show command help
- `/ls` - interactive file browser for the current project directory; a text file can be attached to the next prompt from its detail view

In the local `/ls` and `/open` browsers, a path and its resolved destination must stay inside the same configured root (the current project for `/ls`). A path that cannot be resolved is not opened.

Project and session status, model, agent, variant, and context actions are available from the persistent bottom keyboard. The separate context button opens window usage and the latest assistant message's token breakdown and cost when a session is idle; its inline controls close the details or open a separate compaction confirmation.

After confirming manual context compaction in Telegram, the bot remains responsive but refuses new prompts, media, commands and skills for that session without queueing them. `/detach`, `/abort`, `/status`, `/usage` (V2), `/help` and `/opencode_stop` remain available. `/status` shows compaction, and `/abort` reports cancellation separately without claiming an unconfirmed result. `/detach` leaves compaction running and leaves its original progress message unchanged; returning before it ends shows fresh progress, and a successful result while detached uses the ordinary other-session notice and switch button regardless of the selected project. A V2 queue admission is not a successful result.

On OpenCode V2, sessions, projects and worktrees whose folder the server reports as no longer existing are left out of `/recent`, `/sessions`, `/projects` and `/worktree`. A current project in such a folder stays selected and named in `/status` and the bottom keyboard; a prompt, `/new` or `/task` there answers that the folder is gone and points to `/projects` (or to `/worktree` for a worktree whose main repository still exists, where `/worktree` then lists that repository's worktrees) instead of reaching OpenCode. A scheduled task in such a folder fails each run with that reason and stays in the list.

Text messages (non-commands) are treated as prompts for OpenCode only when no blocking interaction is active. Voice/audio messages are transcribed and then sent as prompts when STT is configured. When TTS mode in `/settings` is set to `all` and TTS is configured, completed assistant replies are also sent as Telegram voice messages. When it is set to `auto`, voice replies are sent only after voice/audio prompts.

Interaction routing rules:

- Bottom goal controls target the current selected session's only goal and show no ID or token; confirmations and inline Delete stay bound to the goal shown when they opened
- Confirmed goal start and Continue use the currently selected project agent, model and variant, as normal prompts do; Pause and Delete do not change the session's selection
- Only one interactive flow can be active at a time (inline menu, permission, question, rename, commands, skills, messages)
- Agent questions and permission requests are shown one after another: one arriving while another holds the slot waits, and waiting requests appear in the order they arrived; a new question from the session whose poll is on screen replaces it, one from another session (a parallel subagent) waits; `/abort`, `/detach` and `/opencode_stop` drop everything waiting
- While an interaction is active, unrelated input is blocked with a contextual hint
- Allowed utility commands during active interactions: `/help`, `/status`, `/usage` (V2, same availability as `/status`), `/abort`, `/detach`, `/opencode_stop`. An idle search can restrict other utility commands, but not `/abort`, which ends the search
- In `/projects`, `/sessions`, `/commands`, `/skills` and the model picker, Cancel under a search prompt (including Search again) or the results closes only that search, even during a lookup or a running OpenCode turn. It does not go back to the list or interrupt OpenCode; `/abort` remains a separate action. The button below the query prompt is removed once results or a load-error notice appear
- Unknown slash commands return an explicit fallback message
- Interaction flows do not expire automatically and wait for explicit completion (`answer`, `cancel`, `/abort`, `/detach`, reset/cleanup)

Model picker behavior:

- Uses OpenCode local model state (`favorite` + `recent`)
- Favorites are shown first, recent models are shown after favorites
- Models already present in favorites are not duplicated in recent
- Default configured model (`OPENCODE_MODEL_PROVIDER` + `OPENCODE_MODEL_ID`) is treated as favorite
  while OpenCode offers it
- Only models OpenCode currently offers appear in favorites, recent, provider lists and search;
  a provider with no models left is not listed. The bot hides the entry and leaves OpenCode's own
  favorites and recent untouched, so a model shows up again once OpenCode offers it again
- A tap on a model OpenCode no longer offers selects nothing and silently redraws the screen from
  the current list
- A selected model OpenCode no longer offers falls back to the configured model at the next server
  start or `/reload` (in the first minute after a start it is kept until the minute ends); switching
  to a session or picking an agent whose model is no longer offered selects the configured model
  instead. When the configured model is not offered either, the selection stays as it is
- Models can be browsed by provider: the picker offers a providers list and a paginated model
  list per provider, with a back button on each screen (page size: `MODELS_LIST_LIMIT`)
- Picking a model opens the variant picker right after the confirmation when the model offers
  more than one selectable variant; a model with only `Default` ends at the confirmation

Agent picker behavior:

- Picking an agent applies that agent's configured model and/or variant when the agent names
  them; a field the agent does not name is left as it is. This is not a model pick and does
  not open the variant menu

### Main features already implemented

- [x] Single-user access control by allowed Telegram user ID
- [x] OpenCode server control from Telegram (`/status`, `/opencode_start`, `/opencode_stop`)
- [x] OpenCode V1 and V2 servers, selected by `OPENCODE_SERVER_VERSION`; pending questions and permissions come back after the event stream reconnects
- [x] OpenCode V2 set up and started out of the box: the setup wizard asks for the version and the V2 password, and `/opencode_start`, `/opencode_stop` and auto-restart manage the V2 background server unless `OPENCODE_SERVER_MODE=standalone`, which starts a separate server on an explicit URL and does not follow a registered one
- [x] Project and session management from Telegram (`/projects`, `/worktree`, `/sessions`, `/new`)
- [x] Search sessions by title or ID and mark the attached session in `/sessions`
- [x] Cross-project recent sessions with status and direct attachment (`/recent`)
- [x] Sessions, projects and worktrees from folders that no longer exist hidden from the lists, with a notice instead of a failed send there (OpenCode V2)
- [x] Automatic tracking of the current OpenCode CLI session, including continuing it from Telegram, live updates, and external text input notifications
- [x] Remote task execution, interruption, and local detachment support (`/abort`, `/detach`)
- [x] Background notifications for detached/non-current sessions across projects and worktrees on the connected OpenCode server, even with no project selected; the `/settings` switch defaults to on and silences notices without cancelling OpenCode requests. Notices show the session title and the label `/recent` uses for its own folder, with an unnamed session reading as `new session`; a notification's open button selects its source project or worktree and follows the session there, also from an empty selection.
- [x] Only confirmed root sessions with a known directory send standalone background notices for assistant replies, questions and permissions. This does not affect output or requests in the followed session and does not prevent a detached manual compaction result notice from a child session
- [x] Shared folder filters hide ineligible rows from `/open`, `/projects`, `/sessions`, `/recent` and `/worktree` before pagination and recheck selections. `/open` starts from the inclusion list when set. On OpenCode V1 the global non-Git project is selectable only when it has an eligible root session, and selecting a session there moves to its working folder. OpenCode V2 reports non-Git folders as individual projects instead of a global group
- [x] Folder filters suppress new background notices for replies, questions, permissions and successful manual compaction unless the session's own folder is confirmed and eligible. Previously followed sessions keep working, including after a restart; old buttons cannot open a newly filtered folder. Creating or forking a session in a filtered folder is refused. The deprecated exact exclusions still apply only to `/projects`, `/recent` and new background notices when the new exclusion variable is absent
- [x] Telegram-friendly result delivery, including sending generated code/files when needed
- [x] Interactive question and permission handling directly in chat (buttons + custom answers)
- [x] Current project and session on the bottom keyboard, with a closable on-demand dashboard for context usage, session cost, net file changes across the session on V2 in a collapsible list, the OpenCode V2 goal when present, and a collapsible todo section
- [x] In-chat controls for model, agent, variant, and context
- [x] Built-in and custom command catalog access (`/commands`)
- [x] Search commands by full name or description in `/commands`, with paginated results and the existing execution confirmation
- [x] Trusted local JSON commands from the persistent application home, executed without OpenCode or model tokens
- [x] Skills catalog access (`/skills`)
- [x] Search skills by full name or description in `/skills`, with paginated results and the existing confirmation
- [x] Scheduled task creation flow (`/task`), remembering the agent selected at creation and showing it (alongside the model) in the task confirmation and task details
- [x] Scheduled task runtime execution with deferred Telegram delivery and conditional `[SILENT]` result suppression
- [x] When a scheduled task stops for an interactive request, Telegram and the bot log show the questions and options or the permission name and patterns; long errors fit in one plain-text Telegram message
- [x] Scheduled task list and deletion flow (`/tasklist`), with individual recurring tasks enabled or disabled without deleting them
- [x] Persistent settings between restarts (`settings.json`)
- [x] UI localization support via i18n files
- [x] Service message visibility controls (thinking content and diff-file attachments)
- [x] Sending code blocks as text files when needed
- [x] Image attachments support (send photos/screenshots from Telegram to OpenCode, including multiple files in one Telegram album)
- [x] PDF attachments support (send documents from Telegram to OpenCode)
- [x] Text file attachments support (send code/config/log files from Telegram to OpenCode)
- [x] Unsupported file fallback: documents, photos and videos the model cannot ingest are saved unchanged to a local inbox and passed to the agent by absolute path, with clear size/save failures and retention-based cleanup
- [x] Voice/audio transcription via Whisper-compatible APIs (OpenAI/Groq/Together and compatible providers)
- [x] Optional Telegram voice replies with `/settings` modes via the configured TTS provider
- [x] Dynamic subagent activity display during task execution
- [x] Git worktree switching and main-project status display for git repositories (`/worktree`)
- [x] Create new OpenCode projects directly from Telegram
- [x] `/mcps` command: browse available MCP servers
- [x] Optional local OpenCode server monitoring with automatic restart
- [x] Interactive project file browsing and file download from Telegram (`/ls`)
- [x] Attaching a project file from `/ls` to the next prompt as a native OpenCode file part
- [x] `/messages` command: browse session messages with revert and fork functionality
- [x] Optional message queue for text, voice, photos, rich formatted messages with photos, documents, and media groups sent while the agent is busy, managed from the bottom keyboard
- [x] OpenCode V2: messages sent mid-run are steered into the running turn or queued in the session inbox (Off / Queue / Steer in `/settings`), withdrawable until picked up or until `/detach` leaves them to the session
- [x] Native Telegram rich message formatting for assistant replies (Bot API 10.1)
- [x] Native inline LaTeX in formatted assistant replies, replay, and scheduled results
- [x] Markdown images in assistant Rich Messages, with remote project reads, replay and scheduled-result support
- [x] Markdown file-link documents after reply text, with remote V1/V2 reads, replay and scheduled delivery, and a shared configurable outgoing download limit
- [x] Incoming Telegram rich formatted messages (Bot API 10.1): converted to Markdown, accepted anywhere text is accepted, with photos attached and unsupported message types answered explicitly
- [x] Startup either reaches Telegram polling or the process exits: transient Telegram failures are retried in-process; a bad token or other fatal startup error exits with code 1
- [x] After a Telegram outage the bot answers again without restart; already shown full-mode tool messages recover their latest text or pending document-companion deletion, even after the turn ends; an undelivered assistant reply is not resent, ambiguous tool creations are not reconstructed, and skipped stale messages are reported once
- [x] OpenCode V2 session goal (`/goal`): separate text input and confirmed start, persistent short objective with Pause/Continue/Delete below waiting messages, no replacement, and normal Queue/Steer/Off routing; the server continues the same session after idle, `/abort` and `/start` pause it, and goal kickoff and continuation stay hidden
- [x] Fresh OpenCode Go usage limits and reset times on OpenCode V2 (`/usage`)

## Current Task List

Open tasks for upcoming iterations:

- [ ] Model search in model switcher
- [x] Docker runtime support and deployment guide
- [x] Loopback health endpoint and Docker `HEALTHCHECK`
- [x] Add a bot settings command with in-chat UI
