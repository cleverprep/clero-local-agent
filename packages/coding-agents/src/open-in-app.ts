import type { ChildProcess, SpawnOptions } from "node:child_process";
import { spawn as spawnProcess } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { open as openFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ToolExecutionError, type ToolDefinition, type ToolExecutionContext } from "@clero-local-agent/mcp-runtime";
import { isJsonObject, type JsonObject } from "@clero-local-agent/protocol";
import { codingAgentCommand, resolveCodingAgentCommand, type CodingAgentProvider } from "./index.ts";
import { harnessEnvironment } from "./harness-path.ts";

/*
 * Open in the desktop app: on the server's request for the computer owner's own
 * click, opens a coding session in its harness's desktop app (a Codex thread in
 * the Codex app, a Claude Code session in the Claude desktop app). The input is
 * only a harness name and a session id (a UUID); the command line is built from
 * fixed tokens, the harness's configured executable and that id, and runs
 * without a shell, without stdin, bounded in time and output. The output is
 * read only to tell the result; it never leaves this module.
 *
 * Also the desktop app lookup the harness report carries per harness.
 */

export const OPEN_IN_APP_TOOL = "coding_agent.open_in_app";
/** The whole run; past it the process tree is ended and the result is `timeout`. */
export const OPEN_IN_APP_TIMEOUT_MS = 20_000;
/** Output kept to tell the result (the last bytes of stdout and stderr together). */
export const OPEN_IN_APP_MAX_OUTPUT_BYTES = 64 * 1024;

export type OpenInAppHarness = "codex" | "claude-code";
export const OPEN_IN_APP_HARNESSES: readonly OpenInAppHarness[] = ["codex", "claude-code"];

export type OpenInAppCode =
  | "unsupported_platform"
  | "harness_not_installed"
  | "app_not_installed"
  | "session_not_found"
  | "session_running"
  | "needs_terminal"
  | "timeout"
  | "failed";

export type OpenInAppResult =
  | { ok: true; harness: OpenInAppHarness; opened: "app" }
  | { ok: false; harness: OpenInAppHarness; code: OpenInAppCode };

export type OpenInAppInput = { harness: OpenInAppHarness; sessionId: string };

/** The canonical 8-4-4-4-12 form, any version, either case. `$` without the m flag is the end of the input only. */
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LOWER_SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const INPUT_KEYS: ReadonlySet<string> = new Set(["harness", "session_id"]);

/**
 * The only accepted input: exactly `harness` ("codex" or "claude-code") and
 * `session_id` (a UUID, returned lower-cased). Anything else is refused with a
 * fixed message that never repeats the value.
 */
export function parseOpenInAppInput(args: unknown): OpenInAppInput {
  if (!isJsonObject(args)) {
    throw new ToolExecutionError("invalid_arguments", "The input must be an object with harness and session_id.");
  }
  for (const key of Object.keys(args)) {
    if (!INPUT_KEYS.has(key)) {
      throw new ToolExecutionError("invalid_arguments", "Only harness and session_id are accepted.");
    }
  }
  const harness = args.harness;
  if (harness !== "codex" && harness !== "claude-code") {
    throw new ToolExecutionError("invalid_arguments", "harness must be codex or claude-code.");
  }
  const sessionId = args.session_id;
  if (typeof sessionId !== "string" || !SESSION_ID.test(sessionId)) {
    throw new ToolExecutionError("invalid_arguments", "session_id must be a session id (a UUID).");
  }
  return { harness, sessionId: sessionId.toLowerCase() };
}

// ---------------------------------------------------------------------------
// The command

export const MACOS_OPEN = "/usr/bin/open";
export const MACOS_SCRIPT = "/usr/bin/script";
/**
 * What the Codex CLI's own Windows launcher runs to open a `codex://` link
 * (`codex-rs/cli/src/desktop_app/windows.rs`): a fixed script, the link a
 * separate argument. PowerShell joins the arguments after `-Command` into the
 * command text, so the link is parsed as part of it. That is safe only because
 * the link is `codex://threads/` and a strictly checked lower-case UUID
 * (hexadecimal digits and hyphens): nothing PowerShell could read as code.
 */
export const WINDOWS_OPEN_LINK_SCRIPT = "& { param($target) Start-Process -FilePath $target }";

