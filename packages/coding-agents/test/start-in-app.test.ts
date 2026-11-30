import assert from "node:assert/strict";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { lstat, mkdir, mkdtemp, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  APP_SESSION_TOOL,
  MACOS_OPEN,
  START_IN_APP_MAX_LINK_LENGTH,
  START_IN_APP_TOOL,
  WINDOWS_START_LINK_ENV,
  WINDOWS_START_LINK_SCRIPT,
  appSessionToolDefinition,
  auditedToolArguments,
  claudeProjectFolderName,
  codexSessionMeta,
  comparableFolder,
  findAppSession,
  parseAppSessionInput,
  parseStartInAppInput,
  startInApp,
  startInAppCommand,
  startInAppLink,
  startInAppToolDefinition,
  strictPercentEncode,
  withStartInAppTools,
  type AppSessionRuntime,
  type StartInAppRuntime
} from "@clero-local-agent/coding-agents";

// Nothing here opens an app or a link: every run goes through a fake spawn.
// Session lookups run on a temporary home directory, never the real one.

const fake = (...parts: string[]) => parts.join("");
const MARKER = "MARKER-VALUE-MUST-NOT-BE-REPEATED";
const CONTENT = "MARKER-SESSION-CONTENT-MUST-STAY-IN-THE-FILE";
const HOSTILE = [
  `"double" 'single' \`tick\` & && | ; $(touch /tmp/x) %PATH% %41 %%`,
  "line one\nline two\r\nline three\ttab",
  "Кириллица: задача № 5 «кавычки»",
  "emoji 😀🚀👩‍💻 and flags 🇰🇿",
  "! ' ( ) * # + = ? / \\ [ ] { } < > ^ ~ , :",
  `${MARKER} -Command Start-Process calc; exit`
].join("\n");

class FakeStream extends EventEmitter {
  destroy(): void {}
}

class FakeChild extends EventEmitter {
  readonly stdout = new FakeStream();
  readonly stderr = new FakeStream();
  readonly pid = 999_998;
  kill(): boolean {
    return true;
  }
}

type SpawnCall = { file: string; args: string[]; options: SpawnOptions };

function fakeRuntime(behaviour: (child: FakeChild) => void, overrides: Partial<StartInAppRuntime> = {}) {
  const calls: SpawnCall[] = [];
  const terminated: unknown[] = [];
  const value: Partial<StartInAppRuntime> = {
    platform: "darwin",
    env: { PATH: "/usr/bin:/bin", SystemRoot: "C:\\Windows", CLERO_LOCAL_RUNTIME_TOKEN: fake("tok", "en"), CLERO_DEVICE_SECRET: fake("sec", "ret"), CLERO_KEPT: "kept" },
    spawn: (file, args, options) => {
      calls.push({ file, args, options });
      const child = new FakeChild();
      setImmediate(() => behaviour(child));
      return child as unknown as ChildProcess;
    },
    terminate: child => { terminated.push(child); },
    desktopApp: async () => "installed",
    ...overrides
  };
  return { value, calls, terminated };
}

function exits(code: number | null, stderr = ""): (child: FakeChild) => void {
  return child => {
    if (stderr) child.stderr.emit("data", Buffer.from(stderr));
    child.emit("exit", code, null);
    child.emit("close", code, null);
  };
}

async function withTemp(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), "clero-start-in-app-")));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

const allowAll = { allowedFolder: () => true };

/** Every error the parser throws, with its message. */
function refusal(run: () => unknown): { code: string; message: string } {
  try {
    run();
  } catch (error: any) {
    return { code: error.errorCode, message: error.message };
  }
  throw new Error("not refused");
}

