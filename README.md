# Clero Local Agent

`clero-local-agent` is a local runtime that lets Clero agents use approved tools on a user's machine through MCP-style tool calls over an outbound WebSocket.

The MVP targets macOS first and keeps the code portable for Windows. The CLI daemon remains the execution engine; the desktop app is the setup and control surface.

## License And Trust

This project is licensed under Apache-2.0. See [LICENSE](LICENSE).

Because Clero Local Agent can control local browser, coding, workspace, and git tools, the trust model is documented explicitly:

- [Security policy](SECURITY.md)
- [Contribution guide](CONTRIBUTING.md)
- [Local security model](docs/security.md)
- [Official builds and releases](docs/official-builds.md)

## What Is Included

- TypeScript monorepo scaffold.
- CLI entrypoint: `clero-connector` (`clero-local-agent` remains an alias).
- Nuxt 3 + Tauri desktop scaffold.
- Pairing/token storage interfaces with macOS Keychain support.
- Authenticated outbound WebSocket client.
- Session and lease manager:
  - one attached Clero agent/runtime connection at a time.
  - local leases for shared coding-agent and git-write tools.
  - automatic lease expiry when heartbeats stop.
- MCP-style tool registry with lease enforcement for shared local tools.
- Managed browser adapter that launches agent-scoped browser profiles without a Chrome extension.
- Codex, Claude Code, Antigravity, and Cursor Agent CLI process adapters.
- Git status/diff/commit/push tools.
- Skills of the coding apps on this computer: list, compare, install and put back, for its owner only ([docs/harness-skills.md](docs/harness-skills.md)).
- Approval provider abstraction, with terminal approval for risky git writes.
- Focused tests for lease behavior and tool lease enforcement.

## Repo Layout

```text
apps/
  cli/                 # clero-local-agent CLI entrypoint
  desktop/             # Nuxt 3 + Tauri desktop wrapper
packages/
  daemon/              # auth, pairing, websocket, session manager
  protocol/            # shared message schemas/types
  mcp-runtime/         # tool registry and JSON tool execution
  browser/             # managed Playwright browser plus optional MCP provider adapters
  coding-agents/       # Codex, Claude Code, Antigravity, and Cursor process adapters
  git-tools/           # git status/diff/commit/push wrappers
  workspace/           # allowed directories and file policies
  approvals/           # approval prompts and policies
native/
  skills-disk/         # small Rust program that changes the disk for skills
```

## Local Development

This scaffold uses Node 22's built-in TypeScript stripping for tests, so the core tests can run before dependencies are installed. They build `native/skills-disk` first, which needs the Rust/Cargo toolchain (not on Windows):

```bash
npm test
```

For normal TypeScript tooling:

```bash
pnpm install
pnpm typecheck
```

Desktop UI:

```bash
pnpm dev:desktop
pnpm tauri:dev
```

`pnpm dev:desktop` runs the Nuxt UI only. `pnpm tauri:dev` requires the Rust/Cargo toolchain.

The desktop shell can start and stop the local daemon. In development it launches the existing Node CLI with the saved desktop config. Packaged builds should provide a bundled daemon binary and point `CLERO_LOCAL_AGENT_DAEMON_BIN` at it until the sidecar packaging is finalized.

## Desktop Releases And Updates

The desktop app uses Tauri's signed updater. GitHub Releases remains the release audit trail, but the website and installed app should fetch builds from `https://media.clero.so`, backed by Cloudflare R2.

One-time setup:

```bash
pnpm --filter @clero-local-agent/desktop exec tauri signer generate --ci -w /private/tmp/clero-local-agent-updater.key
```

Commit only the public key in `apps/desktop/src-tauri/updater.public.key`. Store the private key contents in the GitHub secret `TAURI_SIGNING_PRIVATE_KEY`. If you generated the key with a password, store it in `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`; otherwise do not create that secret.

Cloudflare R2 setup:

1. Create an R2 bucket for public release files.
2. Add a Cloudflare route or Worker so these URLs resolve from that bucket:

```text
https://media.clero.so/local-agent/latest/clero-local-agent-macos-aarch64.dmg
https://media.clero.so/local-agent/latest/latest.json
https://media.clero.so/local-agent/latest/install.json
https://media.clero.so/local-agent/releases/<version>/*
```

3. Add these GitHub secrets:

```text
CLOUDFLARE_ACCOUNT_ID
CLOUDFLARE_API_TOKEN
CLOUDFLARE_R2_BUCKET
```

