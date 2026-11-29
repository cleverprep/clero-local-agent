import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { lookupDesktopApp } from "@clero-local-agent/coding-agents";
import type { JsonObject } from "@clero-local-agent/protocol";
import { LocalRuntimeDaemon, type LocalRuntimeCapabilityOptions } from "../src/daemon.ts";

// The detect_coding_agents control action, end to end through the daemon's
// message handling. Fake CLIs are real executable shell scripts that record
// their arguments and print a fake key, token and email on every stream.

// Credential-shaped test values are joined at runtime so that no literal in this
// file looks like a real token to a secret scanner.
const fake = (...parts: string[]) => parts.join("");

// Every fake is a symlink to one shared launcher that sources the fake's own
// script: macOS scans each new executable before its first run, and a scan per
// fake slowed other test files running at the same time.
let launcher: Promise<string> | undefined;
function sharedLauncher(): Promise<string> {
  launcher ??= (async () => {
    const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), "clero-fake-cli-")));
    const file = path.join(directory, "launcher");
    await writeFile(file, '#!/bin/sh\n. "$0.sh"\n');
    await chmod(file, 0o755);
    return file;
  })();
  return launcher;
}
after(async () => {
  if (launcher) await rm(path.dirname(await launcher), { recursive: true, force: true });
});

type FakeReply = { stdout?: string; stderr?: string; code?: number; before?: string };

async function writeFakeCli(directory: string, name: string, replies: Record<string, FakeReply>) {
  const file = path.join(directory, name);
  await mkdir(path.dirname(file), { recursive: true });
  const argvFile = `${file}.argv`;
  let script = `#!/bin/sh\nprintf '%s\\n' "$*" >> '${argvFile}'\ncase "$*" in\n`;
  let index = 0;
  for (const [argv, reply] of Object.entries(replies)) {
    const stdoutFile = `${file}.${index}.out`;
    const stderrFile = `${file}.${index}.err`;
    index += 1;
    await writeFile(stdoutFile, reply.stdout ?? "");
    await writeFile(stderrFile, reply.stderr ?? "");
    script += `  '${argv}')\n    ${reply.before ?? ":"}\n    cat '${stdoutFile}'\n    cat '${stderrFile}' >&2\n    exit ${reply.code ?? 0}\n    ;;\n`;
  }
  script += "esac\necho 'Starting a new session with your prompt'\nexit 0\n";
  await writeFile(`${file}.sh`, script);
  await symlink(await sharedLauncher(), file);
  return {
    path: file,
    runs: async () => {
      try {
        return (await readFile(argvFile, "utf8")).split("\n").filter(Boolean);
      } catch {
        return [];
      }
    }
  };
}

const SKIPPED = { version: "skipped", sign_in: "skipped", models: "skipped" };

const SECRETS = [
  fake("s", "k-", "test-", "SECRETKEY1234567890"),
  fake("e", "yJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9", ".", "e", "yJzdWIiOiJ1c2VyLTEyMyJ9", ".", "c2lnbmF0dXJlLXNlY3JldC12YWx1ZQ"),
  "user@example.com"
];
const SECRET_LINES = `API key: ${SECRETS[0]}\ntoken ${SECRETS[1]}\nLogged in as ${SECRETS[2]}\n${SECRETS[0]}\n${SECRETS[1]}\n${SECRETS[2]}\n`;

