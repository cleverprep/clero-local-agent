import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { LocalRuntimeDaemon, type LocalRuntimeDaemonOptions } from "../src/daemon.ts";

// coding_agent.open_in_app through the daemon's own tool-call path. No desktop
// app is ever opened: the only harness run for real here is a fake "claude"
// shell script (under /usr/bin/script on macOS), and Codex is never run (its
// command is /usr/bin/open, covered with fake spawns in the package tests).

const V7 = "01a22632-9c91-7020-bac2-16b5219c6436";
const OUTPUT_MARKER = "MARKER-OUTPUT-SHOULD-STAY-ON-DEVICE";
const quiet = { debug() {}, info() {}, warn() {}, error() {} };

function makeDaemon(options: Partial<LocalRuntimeDaemonOptions> = {}) {
  const audit: any[] = [];
  const daemon = new LocalRuntimeDaemon({
    wsUrl: "wss://example.invalid/runtime",
    token: "synthetic",
    allowedDirectories: [process.cwd()],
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
  const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), "clero-open-in-app-")));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/**
 * A Claude Code stand-in: records its arguments and whether its stdout is a
 * terminal, refuses like the real CLI without one, else prints `reply` and
 * exits with `code`.
 */
async function fakeClaude(directory: string, reply: string, code: number): Promise<{ path: string; runs: () => Promise<string[]> }> {
  const file = path.join(directory, "claude");
  const log = `${file}.runs`;
  await writeFile(file, [
    "#!/bin/sh",
    `if [ -t 1 ]; then tty=tty; else tty=notty; fi`,
    `printf '%s %s\\n' "$tty" "$*" >> '${log}'`,
    `if [ "$tty" = notty ]; then echo "--desktop opens the Claude Desktop app and can't run non-interactively (redirected output)." >&2; exit 1; fi`,
    `echo '${OUTPUT_MARKER}'`,
    `printf '%s\\r\\n' "${reply}"`,
    `exit ${code}`,
    ""
  ].join("\n"));
  await chmod(file, 0o755);
  return {
    path: file,
    runs: async () => {
      try {
        return (await readFile(log, "utf8")).split("\n").filter(Boolean);
      } catch {
        return [];
      }
    }
  };
}

function claudeCapabilities(command: string) {
  return { browser: { enabled: false }, codex: { enabled: true, provider: "claude-code" as const, providers: ["claude-code" as const], claudeCommand: command } };
}

/** Shaped as the server sends a tool call: ids are null when absent, no task_id. */
function toolCall(requestId: string, ids: Record<string, unknown>, args: Record<string, unknown>) {
  return {
    type: "tool_call",
    request_id: requestId,
    agent_id: null,
    event_run_id: null,
    ...ids,
    runtime_generation: 1,
    requested_action_key: "local_runtime:7:coding_agent",
    tool: "coding_agent.open_in_app",
    arguments: args,
    authorized_directories: []
  };
}

/** The answer to `requestId`, once it has been sent. */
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