The workflow uploads with Wrangler, so it uses a Cloudflare API token with R2 edit access. It does not need R2 S3 Access Key ID / Secret Access Key credentials.

Automatic build checks:

- `.github/workflows/desktop-build.yml` runs on pushes and pull requests that touch desktop/runtime files.
- It builds an unsigned macOS app and uploads the DMG/app as a GitHub Actions artifact.
- Use this for validation only; it is not the user-facing release channel.

Local signed release build:

```bash
export TAURI_SIGNING_PRIVATE_KEY="$(cat /private/tmp/clero-local-agent-updater.key)"
export TAURI_SIGNING_PRIVATE_KEY_PASSWORD=""
export CLERO_UPDATER_ENDPOINT="https://media.clero.so/local-agent/latest/latest.json"
pnpm tauri:build:release
pnpm build:r2-release-assets
```

GitHub Release flow:

1. Make sure these GitHub secrets exist:

```text
TAURI_SIGNING_PRIVATE_KEY
CLOUDFLARE_ACCOUNT_ID
CLOUDFLARE_API_TOKEN
CLOUDFLARE_R2_BUCKET
```

`TAURI_SIGNING_PRIVATE_KEY_PASSWORD` is optional. GitHub does not allow empty secret values; leave the secret missing when the updater key has no password.

This workflow does not require Apple Developer ID signing. `TAURI_SIGNING_PRIVATE_KEY` signs Tauri updater bundles only; it does not satisfy macOS Gatekeeper. Without Apple notarization, macOS may show: `Apple could not verify "Clero Local Agent" is free of malware...`.

2. Update the desktop version in `apps/desktop/package.json` and `apps/desktop/src-tauri/tauri.conf.json`.
3. Push a release tag:

```bash
git tag desktop-v0.1.6
git push origin desktop-v0.1.6
```

4. `.github/workflows/desktop-release.yml` builds the app, creates a draft GitHub Release, prepares website assets, and uploads them to R2.
5. Review the draft release, then publish it.

By default the app checks:

```text
https://media.clero.so/local-agent/latest/latest.json
```

The frontend download button should use the stable macOS URL:

```text
https://media.clero.so/local-agent/latest/clero-local-agent-macos-aarch64.dmg
```

Prefer returning that URL from the backend `local-runtime/install-url/` response as `download_url`, so the frontend does not hardcode release infrastructure. `install.json` is also uploaded for website/backend metadata if needed.

Override the updater endpoint with `CLERO_UPDATER_ENDPOINT` before running `pnpm build:tauri-updater-config`.

## Connector CLI Distribution

The desktop app is the default user experience. The CLI is for developers, CI machines, servers, and users who prefer a terminal workflow. Users should not need to clone this repository, install Node, or run `pnpm` to use it.

Target user install flow:

```bash
curl -fsSL https://media.clero.so/local-agent/install.sh | sh
```

Then:

```bash
clero-connector setup \
  --code LRA-FFBD-4222-7DA1 \
  --allowed-dir ~/Projects \
  --coding-provider codex

clero-connector daemon
```

Expected release artifacts:

```text
clero-connector-darwin-arm64.tar.gz
clero-connector-darwin-x64.tar.gz
clero-connector-linux-arm64.tar.gz
clero-connector-linux-x64.tar.gz
clero-connector-win-x64.zip
checksums.txt
install.sh
install.ps1
```

Stable R2 URLs:

```text
https://media.clero.so/local-agent/install.sh
https://media.clero.so/local-agent/install.ps1
https://media.clero.so/local-agent/latest/install.sh
https://media.clero.so/local-agent/latest/install.ps1
https://media.clero.so/local-agent/latest/clero-connector-darwin-arm64.tar.gz
https://media.clero.so/local-agent/latest/clero-connector-darwin-x64.tar.gz
https://media.clero.so/local-agent/latest/clero-connector-linux-arm64.tar.gz
https://media.clero.so/local-agent/latest/clero-connector-linux-x64.tar.gz
https://media.clero.so/local-agent/latest/clero-connector-win-x64.zip
https://media.clero.so/local-agent/latest/checksums.txt
https://media.clero.so/local-agent/releases/<version>/...
```

Installer script behavior:

- Detect OS and CPU architecture.
- Download the matching archive from `https://media.clero.so/local-agent/latest/`.
- Verify the downloaded archive against `checksums.txt`.
- Install the binary as `clero-connector`.
- Prefer a user-writable install path such as `~/.local/bin`; only use `/usr/local/bin` when the user explicitly chooses a system install.
- Print the exact installed path and warn if that directory is not on `PATH`.
- Never write a device token into shell history or a plaintext config file. Pairing tokens should continue to use the existing token store where available.