async function writeFakeHarnesses(directory: string) {
  return {
    codex: await writeFakeCli(directory, "fakes/codex", {
      "--version": { stdout: `codex-cli 0.167.0\n${SECRET_LINES}`, stderr: SECRET_LINES },
      "--help": { stdout: `Commands:\n  login             Manage login\n${SECRET_LINES}`, stderr: SECRET_LINES },
      "login status": { stdout: `Logged in using an API key - ${SECRETS[0]}\n${SECRET_LINES}`, stderr: SECRET_LINES }
    }),
    claude: await writeFakeCli(directory, "fakes/claude", {
      "--version": { stdout: `2.1.332 (Claude Code)\n${SECRET_LINES}`, stderr: SECRET_LINES },
      "--help": { stdout: `Commands:\n  auth                                  Manage authentication\n${SECRET_LINES}`, stderr: SECRET_LINES },
      "auth status --json": {
        stdout: `${JSON.stringify({ loggedIn: false, authMethod: "none", apiProvider: "firstParty", email: SECRETS[2], orgName: "Example Org", apiKey: SECRETS[0], token: SECRETS[1] })}\n`,
        stderr: SECRET_LINES,
        code: 1
      }
    }),
    antigravity: await writeFakeCli(directory, "fakes/agy", {
      "--version": { stdout: `1.5.18\n${SECRET_LINES}`, stderr: SECRET_LINES },
      "--help": { stdout: `Available subcommands:\n  models          List available models\n${SECRET_LINES}`, stderr: SECRET_LINES },
      models: { stdout: `Fetching available models...\ngemini-4-neon-high\tGemini 4 Neon (High)\n${SECRET_LINES}`, stderr: SECRET_LINES }
    }),
    cursor: await writeFakeCli(directory, "fakes/cursor-agent", {
      "--version": { stdout: `2025.09.18-7ae6800\n${SECRET_LINES}`, stderr: SECRET_LINES },
      "--help": { stdout: `Commands:\n  status                       Check authentication status\n  update|upgrade               Update Cursor Agent\n${SECRET_LINES}`, stderr: SECRET_LINES },
      status: { stdout: `\u001b[2K\u001b[G\n ✓ Logged in as ${SECRETS[2]}\n${SECRET_LINES}`, stderr: SECRET_LINES }
    })
  };
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function readPid(file: string): Promise<number> {
  const until = Date.now() + 10_000;
  while (Date.now() < until) {
    const pid = Number.parseInt((await readFile(file, "utf8").catch(() => "")).trim(), 10);
    if (pid > 0) return pid;
    await sleep(10);
  }
  throw new Error(`no pid in ${file}`);
}

async function withDirectory(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), "clero-daemon-harness-detection-")));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function recordingDaemon(directory: string, options: {
  codex: NonNullable<LocalRuntimeCapabilityOptions["codex"]>;
  configuration?: () => JsonObject | Promise<JsonObject>;
}) {
  const logs: unknown[] = [];
  const audit: unknown[] = [];
  const sent: any[] = [];
  const record = (level: string) => (...args: unknown[]) => { logs.push([level, ...args]); };
  const daemon = new LocalRuntimeDaemon({
    wsUrl: "wss://example.invalid/runtime",
    token: "synthetic",
    allowedDirectories: [directory],
    logger: { debug: record("debug"), info: record("info"), warn: record("warn"), error: record("error") },
    auditLogger: { record: event => { audit.push(event); } },
    interactiveApprovals: false,
    ...(options.configuration
      ? { codingAgentConfiguration: { get: options.configuration, set: async (config: JsonObject) => config } }
      : {}),
    capabilities: { browser: { enabled: false }, codex: options.codex }
  });
  const runtime = daemon as any;
  runtime.sendHeartbeat = () => undefined;
  runtime.websocket.send = (message: unknown) => { sent.push(message); };
  const deliver = async (message: JsonObject) => {
    const before = sent.length;
    await runtime.handleMessage(message);
    assert.equal(sent.length, before + 1, "one answer per message");
    return sent[sent.length - 1];
  };
  return { daemon, runtime, deliver, logs, audit, sent };
}

