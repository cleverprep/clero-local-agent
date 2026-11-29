import assert from "node:assert/strict";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { WorkspacePolicy } from "@clero-local-agent/workspace";
import {
  CodexCliAdapter,
  DESKTOP_APP_BUNDLES,
  MACOS_OPEN,
  MACOS_SCRIPT,
  OPEN_IN_APP_MAX_OUTPUT_BYTES,
  OPEN_IN_APP_TIMEOUT_MS,
  OPEN_IN_APP_TOOL,
  WINDOWS_CLAUDE_DESKTOP_SCRIPT,
  WINDOWS_CLAUDE_EXECUTABLE_ENV,
  WINDOWS_CLAUDE_SESSION_ENV,
  WINDOWS_CLAUDE_TIMEOUT_EXIT,
  WINDOWS_CLAUDE_WAIT_MS,
  WINDOWS_OPEN_LINK_SCRIPT,
  MACOS_PS,
  classifyOpenInAppExit,
  descendantProcesses,
  detectCodingHarnesses,
  endOpenInAppProcess,
  parseProcessTable,
  lookupDesktopApp,
  openInApp,
  openInAppCommand,
  openInAppToolDefinition,
  parseOpenInAppInput,
  xmlPlistIdentifier,
  type CodingTask,
  type DesktopAppLookupOptions,
  type OpenInAppRuntime
} from "@clero-local-agent/coding-agents";

// Nothing here opens an app: every run goes through a fake spawn, except the
// Codex adapter test at the end, whose "codex" is a shell script.

// Credential-shaped test values are joined at runtime so that no literal in this
// file looks like a real token to a secret scanner.
const fake = (...parts: string[]) => parts.join("");

const V7 = "01a22632-9c91-7020-bac2-16b5219c6436";
const V4 = "3f2c8a1e-5b7d-4c9e-8f10-2a4b6c8d0e1f";
const OUTPUT_MARKER = "MARKER-OUTPUT-SHOULD-STAY-ON-DEVICE";

class FakeStream extends EventEmitter {
  destroyed = false;
  destroy(): void {
    this.destroyed = true;
  }
}

class FakeChild extends EventEmitter {
  readonly stdout = new FakeStream();
  readonly stderr = new FakeStream();
  readonly pid = 999_999;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly kills: unknown[] = [];
  kill(signal?: unknown): boolean {
    this.kills.push(signal);
    return true;
  }
}

type SpawnCall = { file: string; args: string[]; options: SpawnOptions; child: FakeChild };
type Behaviour = (child: FakeChild, call: SpawnCall) => void;

/** A spawn that never starts a process: `behaviour` drives the fake child on the next tick. */
function fakeSpawn(behaviour: Behaviour) {
  const calls: SpawnCall[] = [];
  const spawn = (file: string, args: string[], options: SpawnOptions): ChildProcess => {
    const child = new FakeChild();
    const call = { file, args, options, child };
    calls.push(call);
    setImmediate(() => behaviour(child, call));
    return child as unknown as ChildProcess;
  };
  return { spawn, calls };
}

function exits(code: number | null, stdout = "", stderr = ""): Behaviour {
  return child => {
    if (stdout) child.stdout.emit("data", Buffer.from(stdout));
    if (stderr) child.stderr.emit("data", Buffer.from(stderr));
    child.exitCode = code;
    child.emit("exit", code, null);
    child.emit("close", code, null);
  };
}

const never: Behaviour = () => undefined;

function spawnError(code: string): Behaviour {
  return child => child.emit("error", Object.assign(new Error("spawn failed"), { code }));
}

const RUNTIME_ENV = {
  PATH: "/usr/bin:/bin",
  HOME: "/Users/someone",
  CLERO_LOCAL_RUNTIME_TOKEN: fake("clero", "-runtime-", "tok", "en-value"),
  CLERO_DEVICE_SECRET: fake("dev", "ice-", "sec", "ret"),
  CLERO_LOCAL_AGENT_DATA: "/kept"
};

/** A runtime whose spawn is always a fake; tests choose the rest. */
function runtime(behaviour: Behaviour, overrides: Partial<OpenInAppRuntime> = {}) {
  const spawner = fakeSpawn(behaviour);
  const terminated: unknown[] = [];
  const resolved: string[] = [];
  const value: Partial<OpenInAppRuntime> = {
    platform: "darwin",
    env: RUNTIME_ENV,
    spawn: spawner.spawn,
    terminate: child => { terminated.push(child); },
    resolveExecutable: command => {
      resolved.push(command);
      return "/opt/tools/claude";
    },
    ...overrides
  };
  return { value, calls: spawner.calls, terminated, resolved };
}