Manual install fallback:

```bash
curl -L -o clero-connector.tar.gz \
  https://media.clero.so/local-agent/latest/clero-connector-darwin-arm64.tar.gz
tar -xzf clero-connector.tar.gz
mkdir -p ~/.local/bin
mv clero-connector ~/.local/bin/clero-connector
chmod +x ~/.local/bin/clero-connector
```

Windows target flow:

```powershell
irm https://media.clero.so/local-agent/latest/install.ps1 | iex
clero-connector setup --code LRA-FFBD-4222-7DA1 --allowed-dir "$env:USERPROFILE\Projects" --coding-provider codex
clero-connector daemon
```

Release automation guideline:

1. Build standalone CLI binaries for macOS arm64/x64, Linux arm64/x64, and Windows x64.
2. Package each binary with a short README and license file.
3. Generate `checksums.txt` with SHA-256 checksums for every archive.
4. Upload versioned artifacts to `local-agent/releases/<version>/`.
5. Copy the same artifacts to `local-agent/latest/` only after all uploads and checksum verification pass.
6. Keep GitHub Releases as the audit trail and R2 as the user-facing download channel.

Package-manager roadmap:

- Homebrew should be the first package-manager target for macOS and Linux:

```bash
brew install cleverprep/tap/clero-connector
```

- Windows can start with `install.ps1`, then add Winget when the CLI is stable:

```powershell
winget install Clero.Connector
```

CLI updates:

- macOS/Linux users can run `clero-connector update`. It reruns the latest R2 installer, verifies the archive checksum, replaces the installed runtime, and keeps `~/.clero-local-agent/config.json`.
- Windows users should stop any running daemon and rerun the PowerShell installer:

```powershell
irm https://media.clero.so/local-agent/latest/install.ps1 | iex
```

- Re-running the install script is safe on every platform; the installer keeps the previous runtime at `current.prev` where possible.

## Connector CLI Usage

`clero-connector` is the terminal-first control surface for the same daemon used by the desktop app. It keeps the config at `~/.clero-local-agent/config.json` for compatibility with existing installs.

One-command setup and pair:

```bash
clero-connector setup \
  --code LRA-FFBD-4222-7DA1 \
  --allowed-dir ~/Projects \
  --coding-provider codex
```

Then run the outbound daemon:

```bash
clero-connector daemon
```

Command reference:

```bash
# Setup and pairing
clero-connector setup --code <connection-code> [--backend-url https://clero.so] [--allowed-dir <path>]
clero-connector pair --code <connection-code> [--backend-url https://clero.so] [--save]

# Run the connector
clero-connector daemon
clero-connector daemon --config ~/.clero-local-agent/config.json
clero-connector daemon --ws-url <websocket-url> --token <device-token>

# Status and capabilities
clero-connector status
clero-connector capabilities
clero-connector agents list
clero-connector agents browser
clero-connector agents coding
clero-connector agents list --json

# Config file
clero-connector config init
clero-connector config show

# Allowed workspaces
clero-connector workspaces list
clero-connector workspaces add --path ~/Projects/clero_front
clero-connector workspaces remove --path ~/Projects/clero_front

# Browser capability
clero-connector browser status
clero-connector browser enable --browser-channel chromium
clero-connector browser enable --browser-channel chrome
clero-connector browser enable --browser-headless
clero-connector browser enable --no-browser-headless
clero-connector browser enable --browser-headless --browser-width 1440 --browser-height 900
clero-connector browser enable --browser-profile-dir ~/.clero-local-agent/browser-profile
clero-connector browser enable --browser-remember-session
clero-connector browser enable --no-browser-remember-session
clero-connector browser enable --browser-live-view
clero-connector browser enable --no-browser-live-view
clero-connector browser disable

# Browser debugging capability
clero-connector browser-debug status
clero-connector browser-debug enable
clero-connector browser-debug enable --browser-debug-url http://127.0.0.1:9222
clero-connector browser-debug enable --browser-debug-command npx --browser-debug-arg -y --browser-debug-arg chrome-devtools-mcp@latest
clero-connector browser-debug disable

# Shell capability
clero-connector shell status
clero-connector shell enable --shell-access read-only
clero-connector shell enable --shell-access workspace-write
clero-connector shell enable --shell-access danger-full-access
clero-connector shell enable --shell-timeout-ms 30000 --shell-max-output-bytes 200000
clero-connector shell disable

# Coding-agent capability
clero-connector coding status
clero-connector coding enable --provider codex --sandbox read-only
clero-connector coding enable --provider claude-code --sandbox workspace-write --claude-permission-mode acceptEdits
clero-connector coding enable --provider antigravity --sandbox read-only
clero-connector coding enable --provider cursor --sandbox read-only
clero-connector coding enable --providers codex,claude-code --provider codex --sandbox read-only --claude-permission-mode acceptEdits
clero-connector coding enable --model <model-name>
clero-connector coding enable --command <path-or-command>
clero-connector coding enable --allow-workspace-write
clero-connector coding enable --deny-workspace-write
clero-connector coding enable --allow-danger-full-access
clero-connector coding enable --deny-danger-full-access
clero-connector coding disable

# Self-update
clero-connector update
```