test("detect_coding_agents answers the report for the stored configuration, ignoring its arguments, and writes one audit record", async () => {
  await withDirectory(async directory => {
    const fakes = await writeFakeHarnesses(directory);
    const missing = path.join(directory, "missing", "agent");
    const configuration = (): JsonObject => ({
      enabled: true,
      provider: "codex",
      providers: ["codex", "antigravity"],
      command: fakes.codex.path,
      claude_command: fakes.claude.path,
      antigravity_command: fakes.antigravity.path,
      cursor_command: missing
    });
    const { deliver, logs, audit, sent } = recordingDaemon(directory, {
      // The capability options name other commands: the stored configuration wins.
      codex: { enabled: true, provider: "codex", providers: ["codex"], command: path.join(directory, "other", "codex"), cursorCommand: fakes.cursor.path },
      configuration
    });
    const answer = await deliver({
      type: "control_request",
      request_id: "detect-1",
      action: "detect_coding_agents",
      arguments: { command: "/bin/echo", cursor_command: fakes.cursor.path, args: ["--version"] }
    });
    assert.equal(answer.type, "control_result");
    assert.equal(answer.request_id, "detect-1");
    assert.equal(answer.status, "ok");
    const result = answer.result;
    assert.deepEqual(Object.keys(result), ["report_version", "detected_at", "platform", "harnesses"]);
    assert.equal(result.report_version, 1);
    assert.match(result.detected_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    assert.equal(result.platform, process.platform);
    assert.deepEqual(result.harnesses.map((item: any) => item.provider), ["codex", "claude-code", "antigravity", "cursor"]);
    for (const item of result.harnesses) {
      assert.deepEqual(Object.keys(item), ["provider", "enabled", "installed", "command", "path", "version", "sign_in", "models", "checks", "desktop_app"]);
      assert.deepEqual(Object.keys(item.checks), ["version", "sign_in", "models"]);
    }
    // The daemon looks at this computer's own applications.
    const apps = { codex: await lookupDesktopApp("codex"), claude: await lookupDesktopApp("claude-code") };
    assert.deepEqual(result.harnesses[0], {
      provider: "codex", enabled: true, installed: true, command: fakes.codex.path, path: fakes.codex.path,
      version: "0.167.0", sign_in: "signed_in", models: null,
      checks: { version: "ok", sign_in: "ok", models: "unsupported" }, desktop_app: apps.codex
    });
    assert.deepEqual(result.harnesses[1], {
      provider: "claude-code", enabled: false, installed: true, command: fakes.claude.path, path: fakes.claude.path,
      version: null, sign_in: "unknown", models: null, checks: SKIPPED, desktop_app: apps.claude
    });
    assert.deepEqual(await fakes.claude.runs(), [], "a harness that is not enabled is not run");
    assert.deepEqual(result.harnesses[2], {
      provider: "antigravity", enabled: true, installed: true, command: fakes.antigravity.path, path: fakes.antigravity.path,
      version: "1.5.18", sign_in: "unknown", models: [{ id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" }],
      checks: { version: "ok", sign_in: "unsupported", models: "ok" }, desktop_app: "unknown"
    });
    assert.deepEqual(result.harnesses[3], {
      provider: "cursor", enabled: false, installed: false, command: missing, path: null,
      version: null, sign_in: "unknown", models: null, checks: SKIPPED, desktop_app: "unknown"
    });
    assert.deepEqual(await fakes.cursor.runs(), [], "the request's arguments named a command; it never ran");

    const records = audit.filter((event: any) => event.event === "coding_harness_detection");
    assert.equal(records.length, 1);
    const record = records[0] as any;
    assert.equal(record.requestId, "detect-1");
    assert.match(record.at, /^\d{4}-\d\d-\d\dT/);
    assert.deepEqual(record.metadata, {
      probed: [
        { provider: "codex", path: fakes.codex.path, checks: { version: "ok", sign_in: "ok", models: "unsupported" } },
        { provider: "antigravity", path: fakes.antigravity.path, checks: { version: "ok", sign_in: "unsupported", models: "ok" } }
      ]
    });
    for (const [name, output] of [["answer", sent], ["audit record", records], ["audit log", audit], ["log", logs]] as const) {
      const serialized = JSON.stringify(output);
      for (const secret of [...SECRETS, "SECRETKEY", "Example Org"]) {
        assert.equal(serialized.includes(secret), false, `${secret} reached the ${name}`);
      }
    }
  });
});

test("without a stored configuration detection uses the capability options' commands, and runs nothing while coding is off", async () => {
  await withDirectory(async directory => {
    const fakes = await writeFakeHarnesses(directory);
    const codex = {
      enabled: true,
      provider: "cursor" as const,
      providers: ["cursor" as const, "codex" as const],
      command: fakes.codex.path,
      claudeCommand: "./relative/claude",
      antigravityCommand: path.join(directory, "missing", "agy"),
      cursorCommand: fakes.cursor.path
    };
    const { deliver, audit } = recordingDaemon(directory, { codex });
    const answer = await deliver({ type: "control_request", request_id: "detect-2", action: "detect_coding_agents" });
    assert.equal(answer.status, "ok");
    const [codexEntry, claude, antigravity, cursor] = answer.result.harnesses;
    assert.deepEqual([codexEntry.enabled, claude.enabled, antigravity.enabled, cursor.enabled], [true, false, false, true]);
    assert.equal(codexEntry.version, "0.167.0");
    assert.equal(claude.installed, null);
    assert.deepEqual(claude.checks, SKIPPED);
    assert.equal(antigravity.installed, false);
    assert.deepEqual(cursor, {
      provider: "cursor", enabled: true, installed: true, command: fakes.cursor.path, path: fakes.cursor.path,
      version: "2025.09.18-7ae6800", sign_in: "signed_in", models: null,
      checks: { version: "ok", sign_in: "ok", models: "unsupported" }, desktop_app: "unknown"
    });
    assert.deepEqual(await fakes.cursor.runs(), ["--version", "--help", "status"], "the help gate kept models from running");
    assert.deepEqual((audit[audit.length - 1] as any).metadata.probed.map((item: any) => item.provider), ["codex", "cursor"]);

    const off = recordingDaemon(directory, { codex: { ...codex, enabled: false } });
    const offAnswer = await off.deliver({ type: "control_request", request_id: "detect-off", action: "detect_coding_agents" });
    assert.deepEqual(offAnswer.result.harnesses.map((item: any) => item.enabled), [false, false, false, false]);
    assert.deepEqual(offAnswer.result.harnesses.map((item: any) => item.checks), [SKIPPED, SKIPPED, SKIPPED, SKIPPED]);
    assert.equal(offAnswer.result.harnesses[0].installed, true);
    assert.equal((await fakes.codex.runs()).length, 3, "coding off: nothing more ran");
    assert.deepEqual((off.audit[0] as any).metadata, { probed: [] });
  });
});

test("a failure answers tool_failed with a fixed message", async () => {
  await withDirectory(async directory => {
    const { deliver, logs, audit } = recordingDaemon(directory, {
      codex: { enabled: true, provider: "codex" },
      configuration: () => { throw new Error(`config unreadable: ${SECRETS[0]}`); }
    });
    const answer = await deliver({ type: "control_request", request_id: "detect-3", action: "detect_coding_agents", arguments: {} });
    assert.deepEqual(JSON.parse(JSON.stringify(answer)), {
      type: "control_result",
      request_id: "detect-3",
      status: "error",
      error_code: "tool_failed",
      message: "Harness detection failed."
    });
    assert.equal(JSON.stringify([logs, audit]).includes(SECRETS[0]), false);
  });
});

test("detection is a control action only: unknown actions answer unknown_message, tool calls of that name unknown_tool", async () => {
  await withDirectory(async directory => {
    const { runtime, deliver } = recordingDaemon(directory, {
      codex: { enabled: true, provider: "codex", command: path.join(directory, "missing", "codex") }
    });
    const unknown = await deliver({ type: "control_request", request_id: "c-1", action: "detect_coding_agents_v2", arguments: {} });
    assert.equal(unknown.status, "error");
    assert.equal(unknown.error_code, "unknown_message");

    const toolNames: string[] = runtime.registry.capabilities().map((capability: any) => capability.name);
    assert.equal(toolNames.includes("coding_agent.start_task"), true, "coding tools are registered");
    for (const name of ["detect_coding_agents", "coding_agent.detect"]) {
      assert.equal(toolNames.includes(name), false, `${name} is not a tool`);
      assert.equal(runtime.registry.has(name), false);
      const answer = await deliver({ type: "tool_call", request_id: `t-${name}`, tool: name, arguments: {} });
      assert.equal(answer.type, "tool_result");
      assert.equal(answer.status, "error");
      assert.equal(answer.error_code, "unknown_tool");
    }
  });
});

test("a running detection does not hold up queued messages, and back-to-back detections are both answered", async () => {
  await withDirectory(async directory => {
    const missing = path.join(directory, "missing", "x");
    const codex = await writeFakeCli(directory, "slow/codex", {
      // Slow, but under the real five-second version limit.
      "--version": { before: "sleep 1.5", stdout: "codex-cli 0.167.0\n" },
      "--help": { stdout: "Commands:\n  login             Manage login\n" },
      "login status": { stdout: "Logged in using ChatGPT\n" }
    });
    const { runtime, sent } = recordingDaemon(directory, {
      codex: {
        enabled: true,
        provider: "codex",
        command: codex.path,
        claudeCommand: missing,
        antigravityCommand: missing,
        cursorCommand: missing
      }
    });
    const started = Date.now();
    runtime.enqueueMessage({ type: "control_request", request_id: "detect-a", action: "detect_coding_agents", arguments: {} });
    runtime.enqueueMessage({ type: "control_request", request_id: "detect-b", action: "detect_coding_agents", arguments: {} });
    runtime.enqueueMessage({ type: "control_request", request_id: "capabilities", action: "list_capabilities", arguments: {} });
    runtime.enqueueMessage({ type: "tool_call", request_id: "tool", tool: "no_such_tool", arguments: {} });
    const answered = (id: string) => sent.findIndex((message: any) => message.request_id === id);
    const until = Date.now() + 15_000;
    while (["detect-a", "detect-b", "capabilities", "tool"].some(id => answered(id) < 0) && Date.now() < until) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    for (const id of ["detect-a", "detect-b", "capabilities", "tool"]) {
      assert.ok(answered(id) >= 0, `${id} was answered`);
    }
    assert.ok(Date.now() - started >= 1_500, "the detection really waited on the slow CLI");
    for (const queued of ["capabilities", "tool"]) {
      for (const detection of ["detect-a", "detect-b"]) {
        assert.ok(answered(queued) < answered(detection), `${queued} answered before ${detection}`);
      }
    }
    assert.equal(sent[answered("capabilities")].status, "ok");
    assert.equal(sent[answered("tool")].error_code, "unknown_tool");
    for (const id of ["detect-a", "detect-b"]) {
      const answer = sent[answered(id)];
      assert.equal(answer.type, "control_result");
      assert.equal(answer.status, "ok");
      assert.equal(answer.result.harnesses[0].version, "0.167.0");
      assert.equal(answer.result.harnesses[0].sign_in, "signed_in");
    }
    assert.deepEqual(await codex.runs(), ["--version", "--help", "login status"], "the two requests shared one run");
  });
});

test("stopping the daemon ends a running detection's probes and still answers it", async () => {
  await withDirectory(async directory => {
    const missing = path.join(directory, "missing", "x");
    const pidFile = path.join(directory, "codex.pid");
    const codex = await writeFakeCli(directory, "stop/codex", {
      "--version": { before: `echo $$ > '${pidFile}'\n    exec sleep 60` }
    });
    const { runtime, daemon, sent } = recordingDaemon(directory, {
      codex: { enabled: true, provider: "codex", command: codex.path, claudeCommand: missing, antigravityCommand: missing, cursorCommand: missing }
    });
    runtime.enqueueMessage({ type: "control_request", request_id: "detect-stop", action: "detect_coding_agents", arguments: {} });
    const pid = await readPid(pidFile);
    assert.equal(alive(pid), true);
    await daemon.stop();
    const until = Date.now() + 5_000;
    while ((alive(pid) || !sent.some((message: any) => message.request_id === "detect-stop")) && Date.now() < until) {
      await sleep(20);
    }
    assert.equal(alive(pid), false, "the probe is gone");
    const answer = sent.find((message: any) => message.request_id === "detect-stop");
    assert.ok(answer, "the detection settled and was answered");
    assert.equal(answer.result.harnesses[0].checks.version, "timeout");
  });
});

test("a daemon stopped while detection awaits its configuration starts nothing and answers tool_failed", async () => {
  await withDirectory(async directory => {
    const missing = path.join(directory, "missing", "x");
    const codex = await writeFakeCli(directory, "await/codex", { "--version": { stdout: "codex-cli 0.167.0\n" } });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const { runtime, daemon, sent } = recordingDaemon(directory, {
      codex: { enabled: true, provider: "codex" },
      configuration: async () => {
        await gate;
        return { enabled: true, provider: "codex", providers: ["codex"], command: codex.path, claude_command: missing, antigravity_command: missing, cursor_command: missing };
      }
    });
    runtime.enqueueMessage({ type: "control_request", request_id: "detect-late", action: "detect_coding_agents", arguments: {} });
    await sleep(50);
    await daemon.stop();
    release();
    const until = Date.now() + 5_000;
    while (!sent.some((message: any) => message.request_id === "detect-late") && Date.now() < until) await sleep(20);
    const answer = sent.find((message: any) => message.request_id === "detect-late");
    assert.equal(answer?.status, "error");
    assert.equal(answer?.error_code, "tool_failed");
    assert.equal(answer?.message, "Harness detection failed.");
    assert.deepEqual(await codex.runs(), [], "nothing ran after the stop");
  });
});

test("switching coding off during a detection stops its probes, refuses it, and nothing more runs under the old settings", async () => {
  await withDirectory(async directory => {
    const missing = path.join(directory, "missing", "x");
    const pidFile = path.join(directory, "codex.pid");
    const codex = await writeFakeCli(directory, "switch/codex", {
      "--version": { before: `echo $$ > '${pidFile}'\n    exec sleep 60` },
      "--help": { stdout: "Commands:\n  login             Manage login\n" },
      "login status": { stdout: "Logged in using ChatGPT\n" }
    });
    const { runtime, sent, deliver } = recordingDaemon(directory, {
      codex: { enabled: true, provider: "codex", command: codex.path, claudeCommand: missing, antigravityCommand: missing, cursorCommand: missing },
      configuration: () => ({ provider: "codex", providers: ["codex"], command: codex.path, claude_command: missing, antigravity_command: missing, cursor_command: missing })
    });
    runtime.enqueueMessage({ type: "control_request", request_id: "detect-old", action: "detect_coding_agents", arguments: {} });
    const pid = await readPid(pidFile);
    const set = await runtime.handleControlRequest({ type: "control_request", request_id: "set-off", action: "set_coding_agent_config", arguments: { enabled: false } });
    assert.equal(set.status, "ok");
    const until = Date.now() + 5_000;
    while ((alive(pid) || !sent.some((message: any) => message.request_id === "detect-old")) && Date.now() < until) await sleep(20);
    assert.equal(alive(pid), false, "the probe was stopped");
    const answer = sent.find((message: any) => message.request_id === "detect-old");
    assert.equal(answer?.error_code, "tool_failed");
    assert.equal(answer?.message, "Harness detection failed.");
    const next = await deliver({ type: "control_request", request_id: "detect-new", action: "detect_coding_agents", arguments: {} });
    assert.equal(next.status, "ok");
    assert.deepEqual(next.result.harnesses[0].checks, SKIPPED, "coding is off now");
    assert.deepEqual(await codex.runs(), ["--version"], "no later step ran under the old settings");
  });
});