test("start_in_app input: exactly harness, cwd and prompt; refusals never repeat a value", () => {
  assert.deepEqual(parseStartInAppInput({ harness: "codex", cwd: "/Users/me/proj", prompt: "  do it  \n" }, "darwin"), { harness: "codex", cwd: "/Users/me/proj", prompt: "do it" });
  assert.deepEqual(parseStartInAppInput({ harness: "claude-code", cwd: "C:\\Users\\me\\proj", prompt: HOSTILE }, "win32").prompt, HOSTILE);
  const cases: [string, unknown][] = [
    ["not an object", MARKER],
    ["extra key", { harness: "codex", cwd: "/p", prompt: "x", [MARKER]: 1 }],
    ["bad harness", { harness: MARKER, cwd: "/p", prompt: "x" }],
    ["relative cwd", { harness: "codex", cwd: `proj/${MARKER}`, prompt: "x" }],
    ["windows cwd on macOS", { harness: "codex", cwd: `C:\\${MARKER}`, prompt: "x" }],
    ["newline in cwd", { harness: "codex", cwd: `/p/${MARKER}\n--x`, prompt: "x" }],
    ["NUL in cwd", { harness: "codex", cwd: `/p/${MARKER}\u0000`, prompt: "x" }],
    ["C1 control in cwd", { harness: "codex", cwd: `/p/${MARKER}\u0085`, prompt: "x" }],
    ["long cwd", { harness: "codex", cwd: `/${MARKER}${"a".repeat(4096)}`, prompt: "x" }],
    ["cwd not a string", { harness: "codex", cwd: 7, prompt: "x" }],
    ["empty prompt", { harness: "codex", cwd: "/p", prompt: " \n\t " }],
    ["NUL in prompt", { harness: "codex", cwd: "/p", prompt: `${MARKER}\u0000` }],
    ["long prompt", { harness: "codex", cwd: "/p", prompt: `${MARKER}${"я".repeat(12_000)}` }],
    ["lone surrogate", { harness: "codex", cwd: "/p", prompt: `${MARKER}\ud800` }],
    ["prompt not a string", { harness: "codex", cwd: "/p", prompt: [MARKER] }]
  ];
  for (const [name, args] of cases) {
    const { code, message } = refusal(() => parseStartInAppInput(args, "darwin"));
    assert.equal(code, "invalid_arguments", name);
    assert.equal(message.includes(MARKER), false, name);
  }
  // 12,000 characters are counted as characters, not UTF-16 units.
  assert.equal(parseStartInAppInput({ harness: "codex", cwd: "/p", prompt: "😀".repeat(12_000) }, "darwin").prompt.length, 24_000);
  assert.equal(parseStartInAppInput({ harness: "codex", cwd: "/p", prompt: "a".repeat(12_000) }, "darwin").prompt.length, 12_000);
  assert.equal(parseStartInAppInput({ harness: "codex", cwd: "/p/" + "a".repeat(4093), prompt: "x" }, "darwin").cwd.length, 4096);
});

test("the link percent-encodes hostile text strictly and decodes back to it exactly", () => {
  const cwd = "/Users/me/My Projects/a&b#c?d=e/O'Brien (1)/Проект";
  assert.equal(strictPercentEncode("!'()*"), "%21%27%28%29%2A");
  assert.equal(strictPercentEncode("a b+c&d=e%f"), "a%20b%2Bc%26d%3De%25f");
  for (const harness of ["codex", "claude-code"] as const) {
    const link = startInAppLink(harness, cwd, HOSTILE);
    const [prefix, folderKey, promptKey] = harness === "codex" ? ["codex://threads/new?", "path", "prompt"] : ["claude://code/new?", "folder", "q"];
    assert.ok(link.startsWith(`${prefix}${folderKey}=`), link.slice(0, 40));
    const query = link.slice(prefix.length);
    assert.match(query, new RegExp(`^${folderKey}=[A-Za-z0-9\\-_.~%]+&${promptKey}=[A-Za-z0-9\\-_.~%]+$`), "only unreserved characters and %XX");
    const params = new URLSearchParams(query);
    assert.deepEqual([...params.keys()], [folderKey, promptKey]);
    assert.equal(params.get(folderKey), cwd);
    assert.equal(params.get(promptKey), HOSTILE);
    // The apps read the link with the URL parser: the same values.
    const parsed = new URL(link);
    assert.equal(parsed.searchParams.get(folderKey), cwd);
    assert.equal(parsed.searchParams.get(promptKey), HOSTILE);
    assert.equal(parsed.hash, "");
  }
});

test("the command: /usr/bin/open on macOS; on Windows the link only in an environment variable, never in the command text", () => {
  const link = startInAppLink("codex", "C:\\Users\\me\\proj", HOSTILE);
  assert.deepEqual(startInAppCommand(link, { platform: "darwin" }), { file: MACOS_OPEN, args: [link] });
  const windows = startInAppCommand(link, { platform: "win32", env: { SystemRoot: "C:\\Windows" } })!;
  assert.deepEqual(windows, {
    file: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    args: ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_START_LINK_SCRIPT],
    env: { CLERO_START_IN_APP_LINK: link }
  });
  assert.equal(WINDOWS_START_LINK_ENV, "CLERO_START_IN_APP_LINK");
  assert.equal(WINDOWS_START_LINK_SCRIPT, "& { param($target) $ErrorActionPreference = 'Stop'; Start-Process -FilePath $target } $env:CLERO_START_IN_APP_LINK");
  for (const arg of [windows.file, ...windows.args]) {
    assert.equal(arg.includes("codex://"), false, arg);
    assert.equal(arg.includes(strictPercentEncode(MARKER)) || arg.includes(MARKER), false, arg);
  }
  assert.equal(startInAppCommand(link, { platform: "win32", env: {} })!.file, "powershell.exe");
  for (const platform of ["linux", "freebsd", "android"] as const) {
    assert.equal(startInAppCommand(link, { platform }), null);
  }
  // Only a link of the built shape: nothing a shell or PowerShell could read as code.
  for (const bad of [`codex://threads/new?path=/p&prompt=a b`, `codex://threads/new?path=%2Fp&prompt=a"b`, `codex://threads/new?path=%2Fp&prompt=a&x=1`, `https://example.invalid/?path=a&prompt=b`, `claude://code/new?folder=a&q=b\n`, ""]) {
    assert.throws(() => startInAppCommand(bad, { platform: "darwin" }), /link is required/, bad);
  }
});