/** The environment variables that carry the Claude Code executable and the id to WINDOWS_CLAUDE_DESKTOP_SCRIPT. */
export const WINDOWS_CLAUDE_EXECUTABLE_ENV = "CLERO_OPEN_IN_APP_EXECUTABLE";
export const WINDOWS_CLAUDE_SESSION_ENV = "CLERO_OPEN_IN_APP_SESSION_ID";
/** How long the script waits for Claude Code itself (inside the 20 second limit of the whole run). */
export const WINDOWS_CLAUDE_WAIT_MS = 15_000;
/** The script's exit code when Claude Code did not exit within WINDOWS_CLAUDE_WAIT_MS. */
export const WINDOWS_CLAUDE_TIMEOUT_EXIT = 124;
/**
 * Windows Claude Code: `--desktop` refuses to run without a terminal, so
 * PowerShell's Start-Process starts it (without -NoNewWindow: a console
 * program gets a new console of its own, its window hidden; the console and
 * its standard handles are still real). The executable and the id reach the
 * script only as the values of two environment variables, passed as the
 * script block's parameters: PowerShell joins the arguments after `-Command`
 * into the command text, and an executable path (spaces, apostrophes) must
 * never be parsed as code. A .cmd or .bat launcher is started the same way,
 * through its file association. Only Claude Code itself is waited for, not
 * what it starts (Start-Process -Wait would also wait for the desktop app it
 * launches); past WINDOWS_CLAUDE_WAIT_MS that process alone is stopped and the
 * script exits WINDOWS_CLAUDE_TIMEOUT_EXIT. Any error exits 1.
 */
export const WINDOWS_CLAUDE_DESKTOP_SCRIPT =
  "& { param($exe, $id) $ErrorActionPreference = 'Stop'; " +
  "$p = Start-Process -FilePath $exe -ArgumentList @('--desktop', '--resume', $id) -WindowStyle Hidden -PassThru; " +
  "$null = $p.Handle; " +
  `if (-not $p.WaitForExit(${WINDOWS_CLAUDE_WAIT_MS})) { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue; exit ${WINDOWS_CLAUDE_TIMEOUT_EXIT} }; ` +
  "$code = $p.ExitCode; if ($null -eq $code) { exit 1 }; exit $code } " +
  `$env:${WINDOWS_CLAUDE_EXECUTABLE_ENV} $env:${WINDOWS_CLAUDE_SESSION_ENV}`;

export type OpenInAppCommand = {
  file: string;
  args: string[];
  /** Added to the child's environment (Windows Claude Code: the values its script reads). */
  env?: Readonly<Record<string, string>>;
};

export function codexThreadLink(sessionId: string): string {
  return `codex://threads/${validatedSessionId(sessionId)}`;
}

/** `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe`, or the bare name (as the Codex CLI uses it) without SystemRoot. */
export function windowsPowerShell(env: NodeJS.ProcessEnv): string {
  const key = Object.keys(env).find(name => name.toUpperCase() === "SYSTEMROOT");
  const systemRoot = key ? env[key]?.trim() : undefined;
  return systemRoot && path.win32.isAbsolute(systemRoot)
    ? path.win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
    : "powershell.exe";
}

/**
 * The command for a harness and platform, or null where opening in the app is
 * not supported (Linux and every other platform). Built only from fixed tokens,
 * `claudeExecutable` (the resolved executable the Claude Code adapter runs)
 * and the validated, lower-cased id.
 */
export function openInAppCommand(
  harness: OpenInAppHarness,
  sessionId: string,
  options: { platform: NodeJS.Platform; env?: NodeJS.ProcessEnv; claudeExecutable?: string }
): OpenInAppCommand | null {
  const id = validatedSessionId(sessionId);
  if (options.platform !== "darwin" && options.platform !== "win32") {
    return null;
  }
  if (harness === "codex") {
    const link = codexThreadLink(id);
    return options.platform === "darwin"
      ? { file: MACOS_OPEN, args: [link] }
      : { file: windowsPowerShell(options.env ?? {}), args: ["-NoProfile", "-Command", WINDOWS_OPEN_LINK_SCRIPT, link] };
  }
  const executable = options.claudeExecutable;
  if (!executable) {
    throw new Error("The Claude Code executable is required.");
  }
  // `--desktop` refuses to run without a terminal: on macOS it runs under a
  // pseudo-terminal from script(1), its transcript going to /dev/null; on
  // Windows in a console of its own (WINDOWS_CLAUDE_DESKTOP_SCRIPT).
  return options.platform === "darwin"
    ? { file: MACOS_SCRIPT, args: ["-q", "/dev/null", executable, "--desktop", "--resume", id] }
    : {
        file: windowsPowerShell(options.env ?? {}),
        args: ["-NoProfile", "-Command", WINDOWS_CLAUDE_DESKTOP_SCRIPT],
        env: { [WINDOWS_CLAUDE_EXECUTABLE_ENV]: executable, [WINDOWS_CLAUDE_SESSION_ENV]: id }
      };
}