test("the daemon registers coding_agent.open_in_app with the coding tools, as a server-only tool no coding tool list carries", async () => {
  const { daemon, runtime } = makeDaemon();
  try {
    assert.equal(runtime.registry.has("coding_agent.open_in_app"), true);
    assert.equal(runtime.registry.has("coding_agent.send_message"), true);
    const capability = runtime.registry.capabilities().find((item: any) => item.name === "coding_agent.open_in_app");
    assert.equal(capability.access, "passive", "no lease and no approval prompt");
    assert.deepEqual(capability.groups, ["codex"]);
    assert.match(capability.description, /Clero server's own request/);
    assert.match(capability.description, /refused for agent runs/);
    assert.deepEqual(Object.keys(capability.inputSchema.properties), ["harness", "session_id"]);
    assert.equal(capability.inputSchema.additionalProperties, false);
    // The coding tools an agent works with do not include it.
    const codingTools = runtime.codingAgentTools.definitions().map((definition: any) => definition.name);
    assert.deepEqual(codingTools, ["coding_agent.start_task", "coding_agent.get_status", "coding_agent.get_output", "coding_agent.cancel"]);
  } finally {
    await shutDown(daemon);
  }

  // Same enabling rules as the other coding_agent tools.
  const disabled = makeDaemon({ capabilities: { browser: { enabled: false }, codex: { enabled: false } } });
  try {
    assert.equal(disabled.runtime.registry.has("coding_agent.open_in_app"), false);
    assert.equal(disabled.runtime.registry.has("coding_agent.send_message"), false);
    disabled.runtime.applyCodingAgentConfiguration({ enabled: true, provider: "codex", providers: ["codex"] });
    assert.equal(disabled.runtime.registry.has("coding_agent.open_in_app"), true);
    assert.equal(disabled.runtime.registry.has("coding_agent.send_message"), true);
    disabled.runtime.applyCodingAgentConfiguration({ enabled: false, provider: "codex", providers: ["codex"] });
    assert.equal(disabled.runtime.registry.has("coding_agent.open_in_app"), false);
    assert.equal(disabled.runtime.registry.has("coding_agent.send_message"), false);
  } finally {
    await shutDown(disabled.daemon);
  }
});

test("a call with an agent id or an event run id is refused by the daemon and nothing is spawned", async () => {
  await withDirectory(async directory => {
    const claude = await fakeClaude(directory, `Opening session ${V7} in Claude Desktop`, 0);
    const { daemon, runtime, audit, sent } = makeDaemon({ capabilities: claudeCapabilities(claude.path) });
    try {
      for (const [requestId, ids] of [
        ["agent-and-run", { agent_id: 12, event_run_id: 345 }],
        ["agent-only", { agent_id: 12 }],
        ["run-only", { event_run_id: 345 }],
        ["agent-task", { task_id: "agent-task-9" }]
      ] as const) {
        const answer = await call(runtime, sent, toolCall(requestId, ids, { harness: "claude-code", session_id: V7 }));
        assert.equal(answer.status, "error", requestId);
        assert.equal(answer.error_code, "approval_denied", requestId);
        assert.match(answer.message, /refused for agent runs/);
        assert.equal(answer.result, undefined);
      }
      assert.deepEqual(await claude.runs(), [], "nothing was spawned");
      const records = audit.filter(event => event.event === "coding_agent_open_in_app");
      assert.equal(records.length, 4, "one record per call");
      assert.ok(records.every(record => record.metadata.refused === "agent_run" && record.metadata.ok === false));

      // Bad input is a tool error, before any process.
      for (const [requestId, args] of [
        ["bad-id", { harness: "claude-code", session_id: `${V7}\n--print` }],
        ["bad-harness", { harness: "claude_code", session_id: V7 }],
        ["extra-key", { harness: "claude-code", session_id: V7, cwd: directory }],
        ["not-a-string", { harness: "claude-code", session_id: 7 }]
      ] as const) {
        const answer = await call(runtime, sent, toolCall(requestId, {}, args));
        assert.equal(answer.status, "error", requestId);
        assert.equal(answer.error_code, "invalid_arguments", requestId);
      }
      assert.deepEqual(await claude.runs(), []);
    } finally {
      await shutDown(daemon);
    }
  });
});

test("the server's agentless call opens a Claude Code session under a pseudo-terminal, and only the result leaves", { skip: process.platform !== "darwin" && "macOS only: runs /usr/bin/script" }, async () => {
  await withDirectory(async directory => {
    const claude = await fakeClaude(directory, `Opening session ${V7} in Claude Desktop`, 0);
    const { daemon, runtime, audit, sent } = makeDaemon({ capabilities: claudeCapabilities(claude.path) });
    try {
      const answer = await call(runtime, sent, toolCall("server-open", {}, { harness: "claude-code", session_id: V7.toUpperCase() }));
      assert.equal(answer.status, "ok");
      assert.deepEqual(answer.result, { ok: true, harness: "claude-code", opened: "app" });
      assert.deepEqual(await claude.runs(), [`tty --desktop --resume ${V7}`], "a terminal, the fixed flags and the lower-cased id");
      const record = audit.find(event => event.event === "coding_agent_open_in_app");
      assert.deepEqual(record.metadata, { harness: "claude-code", ok: true, code: null });
      for (const [name, value] of [["messages", sent], ["audit", audit]] as const) {
        assert.equal(JSON.stringify(value).includes(OUTPUT_MARKER), false, `output reached the ${name}`);
      }
    } finally {
      await shutDown(daemon);
    }
  });

  await withDirectory(async directory => {
    const claude = await fakeClaude(directory, `No session found with ID ${V7}`, 1);
    const { daemon, runtime, audit, sent } = makeDaemon({ capabilities: claudeCapabilities(claude.path) });
    try {
      const answer = await call(runtime, sent, toolCall("server-missing", {}, { harness: "claude-code", session_id: V7 }));
      assert.deepEqual(answer.result, { ok: false, harness: "claude-code", code: "session_not_found" });
      assert.deepEqual(audit.find(event => event.event === "coding_agent_open_in_app").metadata, { harness: "claude-code", ok: false, code: "session_not_found" });
      assert.equal(JSON.stringify(sent).includes(OUTPUT_MARKER), false);

      const gone = await call(runtime, sent, toolCall("server-gone", {}, { harness: "claude-code", session_id: V7 }));
      assert.equal(gone.result.code, "session_not_found");
      await rm(claude.path);
      const uninstalled = await call(runtime, sent, toolCall("server-uninstalled", {}, { harness: "claude-code", session_id: V7 }));
      assert.deepEqual(uninstalled.result, { ok: false, harness: "claude-code", code: "harness_not_installed" });
    } finally {
      await shutDown(daemon);
    }
  });
});

test("an open runs outside the serial message queue: it neither waits for queued calls nor delays them", { skip: process.platform !== "darwin" && "macOS only: runs /usr/bin/script" }, async () => {
  await withDirectory(async directory => {
    // A slow open (the stand-in takes 1.5 s) does not hold up a tool call sent after it.
    const slow = await fakeClaude(directory, `Opening session ${V7} in Claude Desktop`, 0);
    await writeFile(slow.path, (await readFile(slow.path, "utf8")).replace("#!/bin/sh\n", "#!/bin/sh\nsleep 1.5\n"));
    const first = makeDaemon({ capabilities: claudeCapabilities(slow.path) });
    try {
      first.runtime.enqueueMessage(toolCall("slow-open", {}, { harness: "claude-code", session_id: V7 }));
      first.runtime.enqueueMessage({ type: "tool_call", request_id: "queued-status", tool: "coding_agent.get_status", arguments: { task_id: "codex_unknown" } });
      const queued = await answerTo(first.sent, "queued-status");
      assert.equal(first.sent.some(item => item.request_id === "slow-open"), false, "the queued call was answered while the open still ran");
      assert.equal(queued.status, "error");
      const opened = await answerTo(first.sent, "slow-open");
      assert.deepEqual(opened.result, { ok: true, harness: "claude-code", opened: "app" });
    } finally {
      await shutDown(first.daemon);
    }
  });

  await withDirectory(async directory => {
    // A queue held by a long call does not hold up an open.
    const quick = await fakeClaude(directory, `Opening session ${V7} in Claude Desktop`, 0);
    const second = makeDaemon({ capabilities: claudeCapabilities(quick.path) });
    const gate: { release?: () => void } = {};
    try {
      second.runtime.messageQueue = second.runtime.messageQueue.then(() => new Promise<void>(resolve => { gate.release = resolve; }));
      second.runtime.enqueueMessage({ type: "tool_call", request_id: "held-status", tool: "coding_agent.get_status", arguments: { task_id: "codex_unknown" } });
      const opened = await call(second.runtime, second.sent, toolCall("quick-open", {}, { harness: "claude-code", session_id: V7 }));
      assert.deepEqual(opened.result, { ok: true, harness: "claude-code", opened: "app" });
      assert.equal(second.sent.some(item => item.request_id === "held-status"), false, "the queued call still waits");
      gate.release?.();
      assert.equal((await answerTo(second.sent, "held-status")).status, "error");
    } finally {
      gate.release?.();
      await shutDown(second.daemon);
    }
  });
});

const REFUSAL = (id: string) => [
  `2026-11-29T10:00:00.000000Z ERROR codex_core::session: thread-store conflict: thread ${id} already has an active writer`,
  `Error: thread/resume: thread/resume failed: thread ${id} already has an active writer (code -32600)`
].join("\n");

async function fakeCodex(directory: string, stderr: string): Promise<string> {
  const file = path.join(directory, "codex");
  await writeFile(`${file}.err`, `${stderr}\n`);
  await writeFile(file, `#!/bin/sh\ncat > /dev/null\ncat '${file}.err' >&2\nexit 1\n`);
  await chmod(file, 0o755);
  return file;
}

test("failure_code session_in_use reaches the completion the daemon sends, in its result, and only for that refusal", async () => {
  for (const [stderr, expected] of [[REFUSAL(V7), "session_in_use"], ["Error: thread/resume failed: connection refused", undefined]] as const) {
    await withDirectory(async directory => {
      const command = await fakeCodex(directory, stderr);
      const { daemon, runtime, sent } = makeDaemon({
        allowedDirectories: [directory],
        capabilities: { browser: { enabled: false }, codex: { enabled: true, provider: "codex", providers: ["codex"], command } }
      });
      try {
        await runtime.codingAgentAdapter.startTask(
          { prompt: "follow up", cwd: directory, continue_session: true, provider_session_id: V7 },
          { requestId: "request-1" }
        );
        const deadline = Date.now() + 10_000;
        let completion: any;
        while (!completion && Date.now() < deadline) {
          completion = sent.find(message => message.type === "local_task_completed");
          if (!completion) await new Promise(resolve => setTimeout(resolve, 20));
        }
        assert.ok(completion, "a completion was sent");
        assert.equal(completion.tool, "coding_agent.start_task");
        assert.equal(completion.status, "failed", "the status stays failed");
        assert.equal(completion.result.provider, "codex");
        assert.equal(completion.result.exit_code, 1);
        assert.equal(completion.result.failure_code, expected);
        assert.equal("failure_code" in completion.result, expected !== undefined, "the key is there only with a code");
      } finally {
        await shutDown(daemon);
      }
    });
  }
});