test("starting: no shell, stdin closed, no credentials, and each refusal before anything opens", async () => {
  await withTemp(async directory => {
    const ok = fakeRuntime(exits(0));
    assert.deepEqual(await startInApp({ harness: "claude-code", cwd: directory, prompt: HOSTILE }, allowAll, ok.value), { ok: true, harness: "claude-code", opened: "app" });
    assert.equal(ok.calls.length, 1);
    const [call] = ok.calls;
    assert.equal(call.file, "/usr/bin/open");
    assert.deepEqual(call.args, [startInAppLink("claude-code", directory, HOSTILE)]);
    assert.equal(call.options.shell, false);
    assert.deepEqual(call.options.stdio, ["ignore", "pipe", "pipe"]);
    assert.equal(call.options.cwd, undefined);
    assert.equal(call.options.env?.CLERO_LOCAL_RUNTIME_TOKEN, undefined);
    assert.equal(call.options.env?.CLERO_DEVICE_SECRET, undefined);
    assert.equal(call.options.env?.CLERO_KEPT, "kept");

    // Windows: PowerShell, the link only as the environment value.
    const windowsFolder = "C:\\Users\\O'Brien\\proj $(x)";
    const checked: string[] = [];
    const windows = fakeRuntime(exits(0), { platform: "win32", isDirectory: async folder => folder === windowsFolder });
    const result = await startInApp({ harness: "codex", cwd: windowsFolder, prompt: HOSTILE }, { allowedFolder: cwd => { checked.push(cwd); return true; } }, windows.value);
    assert.deepEqual(result, { ok: true, harness: "codex", opened: "app" });
    assert.deepEqual(checked, [windowsFolder]);
    assert.equal(windows.calls.length, 1);
    const [windowsCall] = windows.calls;
    assert.equal(windowsCall.file, "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
    assert.deepEqual(windowsCall.args, ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_START_LINK_SCRIPT]);
    assert.equal(windowsCall.options.env?.CLERO_START_IN_APP_LINK, startInAppLink("codex", windowsFolder, HOSTILE));
    assert.equal(windowsCall.options.shell, false);
    assert.equal(windowsCall.options.detached, false);
    assert.equal(windowsCall.options.env?.CLERO_LOCAL_RUNTIME_TOKEN, undefined);
    assert.equal(windowsCall.args.some(arg => arg.includes("O'Brien") || arg.includes("O%27Brien") || arg.includes(strictPercentEncode(MARKER))), false);
    const gone = fakeRuntime(exits(0), { platform: "win32", isDirectory: async () => false });
    assert.deepEqual(await startInApp({ harness: "codex", cwd: windowsFolder, prompt: "x" }, { allowedFolder: () => { throw new Error("must not be asked"); } }, gone.value), { ok: false, harness: "codex", code: "cwd_not_found" });
    assert.equal(gone.calls.length, 0);
    const windowsMissingApp = fakeRuntime(exits(1, "This command cannot be run due to the error: Application not found."), { platform: "win32", isDirectory: async () => true, desktopApp: async () => "unknown" });
    assert.deepEqual(await startInApp({ harness: "claude-code", cwd: windowsFolder, prompt: "x" }, allowAll, windowsMissingApp.value), { ok: false, harness: "claude-code", code: "app_not_installed" });

    // UNC and device paths are refused on Windows without touching them.
    for (const cwd of ["\\\\attacker.invalid\\share\\proj", "\\\\?\\C:\\proj", "\\proj", "//host/share"]) {
      const unc = fakeRuntime(exits(0), { platform: "win32" });
      assert.deepEqual(await startInApp({ harness: "codex", cwd, prompt: "x" }, { allowedFolder: () => { throw new Error("must not be asked"); } }, unc.value), { ok: false, harness: "codex", code: "cwd_not_allowed" }, cwd);
      assert.equal(unc.calls.length, 0);
    }

    const file = path.join(directory, "a-file");
    await writeFile(file, "x");
    for (const [cwd, settings, code] of [
      [path.join(directory, "missing"), allowAll, "cwd_not_found"],
      [file, allowAll, "cwd_not_found"],
      [directory, { allowedFolder: () => false }, "cwd_not_allowed"],
      [directory, { allowedFolder: async () => false }, "cwd_not_allowed"],
      [directory, { allowedFolder: () => { throw new Error(MARKER); } }, "cwd_not_allowed"]
    ] as const) {
      const run = fakeRuntime(exits(0));
      assert.deepEqual(await startInApp({ harness: "codex", cwd, prompt: "x" }, settings, run.value), { ok: false, harness: "codex", code }, `${code} ${cwd}`);
      assert.equal(run.calls.length, 0);
    }

    for (const platform of ["linux", "freebsd"] as const) {
      const run = fakeRuntime(exits(0), { platform });
      assert.deepEqual(await startInApp({ harness: "codex", cwd: directory, prompt: "x" }, allowAll, run.value), { ok: false, harness: "codex", code: "unsupported_platform" });
      assert.equal(run.calls.length, 0);
    }

    const missing = fakeRuntime(exits(0), { desktopApp: async () => "missing" });
    assert.deepEqual(await startInApp({ harness: "claude-code", cwd: directory, prompt: "x" }, allowAll, missing.value), { ok: false, harness: "claude-code", code: "app_not_installed" });
    assert.equal(missing.calls.length, 0);
    const unknown = fakeRuntime(exits(0), { desktopApp: async () => { throw new Error("lookup failed"); } });
    assert.equal((await startInApp({ harness: "claude-code", cwd: directory, prompt: "x" }, allowAll, unknown.value)).ok, true, "an unknown answer does not refuse");
  });
});