test("the command for each harness and platform is built only from fixed tokens, the configured executable and the id", () => {
  assert.deepEqual(openInAppCommand("codex", V7, { platform: "darwin" }), {
    file: "/usr/bin/open", args: [`codex://threads/${V7}`]
  });
  assert.deepEqual(openInAppCommand("codex", V7, { platform: "win32", env: { SystemRoot: "C:\\Windows" } }), {
    file: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    args: ["-NoProfile", "-Command", "& { param($target) Start-Process -FilePath $target }", `codex://threads/${V7}`]
  });
  assert.equal(openInAppCommand("codex", V7, { platform: "win32", env: {} })?.file, "powershell.exe", "the bare name, as the Codex CLI runs it");
  assert.equal(openInAppCommand("codex", V7, { platform: "win32", env: { SystemRoot: "relative\\dir" } })?.file, "powershell.exe");
  assert.deepEqual(openInAppCommand("claude-code", V4, { platform: "darwin", claudeExecutable: "/opt/tools/claude" }), {
    file: "/usr/bin/script", args: ["-q", "/dev/null", "/opt/tools/claude", "--desktop", "--resume", V4]
  });
  // Windows Claude Code: PowerShell's fixed script; the executable and the id only as environment values.
  assert.deepEqual(openInAppCommand("claude-code", V4, { platform: "win32", env: { SystemRoot: "C:\\Windows" }, claudeExecutable: "C:\\Program Files\\O'Brien\\claude.exe" }), {
    file: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    args: ["-NoProfile", "-Command", WINDOWS_CLAUDE_DESKTOP_SCRIPT],
    env: { CLERO_OPEN_IN_APP_EXECUTABLE: "C:\\Program Files\\O'Brien\\claude.exe", CLERO_OPEN_IN_APP_SESSION_ID: V4 }
  });
  assert.equal(openInAppCommand("claude-code", V4, { platform: "win32", claudeExecutable: "C:\\npm\\claude.cmd" })?.file, "powershell.exe");
  assert.deepEqual([WINDOWS_CLAUDE_EXECUTABLE_ENV, WINDOWS_CLAUDE_SESSION_ENV, WINDOWS_CLAUDE_WAIT_MS, WINDOWS_CLAUDE_TIMEOUT_EXIT], ["CLERO_OPEN_IN_APP_EXECUTABLE", "CLERO_OPEN_IN_APP_SESSION_ID", 15_000, 124]);
  assert.equal(
    WINDOWS_CLAUDE_DESKTOP_SCRIPT,
    "& { param($exe, $id) $ErrorActionPreference = 'Stop'; " +
      "$p = Start-Process -FilePath $exe -ArgumentList @('--desktop', '--resume', $id) -WindowStyle Hidden -PassThru; " +
      "$null = $p.Handle; " +
      "if (-not $p.WaitForExit(15000)) { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue; exit 124 }; " +
      "$code = $p.ExitCode; if ($null -eq $code) { exit 1 }; exit $code } " +
      "$env:CLERO_OPEN_IN_APP_EXECUTABLE $env:CLERO_OPEN_IN_APP_SESSION_ID"
  );
  // A new console of its own (no -NoNewWindow), only Claude Code itself waited for (no -Wait), no tree kill.
  assert.doesNotMatch(WINDOWS_CLAUDE_DESKTOP_SCRIPT, /-NoNewWindow|-Wait\b|taskkill|\/T\b/);
  // Nothing of the executable or the id is in the command text.
  for (const arg of openInAppCommand("claude-code", V4, { platform: "win32", claudeExecutable: "C:\\Tools\\claude.exe" })!.args) {
    assert.equal(arg.includes(V4) || arg.includes("Tools"), false, arg);
  }
  for (const platform of ["linux", "freebsd", "android"] as const) {
    assert.equal(openInAppCommand("codex", V7, { platform }), null);
    assert.equal(openInAppCommand("claude-code", V7, { platform, claudeExecutable: "/opt/tools/claude" }), null);
  }
  assert.equal(MACOS_OPEN, "/usr/bin/open");
  assert.equal(MACOS_SCRIPT, "/usr/bin/script");
  assert.equal(WINDOWS_OPEN_LINK_SCRIPT.includes(V7), false);
  // The builder itself takes only a lower-case canonical id.
  for (const bad of [V7.toUpperCase(), `${V7}\n`, `${V7} --print`, "", "codex"]) {
    assert.throws(() => openInAppCommand("codex", bad, { platform: "darwin" }));
  }
  assert.throws(() => openInAppCommand("claude-code", V7, { platform: "darwin" }), /executable is required/);
  assert.equal(OPEN_IN_APP_TIMEOUT_MS, 20_000);
  assert.equal(OPEN_IN_APP_MAX_OUTPUT_BYTES, 64 * 1024);
});

