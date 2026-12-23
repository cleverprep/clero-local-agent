# Local Security Model

Clero Local Agent lets Clero agents use local tools without exposing local ports (the one exception is the loopback-only live view listener described under Browser Control). The daemon initiates an outbound WebSocket connection to Clero and enforces local access rules before executing tool calls.

## Trust Boundaries

- Clero backend: broker for pairing, sessions, tool-call routing, and audit delivery.
- Local daemon: owner of local capability checks, leases, approvals, workspace policy, and tool execution.
- Local user: owner of enabled capabilities, allowed folders, and risky-action approvals.
- Remote agent: requester of tool calls, never the final authority for local access.

## Pairing And Tokens

Pairing uses a short-lived code issued by Clero. The daemon claims the code against the backend, receives a device token and WebSocket URL, and stores them locally.

Token storage:

- macOS: Keychain when running the daemon token store.
- other platforms: file fallback until platform credential stores are implemented.

Device tokens should be treated as credentials. They must not be logged, committed, or shown in UI except in deliberate developer diagnostics with redaction.

## Capability Model

Capabilities are explicit and user-controlled:

- Browser
- Coding agent
- Workspace files
- Git read
- Git write

The backend can route a tool call only if the connection advertises the capability, but the daemon still validates local state before execution.

## Lease Model

Leases protect shared local tools, mainly coding-agent start tasks and git writes. Browser tools are lease-free because managed browser sessions are isolated per agent profile. The lease is enforced locally, not by the backend.

Rules for a leased tool scope:

- no active lease: grant to requesting agent
- same agent: refresh/reuse lease
- different agent: return `busy`
- inactivity: expire by TTL
- coding-agent and git-write scopes are keyed by workspace path

Passive status/capability requests, workspace discovery, git reads, browser browsing, and coding-agent status/output polling should remain lease-free.

## Workspace Access

Tools should operate only inside user-selected allowed directories. Any feature that reads or writes files must preserve this boundary.

Expected behavior:

- reject paths outside allowed roots
- normalize paths before checks
- do not follow path traversal outside allowed roots
- keep git write operations approval-gated, except three that run with no local approval: `git.fetch`, `git.worktree_add`, and `git.worktree_remove` without `force`. For those the device's own checks are the only protection, so they are restricted on the device:
  - `git.worktree_add`: a `clero/` branch that no existing local branch matches case-insensitively without being identical; a path exactly one folder below `.clero-worktrees/<main checkout>/` beside the repository's main checkout, resolved through symlinks, checked again after the fetch and before Git runs, and verified after the checkout; no Windows-only path forms (trailing dot or space, colon, device names); a non-bare repository whose Git directory is a real `.git` folder in its main checkout and whose `core.worktree` is unset; no hooks, no `core.fsmonitor`, no submodule recursion and no automatic gc for any Git command the worktree tools run (filters the person configured in Git, such as Git LFS, still run during the checkout); an existing branch or worktree is only fast-forwarded, never reset, and never over a Git-ignored file the newer commit tracks (`--no-overwrite-ignore`); one bound of 180 seconds for the whole call (fetch 60, read-only commands 30), with a failed or stopped checkout cleaned up only as far as the call can show it created the content (its worktree entry, its `.git` file and the checked-out paths; a folder holding anything else is left and reported as `path_occupied`, never deleted recursively) and Git stopped with SIGTERM before SIGKILL; no repository-wide `git worktree prune`.
  - `git.worktree_remove` without `force`: removes only a worktree inside the managed directory with no staged, unstaged or untracked change (independent of the person's status settings and of assume-unchanged or skip-worktree flags) whose HEAD commits are all on a remote-tracking branch. Git-ignored files do not count: a worktree whose only extra content is ignored files is removed with them. A worktree with initialized submodules is not removed without `force` (`submodules`). The branch is always kept.
  - `git.fetch`: bounded to 60 seconds, credentials are never prompted for, URL credentials are removed from the returned output.
  - Errors from the worktree tools carry a reason code and a fixed sentence; raw Git, hook and filter output stays in the local log.

## Approvals

Risky actions require local approval. For MVP this includes:

- `git.commit`
- `git.push`
- `git.pull`
- `git.abort_pull`
- `git.worktree_remove` with `force` (removing a worktree that has uncommitted or unpushed work or initialized submodules; commits no branch or remote-tracking branch contains are first kept under `refs/clero/removed/`, so a forced removal never leaves commits unreachable)
- `shell.run` when requesting `workspace-write` or `danger-full-access`
- coding-agent modes that can modify files or run with elevated sandbox permissions, unless the local settings already grant that access

Not approval-gated (restricted on the device instead, see above): `git.fetch`, `git.worktree_add`, `git.worktree_remove` without `force`.

For coding agents the local setting is the approval: when the computer's settings allow a mode, a task in that mode starts without a one-time prompt, whether the mode is the harness's default or requested by the task. This covers Codex, Cursor, and Antigravity `workspace-write` / `danger-full-access` and Claude Code `acceptEdits`. Claude Code `bypassPermissions` starts without a prompt only when Claude Code's own permission mode on this computer is `bypassPermissions` and the settings allow bypass (its own mode with several harnesses enabled, or the stored full-access grant with Claude Code alone; another harness's sandbox never allows it). A per-task bypass request on a computer whose Claude Code mode is something else still needs a one-time approval even when a full-access grant is stored (for example one left over from Codex), so an agent without one is denied. A mode the settings do not allow is refused outright, and Claude Code `auto` and `dontAsk` still ask for approval.