test("the length limit: a link past the platform's limit is prompt_too_long and nothing opens", async () => {
  assert.deepEqual({ ...START_IN_APP_MAX_LINK_LENGTH }, { darwin: 200_000, win32: 30_000 });
  // Windows: 30,000. Cyrillic is 6 characters per letter once encoded.
  const tooLong = "я".repeat(5_000);
  const justFits = "я".repeat(4_900);
  assert.ok(startInAppLink("codex", "C:\\p", tooLong).length > 30_000);
  assert.ok(startInAppLink("codex", "C:\\p", justFits).length <= 30_000);
  const touched: string[] = [];
  const run = fakeRuntime(exits(0), { platform: "win32", isDirectory: async folder => { touched.push(folder); return true; } });
  assert.deepEqual(await startInApp({ harness: "codex", cwd: "C:\\p", prompt: tooLong }, allowAll, run.value), { ok: false, harness: "codex", code: "prompt_too_long" });
  assert.deepEqual(touched, [], "refused before the folder is looked at");
  assert.equal(run.calls.length, 0);
  assert.deepEqual(await startInApp({ harness: "codex", cwd: "C:\\p", prompt: justFits }, allowAll, run.value), { ok: true, harness: "codex", opened: "app" });
  assert.equal(run.calls.length, 1);
  // macOS: 200,000, past anything valid input makes (12,000 characters of 4-byte text and 4,096 of the folder).
  const largest = startInAppLink("claude-code", "/" + "😀".repeat(2047), "😀".repeat(12_000));
  assert.ok(largest.length < 200_000, String(largest.length));
});

test("an exit is told apart: app missing, failure, timeout, spawn error", async () => {
  await withTemp(async directory => {
    const input = { harness: "codex" as const, cwd: directory, prompt: "x" };
    const notInstalled = fakeRuntime(exits(1, "No application knows how to open URL codex://threads/new?... (Error Domain=NSOSStatusErrorDomain Code=-10814)"));
    assert.deepEqual(await startInApp(input, allowAll, notInstalled.value), { ok: false, harness: "codex", code: "app_not_installed" });
    const failed = fakeRuntime(exits(1, "something else"));
    assert.deepEqual(await startInApp(input, allowAll, failed.value), { ok: false, harness: "codex", code: "failed" });
    const hung = fakeRuntime(() => undefined, { timeoutMs: 30 });
    assert.deepEqual(await startInApp(input, allowAll, hung.value), { ok: false, harness: "codex", code: "timeout" });
    assert.equal(hung.terminated.length, 1, "the run is ended");
    const spawnError = fakeRuntime(child => child.emit("error", Object.assign(new Error("spawn"), { code: "ENOENT" })));
    assert.deepEqual(await startInApp(input, allowAll, spawnError.value), { ok: false, harness: "codex", code: "failed" });
    const throwing = fakeRuntime(exits(0), { spawn: () => { throw new Error("cannot spawn"); } });
    assert.deepEqual(await startInApp(input, allowAll, throwing.value), { ok: false, harness: "codex", code: "failed" });
  });
});

