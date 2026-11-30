import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { claudeProjectFolderName } from "@clero-local-agent/coding-agents";
import { withBackendAuthorizedDirectories } from "@clero-local-agent/workspace";
import { LocalRuntimeDaemon, type LocalRuntimeDaemonOptions } from "../src/daemon.ts";

// coding_agent.start_in_app and coding_agent.app_session through the daemon's
// own tool-call path. No app and no link is ever opened here: every
// start_in_app call below is refused before anything is run (the opening
// itself is covered with fake spawns in the package tests). Session lookups
// read a temporary CODEX_HOME / CLAUDE_CONFIG_DIR, never the real ones.

const MARKER = "MARKER-PROMPT-MUST-NOT-BE-AUDITED";
const SESSION = "01a2285b-0000-7000-8000-00000000000a";
const quiet = { debug() {}, info() {}, warn() {}, error() {} };

function makeDaemon(options: Partial<LocalRuntimeDaemonOptions> = {}) {
  const audit: any[] = [];
  const daemon = new LocalRuntimeDaemon({
    wsUrl: "wss://example.invalid/runtime",
    token: "synthetic",
    allowedDirectories: [path.join(os.tmpdir(), "clero-start-in-app-nothing-allowed")],
    interactiveApprovals: false,
    logger: quiet,
    auditLogger: { record(event) { audit.push(JSON.parse(JSON.stringify(event))); } },
    capabilities: { browser: { enabled: false } },
    ...options
  });
  const runtime = daemon as any;
  const sent: any[] = [];
  runtime.websocket.send = (message: any) => { sent.push(JSON.parse(JSON.stringify(message))); };
  return { daemon, runtime, audit, sent };
}

async function shutDown(daemon: LocalRuntimeDaemon): Promise<void> {
  const runtime = daemon as any;
  for (const pending of runtime.pendingLocalTaskCompletions.values()) runtime.clearLocalTaskCompletionTimers(pending);
  runtime.pendingLocalTaskCompletions.clear();
  await daemon.stop();
}

async function withDirectory(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), "clero-start-in-app-daemon-")));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function toolCall(tool: string, requestId: string, ids: Record<string, unknown>, args: Record<string, unknown>, authorized: string[] = []) {
  return {
    type: "tool_call",
    request_id: requestId,
    agent_id: null,
    event_run_id: null,
    ...ids,
    runtime_generation: 1,
    requested_action_key: "local_runtime:7:coding_agent",
    tool,
    arguments: args,
    authorized_directories: authorized
  };
}