Read-only operations such as `git.status`, `git.diff`, browser snapshots, and status checks should avoid unnecessary prompts.

## Browser Control

Managed browser sessions use a dedicated profile. This avoids requiring a preinstalled Chrome extension and keeps automation separate from the user's normal browser profile.

Browser tools should avoid exposing more data than requested. Snapshots, screenshots, console logs, network events, and page content are sensitive and should be audited.

The optional `browser_debug` capability bridges to Chrome DevTools MCP. It can expose DevTools data, page content, console output, network details, and performance traces to agents. Keep it disabled by default and grant it only to agents that should debug browser sessions.

### Live view in the browser

The owner of the computer can watch the agent's managed browser from the Clero web page, and take control of it, in a desktop web browser on the same computer. For this the Connector opens a small WebSocket listener. It is the only local port the Connector opens.

- **Loopback only.** It listens on `127.0.0.1` on a port the system picks. Other devices on the network cannot reach it.
- **Only while someone is watching.** It opens when Clero authorizes a viewer for the owner (over the Connector's own authenticated connection) and closes once no viewer authorization is left. Each authorization lasts 90 seconds unless the open page renews it.
- **What is checked.** Plain HTTP requests get `404`. A connection is accepted only on `/viewer`, with `Host` exactly `127.0.0.1:<port>` and an `Origin` that Clero named when it authorized the viewer. The page must then prove, within 5 seconds, that it holds the viewer's one-time token: it answers a random challenge with an HMAC-SHA256 of it, and the Connector answers the page's own challenge the same way. The token itself never crosses the socket, so a program that listens on the port first learns nothing it can reuse. At most 8 connections, 2 per viewer; messages from the page are capped at 16 KB.
- **What it exposes.** Pictures of the agent's current tab (JPEG, at most 15 per second, only while the page asks for them), the tab list with URLs and titles, and the same viewer actions as the Clero desktop app: navigate, back, forward, reload, switch or close a tab. Pointer and keyboard input are refused unless the viewer holds the control lease, and while it does, the agent's browser actions wait. Closing the page's last connection gives control back to the agent.
- **When it is off.** There is no listener when the Browser capability is off, when the browser is your own Chrome through the extension, or when live view is turned off: untick "Live view in the browser" in the Connector app, or run `clero-connector browser enable --no-browser-live-view` (`--browser-live-view` turns it back on). Restart the Connector for the change to apply.

## Coding Agents

Codex, Claude Code, Antigravity, and Cursor adapters execute local CLI processes. Sandbox and approval settings must be visible to the user before enabling the capability.

Several harnesses can be enabled at once; a task picks one with `provider` or runs on the default. With one harness enabled, access follows that harness's setting plus the shared `allow_workspace_write` / `allow_danger_full_access` grants, but stored shared grants are only kept while the enabled list stays the same. With more than one enabled, each harness gets access only from its own setting (the default sandbox for Codex, Cursor, and Antigravity; the permission mode for Claude Code), and the shared grants widen no harness.

Whenever the enabled list changes (Clero's `set_coding_agent_config`, the CLI's `--provider` / `--providers`, or the desktop app's Agent picker), both shared grants are recomputed from the enabled harnesses' own settings: stored grants and any grants echoed in a remote payload are discarded, and no sandbox or Claude Code mode is upgraded from a shared grant. Explicit local CLI `--allow-*` / `--deny-*` flags in the same command still apply afterwards. This recompute is deliberate and can grant access: switching to Claude Code while its permission mode is `bypassPermissions` gives it full access, and switching to Codex, Cursor, or Antigravity (only those) with a `workspace-write` or `danger-full-access` default sandbox gives that access, because those are the user's own explicit settings for that harness.

The grants a config implies follow one rule everywhere they are derived (daemon, CLI, desktop app): the default sandbox counts only while at least one sandbox harness (Codex, Cursor, Antigravity) is enabled, and the Claude Code permission mode counts only while Claude Code is enabled. The sandbox is not a Claude Code setting, so it never grants Claude Code write or bypass access. As a result, a Claude Code-only config with a leftover `workspace-write` or `danger-full-access` sandbox and no stored grant no longer gets that access at startup (older versions derived it from the sandbox); an explicitly stored grant is still honoured while the enabled list is unchanged.

Remote configuration never switches coding on as a side effect: `get_coding_agent_config` reports the running on/off state (the same value as the heartbeat), and a `set_coding_agent_config` payload without `enabled` keeps the current state; only an explicit `enabled: true` or `false` changes it.

Default posture:

- read-only sandbox
- explicit allowed project folders
- no danger-full-access by default
- local approval for higher-risk modes

### Harness Detection

On request (the `detect_coding_agents` control request), the daemon reports which coding harnesses are installed on this computer: for each, whether its command is found, its version, whether it is signed in, and, where the CLI can list them, its model names. It is a control request, not a tool: agents cannot call it, and it needs no local approval because it runs only these fixed commands:

| harness | version | help | sign-in | models |
|---|---|---|---|---|
| Codex | `--version` | `--help` | `login status` | `app-server` |
| Claude Code | `--version` | `--help` | `auth status --json` | `--print --input-format stream-json --output-format stream-json --verbose --no-session-persistence --safe-mode` |
| Antigravity | `--version` | `--help` | none | `models` |
| Cursor | `--version` | `--help` | `status` | `models` |

Codex and Claude Code have no plain command for their models, so these two are asked over stdin, in the CLI's own protocol, with fixed requests only: for Codex `initialize`, `initialized` and `model/list` (the next page is asked for with the cursor the same process returned), for Claude Code one `initialize` control request, after which stdin is closed. No prompt is sent and no thread or session is started. Claude Code would run the person's `SessionStart` hooks even for this, so hooks are always off: with `--safe-mode`, or on a version without it with `--settings '{"disableAllHooks":true}' --strict-mcp-config` in its place (hooks an administrator enforces through managed settings are outside both). Once the list has arrived the CLI's stdin is closed, and a CLI that does not exit within a second is stopped like one past its limit.

Restrictions:

- nothing in a command line comes from the request, the server or the CLI's own output
- a sign-in or model command runs only when the CLI's own `--help` lists that subcommand in its commands section, and Claude Code's model list only when its options section lists every flag used
- commands run only while coding is enabled and only for the harnesses enabled in the local configuration
- only a file with the harness's own name (`codex`; `claude`; `agy` or `antigravity`; `agent` or `cursor-agent`) at an absolute path, found for a bare name only in an absolute folder of the harness search path (below); on Windows never a `.cmd` or `.bat` file
- no shell, no stdin (except the two model lists above), the home folder as working directory, the daemon's own credentials removed from the environment, the harness search path added after the probe's own `PATH`
- a time limit per command (5 to 15 seconds) and 40 seconds for the whole detection, 256 KB of output per stream; on a limit the command's process group is stopped (SIGTERM, then SIGKILL)
- one detection at a time; probes are stopped when the daemon stops

No command output leaves the computer. The answer holds only the resolved path, a version number, a sign-in word (`signed_in`, `signed_out` or `unknown`) and model ids and names that pass a strict character allow-list. Each detection writes one local audit record with the request id and, per harness that ran, its path and check results, never any output.

#### Harness search path

An app opened from the macOS Finder or Dock, or a daemon started by a service manager, does not get the `PATH` of the person's terminal. A bare harness command (the default, or a configured name without a folder) is therefore looked up, in this order and without duplicates, in:

1. the absolute entries of the daemon's own `PATH`;
2. the absolute entries of the person's login-shell `PATH` (macOS and Linux);
3. the well-known install folders that exist: `~/.local/bin` (the Claude Code and Codex installers), `/opt/homebrew/bin` and `/usr/local/bin` (Homebrew, and npm's global folder for the official and Homebrew Node), `$NPM_CONFIG_PREFIX/bin`, `~/.npm-global/bin`, `~/.bun/bin` and `~/.volta/bin`; on Windows `%USERPROFILE%\.local\bin` (the Claude Code installer), `%LOCALAPPDATA%\Programs\OpenAI\Codex\bin` (the Codex installer), `%LOCALAPPDATA%\Microsoft\WinGet\Links`, `%APPDATA%\npm`, `%NPM_CONFIG_PREFIX%`, `%USERPROFILE%\.bun\bin` and `%LOCALAPPDATA%\Volta\bin`; then, on every platform, the folders the desktop app's own pre-start check accepts: `~/.codex/bin`, `~/.gemini/antigravity-cli/bin` and `~/.cursor/bin` (and `%USERPROFILE%\.npm-global\bin` on Windows);
4. on macOS, last, the Codex desktop app's bundled CLI folder when it exists: `~/Applications/Codex.app/Contents/Resources`, then `/Applications/Codex.app/Contents/Resources`. A CLI the person installed anywhere above wins over it. This folder is never added to a process's `PATH`, because it also holds the app's own helper programs: a Codex found only there is started by its absolute path.

A relative or empty entry (the current folder) is never searched. Detection, every coding task (first start, retry, follow-up, Cursor's chat creation) and opening a session in the Claude desktop app use the same search path, and every harness process gets a `PATH` made of its original entries first and the added folders after them, so what the harness itself needs (`node` for an npm-installed CLI, `git`) is found too. A command configured with a folder (a custom command) is used as is and always wins over anything found.

The login-shell `PATH` is read when the daemon starts and again before every detection (the settings' **Refresh**), so a harness installed since is found without a restart. This is the one place a shell runs: the person's login shell (`$SHELL`, else the account's shell; only `sh`, `bash`, `zsh`, `dash`, `ksh`, `mksh`, `yash` or `fish` at an absolute path) is started as `<shell> -l -c` with a fixed script that only prints `$PATH` between two markers; without a terminal, with stdin closed, in its own process group, with the daemon's own credentials removed from its environment, and stopped with whatever it started after 5 seconds. Only the text between the markers is read, and only its absolute entries are kept. A failed, empty or timed-out read is ignored (the last successful one stays in use). When the desktop host reported an enabled harness as not installed for the run but the daemon now finds it on this search path, the daemon runs it anyway and reports it in its next heartbeat.

### Open in the desktop app

The `coding_agent.open_in_app` tool opens a coding session in its harness's desktop app on this computer: a Codex thread in the Codex app, or a Claude Code session in the Claude desktop app. Clero sends it only when the computer's owner asks for it. It is not offered to agents: the daemon refuses any call that carries an agent id or an event run id, before anything runs. It needs no local approval because it can run only these commands:

| harness | macOS | Windows |
|---|---|---|
| Codex | `/usr/bin/open codex://threads/<id>` | `powershell.exe -NoProfile -Command "& { param($target) Start-Process -FilePath $target }" codex://threads/<id>` (the way the Codex CLI opens its links) |
| Claude Code | `/usr/bin/script -q /dev/null <claude> --desktop --resume <id>` (a pseudo-terminal, which `--desktop` needs) | `powershell.exe -NoProfile -Command "<fixed script>"`, whose script runs `Start-Process -FilePath <claude> -ArgumentList --desktop, --resume, <id> -WindowStyle Hidden` (a console of its own, which `--desktop` needs, its window hidden), waits up to 15 seconds for that process alone and exits with its exit code |

Restrictions:

- the input is exactly a harness name (`codex` or `claude-code`) and a session id; any other key, any other harness and an id that is not a UUID (8-4-4-4-12 hexadecimal, any version) are refused before any process starts
- `<id>` is that UUID, lower-cased; `<claude>` is the Claude Code command from the local coding configuration, resolved the way the Claude Code adapter runs it; nothing else in a command line comes from the request
- no shell, no stdin, the daemon's own working directory, the daemon's own credentials removed from the environment, the harness search path added after its own `PATH`
- on Windows PowerShell joins the arguments after `-Command` into the command text, so the link is parsed as part of it; this is safe because the link is `codex://threads/` and a strictly checked lower-case UUID (hexadecimal digits and hyphens only)
- on Windows `<claude>` and `<id>` never appear in the command text: they reach the fixed script only as the values of the environment variables `CLERO_OPEN_IN_APP_EXECUTABLE` and `CLERO_OPEN_IN_APP_SESSION_ID`, passed to its script block as parameters; a `.cmd` or `.bat` launcher (an npm install) is started by `Start-Process` through its file association, which runs it with `cmd.exe`, and one whose path holds `%` or `!` (which `cmd.exe` would expand) is refused
- 20 seconds for the whole run; on the limit, macOS: the command's process group, every process below it and their own process groups get SIGKILL (the process list is read with `/bin/ps -A -o pid=,ppid=,pgid=` under a 1 second limit, because `script` starts Claude Code in a session of its own); Windows: only the started process (PowerShell) is ended, not its tree, so a desktop app it already launched keeps running; for Claude Code the script itself stops Claude Code, and only that process, after 15 seconds, and the result is `timeout`
- Linux and every other platform: nothing runs

The command's output is read only to tell the result (at most the last 64 KB) and never leaves the computer. The answer is `ok` with the harness, or a result code (`unsupported_platform`, `harness_not_installed`, `app_not_installed`, `session_not_found`, `session_running`, `needs_terminal`, `timeout`, `failed`). Each call writes one local audit record with the request id, the harness, `ok` and the code, never any output.

The harness detection report also says, per harness, whether its desktop app is installed (`installed`, `missing` or `unknown`). On macOS it reads `Contents/Info.plist` of the known application bundles in `/Applications` and `~/Applications` and checks the bundle identifier (`com.openai.codex`, `com.anthropic.claudefordesktop`); a binary property list is read with `/usr/bin/plutil -extract CFBundleIdentifier raw -o - <file>` under a 3 second limit, or the detection's time left when that is less. The lookup is part of the detection: past its deadline, or when the detection is stopped or the coding configuration changes, no further bundle is read, a running `plutil` is ended and the answer is `unknown`. Linux reports `missing`; Windows and every other harness report `unknown`.

## Shell

The `shell.run` capability is disabled by default. When enabled, commands must start inside an allowed project folder and output must be bounded by timeout and byte limits.

Default posture:

- inspection-only access
- no output redirection or common destructive commands in inspection mode
- no workspace-write or danger-full-access unless explicitly enabled locally
- lease scoped to the target workspace to avoid overlapping shell/coding/git mutations

Shell is a trusted local command runner, not an operating-system sandbox. The app must describe this clearly wherever users enable the feature.

## Audit Metadata

Every tool call should carry enough metadata to support debugging and user review:

- timestamp
- request id
- agent id
- task/event id when available
- requested action key
- tool name
- sanitized arguments or metadata
- structured result or error

Do not log secrets, full tokens, private keys, or hidden credential files.

## Official Builds

Official macOS builds are distributed through the release workflow. Builds without Apple Developer ID notarization may trigger Gatekeeper warnings.

See [official-builds.md](official-builds.md).