const agentContexts = [
  { requestId: "r1", agentId: "12", taskId: "r1" },
  { requestId: "r2", eventRunId: "345", taskId: "345" },
  { requestId: "r3", taskId: "agent-task-9" }
];

test("the tools refuse agent runs before anything else, and no audit record carries the folder or the prompt", async () => {
  await withTemp(async directory => {
    const audit: any[] = [];
    const run = fakeRuntime(exits(0));
    const asked: string[] = [];
    const options = { audit: { record: (event: any) => audit.push(event) }, allowedFolder: (cwd: string) => { asked.push(cwd); return true; }, runtime: run.value, sessionRuntime: { homeDirectory: directory, env: {}, platform: "darwin" as const } };
    const start = startInAppToolDefinition(options);
    const session = appSessionToolDefinition(options);
    assert.equal(start.name, START_IN_APP_TOOL);
    assert.equal(session.name, APP_SESSION_TOOL);
    assert.equal(start.requiresLease, false);
    assert.deepEqual(Object.keys((start.inputSchema as any).properties), ["harness", "cwd", "prompt"]);
    assert.deepEqual(Object.keys((session.inputSchema as any).properties), ["harness", "cwd", "since"]);
    assert.equal((start.inputSchema as any).additionalProperties, false);
    assert.match(start.description, /refused for agent runs/);

    const startArgs = { harness: "codex", cwd: directory, prompt: `${MARKER} ${HOSTILE}` };
    for (const context of agentContexts) {
      await assert.rejects(Promise.resolve(start.handler(startArgs, context)), (error: any) => error.errorCode === "approval_denied" && !error.message.includes(MARKER));
      await assert.rejects(Promise.resolve(session.handler({ harness: "codex", cwd: directory, since: "2026-11-30T10:00:00Z" }, context)), (error: any) => error.errorCode === "approval_denied");
    }
    assert.equal(run.calls.length, 0, "nothing spawned");
    assert.deepEqual(asked, [], "not even the folder policy was asked");

    const server = { requestId: "server-1", taskId: "server-1" };
    await assert.rejects(Promise.resolve(start.handler({ ...startArgs, cwd: "relative" }, server)), (error: any) => error.errorCode === "invalid_arguments");
    assert.deepEqual(await start.handler(startArgs, server), { ok: true, harness: "codex", opened: "app" });
    assert.deepEqual(await session.handler({ harness: "claude-code", cwd: directory, since: "2026-11-30T10:00:00Z" }, server), { ok: true, harness: "claude-code", found: false, session_id: null, started_at: null, last_activity_at: null });

    const text = JSON.stringify(audit);
    assert.equal(text.includes(MARKER), false, "no prompt in the audit");
    assert.equal(text.includes(directory), false, "no folder in the audit");
    assert.deepEqual(audit.map(event => [event.event, event.metadata]), [
      ...agentContexts.flatMap(() => [
        ["coding_agent_start_in_app", { harness: "codex", ok: false, code: null, refused: "agent_run" }],
        ["coding_agent_app_session", { harness: "codex", ok: false, code: null, refused: "agent_run" }]
      ]),
      ["coding_agent_start_in_app", { harness: "codex", ok: false, code: null, refused: "invalid_arguments" }],
      ["coding_agent_start_in_app", { harness: "codex", ok: true, code: null }],
      ["coding_agent_app_session", { harness: "claude-code", ok: true, found: false }]
    ]);

    assert.deepEqual(auditedToolArguments(START_IN_APP_TOOL, startArgs), { harness: "codex" });
    assert.deepEqual(auditedToolArguments(APP_SESSION_TOOL, { harness: "nope", cwd: directory }), { harness: null });
    assert.deepEqual(auditedToolArguments("coding_agent.get_status", { task_id: "t" }), { task_id: "t" });

    const status = { name: "coding_agent.get_status" as const, description: "", handler: async () => ({}) };
    assert.deepEqual(withStartInAppTools([status], options).map(definition => definition.name), ["coding_agent.get_status", START_IN_APP_TOOL, APP_SESSION_TOOL]);
    assert.deepEqual(withStartInAppTools([], options), []);
  });
});

// ---------------------------------------------------------------------------
// Finding the session

const SINCE = "2026-11-30T10:00:00Z";
const SINCE_MS = Date.parse(SINCE);
const ids = {
  early: "01a2285b-a730-7bf0-bc51-40873a729d6a",
  first: "01a2285b-0000-7000-8000-000000000001",
  second: "01a2285b-0000-7000-8000-000000000002",
  subagent: "01a2285b-0000-7000-8000-000000000003",
  other: "01a2285b-0000-7000-8000-000000000004",
  long: "01a2285b-0000-7000-8000-000000000005"
};

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