async function answerTo(sent: any[], requestId: string, timeoutMs = 10_000): Promise<any> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const answers = sent.filter(item => item.type === "tool_result" && item.request_id === requestId);
    if (answers.length > 0) {
      assert.equal(answers.length, 1, "one answer");
      return answers[0];
    }
    if (Date.now() > until) throw new Error(`no answer to ${requestId}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

async function call(runtime: any, sent: any[], message: any): Promise<any> {
  runtime.enqueueMessage(message);
  return answerTo(sent, message.request_id);
}

/**
 * Runs `work` as if on macOS, so that the checks after the platform's are
 * exercised on any host (on Linux start_in_app answers unsupported_platform
 * first). Every call made inside is refused before anything would open.
 */
async function asMacOS<T>(work: () => Promise<T>): Promise<T> {
  const original = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...original, value: "darwin" });
  try {
    return await work();
  } finally {
    Object.defineProperty(process, "platform", original);
  }
}

test("the daemon registers start_in_app and app_session with the coding tools, as server-only tools no coding tool list carries", async () => {
  const { daemon, runtime } = makeDaemon();
  try {
    for (const [name, keys] of [["coding_agent.start_in_app", ["harness", "cwd", "prompt"]], ["coding_agent.app_session", ["harness", "cwd", "since"]]] as const) {
      assert.equal(runtime.registry.has(name), true, name);
      const capability = runtime.registry.capabilities().find((item: any) => item.name === name);
      assert.equal(capability.access, "passive", "no lease and no approval prompt");
      assert.deepEqual(capability.groups, ["codex"]);
      assert.match(capability.description, /refused for agent runs/);
      assert.deepEqual(Object.keys(capability.inputSchema.properties), keys);
      assert.equal(capability.inputSchema.additionalProperties, false);
    }
    const codingTools = runtime.codingAgentTools.definitions().map((definition: any) => definition.name);
    assert.deepEqual(codingTools, ["coding_agent.start_task", "coding_agent.get_status", "coding_agent.get_output", "coding_agent.cancel"]);
  } finally {
    await shutDown(daemon);
  }

  const disabled = makeDaemon({ capabilities: { browser: { enabled: false }, codex: { enabled: false } } });
  try {
    assert.equal(disabled.runtime.registry.has("coding_agent.start_in_app"), false);
    assert.equal(disabled.runtime.registry.has("coding_agent.app_session"), false);
    disabled.runtime.applyCodingAgentConfiguration({ enabled: true, provider: "codex", providers: ["codex"] });
    assert.equal(disabled.runtime.registry.has("coding_agent.start_in_app"), true);
    assert.equal(disabled.runtime.registry.has("coding_agent.app_session"), true);
    disabled.runtime.applyCodingAgentConfiguration({ enabled: false, provider: "codex", providers: ["codex"] });
    assert.equal(disabled.runtime.registry.has("coding_agent.start_in_app"), false);
    assert.equal(disabled.runtime.registry.has("coding_agent.app_session"), false);
  } finally {
    await shutDown(disabled.daemon);
  }
});

test("start_in_app applies the coding turn's folder policy, refuses agent runs and bad input, and no audit record carries the folder or the prompt", async () => {
  await withDirectory(async directory => {
    const { daemon, runtime, audit, sent } = makeDaemon();
    try {
      // The folder policy is the coding turn's: configured folders plus the ones the call authorizes.
      assert.equal(runtime.codingTurnFolder(directory), null);
      assert.equal(await withBackendAuthorizedDirectories([directory], async () => runtime.codingTurnFolder(directory)), directory);
      assert.equal(await withBackendAuthorizedDirectories([directory], async () => runtime.codingTurnFolder(path.join(directory, ".."))), null);
      const configured = makeDaemon({ allowedDirectories: [directory] });
      try {
        assert.equal(configured.runtime.codingTurnFolder(directory), directory);
      } finally {
        await shutDown(configured.daemon);
      }

      const prompt = `${MARKER} "quotes" & %PATH% $(x)\nКириллица 😀`;
      for (const [requestId, ids] of [
        ["agent", { agent_id: 12 }],
        ["run", { event_run_id: 345 }],
        ["agent-task", { task_id: "agent-task-9" }]
      ] as const) {
        const answer = await call(runtime, sent, toolCall("coding_agent.start_in_app", requestId, ids, { harness: "codex", cwd: directory, prompt }, [directory]));
        assert.equal(answer.status, "error", requestId);
        assert.equal(answer.error_code, "approval_denied", requestId);
        assert.equal(answer.message.includes(MARKER), false);
      }
      for (const [requestId, args] of [
        ["relative", { harness: "codex", cwd: "proj", prompt }],
        ["extra", { harness: "codex", cwd: directory, prompt, model: "x" }],
        ["empty", { harness: "codex", cwd: directory, prompt: "  " }],
        ["harness", { harness: "cursor", cwd: directory, prompt }]
      ] as const) {
        const answer = await call(runtime, sent, toolCall("coding_agent.start_in_app", requestId, {}, args));
        assert.equal(answer.status, "error", requestId);
        assert.equal(answer.error_code, "invalid_arguments", requestId);
        assert.equal(answer.message.includes(MARKER), false, requestId);
      }
      // Refused before anything runs: a folder outside the policy, one that is not
      // there, and a trailing-space sibling of an authorized folder (the policy
      // trims it to the authorized one, which is not the folder asked for).
      const project = path.join(directory, "proj");
      await mkdir(project);
      await mkdir(`${project} `);
      await asMacOS(async () => {
        const outside = await call(runtime, sent, toolCall("coding_agent.start_in_app", "outside", {}, { harness: "claude-code", cwd: directory, prompt }));
        assert.deepEqual(outside.result, { ok: false, harness: "claude-code", code: "cwd_not_allowed" });
        const missing = await call(runtime, sent, toolCall("coding_agent.start_in_app", "missing", {}, { harness: "codex", cwd: path.join(directory, "gone"), prompt }, [directory]));
        assert.deepEqual(missing.result, { ok: false, harness: "codex", code: "cwd_not_found" });
        assert.equal(await withBackendAuthorizedDirectories([project], async () => runtime.codingTurnFolder(`${project} `)), project, "the policy trims");
        const sibling = await call(runtime, sent, toolCall("coding_agent.start_in_app", "sibling", {}, { harness: "codex", cwd: `${project} `, prompt }, [project]));
        assert.deepEqual(sibling.result, { ok: false, harness: "codex", code: "cwd_not_allowed" });
      });

      const text = JSON.stringify(audit);
      assert.equal(text.includes(MARKER), false, "the prompt is in no audit record");
      assert.equal(text.includes(directory), false, "the folder is in no audit record");
      const generic = audit.filter(event => event.event === "tool_call" && event.tool === "coding_agent.start_in_app");
      assert.equal(generic.length, 10);
      assert.ok(generic.every(event => Object.keys(event.metadata).join() === "harness"), "the generic record keeps only the harness");
      const own = audit.filter(event => event.event === "coding_agent_start_in_app").map(event => event.metadata);
      assert.deepEqual(own.slice(-3), [{ harness: "claude-code", ok: false, code: "cwd_not_allowed" }, { harness: "codex", ok: false, code: "cwd_not_found" }, { harness: "codex", ok: false, code: "cwd_not_allowed" }]);
    } finally {
      await shutDown(daemon);
    }
  });
});

test("app_session finds the session in the configured harness homes, outside the serial queue, and audits no folder", async () => {
  await withDirectory(async directory => {
    const project = path.join(directory, "proj");
    await mkdir(project);
    const codexHome = path.join(directory, "codex-home");
    const claudeHome = path.join(directory, "claude-home");
    const now = Math.floor(Date.now() / 1000) * 1000; // whole seconds: utimes keeps them exactly
    const began = new Date(now - 10_000);
    const day = path.join(codexHome, "sessions", String(began.getFullYear()), String(began.getMonth() + 1).padStart(2, "0"), String(began.getDate()).padStart(2, "0"));
    await mkdir(day, { recursive: true });
    const rollout = path.join(day, `rollout-2026-11-30T10-00-00-${SESSION}.jsonl`);
    await writeFile(rollout, `${JSON.stringify({ timestamp: began.toISOString(), type: "session_meta", payload: { session_id: SESSION, id: SESSION, timestamp: began.toISOString(), cwd: project, source: "vscode" } })}\n{"type":"response_item","payload":"${MARKER}"}\n`);
    await utimes(rollout, (now + 1_000) / 1000, (now + 1_000) / 1000);
    const claudeFolder = path.join(claudeHome, "projects", claudeProjectFolderName(project));
    await mkdir(claudeFolder, { recursive: true });
    await writeFile(path.join(claudeFolder, `${SESSION}.jsonl`), `{"type":"queue-operation","content":"${MARKER}"}\n${JSON.stringify({ type: "user", message: { content: MARKER }, cwd: project })}\n`);

    const saved = { CODEX_HOME: process.env.CODEX_HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
    process.env.CODEX_HOME = codexHome;
    process.env.CLAUDE_CONFIG_DIR = claudeHome;
    const { daemon, runtime, audit, sent } = makeDaemon();
    const gate: { release?: () => void } = {};
    try {
      // A queue held by a long call does not hold up the lookup.
      runtime.messageQueue = runtime.messageQueue.then(() => new Promise<void>(resolve => { gate.release = resolve; }));
      runtime.enqueueMessage({ type: "tool_call", request_id: "held-status", tool: "coding_agent.get_status", arguments: { task_id: "codex_unknown" } });
      const since = new Date(now - 30_000).toISOString();
      const codex = await call(runtime, sent, toolCall("coding_agent.app_session", "codex-session", {}, { harness: "codex", cwd: project, since }));
      assert.equal(codex.status, "ok");
      assert.deepEqual(codex.result, { ok: true, harness: "codex", found: true, session_id: SESSION, started_at: began.toISOString(), last_activity_at: new Date(now + 1_000).toISOString() });
      const claude = await call(runtime, sent, toolCall("coding_agent.app_session", "claude-session", {}, { harness: "claude-code", cwd: project, since }));
      assert.equal(claude.result.found, true);
      assert.equal(claude.result.session_id, SESSION);
      assert.equal(sent.some(item => item.request_id === "held-status"), false, "the queued call still waits");
      gate.release?.();
      await answerTo(sent, "held-status");

      const refused = await call(runtime, sent, toolCall("coding_agent.app_session", "agent-session", { agent_id: 3 }, { harness: "codex", cwd: project, since }));
      assert.equal(refused.error_code, "approval_denied");
      const bad = await call(runtime, sent, toolCall("coding_agent.app_session", "bad-since", {}, { harness: "codex", cwd: project, since: "soon" }));
      assert.equal(bad.error_code, "invalid_arguments");

      const text = JSON.stringify([audit, sent]);
      assert.equal(text.includes(MARKER), false, "nothing of a session's content leaves the files");
      assert.equal(JSON.stringify(audit).includes(project), false, "the folder is in no audit record");
      assert.deepEqual(audit.filter(event => event.event === "coding_agent_app_session").map(event => event.metadata), [
        { harness: "codex", ok: true, found: true },
        { harness: "claude-code", ok: true, found: true },
        { harness: "codex", ok: false, code: null, refused: "agent_run" },
        { harness: "codex", ok: false, code: null, refused: "invalid_arguments" }
      ]);
    } finally {
      gate.release?.();
      await shutDown(daemon);
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });
});