Setup and `pair` also accept the same capability flags, so this is valid:

```bash
clero-connector setup \
  --code LRA-FFBD-4222-7DA1 \
  --allowed-dir ~/Projects \
  --browser-channel chromium \
  --coding-provider codex \
  --sandbox read-only
```

Managed browser sessions use the official Stagehand SDK for `browser.observe`, `browser.act`, and `browser.extract`. Browser instructions and page DOM are processed through Clero’s backend with Gemini 3.5 Flash-Lite by default (`LOCAL_STAGEHAND_MODEL` in backend configuration). The connector stores no model provider keys; each model request requires an invocation grant from the backend. The optional mcp-chrome extension provider does not advertise these Stagehand tools.

Browser channels are `chromium`, `chrome`, `chrome-beta`, and `msedge`. Headless browser sessions default to a `1440x900` viewport unless `--browser-width` and `--browser-height` are configured. Coding providers (harnesses) are `codex`, `claude-code`, `antigravity`, and `cursor`. `--provider` / `--coding-provider` on its own enables only that harness. `--providers` / `--coding-providers` (comma-separated or repeated) enables several; `--provider` then picks the default, which must be in the list. In a stored or remotely updated config the default harness is always enabled: a default missing from the list is added to it. `--command` and `--model` apply to the default harness. Sandboxes are `read-only`, `workspace-write`, and `danger-full-access`. If the local connector is configured with `--sandbox danger-full-access`, that explicit local setting wins over a remote task request that asks for `read-only` or `workspace-write`.

Cursor Agent uses Cursor's local `agent` CLI. Install and authenticate it before enabling Cursor:

```bash
curl https://cursor.com/install -fsS | bash
agent login
agent models
```

The desktop app loads Cursor model choices from `agent models` for the signed-in account. In the CLI, pass a model with:

```bash
clero-connector coding enable --provider cursor --model <model-id>
```

`browser-debug` is disabled by default. When enabled, the daemon advertises a separate `browser_debug` capability with `browser_debug.list_tools` and `browser_debug.call_tool`. The bridge starts Chrome DevTools MCP with `npx -y chrome-devtools-mcp@latest --no-usage-statistics --no-performance-crux` and sets `CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS=1`. If `--browser-debug-url` is configured, it is passed through as `--browser-url=<url>` so DevTools MCP can attach to an existing Chrome remote-debugging endpoint. This capability can expose page content, console output, network details, and DevTools state to agents, so enable it only for agents that should debug local browser sessions.

The coding-agent connection is local: Clero calls `coding_agent.start_task`, the daemon validates the requested `cwd` against configured workspaces, then starts one of the enabled harnesses (`codex`, `claude-code`, `antigravity`, or `cursor`) as a child process in that workspace: the one named by the task's `provider` argument, or the default harness when it is omitted. The daemon returns a `task_id` immediately and Clero polls `coding_agent.get_status` / `coding_agent.get_output` for long-running results.

`clero-connector agents list` shows the latest agents Clero synced to this local runtime. `agents browser` filters to agents with browser access, and `agents coding` filters to agents with coding-agent access. The daemon writes this cache when it receives backend `agents_sync`, so start `clero-connector daemon` at least once after pairing before using the command.

The original `clero-local-agent` command still works as an alias:

```bash
clero-local-agent daemon
```

### Development CLI

During local development, use `pnpm dev:cli` in place of `clero-connector`:

Create a local runtime config:

```bash
pnpm dev:cli config init --config ~/.clero-local-agent/config.json
```

Run the daemon with an outbound WebSocket URL and a device token:

```bash
pnpm dev:cli daemon \
  --ws-url wss://app.clero.example/local-runtime/ws \
  --token "$CLERO_LOCAL_RUNTIME_TOKEN" \
  --allowed-dir "$PWD"
```

Or run from a config file:

```bash
pnpm dev:cli daemon --config ~/.clero-local-agent/config.json
```

Pair the device once the backend endpoint is available:

```bash
pnpm dev:cli pair \
  --backend-url https://clero.so \
  --code LRA-FFBD-4222-7DA1
```

The daemon claims pairing codes with:

```text
POST /api/v1/integrations/local-runtime/claim/
```

Expected backend response:

```json
{
  "connection_id": 45,
  "device_token": "clrt_...",
  "websocket_url": "wss://clero.so/ws/local-runtime/"
}
```

Then start the daemon with the returned values:

```bash
CLERO_LOCAL_RUNTIME_WS_URL="wss://clero.so/ws/local-runtime/" \
CLERO_LOCAL_RUNTIME_TOKEN="clrt_..." \
pnpm dev:cli daemon
```

Print local capabilities without connecting:

```bash
pnpm dev:cli capabilities
```

Pairing sends these capabilities with `inputSchema` for every tool, so Clero can register runtime tools with usable arguments such as `browser.open_url.url` and `coding_agent.start_task.prompt`.

On every WebSocket session establishment, the daemon also sends the backend-supported `hello` message with the current capabilities:

```json
{
  "type": "hello",
  "platform": "darwin",
  "daemon_version": "0.1.6",
  "capabilities": {
    "tools": []
  }
}
```

The backend should upsert the stored runtime tool schemas from this message. This lets reconnects refresh capabilities without forcing the user to re-pair.

## Browser Tools

The default browser provider is a managed Playwright browser profile. It does not require a preinstalled Chrome extension or a remote-debugging flag. The local agent launches a visible browser window on demand, stores cookies/session state in a dedicated Clero profile, and agents browse through that controlled profile.

Default profile directory:

```text
~/.clero-local-agent/browser-profile
```

Optional daemon flags:

```bash
--browser-provider managed
--browser-profile-dir ~/.clero-local-agent/browser-profile
--browser-channel chromium
```

Use `--browser-channel chrome` only if you explicitly want to drive an installed Chrome channel instead of Playwright's managed Chromium.

Start the daemon with the default managed browser:

```bash
pnpm dev:cli daemon \
  --ws-url wss://app.clero.example/local-runtime/ws \
  --token "$CLERO_LOCAL_RUNTIME_TOKEN"
```

Verify the managed browser without the Clero backend:

```bash
npm run smoke:browser
```

## Supported Control Messages