/** A Codex rollout file as the app writes it: the session meta on line one, the conversation after it. */
async function codexRollout(home: string, id: string, began: number, cwd: string, options: { modified?: number; subagentOf?: string; instructions?: string } = {}): Promise<string> {
  const local = new Date(began);
  const folder = path.join(home, ".codex", "sessions", String(local.getFullYear()), pad(local.getMonth() + 1), pad(local.getDate()));
  await mkdir(folder, { recursive: true });
  const stamp = `${local.getFullYear()}-${pad(local.getMonth() + 1)}-${pad(local.getDate())}T${pad(local.getHours())}-${pad(local.getMinutes())}-${pad(local.getSeconds())}`;
  const file = path.join(folder, `rollout-${stamp}-${id}.jsonl`);
  const payload: Record<string, unknown> = {
    creator_user_id: "u",
    session_id: options.subagentOf ?? id,
    id,
    ...(options.subagentOf ? { parent_thread_id: options.subagentOf } : {}),
    timestamp: new Date(began).toISOString(),
    cwd,
    originator: "Codex Desktop",
    source: options.subagentOf ? { subagent: { thread_spawn: { parent_thread_id: options.subagentOf } } } : "vscode",
    base_instructions: { text: options.instructions ?? `instructions ${CONTENT}` },
    git: { branch: CONTENT }
  };
  const lines = [
    JSON.stringify({ timestamp: new Date(began).toISOString(), type: "session_meta", payload }),
    JSON.stringify({ type: "response_item", payload: { role: "user", content: `${CONTENT} ${HOSTILE}` } })
  ];
  await writeFile(file, `${lines.join("\n")}\n`);
  const modified = (options.modified ?? began) / 1000;
  await utimes(file, modified, modified);
  return file;
}

function sessionRuntime(home: string, overrides: Partial<AppSessionRuntime> = {}): Partial<AppSessionRuntime> {
  return { homeDirectory: home, env: {}, platform: process.platform === "win32" ? "win32" : "darwin", ...overrides };
}

test("app_session input: exactly harness, cwd and since (ISO 8601 with a zone)", () => {
  for (const since of ["2026-11-30T10:00:00Z", "2026-11-30T10:00:00.123456+00:00", "2026-11-30T15:00:00+0500", "2026-11-30T10:00Z"]) {
    assert.equal(parseAppSessionInput({ harness: "codex", cwd: "/p", since }, "darwin").sinceMs, SINCE_MS + (since === "2026-11-30T10:00:00.123456+00:00" ? 123 : 0), since);
  }
  for (const args of [
    { harness: "codex", cwd: "/p", since: `yesterday ${MARKER}` },
    { harness: "codex", cwd: "/p", since: "2026-11-30T10:00:00" },
    { harness: "codex", cwd: "/p", since: 1764496800000 },
    { harness: "codex", cwd: "/p", since: SINCE, [MARKER]: true },
    { harness: "codex", cwd: `p/${MARKER}`, since: SINCE },
    { harness: MARKER, cwd: "/p", since: SINCE }
  ]) {
    const { code, message } = refusal(() => parseAppSessionInput(args, "darwin"));
    assert.equal(code, "invalid_arguments");
    assert.equal(message.includes(MARKER), false);
  }
});