function validatedSessionId(sessionId: string): string {
  if (typeof sessionId !== "string" || !LOWER_SESSION_ID.test(sessionId)) {
    throw new Error("A lower-case session id is required.");
  }
  return sessionId;
}

// ---------------------------------------------------------------------------
// Telling the result from the exit code and the output

const ANSI_ESCAPES = /\u001B\][^\u0007\u001B]{0,512}(?:\u0007|\u001B\\)?|\u001B\[[0-?]{0,32}[ -/]{0,8}[@-~]|\u001B[@-Z\\-_]/g;

/**
 * The result of a run that exited. Codex: exit 0 is opened; macOS `open`
 * saying no application handles the link is `app_not_installed`. Claude Code:
 * exit 0 is opened; otherwise its own refusals, in this order: the
 * non-interactive refusal, "No session found with ID", "Couldn't check whether
 * that session is in use" (failed), a session in use elsewhere ("is open in
 * another terminal", "already running", "still running", "already open"),
 * "Claude Desktop is not installed", and script(1) not finding the executable;
 * on Windows (where only the exit code tells) WINDOWS_CLAUDE_TIMEOUT_EXIT is
 * `timeout`. Anything else is `failed`.
 */
export function classifyOpenInAppExit(
  harness: OpenInAppHarness,
  platform: NodeJS.Platform,
  exitCode: number | null,
  output: string
): OpenInAppCode | "opened" {
  if (exitCode === 0) {
    return "opened";
  }
  if (harness === "codex") {
    return classifyLinkOpenExit(platform, exitCode, output);
  }
  const text = output.replace(ANSI_ESCAPES, "");
  if (platform === "win32" && exitCode === WINDOWS_CLAUDE_TIMEOUT_EXIT) return "timeout";
  if (/can(?:'|’|no)t run non-interactively/i.test(text)) return "needs_terminal";
  if (/No session found with ID/i.test(text)) return "session_not_found";
  if (/Couldn(?:'|’)t check whether that session is in use/i.test(text)) return "failed";
  if (/is open in another (?:terminal|window|process)|is already running|is still running|already open in/i.test(text)) return "session_running";
  if (/Claude Desktop is not installed/i.test(text)) return "app_not_installed";
  if (/^script: .{0,4096}No such file or directory/m.test(text)) return "harness_not_installed";
  return "failed";
}

/**
 * The result of opening a link (macOS `open <link>`, Windows Start-Process):
 * exit 0 is opened; `open` saying no application handles the link, or
 * Start-Process saying no application is associated with it, is
 * `app_not_installed`; anything else is `failed`.
 */
export function classifyLinkOpenExit(
  platform: NodeJS.Platform,
  exitCode: number | null,
  output: string
): "opened" | "app_not_installed" | "failed" {
  if (exitCode === 0) {
    return "opened";
  }
  const text = output.replace(ANSI_ESCAPES, "");
  if (platform === "darwin" && /No application knows how to open|kLSApplicationNotFoundErr|-10814\b/.test(text)) {
    return "app_not_installed";
  }
  if (platform === "win32" && /Application not found|no application is associated/i.test(text)) {
    return "app_not_installed";
  }
  return "failed";
}

// ---------------------------------------------------------------------------
// Running it

export type OpenInAppSpawn = (file: string, args: string[], options: SpawnOptions) => ChildProcess;

export type OpenInAppRuntime = {
  platform: NodeJS.Platform;
  /** The daemon's environment; the child gets it without the daemon's own credentials. */
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  maxOutputBytes: number;
  spawn: OpenInAppSpawn;
  /** Ends the run on the time limit (default: endOpenInAppProcess). */
  terminate: (child: ChildProcess) => void | Promise<void>;
  /** The absolute file the Claude Code adapter would run for this command, or null when it is not there. */
  resolveExecutable: (command: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform) => string | null;
};

/** The real runtime (this platform, this environment, the real spawn), with `overrides` applied. */
export function defaultOpenInAppRuntime(overrides: Partial<OpenInAppRuntime> | undefined): OpenInAppRuntime {
  return {
    platform: process.platform,
    // The harness search path (harness-path.ts): the Claude Code executable is
    // found where a task finds it, and what it starts can find `node` and `git`.
    env: harnessEnvironment(),
    timeoutMs: OPEN_IN_APP_TIMEOUT_MS,
    maxOutputBytes: OPEN_IN_APP_MAX_OUTPUT_BYTES,
    spawn: spawnProcess as unknown as OpenInAppSpawn,
    terminate: child => endOpenInAppProcess(child, overrides?.platform ?? process.platform),
    resolveExecutable: (command, env, platform) => {
      const resolved = resolveCodingAgentCommand(command, { env, platform });
      return resolved.installed && resolved.path ? resolved.path : null;
    },
    ...overrides
  };
}

/**
 * Opens the session in its harness's desktop app. Never throws for a run:
 * every outcome is a result. `claudeCommand` is the configured Claude Code
 * command (the adapter's fallbacks apply: the environment override, then
 * `claude`).
 */
export async function openInApp(
  input: OpenInAppInput,
  settings: { claudeCommand?: string },
  overrides?: Partial<OpenInAppRuntime>
): Promise<OpenInAppResult> {
  const runtime = defaultOpenInAppRuntime(overrides);
  const { harness } = input;
  const refused = (code: OpenInAppCode): OpenInAppResult => ({ ok: false, harness, code });
  if (runtime.platform !== "darwin" && runtime.platform !== "win32") {
    return refused("unsupported_platform");
  }
  let claudeExecutable: string | undefined;
  if (harness === "claude-code") {
    const command = codingAgentCommand("claude-code", settings.claudeCommand, runtime.env);
    const resolved = runtime.resolveExecutable(command, runtime.env, runtime.platform);
    if (!resolved) {
      return refused("harness_not_installed");
    }
    // A .cmd or .bat launcher is started through its file association
    // (cmd.exe), which would expand % and ! in its path: such a path is refused.
    if (runtime.platform === "win32" && /\.(?:cmd|bat)$/i.test(resolved) && /[%!]/.test(resolved)) {
      return refused("failed");
    }
    claudeExecutable = resolved;
  }
  let command: OpenInAppCommand | null;
  try {
    command = openInAppCommand(harness, input.sessionId, { platform: runtime.platform, env: runtime.env, claudeExecutable });
  } catch {
    return refused("failed");
  }
  if (!command) {
    return refused("unsupported_platform");
  }
  const run = await runFixedCommand(command, runtime);
  if (run.outcome === "timeout") return refused("timeout");
  if (run.outcome === "spawn_error") return refused(run.errorCode === "ENOENT" ? "harness_not_installed" : "failed");
  const code = classifyOpenInAppExit(harness, runtime.platform, run.exitCode, run.output);
  return code === "opened" ? { ok: true, harness, opened: "app" } : refused(code);
}

export type FixedRun =
  | { outcome: "exited"; exitCode: number | null; output: string }
  | { outcome: "timeout" }
  | { outcome: "spawn_error"; errorCode: string | null };

/** How long an exited process may keep its pipes open (a helper holding them) before its output is taken as is. */
const PIPE_DRAIN_MS = 1_000;

/**
 * Runs one fixed command without a shell and with stdin closed; never throws.
 * Keeps only the last `maxOutputBytes` of its output. On the time limit, or
 * when `signal` fires, the process tree is ended and the run is a timeout.
 */
export function runFixedCommand(command: OpenInAppCommand, runtime: OpenInAppRuntime, signal?: AbortSignal): Promise<FixedRun> {
  const windows = runtime.platform === "win32";
  const options: SpawnOptions = {
    env: childEnvironment(runtime.env, command.env),
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
    // Its own process group (POSIX) lets the time limit reach whatever it started.
    detached: !windows,
    windowsHide: true
  };
  return new Promise(resolve => {
    if (signal?.aborted) {
      resolve({ outcome: "timeout" });
      return;
    }
    let child: ChildProcess;
    try {
      child = runtime.spawn(command.file, [...command.args], options);
    } catch (error: unknown) {
      resolve({ outcome: "spawn_error", errorCode: errorCodeOf(error) });
      return;
    }
    let output = Buffer.alloc(0);
    let settled = false;
    let exited = false;
    let exitCode: number | null = null;
    let drainTimer: NodeJS.Timeout | undefined;
    let limitTimer: NodeJS.Timeout | undefined;

    const finish = (run: FixedRun) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onLimit);
      if (limitTimer) clearTimeout(limitTimer);
      if (drainTimer) clearTimeout(drainTimer);
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve(run);
    };
    const exitedRun = (): FixedRun => ({ outcome: "exited", exitCode, output: output.toString("utf8") });
    let timedOut = false;
    const onLimit = () => {
      if (settled || timedOut) return;
      timedOut = true;
      // The result waits until the processes are ended; whatever they do meanwhile is ignored.
      Promise.resolve()
        .then(() => runtime.terminate(child))
        .catch(() => undefined)
        .then(() => finish({ outcome: "timeout" }));
    };
    limitTimer = setTimeout(onLimit, runtime.timeoutMs);
    signal?.addEventListener("abort", onLimit, { once: true });

    const collect = (chunk: Buffer | string) => {
      if (settled || timedOut) return;
      const bytes = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      output = Buffer.concat([output, bytes]);
      if (output.length > runtime.maxOutputBytes) {
        output = output.subarray(output.length - runtime.maxOutputBytes);
      }
    };
    child.stdout?.on("data", collect);
    child.stderr?.on("data", collect);
    child.on("exit", code => {
      if (timedOut) return;
      exited = true;
      exitCode = code;
      if (limitTimer) clearTimeout(limitTimer);
      signal?.removeEventListener("abort", onLimit);
      drainTimer = setTimeout(() => finish(exitedRun()), PIPE_DRAIN_MS);
    });
    child.on("close", code => {
      if (timedOut) return;
      if (!exited) exitCode = code;
      exited = true;
      finish(exitedRun());
    });
    child.on("error", error => {
      if (timedOut) return;
      if (exited) {
        finish(exitedRun());
        return;
      }
      finish({ outcome: "spawn_error", errorCode: errorCodeOf(error) });
    });
  });
}

/** `/bin/ps -A -o pid=,ppid=,pgid=`: a short limit, its own output bounded. */
export const MACOS_PS = "/bin/ps";
const PROCESS_TABLE_TIMEOUT_MS = 1_000;

export type ProcessEntry = { pid: number; ppid: number; pgid: number };

/**
 * Ends what a timed-out run started. POSIX: script(1) starts Claude Code in a
 * new session, out of reach of a kill of script's own process group, so the
 * process table is read first (while the parent links still hold), then
 * SIGKILL goes to the run's process group, to every descendant and to every
 * descendant's own process group. Windows: only the process itself is ended,
 * never its tree (no taskkill /T): the desktop app a run has already launched
 * may sit in that tree and must keep running. (For Claude Code that process is
 * PowerShell, whose script has already stopped Claude Code itself, and only
 * it, on its own shorter limit.)
 */
export async function endOpenInAppProcess(
  child: ChildProcess,
  platform: NodeJS.Platform,
  listProcesses: () => Promise<ProcessEntry[]> = readProcessTable,
  kill: (pid: number, signal: NodeJS.Signals) => void = (pid, signal) => process.kill(pid, signal)
): Promise<void> {
  const pid = child.pid;
  if (platform === "win32" || !pid) {
    try {
      child.kill("SIGKILL");
    } catch {
      // Already gone.
    }
    return;
  }
  let table: ProcessEntry[] = [];
  try {
    table = await listProcesses();
  } catch {
    table = [];
  }
  const descendants = descendantProcesses(pid, table);
  const groups = new Set<number>([pid]);
  for (const entry of descendants) {
    if (entry.pgid === entry.pid) groups.add(entry.pid);
  }
  for (const target of [...[...groups].map(group => -group), pid, ...descendants.map(entry => entry.pid)]) {
    try {
      kill(target, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
}

/** Every process below `root` in `table` (children, their children, ...). */
export function descendantProcesses(root: number, table: ProcessEntry[]): ProcessEntry[] {
  const found: ProcessEntry[] = [];
  const seen = new Set<number>([root]);
  let frontier = [root];
  while (frontier.length > 0) {
    const next: number[] = [];
    for (const entry of table) {
      if (frontier.includes(entry.ppid) && !seen.has(entry.pid)) {
        seen.add(entry.pid);
        found.push(entry);
        next.push(entry.pid);
      }
    }
    frontier = next;
  }
  return found;
}

/** Lines of `pid ppid pgid`; anything else is skipped. */
export function parseProcessTable(text: string): ProcessEntry[] {
  const entries: ProcessEntry[] = [];
  for (const line of text.split("\n")) {
    const match = /^\s{0,16}(\d{1,10})\s{1,16}(\d{1,10})\s{1,16}(\d{1,10})\s{0,16}$/.exec(line);
    if (match) entries.push({ pid: Number(match[1]), ppid: Number(match[2]), pgid: Number(match[3]) });
  }
  return entries;
}

async function readProcessTable(): Promise<ProcessEntry[]> {
  const run = await runFixedCommand(
    { file: MACOS_PS, args: ["-A", "-o", "pid=,ppid=,pgid="] },
    defaultOpenInAppRuntime({ timeoutMs: PROCESS_TABLE_TIMEOUT_MS, maxOutputBytes: 4 * 1024 * 1024, terminate: child => { child.kill("SIGKILL"); } })
  );
  return run.outcome === "exited" && run.exitCode === 0 ? parseProcessTable(run.output) : [];
}

function errorCodeOf(error: unknown): string | null {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return typeof code === "string" ? code : null;
}

/** The daemon's environment without its own credentials, plus `extra` (replacing any same name, in any case). */
function childEnvironment(env: NodeJS.ProcessEnv, extra: Readonly<Record<string, string>> = {}): NodeJS.ProcessEnv {
  const extraNames = new Set(Object.keys(extra).map(name => name.toUpperCase()));
  const childEnv: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    const upper = name.toUpperCase();
    if (upper === "CLERO_LOCAL_RUNTIME_TOKEN" || (upper.startsWith("CLERO_") && /TOKEN|SECRET|KEY/.test(upper))) continue;
    if (extraNames.has(upper)) continue;
    childEnv[name] = value;
  }
  return { ...childEnv, ...extra };
}

// ---------------------------------------------------------------------------
// The tool

export type OpenInAppAuditLogger = {
  record(event: { at: string; event: string; requestId?: string; tool?: string; metadata?: JsonObject }): void;
};

export type OpenInAppToolOptions = {
  audit?: OpenInAppAuditLogger;
  /** The Claude Code command of the current coding configuration. */
  claudeCommand: () => string | undefined;
  runtime?: Partial<OpenInAppRuntime>;
};

/**
 * The server-only tool. The server sends it only for the computer owner's own
 * click, without an agent and without an event run; any call made for an
 * agent run is refused before anything else.
 */
export function openInAppToolDefinition(options: OpenInAppToolOptions): ToolDefinition {
  return {
    name: OPEN_IN_APP_TOOL,
    description: "Open a coding session in its desktop app on this computer: a Codex thread in the Codex app, or a Claude Code session in the Claude desktop app. Takes only the harness and the session id. For the Clero server's own request on the computer owner's click only; refused for agent runs.",
    requiresLease: false,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        harness: { type: "string", enum: [...OPEN_IN_APP_HARNESSES], description: "The harness whose desktop app opens the session." },
        session_id: { type: "string", description: "The harness's session id (a UUID): the Codex thread id or the Claude Code session id." }
      },
      required: ["harness", "session_id"]
    },
    handler: (args, context) => handleOpenInApp(args, context, options)
  };
}

/** The coding tools plus coding_agent.open_in_app, whenever the coding tools are there. */
export function withOpenInAppTool(definitions: ToolDefinition[], options: OpenInAppToolOptions): ToolDefinition[] {
  if (!definitions.some(definition => definition.name === "coding_agent.get_status")) {
    return definitions;
  }
  return [...definitions, openInAppToolDefinition(options)];
}

/**
 * Whether a call was made for an agent run. The server calls its own tools
 * agentless (agent_id and event_run_id null, no task_id), so their context has
 * no agent id, no event run id and the task id falls back to the request id;
 * anything else is a call made for an agent run.
 */
export function isAgentRunCall(context: ToolExecutionContext): boolean {
  return (
    context.agentId !== undefined ||
    context.eventRunId !== undefined ||
    (context.taskId !== undefined && context.taskId !== context.requestId)
  );
}

async function handleOpenInApp(args: JsonObject, context: ToolExecutionContext, options: OpenInAppToolOptions): Promise<JsonObject> {
  const record = (metadata: JsonObject) => options.audit?.record({
    at: new Date().toISOString(),
    event: "coding_agent_open_in_app",
    requestId: context.requestId,
    tool: OPEN_IN_APP_TOOL,
    metadata
  });
  const named = isJsonObject(args) ? args.harness : undefined;
  const namedHarness = named === "codex" || named === "claude-code" ? named : null;
  if (isAgentRunCall(context)) {
    record({ harness: namedHarness, ok: false, code: null, refused: "agent_run" });
    throw new ToolExecutionError("approval_denied", "coding_agent.open_in_app is only for the Clero server's own request and is refused for agent runs.");
  }
  let input: OpenInAppInput;
  try {
    input = parseOpenInAppInput(args);
  } catch (error: unknown) {
    record({ harness: namedHarness, ok: false, code: null, refused: "invalid_arguments" });
    throw error;
  }
  const result = await openInApp(input, { claudeCommand: options.claudeCommand() }, options.runtime);
  record({ harness: result.harness, ok: result.ok, code: result.ok ? null : result.code });
  return result;
}

// ---------------------------------------------------------------------------
// Desktop app lookup (for the harness report)

export type HarnessDesktopApp = "installed" | "missing" | "unknown";

/** The macOS bundles that count as each harness's desktop app: checked by identifier, not by folder name. */
export const DESKTOP_APP_BUNDLES: Readonly<Record<OpenInAppHarness, { readonly identifier: string; readonly bundles: readonly string[] }>> = Object.freeze({
  codex: { identifier: "com.openai.codex", bundles: ["ChatGPT.app", "Codex.app"] },
  "claude-code": { identifier: "com.anthropic.claudefordesktop", bundles: ["Claude.app"] }
});

export const MAX_INFO_PLIST_BYTES = 1024 * 1024;
export const PLIST_IDENTIFIER_TIMEOUT_MS = 3_000;
export const MACOS_PLUTIL = "/usr/bin/plutil";

export type DesktopAppLookupOptions = {
  platform?: NodeJS.Platform;
  /** For `~/Applications` (default: the user's home directory). */
  homeDirectory?: string;
  /**
   * Reads a regular file of at most `maxBytes`. Rejects with an error whose
   * `code` is ENOENT or ENOTDIR when it is not there, any other error when it
   * cannot be read, is not a regular file or is larger.
   */
  readFile?: (file: string, maxBytes: number) => Promise<Buffer>;
  /**
   * CFBundleIdentifier of a binary property list, or null (default: plutil,
   * fixed arguments, at most `timeoutMs`, ended when `signal` fires).
   */
  binaryPlistIdentifier?: (file: string, limits: { timeoutMs: number; signal?: AbortSignal }) => Promise<string | null>;
  /** Stops the lookup (the detection request's): no further bundle is read, a running plutil is ended, and the answer is unknown. */
  signal?: AbortSignal;
  /** When the lookup must be done (Date.now() milliseconds): no bundle is read after it, and each plutil gets at most the time left. */
  deadline?: number;
};

type BundleState = { state: "absent" } | { state: "unreadable" } | { state: "found"; identifier: string };

/**
 * Whether this computer has the harness's desktop app. macOS: an
 * `Info.plist` with the expected bundle identifier in one of the known
 * bundles in `/Applications` or `~/Applications` is installed; none there is
 * missing; a bundle that cannot be read leaves it unknown, as does a lookup
 * stopped by `signal` or `deadline` before it is answered. Linux: missing.
 * Windows, any other platform and any other harness: unknown.
 */
export async function lookupDesktopApp(provider: CodingAgentProvider | string, options: DesktopAppLookupOptions = {}): Promise<HarnessDesktopApp> {
  const app = provider === "codex" || provider === "claude-code" ? DESKTOP_APP_BUNDLES[provider] : undefined;
  if (!app) return "unknown";
  const platform = options.platform ?? process.platform;
  if (platform === "linux") return "missing";
  if (platform !== "darwin") return "unknown";
  let home: string | undefined = options.homeDirectory;
  if (home === undefined) {
    try {
      home = os.homedir();
    } catch {
      home = undefined;
    }
  }
  const folders = ["/Applications"];
  let uncertain = false;
  if (home && path.posix.isAbsolute(home)) {
    folders.push(path.posix.join(home, "Applications"));
  } else {
    uncertain = true;
  }
  const readFile = options.readFile ?? readBoundedFile;
  const binaryIdentifier = options.binaryPlistIdentifier ?? plutilIdentifier;
  const { signal, deadline } = options;
  const timeLeft = () => deadline === undefined ? PLIST_IDENTIFIER_TIMEOUT_MS : Math.min(PLIST_IDENTIFIER_TIMEOUT_MS, deadline - Date.now());
  const limitedIdentifier = (file: string) => binaryIdentifier(file, { timeoutMs: timeLeft(), signal });
  for (const folder of folders) {
    for (const bundle of app.bundles) {
      if (signal?.aborted || timeLeft() <= 0) return "unknown";
      const found = await bundleIdentifier(path.posix.join(folder, bundle, "Contents", "Info.plist"), readFile, limitedIdentifier);
      if (found.state === "unreadable") {
        uncertain = true;
      } else if (found.state === "found" && found.identifier.toLowerCase() === app.identifier) {
        return "installed";
      }
      // Absent, or another app under that name: not this one.
    }
  }
  return uncertain ? "unknown" : "missing";
}

const BUNDLE_IDENTIFIER = /^[A-Za-z0-9.-]{1,255}$/;

async function bundleIdentifier(
  file: string,
  readFile: NonNullable<DesktopAppLookupOptions["readFile"]>,
  binaryIdentifier: (file: string) => Promise<string | null>
): Promise<BundleState> {
  let data: Buffer;
  try {
    data = await readFile(file, MAX_INFO_PLIST_BYTES);
  } catch (error: unknown) {
    const code = errorCodeOf(error);
    return code === "ENOENT" || code === "ENOTDIR" ? { state: "absent" } : { state: "unreadable" };
  }
  if (data.length > MAX_INFO_PLIST_BYTES) return { state: "unreadable" };
  let identifier: string | null;
  if (data.subarray(0, 6).toString("latin1") === "bplist") {
    try {
      identifier = await binaryIdentifier(file);
    } catch {
      identifier = null;
    }
  } else {
    identifier = xmlPlistIdentifier(data.toString("utf8"));
  }
  return identifier && BUNDLE_IDENTIFIER.test(identifier) ? { state: "found", identifier } : { state: "unreadable" };
}

/** CFBundleIdentifier of an XML property list, or null. */
export function xmlPlistIdentifier(text: string): string | null {
  const match = /<key>\s{0,64}CFBundleIdentifier\s{0,64}<\/key>\s{0,256}<string>\s{0,64}([^<\s]{1,255})\s{0,64}<\/string>/.exec(text);
  const identifier = match?.[1];
  return identifier && BUNDLE_IDENTIFIER.test(identifier) ? identifier : null;
}

async function readBoundedFile(file: string, maxBytes: number): Promise<Buffer> {
  // O_NONBLOCK: a FIFO in place of the file must not hang the lookup.
  const handle = await openFile(file, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0));
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error("not a regular file");
    if (info.size > maxBytes) throw new Error("too large");
    const buffer = Buffer.alloc(info.size);
    const { bytesRead } = await handle.read(buffer, 0, info.size, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

/** `/usr/bin/plutil -extract CFBundleIdentifier raw -o - <file>`: no shell, no stdin, a short limit, ended when `signal` fires. */
async function plutilIdentifier(file: string, limits: { timeoutMs: number; signal?: AbortSignal }): Promise<string | null> {
  const timeoutMs = Math.min(PLIST_IDENTIFIER_TIMEOUT_MS, limits.timeoutMs);
  if (!(timeoutMs > 0) || limits.signal?.aborted) return null;
  const run = await runFixedCommand(
    { file: MACOS_PLUTIL, args: ["-extract", "CFBundleIdentifier", "raw", "-o", "-", file] },
    defaultOpenInAppRuntime({ timeoutMs, maxOutputBytes: 4 * 1024, terminate: child => { child.kill("SIGKILL"); } }),
    limits.signal
  );
  if (run.outcome !== "exited" || run.exitCode !== 0) return null;
  const identifier = run.output.trim();
  return BUNDLE_IDENTIFIER.test(identifier) ? identifier : null;
}