- `acquire_lease`
- `heartbeat_lease`
- `release_lease`
- `get_daemon_status`
- `list_capabilities`
- `harness_login` (see [Signing in to a harness](#signing-in-to-a-harness))

Clero acts as the broker, not the lease owner. Normal backend `tool_call` messages do not need a `lease_id`; for lease-required tools, the daemon maps `agent_id` into a local lease. Coding-agent start tasks and git writes are leased per workspace path, so two agents can run Codex or Claude Code in different workspaces at the same time. A different agent gets `busy` only when it tries to use the same leased workspace scope.

Leases expire after 60 seconds of inactivity. Any lease-required tool usage or `heartbeat_lease` refreshes the inactivity timeout. Browser tools do not require a lease because each agent uses an isolated browser session/profile.

Current backend tool-call shape:

```json
{
  "type": "tool_call",
  "request_id": "lrt_...",
  "agent_id": 12,
  "event_run_id": 192,
  "requested_action_key": "local_runtime_45.browser",
  "tool": "browser.open_url",
  "arguments": {
    "url": "https://example.com"
  }
}
```

The daemon accepts tool input from `arguments`. It also tolerates broker aliases (`input`, `tool_input`, `parameters`, `params`) and JSON-string encoded arguments, but the backend should prefer `arguments` with a JSON object.

## Signing in to a harness

The owner of the computer can sign a harness in from the Clero page. The Connector runs the harness's own sign-in, and the page shows its link:

| Harness | What runs | How it ends |
| --- | --- | --- |
| Codex | `codex login --device-auth` | The person enters the shown code on the provider's page |
| Claude Code | `claude` in stream-JSON mode, asked for a subscription sign-in | The person pastes the authorization code back |
| Antigravity | `agy login --no-browser` | The person pastes the authorization code back |
| Cursor | `cursor-agent login` | The person approves it in the browser |

- `harness_login` takes `provider`, `operation` (`start`, `status`, `submit`, `cancel`), `flow_id`, `owner_id` and, for `submit`, `code`. The hello and heartbeat capabilities say `harness_login: true`.
- The commands are fixed. The code goes only to the harness's stdin. Neither the code, the link nor the harness's output is logged, and its output is never sent; the link and the device code go only to the owner's page.
- One sign-in runs per harness, for at most 10 minutes. It ends when the connection is lost or the Connector stops.
- Another start is answered `busy`. The same owner's start replaces a sign-in nobody asked about for 75 seconds, or for the 10 seconds or more since that owner was first refused; never one whose code is being checked (for at most 2 minutes). An id that was cancelled, replaced or dropped does not start again.
- Other agents of the same account on this computer (another Connector, the desktop app) answer `busy` meanwhile: they share `~/.clero-local-agent/harness-login/<harness>.lock`, which holds a process number and a random value.
- Not supported: Windows for now, a harness that is not enabled or not installed, a version without the sign-in above (it is asked for its help first and never gets a word it does not know), and API-key or organization sign-ins. Sign in on the computer itself then.

## MVP Tool Set

Browser tools, agent-scoped and passive:

- `browser.list_tabs`
- `browser.open_url`
- `browser.switch_tab`
- `browser.get_page_content`
- `browser.get_interactive_elements`
- `browser.get_snapshot`
- `browser.click`
- `browser.move_mouse`
- `browser.mouse_down`
- `browser.mouse_up`
- `browser.drag`
- `browser.type`
- `browser.fill`
- `browser.upload_file` (managed browser only)
- `browser.press_key`
- `browser.screenshot`
- `browser.get_console_logs`
- `browser.get_network_events`
- `browser.go_back`
- `browser.go_forward`
- `browser.close_tab`
- `browser.close_page`

`browser.type` sends keyboard input and does not clear existing text. Use `browser.fill` when an agent should replace a targeted field value. `browser.upload_file` accepts one `file_path` or up to 20 `file_paths`, resolves them inside configured workspace roots or system temporary directories, rejects ambiguous relative paths, and selects them directly on a file input. Temporary directories are upload-only and are not exposed to workspace, shell, git, or coding-agent tools. Hidden file inputs remain available by ref in browser snapshots. A successful tool result confirms that the browser dispatched the file-input events; the agent must inspect the page afterward for application-level validation or upload status. `browser.close_page` is a compatibility alias for `browser.close_tab`.

Browser tools are lease-free. The managed browser adapter keeps agent sessions separated by `agent_id`, so one agent browsing does not block another agent from using browser or coding-agent tools.

Workspace tools, passive:

- `workspace.list_roots`
- `workspace.list_projects`
- `workspace.describe_project`

These let Clero discover which local projects the daemon is allowed to expose. `workspace.list_roots` returns the directories configured with `--allow-dir`. `workspace.list_projects` scans those roots for common project markers like `.git`, `package.json`, `pyproject.toml`, `manage.py`, `Cargo.toml`, and `go.mod`. `workspace.describe_project` returns stack hints, package metadata, and git status for an allowed project path. Coding-agent tasks should use one of these returned paths as `coding_agent.start_task.cwd`.

Shell tool:

- `shell.run` lease required per `cwd`

Shell is disabled by default. When enabled, `shell.run` starts in an allowed workspace and returns bounded `stdout`, `stderr`, `exit_code`, timeout metadata, and truncation flags. The default access is `read-only`, which is an inspection guard: it blocks output redirection and common destructive/write commands such as `rm`, `mv`, `touch`, `chmod`, package installs, git writes, and network transfer commands. Shell is a trusted local command runner, not a kernel-level sandbox. `workspace-write` and `danger-full-access` must be explicitly enabled in local settings before Clero can request them.

Supported `shell.run` arguments:

- `command` required.
- `project` preferred project key/name from `workspace.list_projects`.
- `cwd` optional allowed working directory.
- `access` one of `read-only`, `workspace-write`, or `danger-full-access`.
- `timeout_ms` optional, capped by local settings.
- `max_output_bytes` optional, capped by local settings.

Coding-agent tools:

- `coding_agent.start_task` passive
- `coding_agent.get_status` passive
- `coding_agent.get_output` passive
- `coding_agent.cancel` passive

`coding_agent.start_task` runs Codex, Claude Code, Antigravity, or Cursor as a background job and returns a local `task_id` immediately. Coding tasks do not acquire workspace leases, so multiple agents can work in the same project at the same time. Use separate branches or worktrees when overlapping edits need isolation. By default the task uses the connector's own setting for that harness: the default sandbox for Codex, Cursor, and Antigravity, the permission mode for Claude Code. A brand-new config (`config init`, or no config file yet, in the CLI and in the desktop app) starts at `workspace-write` and `acceptEdits`, with the write grant that goes with them, so a harness can edit files inside the allowed project folder; full access is never on by default. A config file that already exists keeps what it stores, and a stored config that has no sandbox or permission mode is read as `read-only` and `default`, as before: loading or saving it never widens it. If `sandbox` is `workspace-write` or `danger-full-access` (or Claude Code's `permission_mode` is `acceptEdits` or `bypassPermissions`), the connector daemon's local settings decide before the coding process starts: when they allow that access the task starts without a further prompt, otherwise it is refused. Exceptions that still ask for approval: Claude Code `auto` / `dontAsk`; a Claude Code `bypassPermissions` request when Claude Code's own configured mode is not `bypassPermissions` (even with a full-access grant); and, for embedders that pass no coding options, any mode whose permission is left undefined. With several harnesses enabled, each harness gets write or full access only from its own local setting: Codex, Cursor, and Antigravity from the default sandbox, Claude Code from `--claude-permission-mode` (`acceptEdits` allows writes, `bypassPermissions` allows full access); the shared `--allow-workspace-write` / `--allow-danger-full-access` grants widen no harness in that mode. Changing the enabled harness list recomputes the shared grants from those settings (grants sent with a remote config update are ignored in that case; explicit CLI `--allow-*` / `--deny-*` flags still apply). When the connector's local default sandbox is `danger-full-access`, that local user setting is authoritative and is not downgraded by a remote task argument. Runtime approval prompts from the coding CLI are not used in this mode; if sandbox or permission policy blocks progress, the task is marked `blocked` and the details are returned through `coding_agent.get_status` / `coding_agent.get_output`.

Supported `coding_agent.start_task` arguments:

- `prompt` required.
- `provider` optional enabled harness (`codex`, `claude-code`, `antigravity`, or `cursor`); omitted uses the default. A harness that is not enabled is rejected with `invalid_arguments`. With `continue_session: true` and no `provider`, the task continues on the harness that owns the stored session. If that harness is no longer enabled, a fresh session starts on the chosen or default harness and the result carries a `session_warning` explaining why.
- `cwd` allowed workspace directory.
- `sandbox` one of `read-only`, `workspace-write`, or `danger-full-access`.
- `model` optional Codex, Claude Code, or Cursor model override.
- `ephemeral` to avoid persisting Codex session rollout files.
- `skip_git_repo_check` to allow one-off non-git directories.

`coding_agent.get_output` returns the coding agent's own message text by default, plus task status metadata. It intentionally omits raw stdout/stderr, command execution output, and edited-file event payloads from the normal response. For diagnostics, pass `include_events: true` to include parsed JSONL events, `include_raw: true` to include `stdout`, `stderr`, and `raw_output`, or `debug: true` to include both. Use `since_event_index` and `max_events` with `include_events` for event polling.

Git tools:

- `git.status`
- `git.diff`
- `git.list_branches`
- `git.checkout`
- `git.commit`
- `git.push`
- `git.pull`
- `git.abort_pull`
- `git.fetch`
- `git.worktree_list`
- `git.worktree_add`
- `git.worktree_remove`

Which Git tools ask for local approval:

- Ask every time: `git.checkout`, `git.commit`, `git.push`, `git.pull`, `git.abort_pull`, and `git.worktree_remove` with `force: true`.
- Never ask: `git.fetch`, `git.worktree_add`, and `git.worktree_remove` without `force`. They are Git write tools (they need the lease and follow the Git write setting), but the Connector runs them on a server request alone, so the limits below are the only protection for the repository and its files.
- Read-only, no approval and no lease: `git.status`, `git.diff`, `git.list_branches`, `git.worktree_list`.

Worktrees for Clero tasks live beside the repository's main checkout, in `<parent of the main checkout>/.clero-worktrees/<main checkout folder name>/` (also when the folder Clero was given is itself a linked worktree; `git.status` reports this directory as `managed_directory`). What limits `git.worktree_add`:

- The branch must match `^clero/[A-Za-z0-9._-]{1,120}$`, and no existing local branch may differ from it only in letter case (on a case-insensitive disk `clero/x` and `Clero/x` are the same branch). A branch checked out in another worktree is refused.
- The path must be one folder directly inside the managed directory, resolved through symlinks (no symlink escape, no deeper folder, no name Windows cannot hold: a trailing dot or space, a colon, a reserved device name). It is checked again after the fetch and immediately before Git runs, and the created worktree's real location is checked afterwards; one that is not where it was meant to be is removed.
- The repository: not bare, `core.worktree` unset, and its Git directory a real `.git` folder inside the main checkout, so a crafted `.git` file or symlink cannot choose where worktrees go. A folder that is neither the main checkout nor one of its linked worktrees (for example a submodule) is refused.
- Nothing from the checked-out content runs through Git: every Git command of these tools runs without hooks, without `core.fsmonitor`, without submodule recursion and without automatic gc. Clean and smudge filters that the person configured in Git (Git LFS, for example) still run during the checkout, selected by the branch's `.gitattributes`, as they would for the person's own checkout of that branch.
- An existing branch or worktree is only moved forward: with a `start_point` ahead of it, it is fast-forwarded (`updated: true`); one with commits of its own (`diverged`) or uncommitted changes (`uncommitted`) is refused unchanged, and so is one where a Git-ignored file (a local `.env`) is in the way of a file the newer commit tracks (`ignored_would_be_overwritten`; the fast-forward runs with `--no-overwrite-ignore`).
- One call takes at most 180 seconds (the fetch at most 60 of them, each read-only Git command at most 30). A failed or stopped checkout is cleaned up, limited to what that call can show it created: the worktree entry Git registered for it, the folder's `.git` file and checked-out files (the paths of the commit checked out), the folder itself when the call made it and it is empty by then, and the branch it created when that still points at the start commit. A folder that also holds anything else (another process's files) is left as it is and reported as `path_occupied`; nothing is deleted recursively. A stopped Git gets SIGTERM, so it removes its lock files, and SIGKILL two seconds later.
- Other worktrees are never pruned: a worktree whose folder is absent right now (an unplugged drive) keeps its index, HEAD and reflog.
- Errors returned to Clero carry a reason code (`details.reason`) and a fixed sentence; Git's raw output, including hook or filter output, goes to the local log only.