test("Codex: the earliest session of the folder since the time, the newest change of its files, subagents and other folders aside", async () => {
  await withTemp(async home => {
    const project = path.join(home, "work", "Проект & co");
    await mkdir(project, { recursive: true });
    const elsewhere = path.join(home, "work", "other");
    await mkdir(elsewhere, { recursive: true });
    await codexRollout(home, ids.early, SINCE_MS - 61_000, project, { modified: SINCE_MS + 500_000 });
    await codexRollout(home, ids.first, SINCE_MS - 30_000, project, { modified: SINCE_MS + 100_000 });
    await codexRollout(home, ids.second, SINCE_MS + 20_000, `${project}/`, { modified: SINCE_MS + 200_000 });
    await codexRollout(home, ids.subagent, SINCE_MS + 40_000, project, { modified: SINCE_MS + 300_000, subagentOf: ids.first });
    await codexRollout(home, ids.other, SINCE_MS + 1_000, elsewhere, { modified: SINCE_MS + 900_000 });
    const input = parseAppSessionInput({ harness: "codex", cwd: project, since: SINCE }, "darwin");
    const result = await findAppSession(input, sessionRuntime(home));
    assert.deepEqual(result, {
      ok: true,
      harness: "codex",
      found: true,
      session_id: ids.first,
      started_at: new Date(SINCE_MS - 30_000).toISOString(),
      last_activity_at: new Date(SINCE_MS + 300_000).toISOString()
    });
    assert.equal(JSON.stringify(result).includes(CONTENT), false);

    // The folder through a symbolic link, and in another case on macOS and Windows.
    const link = path.join(home, "link-to-project");
    await symlink(project, link);
    assert.equal((await findAppSession({ ...input, cwd: link }, sessionRuntime(home)) as any).session_id, ids.first);
    if (process.platform === "darwin") {
      assert.equal((await findAppSession({ ...input, cwd: project.toUpperCase() }, sessionRuntime(home)) as any).session_id, ids.first);
    }

    // Later `since`: the first session is before it.
    const later = await findAppSession({ ...input, sinceMs: SINCE_MS + 60_000 }, sessionRuntime(home));
    assert.equal((later as any).session_id, ids.second);

    // At most maxFiles candidates, the newest by name: the oldest is left out.
    const capped = await findAppSession(input, sessionRuntime(home, { maxFiles: 3 }));
    assert.equal((capped as any).session_id, ids.second);

    // Nothing for another folder, a folder without sessions, or no Codex home.
    assert.equal((await findAppSession({ ...input, cwd: path.join(home, "work") }, sessionRuntime(home)) as any).found, false);
    assert.deepEqual(await findAppSession(input, sessionRuntime(path.join(home, "nobody"))), { ok: true, harness: "codex", found: false, session_id: null, started_at: null, last_activity_at: null });
    // CODEX_HOME, when set, is where the sessions are.
    assert.equal((await findAppSession(input, sessionRuntime(path.join(home, "nobody"), { env: { CODEX_HOME: path.join(home, ".codex") } })) as any).session_id, ids.first);
  });
});

test("Codex: a first line longer than 64 KB is read only up to 64 KB and still gives the id and the folder", async () => {
  await withTemp(async home => {
    const project = path.join(home, "proj");
    await mkdir(project);
    const file = await codexRollout(home, ids.long, SINCE_MS + 5_000, project, { instructions: `${CONTENT}${"x".repeat(200_000)}`, modified: SINCE_MS + 10_000 });
    assert.ok((await lstat(file)).size > 200_000);
    const result = await findAppSession(parseAppSessionInput({ harness: "codex", cwd: project, since: SINCE }, "darwin"), sessionRuntime(home));
    assert.equal((result as any).session_id, ids.long);
    assert.equal((result as any).started_at, new Date(SINCE_MS + 5_000).toISOString());
    // The parser on its own: a cut first line, a complete one, junk.
    const line = JSON.stringify({ timestamp: SINCE, type: "session_meta", payload: { session_id: ids.long, id: ids.long, timestamp: SINCE, cwd: "/a \"quoted\" \\ path", source: "vscode", base_instructions: { text: "y".repeat(100) } } });
    assert.deepEqual(codexSessionMeta(Buffer.from(line.slice(0, line.length - 20))), { id: ids.long, cwd: "/a \"quoted\" \\ path", began: SINCE_MS, main: true });
    assert.deepEqual(codexSessionMeta(Buffer.from(`${line}\n{"next":1}`)), { id: ids.long, cwd: "/a \"quoted\" \\ path", began: SINCE_MS, main: true });
    assert.equal(codexSessionMeta(Buffer.from(`{"type":"response_item"}\n`)), null);
    assert.equal(codexSessionMeta(Buffer.from("not json\n")), null);
    const subagent = JSON.stringify({ type: "session_meta", payload: { session_id: ids.first, id: ids.subagent, parent_thread_id: ids.first, timestamp: SINCE, cwd: "/a", source: { subagent: {} } } });
    assert.equal(codexSessionMeta(Buffer.from(subagent))?.main, false);
    assert.equal(codexSessionMeta(Buffer.from(subagent.slice(0, -5)))?.main, false);
  });
});