test("each run uses no shell, a closed stdin, no folder and the environment without the daemon's credentials", async () => {
  const codex = runtime(exits(0));
  assert.deepEqual(await openInApp({ harness: "codex", sessionId: V7 }, {}, codex.value), { ok: true, harness: "codex", opened: "app" });
  assert.equal(codex.calls.length, 1);
  const [call] = codex.calls;
  assert.equal(call.file, "/usr/bin/open");
  assert.deepEqual(call.args, [`codex://threads/${V7}`]);
  assert.equal(call.options.shell, false);
  assert.deepEqual(call.options.stdio, ["ignore", "pipe", "pipe"]);
  assert.equal(call.options.cwd, undefined, "the daemon's own working directory");
  assert.equal(call.options.detached, true, "its own process group, so the time limit reaches what it starts");
  assert.equal(call.options.env?.CLERO_LOCAL_RUNTIME_TOKEN, undefined);
  assert.equal(call.options.env?.CLERO_DEVICE_SECRET, undefined);
  assert.equal(call.options.env?.CLERO_LOCAL_AGENT_DATA, "/kept");
  assert.equal(call.options.env?.PATH, "/usr/bin:/bin");
  assert.deepEqual(codex.resolved, [], "Codex needs no CLI to open its app");

  // Claude Code: the configured command, resolved the way the adapter runs it.
  const claude = runtime(exits(0, `Opening session ${V4} in Claude Desktop\r\n`));
  assert.deepEqual(await openInApp({ harness: "claude-code", sessionId: V4 }, { claudeCommand: " /opt/tools/claude " }, claude.value), { ok: true, harness: "claude-code", opened: "app" });
  assert.deepEqual(claude.resolved, ["/opt/tools/claude"]);
  assert.equal(claude.calls[0].file, "/usr/bin/script");
  assert.deepEqual(claude.calls[0].args, ["-q", "/dev/null", "/opt/tools/claude", "--desktop", "--resume", V4]);
  assert.equal(claude.calls[0].options.shell, false);
  assert.deepEqual(claude.calls[0].options.stdio, ["ignore", "pipe", "pipe"]);

  // Unconfigured: the adapter's fallbacks (the environment override, then `claude`).
  const fallback = runtime(exits(0));
  await openInApp({ harness: "claude-code", sessionId: V4 }, {}, fallback.value);
  const override = runtime(exits(0), { env: { ...RUNTIME_ENV, CLERO_LOCAL_AGENT_CLAUDE_BIN: "/custom/claude" } });
  await openInApp({ harness: "claude-code", sessionId: V4 }, {}, override.value);
  assert.deepEqual([fallback.resolved, override.resolved], [["claude"], ["/custom/claude"]]);

  // Windows: Codex and Claude Code each through PowerShell's own fixed script.
  const windowsCodex = runtime(exits(0), { platform: "win32", env: { SystemRoot: "C:\\Windows" } });
  await openInApp({ harness: "codex", sessionId: V7 }, {}, windowsCodex.value);
  assert.equal(windowsCodex.calls[0].file, "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
  assert.deepEqual(windowsCodex.calls[0].args.slice(0, 3), ["-NoProfile", "-Command", WINDOWS_OPEN_LINK_SCRIPT]);
  assert.equal(windowsCodex.calls[0].options.detached, false);
  assert.equal(windowsCodex.calls[0].options.windowsHide, true);
  const windowsClaude = runtime(exits(0), {
    platform: "win32",
    env: { SystemRoot: "C:\\Windows", CLERO_LOCAL_RUNTIME_TOKEN: RUNTIME_ENV.CLERO_LOCAL_RUNTIME_TOKEN, clero_open_in_app_executable: "C:\\planted.exe" },
    resolveExecutable: () => "C:\\Tools\\claude.exe"
  });
  assert.deepEqual(await openInApp({ harness: "claude-code", sessionId: V4 }, {}, windowsClaude.value), { ok: true, harness: "claude-code", opened: "app" });
  const windowsClaudeCall = windowsClaude.calls[0];
  assert.deepEqual([windowsClaudeCall.file, windowsClaudeCall.args], ["C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", ["-NoProfile", "-Command", WINDOWS_CLAUDE_DESKTOP_SCRIPT]]);
  assert.deepEqual(windowsClaudeCall.options.stdio, ["ignore", "pipe", "pipe"]);
  assert.equal(windowsClaudeCall.options.detached, false);
  assert.equal(windowsClaudeCall.options.windowsHide, true);
  assert.equal(windowsClaudeCall.options.shell, false);
  assert.deepEqual(windowsClaudeCall.options.env, {
    SystemRoot: "C:\\Windows",
    CLERO_OPEN_IN_APP_EXECUTABLE: "C:\\Tools\\claude.exe",
    CLERO_OPEN_IN_APP_SESSION_ID: V4
  }, "the values replace any same name in another case; the daemon's credentials stay out");
});

test("bad ids, an unknown harness and an unknown key are refused before anything is spawned", async () => {
  const bad: unknown[] = [
    "",
    "not-a-uuid",
    `${V7}x`,
    `${V7}\n`,
    `\n${V7}`,
    ` ${V7}`,
    `${V7} `,
    `${V7};rm -rf ~`,
    `${V7}$(id)`,
    `${V7}\`id\``,
    `${V7}|cat`,
    `--print ${V7}`,
    `{${V7}}`,
    V7.replaceAll("-", ""),
    `codex://threads/${V7}`,
    `../${V7}`,
    "01a22632-9c91-7020-bac2-16b5219c643",
    "01a22632-9c91-7020-bac2-16b5219c6436-",
    "g1a22632-9c91-7020-bac2-16b5219c6436",
    123,
    null,
    true,
    {},
    [V7]
  ];
  const audit: any[] = [];
  const run = runtime(exits(0));
  const tool = openInAppToolDefinition({ claudeCommand: () => "/opt/tools/claude", audit: { record: event => audit.push(event) }, runtime: run.value });
  const server = { requestId: "request-1" };
  for (const sessionId of bad) {
    for (const harness of ["codex", "claude-code"]) {
      assert.throws(() => parseOpenInAppInput({ harness, session_id: sessionId }), (error: any) => error.errorCode === "invalid_arguments", JSON.stringify(sessionId));
      await assert.rejects(async () => tool.handler({ harness, session_id: sessionId } as any, server), (error: any) => {
        assert.equal(error.errorCode, "invalid_arguments");
        if (typeof sessionId === "string" && sessionId) assert.equal(error.message.includes(sessionId), false, "the message never repeats the value");
        return true;
      });
    }
  }
  for (const input of [
    { harness: "cursor", session_id: V7 },
    { harness: "antigravity", session_id: V7 },
    { harness: "Codex", session_id: V7 },
    { harness: "claude_code", session_id: V7 },
    { harness: "claude", session_id: V7 },
    { session_id: V7 },
    { harness: "codex" },
    { harness: "codex", session_id: V7, cwd: "/tmp" },
    { harness: "codex", session_id: V7, executable: "/bin/sh" },
    { harness: "codex", session_id: V7, args: ["--print"] },
    JSON.parse(`{"harness":"codex","session_id":"${V7}","__proto__":{}}`),
    null,
    [],
    "codex"
  ]) {
    assert.throws(() => parseOpenInAppInput(input), (error: any) => error.errorCode === "invalid_arguments", JSON.stringify(input));
    await assert.rejects(async () => tool.handler(input as any, server), (error: any) => error.errorCode === "invalid_arguments");
  }
  assert.equal(run.calls.length, 0, "nothing was spawned");
  assert.deepEqual(run.resolved, [], "nothing was even looked up");
  assert.ok(audit.length > 0 && audit.every(event => event.event === "coding_agent_open_in_app" && event.metadata.refused === "invalid_arguments" && event.metadata.ok === false));

  // Any UUID version, either case; lower-cased before use.
  assert.deepEqual(parseOpenInAppInput({ harness: "codex", session_id: V7.toUpperCase() }), { harness: "codex", sessionId: V7 });
  assert.deepEqual(parseOpenInAppInput({ harness: "claude-code", session_id: V4 }), { harness: "claude-code", sessionId: V4 });
  assert.deepEqual(await tool.handler({ harness: "codex", session_id: V7.toUpperCase() }, server), { ok: true, harness: "codex", opened: "app" });
  assert.deepEqual(run.calls[0].args, [`codex://threads/${V7}`]);
});

test("a call made for an agent run is refused before anything else", async () => {
  const audit: any[] = [];
  const run = runtime(exits(0));
  const tool = openInAppToolDefinition({ claudeCommand: () => "/opt/tools/claude", audit: { record: event => audit.push(event) }, runtime: run.value });
  for (const context of [
    { requestId: "r", agentId: "12" },
    { requestId: "r", eventRunId: "345", taskId: "345" },
    { requestId: "r", agentId: "12", eventRunId: "345", taskId: "345" },
    { requestId: "r", taskId: "agent-task-9" }
  ]) {
    await assert.rejects(async () => tool.handler({ harness: "codex", session_id: V7 }, context), (error: any) => {
      assert.equal(error.errorCode, "approval_denied");
      assert.match(error.message, /refused for agent runs/);
      return true;
    });
  }
  assert.equal(run.calls.length, 0);
  assert.deepEqual(audit.map(event => event.metadata), Array.from({ length: 4 }, () => ({ harness: "codex", ok: false, code: null, refused: "agent_run" })));
  assert.equal(tool.name, OPEN_IN_APP_TOOL);
  assert.equal(tool.requiresLease, false);
  assert.match(tool.description, /refused for agent runs/);
  assert.deepEqual(tool.inputSchema, {
    type: "object",
    additionalProperties: false,
    properties: {
      harness: { type: "string", enum: ["codex", "claude-code"], description: "The harness whose desktop app opens the session." },
      session_id: { type: "string", description: "The harness's session id (a UUID): the Codex thread id or the Claude Code session id." }
    },
    required: ["harness", "session_id"]
  });
});

test("the time limit ends the process tree and returns timeout", async () => {
  for (const harness of ["codex", "claude-code"] as const) {
    const run = runtime(never, { timeoutMs: 40 });
    const started = Date.now();
    assert.deepEqual(await openInApp({ harness, sessionId: V7 }, {}, run.value), { ok: false, harness, code: "timeout" });
    assert.ok(Date.now() - started < 2_000);
    assert.deepEqual(run.terminated, [run.calls[0].child], "the tree helper got the child");
    assert.equal(run.calls[0].child.stdout.destroyed, true);
  }
  // A process that exits within its limit is no timeout, even when its pipes stay open a moment.
  const late = runtime(child => {
    child.exitCode = 0;
    child.emit("exit", 0, null);
  }, { timeoutMs: 5_000 });
  assert.deepEqual(await openInApp({ harness: "codex", sessionId: V7 }, {}, late.value), { ok: true, harness: "codex", opened: "app" });
  assert.deepEqual(late.terminated, []);

  // Windows Claude Code: the time limit ends only the launcher (PowerShell), with the default ending.
  const windows = runtime(never, { platform: "win32", env: {}, timeoutMs: 40, resolveExecutable: () => "C:\\Tools\\claude.exe" });
  const { terminate: _recorded, ...withDefaultEnding } = windows.value;
  const originalKill = process.kill;
  const killedByPid: unknown[] = [];
  process.kill = ((pid: number, signal?: unknown) => { killedByPid.push([pid, signal]); return true; }) as typeof process.kill;
  try {
    assert.deepEqual(await openInApp({ harness: "claude-code", sessionId: V4 }, {}, withDefaultEnding), { ok: false, harness: "claude-code", code: "timeout" });
  } finally {
    process.kill = originalKill;
  }
  assert.equal(windows.calls.length, 1, "no taskkill or other process was started");
  assert.deepEqual(windows.calls[0].child.kills, ["SIGKILL"], "the launcher itself is ended");
  assert.deepEqual(killedByPid, [], "no process group, tree or other pid");
});

test("each result code from fake output and exit codes", async () => {
  const cases: [string, "codex" | "claude-code", NodeJS.Platform, Behaviour, string][] = [
    ["codex opened", "codex", "darwin", exits(0), "opened"],
    ["no app for the link", "codex", "darwin", exits(1, "", `No application knows how to open URL codex://threads/${V7} (Error Domain=NSOSStatusErrorDomain Code=-10814 "kLSApplicationNotFoundErr: E.g. no application claims the file")\n`), "app_not_installed"],
    ["another open failure", "codex", "darwin", exits(1, "", "The file /x does not exist.\n"), "failed"],
    ["windows opened", "codex", "win32", exits(0), "opened"],
    ["windows no handler", "codex", "win32", exits(1, "", "Start-Process : This command cannot be run due to the error: Application not found.\n"), "app_not_installed"],
    ["windows other", "codex", "win32", exits(1, "", "Access is denied.\n"), "failed"],
    ["claude opened", "claude-code", "darwin", exits(0, `Opening session ${V7} in Claude Desktop\r\n`), "opened"],
    ["no such session", "claude-code", "darwin", exits(1, `No session found with ID ${V7}\r\n`), "session_not_found"],
    ["open in a terminal", "claude-code", "darwin", exits(1, `\u001b[31mSession ${V7} is open in another terminal. Run /desktop there instead.\u001b[0m\r\n`), "session_running"],
    ["still running", "claude-code", "darwin", exits(1, "That session is still running.\r\n"), "session_running"],
    ["cannot check", "claude-code", "darwin", exits(1, "Couldn't check whether that session is in use. Try again.\r\n"), "failed"],
    ["no terminal", "claude-code", "darwin", exits(1, "", "--desktop opens the Claude Desktop app and can't run non-interactively (`--print`, `--sdk-url`, `--init-only`, or redirected output).\n"), "needs_terminal"],
    ["no desktop app", "claude-code", "darwin", exits(1, "Claude Desktop is not installed. Install it from https://claude.ai/download\r\n"), "app_not_installed"],
    ["script cannot find it", "claude-code", "darwin", exits(1, "script: /opt/tools/claude: No such file or directory\n"), "harness_not_installed"],
    ["desktop too old", "claude-code", "darwin", exits(1, "Claude Desktop 1.0 is too old. Update to 1.2.\r\n"), "failed"],
    ["killed by a signal", "claude-code", "darwin", exits(null), "failed"],
    ["windows claude failed", "claude-code", "win32", exits(1), "failed"],
    ["windows claude past its own wait", "claude-code", "win32", exits(WINDOWS_CLAUDE_TIMEOUT_EXIT), "timeout"],
    ["exit 124 elsewhere", "claude-code", "darwin", exits(124), "failed"],
    ["spawn ENOENT", "codex", "darwin", spawnError("ENOENT"), "harness_not_installed"],
    ["spawn ENOENT claude", "claude-code", "darwin", spawnError("ENOENT"), "harness_not_installed"],
    ["spawn EACCES", "codex", "darwin", spawnError("EACCES"), "failed"]
  ];
  for (const [name, harness, platform, behaviour, expected] of cases) {
    const run = runtime(behaviour, { platform });
    const result = await openInApp({ harness, sessionId: V7 }, {}, run.value);
    assert.deepEqual(result, expected === "opened" ? { ok: true, harness, opened: "app" } : { ok: false, harness, code: expected }, name);
  }

  // Refused without a process.
  for (const platform of ["linux", "freebsd"] as const) {
    for (const harness of ["codex", "claude-code"] as const) {
      const run = runtime(exits(0), { platform });
      assert.deepEqual(await openInApp({ harness, sessionId: V7 }, {}, run.value), { ok: false, harness, code: "unsupported_platform" });
      assert.equal(run.calls.length, 0);
    }
  }
  const missing = runtime(exits(0), { resolveExecutable: () => null });
  assert.deepEqual(await openInApp({ harness: "claude-code", sessionId: V7 }, {}, missing.value), { ok: false, harness: "claude-code", code: "harness_not_installed" });
  assert.equal(missing.calls.length, 0);
  // A .cmd or .bat launcher opens through Start-Process too, as an environment value.
  for (const launcher of ["C:\\Users\\Some One\\AppData\\Roaming\\npm\\claude.cmd", "C:\\Tools\\CLAUDE.BAT"]) {
    const shim = runtime(exits(0), { platform: "win32", env: {}, resolveExecutable: () => launcher });
    assert.deepEqual(await openInApp({ harness: "claude-code", sessionId: V7 }, {}, shim.value), { ok: true, harness: "claude-code", opened: "app" }, launcher);
    assert.deepEqual(shim.calls[0].args, ["-NoProfile", "-Command", WINDOWS_CLAUDE_DESKTOP_SCRIPT]);
    assert.equal(shim.calls[0].options.env?.CLERO_OPEN_IN_APP_EXECUTABLE, launcher);
    assert.equal(shim.calls[0].options.shell, false);
  }
  // ...except one whose path cmd.exe would expand.
  for (const launcher of ["C:\\100%PATH%\\claude.cmd", "C:\\Bang!\\claude.bat"]) {
    const shim = runtime(exits(0), { platform: "win32", env: {}, resolveExecutable: () => launcher });
    assert.deepEqual(await openInApp({ harness: "claude-code", sessionId: V7 }, {}, shim.value), { ok: false, harness: "claude-code", code: "failed" }, launcher);
    assert.equal(shim.calls.length, 0);
  }
  const percentExe = runtime(exits(0), { platform: "win32", env: {}, resolveExecutable: () => "C:\\100%\\claude.exe" });
  assert.deepEqual(await openInApp({ harness: "claude-code", sessionId: V7 }, {}, percentExe.value), { ok: true, harness: "claude-code", opened: "app" }, "an .exe does not go through cmd.exe");
  const thrown = runtime(exits(0), { spawn: () => { throw Object.assign(new Error("bad"), { code: "EINVAL" }); } });
  assert.deepEqual(await openInApp({ harness: "codex", sessionId: V7 }, {}, thrown.value), { ok: false, harness: "codex", code: "failed" });

  // The classifier alone.
  assert.equal(classifyOpenInAppExit("claude-code", "darwin", 0, `No session found with ID ${V7}`), "opened", "exit 0 is opened");
  assert.equal(classifyOpenInAppExit("codex", "linux", 1, "No application knows how to open URL"), "failed");
});

test("nothing of the command's output reaches the result or the audit record, and the kept output is bounded", async () => {
  const audit: any[] = [];
  const noisy = `${OUTPUT_MARKER} ${fake("sk-", "proj-", "abcdef0123456789")} /Users/someone/secret-project\n`;
  for (const [harness, behaviour] of [
    ["claude-code", exits(1, noisy, noisy)],
    ["claude-code", exits(0, noisy)],
    ["codex", exits(1, noisy, noisy)]
  ] as const) {
    const run = runtime(behaviour);
    const tool = openInAppToolDefinition({ claudeCommand: () => undefined, audit: { record: event => audit.push(event) }, runtime: run.value });
    const result = await tool.handler({ harness, session_id: V7 }, { requestId: "server-1" });
    const serialized = JSON.stringify(result);
    assert.equal(serialized.includes(OUTPUT_MARKER), false);
    assert.equal(serialized.includes("secret-project"), false);
    assert.deepEqual(Object.keys(result as object).sort(), (result as any).ok ? ["harness", "ok", "opened"] : ["code", "harness", "ok"]);
  }
  assert.equal(audit.length, 3);
  for (const record of audit) {
    assert.equal(record.event, "coding_agent_open_in_app");
    assert.equal(record.requestId, "server-1");
    assert.equal(record.tool, "coding_agent.open_in_app");
    assert.deepEqual(Object.keys(record.metadata).sort(), ["code", "harness", "ok"]);
    assert.equal(JSON.stringify(record).includes(OUTPUT_MARKER), false);
    assert.equal(JSON.stringify(record).includes(V7), false, "not even the session id");
  }
  assert.deepEqual(audit.map(record => record.metadata), [
    { harness: "claude-code", ok: false, code: "failed" },
    { harness: "claude-code", ok: true, code: null },
    { harness: "codex", ok: false, code: "failed" }
  ]);

  // 200 KB of noise before the refusal: only the last 64 KB are kept, and the refusal is in them.
  const flood = runtime(child => {
    for (let index = 0; index < 50; index += 1) child.stdout.emit("data", Buffer.alloc(4_096, 0x61));
    child.stderr.emit("data", Buffer.from(`No session found with ID ${V7}\n`));
    child.emit("exit", 1, null);
    child.emit("close", 1, null);
  });
  assert.deepEqual(await openInApp({ harness: "claude-code", sessionId: V7 }, {}, flood.value), { ok: false, harness: "claude-code", code: "session_not_found" });
  const tiny = runtime(exits(1, `No session found with ID ${V7}\n${"x".repeat(100)}`), { maxOutputBytes: 50 });
  assert.deepEqual(await openInApp({ harness: "claude-code", sessionId: V7 }, {}, tiny.value), { ok: false, harness: "claude-code", code: "failed" }, "the bound applies");
});

// ---------------------------------------------------------------------------
// Desktop app lookup

function plist(identifier: string): Buffer {
  return Buffer.from(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>CFBundleDisplayName</key>
\t<string>Some App</string>
\t<key>CFBundleIdentifier</key>
\t<string>${identifier}</string>
</dict>
</plist>
`);
}

/** A file system holding only `files`; `errors` maps a path to the error code reading it gives. */
function fakeFiles(files: Record<string, Buffer>, errors: Record<string, string> = {}): NonNullable<DesktopAppLookupOptions["readFile"]> & { reads: string[] } {
  const reads: string[] = [];
  const read = async (file: string, maxBytes: number) => {
    reads.push(file);
    if (errors[file]) throw Object.assign(new Error("cannot read"), { code: errors[file] });
    const data = files[file];
    if (!data) throw Object.assign(new Error("absent"), { code: "ENOENT" });
    if (data.length > maxBytes) throw new Error("too large");
    return data;
  };
  return Object.assign(read, { reads });
}

const HOME = "/Users/someone";
const mac = (readFile: DesktopAppLookupOptions["readFile"], extra: DesktopAppLookupOptions = {}): DesktopAppLookupOptions => ({ platform: "darwin", homeDirectory: HOME, readFile, ...extra });

test("the desktop app lookup with fake file systems: installed, missing, wrong identifier, unreadable", async () => {
  assert.deepEqual(DESKTOP_APP_BUNDLES, {
    codex: { identifier: "com.openai.codex", bundles: ["ChatGPT.app", "Codex.app"] },
    "claude-code": { identifier: "com.anthropic.claudefordesktop", bundles: ["Claude.app"] }
  });
  const chatgpt = "/Applications/ChatGPT.app/Contents/Info.plist";
  const claude = "/Applications/Claude.app/Contents/Info.plist";

  // Installed.
  assert.equal(await lookupDesktopApp("codex", mac(fakeFiles({ [chatgpt]: plist("com.openai.codex") }))), "installed");
  assert.equal(await lookupDesktopApp("codex", mac(fakeFiles({ [`${HOME}/Applications/Codex.app/Contents/Info.plist`]: plist("COM.OPENAI.CODEX") }))), "installed");
  assert.equal(await lookupDesktopApp("claude-code", mac(fakeFiles({ [claude]: plist("com.anthropic.claudefordesktop") }))), "installed");

  // Missing: nothing there, or only an app with another identifier under the same name.
  const nothing = fakeFiles({});
  assert.equal(await lookupDesktopApp("codex", mac(nothing)), "missing");
  assert.deepEqual(nothing.reads, [
    "/Applications/ChatGPT.app/Contents/Info.plist",
    "/Applications/Codex.app/Contents/Info.plist",
    `${HOME}/Applications/ChatGPT.app/Contents/Info.plist`,
    `${HOME}/Applications/Codex.app/Contents/Info.plist`
  ]);
  assert.equal(await lookupDesktopApp("claude-code", mac(fakeFiles({}))), "missing");
  assert.equal(await lookupDesktopApp("codex", mac(fakeFiles({ [chatgpt]: plist("com.openai.chat") }))), "missing", "the folder name is not trusted");
  assert.equal(await lookupDesktopApp("claude-code", mac(fakeFiles({ [claude]: plist("com.openai.codex") }))), "missing");
  assert.equal(await lookupDesktopApp("codex", mac(fakeFiles({}, { [chatgpt]: "ENOTDIR" }))), "missing");

  // Unknown: a bundle that cannot be read, or whose identifier cannot be told.
  assert.equal(await lookupDesktopApp("codex", mac(fakeFiles({}, { [chatgpt]: "EACCES" }))), "unknown");
  assert.equal(await lookupDesktopApp("codex", mac(fakeFiles({ [chatgpt]: Buffer.from("not a plist") }))), "unknown");
  assert.equal(await lookupDesktopApp("codex", mac(fakeFiles({ [chatgpt]: Buffer.alloc(2 * 1024 * 1024, 0x20) }))), "unknown", "larger than the bound");
  assert.equal(await lookupDesktopApp("codex", mac(fakeFiles({ [chatgpt]: plist("com.openai.codex; rm -rf ~") }))), "unknown");
  // ...unless another place has the right one.
  assert.equal(await lookupDesktopApp("codex", mac(fakeFiles({ [`${HOME}/Applications/ChatGPT.app/Contents/Info.plist`]: plist("com.openai.codex") }, { [chatgpt]: "EACCES" }))), "installed");
  // Without a home directory ~/Applications cannot be checked.
  assert.equal(await lookupDesktopApp("codex", { platform: "darwin", homeDirectory: "", readFile: fakeFiles({}) }), "unknown");

  // A binary property list goes to the fixed identifier reader.
  const binary = Buffer.concat([Buffer.from("bplist00"), Buffer.alloc(64)]);
  const asked: string[] = [];
  const reader = async (file: string) => { asked.push(file); return "com.openai.codex"; };
  assert.equal(await lookupDesktopApp("codex", mac(fakeFiles({ [chatgpt]: binary }), { binaryPlistIdentifier: reader })), "installed");
  assert.deepEqual(asked, [chatgpt]);
  assert.equal(await lookupDesktopApp("codex", mac(fakeFiles({ [chatgpt]: binary }), { binaryPlistIdentifier: async () => null })), "unknown");
  assert.equal(await lookupDesktopApp("codex", mac(fakeFiles({ [chatgpt]: binary }), { binaryPlistIdentifier: async () => { throw new Error("timeout"); } })), "unknown");

  // Platforms and other harnesses.
  const untouched = fakeFiles({ [chatgpt]: plist("com.openai.codex") });
  assert.equal(await lookupDesktopApp("codex", { platform: "linux", readFile: untouched }), "missing");
  assert.equal(await lookupDesktopApp("claude-code", { platform: "linux", readFile: untouched }), "missing");
  assert.equal(await lookupDesktopApp("codex", { platform: "win32", readFile: untouched }), "unknown");
  assert.equal(await lookupDesktopApp("claude-code", { platform: "freebsd", readFile: untouched }), "unknown");
  for (const provider of ["antigravity", "cursor", "other"]) {
    assert.equal(await lookupDesktopApp(provider, mac(untouched)), "unknown");
  }
  assert.deepEqual(untouched.reads, [], "nothing read off macOS or for another harness");

  assert.equal(xmlPlistIdentifier(plist("com.anthropic.claudefordesktop").toString()), "com.anthropic.claudefordesktop");
  assert.equal(xmlPlistIdentifier("<key>CFBundleIdentifier</key><string></string>"), null);
  assert.equal(xmlPlistIdentifier("<key>CFBundleName</key><string>com.openai.codex</string>"), null);
});

test("the default file reader refuses what is not a small regular file", async () => {
  const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), "clero-open-in-app-")));
  try {
    const home = path.join(directory, "home");
    const bundle = path.join(home, "Applications", "Codex.app", "Contents");
    await mkdir(path.join(bundle, "Info.plist"), { recursive: true });
    // Info.plist is a folder here: unreadable, so the answer can only be unknown or installed (this Mac's own /Applications).
    const answer = await lookupDesktopApp("codex", { platform: "darwin", homeDirectory: home });
    assert.ok(answer === "unknown" || answer === "installed", answer);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("the harness report carries desktop_app for each harness", async () => {
  const report = await detectCodingHarnesses(
    { codingEnabled: false, provider: "codex", providers: ["codex"], command: "/nonexistent/codex", claude_command: "/nonexistent/claude", antigravity_command: "/nonexistent/agy", cursor_command: "/nonexistent/agent" },
    { reuseWindowMs: 0, desktopApps: mac(fakeFiles({ "/Applications/ChatGPT.app/Contents/Info.plist": plist("com.openai.codex") })) }
  );
  assert.deepEqual(report.harnesses.map(item => [item.provider, item.desktop_app]), [
    ["codex", "installed"], ["claude-code", "missing"], ["antigravity", "unknown"], ["cursor", "unknown"]
  ]);
  const linux = await detectCodingHarnesses(
    { codingEnabled: false, provider: "codex", providers: ["codex"], command: "/nonexistent/codex2" },
    { reuseWindowMs: 0, desktopApps: { platform: "linux" } }
  );
  assert.deepEqual(linux.harnesses.map(item => item.desktop_app), ["missing", "missing", "unknown", "unknown"]);
});

// ---------------------------------------------------------------------------
// Codex: a resumed thread held by another writer

const REFUSAL = (id: string) => [
  `2026-11-29T10:00:00.000000Z ERROR codex_core::session: thread-store conflict: thread ${id} already has an active writer`,
  `2026-11-29T10:00:00.000001Z ERROR codex_core::session: thread-store conflict: thread ${id} already has an active writer`,
  `Error: thread/resume: thread/resume failed: thread ${id} already has an active writer (code -32600)`
].join("\n");

async function fakeCodex(directory: string, name: string, stderr: string, code: number): Promise<string> {
  const file = path.join(directory, name);
  const errFile = `${file}.err`;
  await writeFile(errFile, `${stderr}\n`);
  await writeFile(file, `#!/bin/sh\ncat > /dev/null\ncat '${errFile}' >&2\nexit ${code}\n`);
  await chmod(file, 0o755);
  return file;
}

async function codexTurn(directory: string, command: string, args: Record<string, unknown>): Promise<CodingTask> {
  return new Promise((resolve, reject) => {
    const adapter = new CodexCliAdapter({
      workspacePolicy: new WorkspacePolicy({ allowedDirectories: [directory] }),
      command,
      onTaskTerminal: task => resolve(task)
    });
    adapter.startTask({ prompt: "follow up", cwd: directory, ...args } as any, { requestId: "request-1" }).catch(reject);
  });
}

test("the Codex adapter sets failure_code session_in_use for the active writer refusal of a resumed thread, and not otherwise", async () => {
  const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), "clero-codex-writer-")));
  try {
    const held = await fakeCodex(directory, "codex-held", REFUSAL(V7), 1);
    const other = await fakeCodex(directory, "codex-other", "Error: thread/resume failed: connection refused", 1);
    const resume = { continue_session: true, provider_session_id: V7 };

    const refused = await codexTurn(directory, held, resume);
    assert.equal(refused.status, "failed", "the status stays failed");
    assert.equal(refused.exit_code, 1);
    assert.equal(refused.failure_code, "session_in_use");
    assert.equal(refused.resumed_session, true);

    const otherFailure = await codexTurn(directory, other, resume);
    assert.equal(otherFailure.status, "failed");
    assert.equal(otherFailure.failure_code, undefined);

    const fresh = await codexTurn(directory, held, {});
    assert.equal(fresh.status, "failed");
    assert.equal(fresh.resumed_session, false);
    assert.equal(fresh.failure_code, undefined, "only a turn that resumed a thread");

    const succeeded = await codexTurn(directory, await fakeCodex(directory, "codex-ok", REFUSAL(V7), 0), resume);
    assert.equal(succeeded.status, "completed");
    assert.equal(succeeded.failure_code, undefined, "only a turn that exited non-zero");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Ending a timed-out run

test("a timed-out run is ended with its descendants and their own process groups; on Windows only the process itself", async () => {
  assert.equal(MACOS_PS, "/bin/ps");
  const table = parseProcessTable([
    "    1     0     1",
    "  500     1   500",
    "  501   500   501",
    "  502   501   501",
    "  503   502   503",
    "  600     1   600",
    "garbage line",
    "  700   600   600",
    ""
  ].join("\n"));
  assert.equal(table.length, 7, "the garbage and empty lines are skipped");
  assert.deepEqual(descendantProcesses(500, table).map(entry => entry.pid), [501, 502, 503]);
  assert.deepEqual(descendantProcesses(999, table), []);

  // script (500) started claude (501) in a session of its own; claude started 502, which started 503 in another group.
  const kills: [number, string][] = [];
  const child = new FakeChild() as any;
  Object.defineProperty(child, "pid", { value: 500 });
  await endOpenInAppProcess(child, "darwin", async () => table, (pid, signal) => { kills.push([pid, signal]); });
  assert.deepEqual(kills, [[-500, "SIGKILL"], [-501, "SIGKILL"], [-503, "SIGKILL"], [500, "SIGKILL"], [501, "SIGKILL"], [502, "SIGKILL"], [503, "SIGKILL"]]);
  assert.deepEqual(child.kills, []);

  // Without a process table, the run's own group still goes.
  const fallback: number[] = [];
  await endOpenInAppProcess(child, "darwin", async () => { throw new Error("no ps"); }, pid => { fallback.push(pid); });
  assert.deepEqual(fallback, [-500, 500]);

  // Windows: no tree kill (it could take the launched app with it), no process table.
  const windows = new FakeChild() as any;
  let listed = false;
  await endOpenInAppProcess(windows, "win32", async () => { listed = true; return table; }, () => { throw new Error("no kill by pid on Windows"); });
  assert.deepEqual(windows.kills, ["SIGKILL"]);
  assert.equal(listed, false);
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function readPid(file: string, timeoutMs = 5_000): Promise<number> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    try {
      const pid = Number.parseInt((await readFile(file, "utf8")).trim(), 10);
      if (pid > 0) return pid;
    } catch {
      // Not written yet.
    }
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error(`no pid in ${file}`);
}

test("the time limit ends a Claude Code stand-in that script(1) started in its own session and that ignores SIGHUP, with its child", { skip: process.platform !== "darwin" && "macOS only: runs /usr/bin/script" }, async () => {
  const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), "clero-open-in-app-tree-")));
  const pids: number[] = [];
  try {
    const fakeClaude = path.join(directory, "claude");
    await writeFile(fakeClaude, [
      "#!/bin/sh",
      "trap '' HUP",
      `echo $$ > '${directory}/claude.pid'`,
      "sleep 60 &",
      `echo $! > '${directory}/child.pid'`,
      "wait",
      ""
    ].join("\n"));
    await chmod(fakeClaude, 0o755);
    const result = await openInApp({ harness: "claude-code", sessionId: V7 }, {}, { timeoutMs: 1_500, resolveExecutable: () => fakeClaude });
    assert.deepEqual(result, { ok: false, harness: "claude-code", code: "timeout" });
    pids.push(await readPid(path.join(directory, "claude.pid")), await readPid(path.join(directory, "child.pid")));
    const until = Date.now() + 5_000;
    while (pids.some(alive) && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 25));
    assert.deepEqual(pids.map(alive), [false, false], "the stand-in and its child are gone");
  } finally {
    for (const pid of pids) {
      try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
    }
    await rm(directory, { recursive: true, force: true });
  }
});