`git.worktree_remove` without `force` removes a worktree only when it has no staged, unstaged or untracked change (whatever `status.showUntrackedFiles`, `diff.ignoreSubmodules`, `core.ignoreStat` or assume-unchanged and skip-worktree flags would hide) and every commit of its HEAD is on a remote-tracking branch. Git-ignored files (`.env`, build output) do not count as work: a worktree whose only extra content is ignored files is removed together with those files. A worktree with initialized submodules (a submodule checked out, or a submodule repository kept in the worktree's Git directory after `submodule deinit`) is not removed without `force` either, even when clean and pushed: Git removes it only with `--force`, which also deletes the submodules' own repositories and any commits only they hold. Otherwise it returns `removed: false` with `reason` `uncommitted`, `unpushed`, `locked` or `submodules`, and `force: true` asks for local approval. The approval text says what is lost (uncommitted changes, the submodules) and where commits stay: the branch keeps them, or, for a detached HEAD whose commits no branch or remote-tracking branch contains, they are first saved as `refs/clero/removed/<worktree folder>-<12 hex digits>` in the repository and the result's `saved_ref` names it (`git switch -c <branch> <saved_ref>` brings them back). A worktree whose HEAD moved or that got uncommitted changes while the approval was pending is not removed (`reason` `changed`). The branch is always kept. For a folder that is gone, only that worktree's own stale entry is dropped (`reason: "missing"`). `git.status` reports `worktrees_supported: true` only when the worktree tools are enabled. Git never prompts for credentials.

The standalone `clero-connector` always advertises the Git write tools, including the worktree tools above (three of which run without approval). No Git-write enable flag is required. The Clero desktop app keeps its own local permission setting.

## Backend Integration Notes

The backend should add a `LOCAL_RUNTIME` provider with:

- Pairing endpoints.
- Device/session model.
- WebSocket broker.
- Runtime connection status.
- Dynamic tool-access groups:
  - `local_runtime_<id>.browser`
  - `local_runtime_<id>.codex`
  - `local_runtime_<id>.shell`
  - `local_runtime_<id>.git_read`
  - `local_runtime_<id>.git_write`
- Tool-call proxy that routes through the active daemon session.
- Audit logs for inputs, outputs, screenshots, command output, diffs, commits, and pushes.
- Approval integration for risky tools.
# clero-local-agent