test("Claude Code: the folder name rule, character for character", () => {
  assert.equal(claudeProjectFolderName("/Users/me/Projects/clero_back"), "-Users-me-Projects-clero-back");
  assert.equal(claudeProjectFolderName("C:\\Users\\me\\proj.v2"), "C--Users-me-proj-v2");
  assert.equal(claudeProjectFolderName("/tmp/Проект 😀"), "-tmp-" + "-".repeat(6) + "-" + "--", "each UTF-16 unit that is not A-Z a-z 0-9 is one -");
  const long = "/Users/me/" + "deep/".repeat(60) + "proj";
  const name = claudeProjectFolderName(long);
  let hash = 0;
  for (const unit of long.split("")) hash = (hash * 31 + unit.charCodeAt(0)) | 0;
  assert.equal(name, `${long.replace(/[^a-zA-Z0-9]/g, "-").slice(0, 200)}-${Math.abs(hash).toString(36)}`);
  // Java's String.hashCode, which the rule uses: "hello world" is 1794106052.
  let known = 0;
  for (const unit of "hello world") known = ((known << 5) - known + unit.charCodeAt(0)) | 0;
  assert.equal(known, 1794106052);
  assert.equal(comparableFolder("/Users/Me/Proj/", "darwin"), "/users/me/proj");
  assert.equal(comparableFolder("C:/Users/Me/Proj\\", "win32"), "c:\\users\\me\\proj");
  assert.equal(comparableFolder("/Users/Me/Proj/", "linux"), "/Users/Me/Proj");
});

test("Claude Code: the earliest session file of the folder (or a worktree the app made in it) since the time, by names and times only", async () => {
  await withTemp(async home => {
    const project = path.join(home, "proj");
    await mkdir(project);
    const projects = path.join(home, ".claude", "projects");
    const own = path.join(projects, claudeProjectFolderName(project));
    const worktree = path.join(projects, `${claudeProjectFolderName(project)}--claude-worktrees-brave-otter`);
    const lookalike = path.join(projects, `${claudeProjectFolderName(project)}-extra`);
    for (const folder of [own, worktree, lookalike, path.join(own, ids.first, "subagents")]) await mkdir(folder, { recursive: true });
    const now = Math.floor(Date.now() / 1000) * 1000; // whole seconds: utimes keeps them exactly
    const since = new Date(now - 30_000).toISOString();
    const write = async (file: string, modified: number) => {
      await writeFile(file, `{"type":"user","message":"${CONTENT}"}\n`);
      await utimes(file, modified / 1000, modified / 1000);
    };
    await write(path.join(own, `${ids.first}.jsonl`), now + 1_000);
    await new Promise(resolve => setTimeout(resolve, 30));
    await write(path.join(own, `${ids.second.toUpperCase()}.jsonl`), now + 2_000);
    await write(path.join(worktree, `${ids.other}.jsonl`), now + 5_000);
    await write(path.join(lookalike, `${ids.long}.jsonl`), now + 9_000);
    await write(path.join(own, ids.first, "subagents", "agent-a1.jsonl"), now + 9_000);
    await write(path.join(own, "notes.jsonl"), now + 9_000);
    await writeFile(path.join(own, `${ids.subagent}.jsonl`), "");
    const input = parseAppSessionInput({ harness: "claude-code", cwd: project, since }, "darwin");
    const result: any = await findAppSession(input, sessionRuntime(home));
    assert.equal(result.ok, true);
    assert.equal(result.found, true);
    assert.equal(result.session_id, ids.first);
    assert.equal(result.last_activity_at, new Date(now + 5_000).toISOString(), "the worktree session counts; the look-alike folder, subagents and other names do not");
    assert.ok(Date.parse(result.started_at) >= now - 5_000);
    assert.equal(JSON.stringify(result).includes(CONTENT), false);

    // An old file of the folder (began long before) is not the task's, even when changed since.
    const old = path.join(own, `${ids.early}.jsonl`);
    await write(old, now - 3_600_000);
    await utimes(old, (now + 7_000) / 1000, (now + 7_000) / 1000);
    const info = await lstat(old);
    if (info.birthtimeMs > 0 && info.birthtimeMs < now - 90_000) {
      const again: any = await findAppSession(input, sessionRuntime(home));
      assert.equal(again.session_id, ids.first, "the old file is not chosen");
      assert.equal(again.last_activity_at, new Date(now + 5_000).toISOString(), "nor counted");
    }

    // CLAUDE_CONFIG_DIR, when set, is where the projects are.
    assert.equal(((await findAppSession(input, sessionRuntime(path.join(home, "nobody"), { env: { CLAUDE_CONFIG_DIR: path.join(home, ".claude") } }))) as any).session_id, ids.first);
    assert.equal(((await findAppSession({ ...input, cwd: path.join(home, "elsewhere") }, sessionRuntime(home))) as any).found, false);
  });
});

test("the lookup is bounded in time: past it the answer is timeout", async () => {
  await withTemp(async home => {
    const project = path.join(home, "proj");
    await mkdir(project);
    await codexRollout(home, ids.first, SINCE_MS + 1_000, project);
    let clock = 0;
    const input = parseAppSessionInput({ harness: "codex", cwd: project, since: SINCE }, "darwin");
    assert.deepEqual(await findAppSession(input, sessionRuntime(home, { now: () => (clock += 2_000) })), { ok: false, harness: "codex", code: "timeout" });
  });
});
