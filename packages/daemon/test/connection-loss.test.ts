import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { readdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type {
  CodingAgentAdapter,
  CodingAgentProvider,
  CodingSessionState,
  CodingTask,
  CodingTaskEvent
} from "@clero-local-agent/coding-agents";
import type { ToolRegistry } from "@clero-local-agent/mcp-runtime";
import type { JsonObject, RuntimeMessage } from "@clero-local-agent/protocol";
import type { CodingTurnTracker } from "../src/coding-turns.ts";
import { CodingAgentRouter, LocalRuntimeDaemon, type LocalRuntimeDaemonOptions } from "../src/daemon.ts";
import { CODING_OUTBOX_DIRECTORY } from "../src/turn-outbox.ts";
import { CODING_TURNS_FILE, isProcessAlive, readProcessStartTime } from "../src/turn-registry.ts";

const logger = {
  debug() {},
  info() {},
  warn() {},
  error() {}
};

const auditLogger = {
  record() {}
};

const codingContext = { requestId: "request-1", agentId: "agent-1" };

/** A message as the server would see it (a JSON copy). */
type Sent = { [key: string]: any };

type DaemonInternals = {
  websocket: {
    send(message: RuntimeMessage): void;
    start(): Promise<void>;
    emit(event: string): boolean;
  };
  messageQueue: Promise<void>;
  enqueueMessage(message: unknown): void;
  handleMessage(message: unknown): Promise<void>;
  handleBackendError(message: { type: "error"; error_code: string; task_id?: string }): void;
  sendRuntimeMessage(message: RuntimeMessage): void;
  sendCodingTaskEvent(task: CodingTask, event: CodingTaskEvent, text: string): void;
  sendCodingTaskCompletion(task: CodingTask): void;
  clearPendingLocalTaskCompletions(): void;
  applyCodingAgentConfiguration(config: JsonObject): void;
  pendingRuntimeMessages: RuntimeMessage[];
  pendingLocalTaskCompletions: Map<string, { retryCount: number }>;
  codingTurns: CodingTurnTracker;
  codingAgentAdapter: CodingAgentRouter;
  registry: ToolRegistry;
};

function makeDaemon(options: Partial<LocalRuntimeDaemonOptions> = {}) {
  const daemon = new LocalRuntimeDaemon({
    wsUrl: "ws://localhost/ws/local-runtime/",
    token: "token",
    allowedDirectories: [process.cwd()],
    interactiveApprovals: false,
    logger,
    auditLogger,
    capabilities: { browser: { enabled: false } },
    ...options
  });
  return { daemon, runtime: daemon as unknown as DaemonInternals };
}

/** Sends succeed and are recorded. */
function goOnline(runtime: DaemonInternals, sent: Sent[] = []): Sent[] {
  runtime.websocket.send = (message: RuntimeMessage) => { sent.push(JSON.parse(JSON.stringify(message))); };
  return sent;
}

function goOffline(runtime: DaemonInternals): void {
  runtime.websocket.send = () => { throw new Error("WebSocket is not connected"); };
}

/** The `connected` message goes through the message queue here; wait for it to be handled. */
async function connect(runtime: DaemonInternals): Promise<void> {
  runtime.enqueueMessage({ type: "connected", connection_id: 7, session_id: "session-7" });
  await runtime.messageQueue;
}

async function shutDown(daemon: LocalRuntimeDaemon): Promise<void> {
  (daemon as unknown as DaemonInternals).clearPendingLocalTaskCompletions();
  await daemon.stop();
}

/**
 * Makes an instance behave as if its process had died: it sends and writes
 * nothing more. stop() here leaves harnesses running, which in one test
 * process would otherwise keep reporting into the shared state directory.
 */
function dropInstance(runtime: DaemonInternals): void {
  goOffline(runtime);
  runtime.sendCodingTaskEvent = () => undefined;
  runtime.sendCodingTaskCompletion = () => undefined;
  runtime.codingTurns.observe = () => undefined;
}

function codingTask(taskId: string, overrides: Partial<CodingTask> = {}): CodingTask {
  return {
    task_id: taskId,
    request_id: `request-${taskId}`,
    provider: "codex",
    status: "running",
    cwd: "/tmp/project",
    sandbox: "read-only",
    approval_required: false,
    approved: null,
    output: "",
    agent_output: "",
    progress_update: "",
    stdout: "",
    stderr: "",
    final_message: null,
    exit_code: null,
    started_at: new Date().toISOString(),
    finished_at: null,
    events_count: 0,
    last_event_type: null,
    agent_id: "agent-1",
    event_run_id: `run-${taskId}`,
    ...overrides
  };
}

function emitEvent(runtime: DaemonInternals, task: CodingTask, index: number, text = `step ${index}`): void {
  runtime.sendCodingTaskEvent(task, { index, at: new Date().toISOString(), source: "codex", type: "item.completed", text }, text);
}

function complete(runtime: DaemonInternals, task: CodingTask, status: CodingTask["status"] = "completed"): void {
  task.status = status;
  task.final_message = "done";
  task.exit_code = 0;
  runtime.sendCodingTaskCompletion(task);
}

function codingMessages(sent: Sent[], taskId?: string): Sent[] {
  return sent.filter(message =>
    (message.type === "local_task_event" || message.type === "local_task_completed") &&
    message.tool === "coding_agent.start_task" &&
    (taskId === undefined || message.task_id === taskId));
}

function outboxLines(stateDirectory: string): Sent[] {
  const directory = path.join(stateDirectory, CODING_OUTBOX_DIRECTORY);
  let names: string[];
  try {
    names = readdirSync(directory).filter(name => name.endsWith(".jsonl")).sort();
  } catch {
    return [];
  }
  return names.flatMap(name => readFileSync(path.join(directory, name), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)));
}

function registryTurns(stateDirectory: string): Sent[] {
  return JSON.parse(readFileSync(path.join(stateDirectory, CODING_TURNS_FILE), "utf8")).turns;
}

async function until(check: () => boolean | Promise<boolean>, what: string, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error(`timed out waiting for ${what}`);
}

function fakeRouter() {
  let counter = 0;
  const statuses = new Map<string, string>();
  const router = new CodingAgentRouter({
    signature: () => "",
    resolveProjectDirectory: candidate => candidate || "/default",
    create: (provider: CodingAgentProvider, _sessions: Map<string, CodingSessionState>): CodingAgentAdapter => ({
      async startTask() {
        const taskId = `${provider}_${++counter}`;
        statuses.set(taskId, "running");
        return { task_id: taskId, provider, status: "running" };
      },
      async getStatus(taskId) {
        return { task_id: taskId, provider, status: statuses.get(taskId) ?? "missing", provider_session_id: `thread-${taskId}` };
      },
      async getOutput(taskId) {
        return { task_id: taskId };
      },
      async cancel(taskId) {
        statuses.set(taskId, "cancelled");
        return { task_id: taskId, status: "cancelled" };
      }
    })
  });
  router.configure("codex", ["codex"]);
  return { router, statuses };
}

/** A Claude Code stand-in: prints its session, then `lines` progress lines (forever when 0), then a result. */
async function fakeClaudeCli(directory: string, lines: number, intervalMs = 40): Promise<string> {
  const cli = path.join(directory, "fake-claude.mjs");
  await writeFile(cli, `#!/usr/bin/env node
process.stdin.resume();
process.stdin.on("end", () => {
  console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "claude-drop-session" }));
  let count = 0;
  const timer = setInterval(() => {
    count += 1;
    console.log("progress line " + count);
    if (${lines} > 0 && count >= ${lines}) {
      clearInterval(timer);
      console.log(JSON.stringify({ type: "result", subtype: "success", result: "finished", session_id: "claude-drop-session" }));
    }
  }, ${intervalMs});
});
`);
  await chmod(cli, 0o755);
  return cli;
}

function claudeDaemon(directory: string, command: string, stateDirectory?: string) {
  return makeDaemon({
    allowedDirectories: [directory],
    stateDirectory,
    capabilities: {
      browser: { enabled: false },
      codex: { enabled: true, provider: "claude-code", claudeCommand: command, claudePermissionMode: "default" }
    }
  });
}

type HarnessTask = CodingTask & { pid?: number | null };

function harnessTask(runtime: DaemonInternals, taskId: string): HarnessTask {
  const router = runtime.codingAgentAdapter as unknown as {
    active: Map<string, { adapter: { tasks: Map<string, HarnessTask> } }>;
  };
  return router.active.get("claude-code")!.adapter.tasks.get(taskId)!;
}

function isProgress(message: Sent): boolean {
  return /progress line/.test(message.event?.text ?? "");
}

test("coding turn messages carry a contiguous seq per turn, completion last, across offline periods", async () => {
  const { daemon, runtime } = makeDaemon();
  try {
    const sent = goOnline(runtime);
    const first = codingTask("codex_first");
    const second = codingTask("codex_second");
    emitEvent(runtime, first, 0);
    emitEvent(runtime, second, 0);
    emitEvent(runtime, first, 3);
    goOffline(runtime);
    emitEvent(runtime, first, 7);
    emitEvent(runtime, second, 2);
    goOnline(runtime, sent);
    await connect(runtime);
    emitEvent(runtime, first, 9);
    complete(runtime, second);
    complete(runtime, first);

    for (const [task, count] of [[first, 5], [second, 3]] as const) {
      const messages = codingMessages(sent, task.task_id);
      assert.deepEqual(messages.map(message => message.seq), Array.from({ length: count }, (_, index) => index + 1));
      assert.equal(messages.at(-1)!.type, "local_task_completed");
      assert.equal(messages.filter(message => message.type === "local_task_completed").length, 1);
    }
    assert.deepEqual(codingMessages(sent, first.task_id).filter(m => m.event).map(m => m.event.index), [0, 3, 7, 9], "event.index stays the merge key");

    // Other task completions are unchanged: no seq, the in-memory queue while offline.
    goOffline(runtime);
    runtime.sendRuntimeMessage({ type: "local_task_completed", tool: "shell.start_task", task_id: "bash_1", status: "completed", result: {} });
    assert.equal(runtime.pendingRuntimeMessages.length, 1);
    assert.equal((runtime.pendingRuntimeMessages[0] as Sent).seq, undefined);
    assert.equal(runtime.codingTurns.outbox.has("bash_1"), false);
  } finally {
    await shutDown(daemon);
  }
});

test("offline coding messages go to the disk outbox and replay in order on connect, removed only after each send", async () => {
  const stateDirectory = await mkdtemp(path.join(os.tmpdir(), "clero-outbox-"));
  const { daemon, runtime } = makeDaemon({ stateDirectory });
  try {
    goOffline(runtime);
    const older = codingTask("codex_older");
    const newer = codingTask("codex_newer");
    emitEvent(runtime, older, 0);
    emitEvent(runtime, newer, 0);
    emitEvent(runtime, older, 1);
    emitEvent(runtime, newer, 1);
    complete(runtime, older);
    emitEvent(runtime, newer, 2);
    assert.equal(runtime.pendingRuntimeMessages.length, 0, "coding messages never use the in-memory queue");

    const directory = path.join(stateDirectory, CODING_OUTBOX_DIRECTORY);
    const files = (await readdir(directory)).filter(name => name.endsWith(".jsonl"));
    assert.equal(files.length, 2);
    if (process.platform !== "win32") {
      for (const name of files) assert.equal((await stat(path.join(directory, name))).mode & 0o777, 0o600);
    }
    assert.equal(outboxLines(stateDirectory).length, 6);

    // The replay sends each message while it is still on disk; the fifth send fails.
    const replayed: Sent[] = [];
    let codingSends = 0;
    runtime.websocket.send = (message: RuntimeMessage) => {
      if (message.type !== "local_task_event" && message.type !== "local_task_completed") return;
      codingSends += 1;
      if (codingSends === 5) throw new Error("WebSocket is not connected");
      assert.ok(
        outboxLines(stateDirectory).some(line => line.task_id === message.task_id && line.seq === message.seq && line.type === message.type),
        `seq ${message.seq} of ${message.task_id} is still buffered while it is sent`
      );
      replayed.push(JSON.parse(JSON.stringify(message)));
    };
    await connect(runtime);
    assert.deepEqual(replayed.map(message => [message.task_id, message.seq, message.type]), [
      ["codex_older", 1, "local_task_event"],
      ["codex_older", 2, "local_task_event"],
      ["codex_older", 3, "local_task_completed"],
      ["codex_newer", 1, "local_task_event"]
    ]);
    assert.deepEqual(outboxLines(stateDirectory).map(line => [line.task_id, line.seq]), [["codex_newer", 2], ["codex_newer", 3]]);

    // Still offline: a new event goes behind what is buffered.
    goOffline(runtime);
    emitEvent(runtime, newer, 3);
    const sent = goOnline(runtime);
    await connect(runtime);
    assert.deepEqual(codingMessages(sent).map(message => [message.task_id, message.seq]), [["codex_newer", 2], ["codex_newer", 3], ["codex_newer", 4]]);
    assert.deepEqual(await readdir(directory), [], "replayed turns leave no files");

    // Online again: a turn with nothing buffered is sent directly.
    emitEvent(runtime, newer, 4);
    assert.equal(codingMessages(sent).at(-1)!.seq, 5);
    assert.deepEqual(await readdir(directory), []);
  } finally {
    await shutDown(daemon);
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("a coding completion retried after not_found while offline is buffered once", async () => {
  const { daemon, runtime } = makeDaemon();
  try {
    const sent = goOnline(runtime);
    const task = codingTask("codex_retry");
    complete(runtime, task);
    assert.equal(codingMessages(sent).length, 1);
    runtime.handleBackendError({ type: "error", error_code: "not_found", task_id: task.task_id });
    assert.equal(runtime.pendingLocalTaskCompletions.get(task.task_id)!.retryCount, 1);
    goOffline(runtime);
    await new Promise(resolve => setTimeout(resolve, 1_150));
    assert.deepEqual(runtime.codingTurns.outbox.messages(task.task_id).map(message => message.seq), [1]);
    assert.equal(runtime.pendingRuntimeMessages.length, 0);
    goOnline(runtime, sent);
    await connect(runtime);
    assert.deepEqual(codingMessages(sent).map(message => message.seq), [1, 1], "the retry carries the same seq");
  } finally {
    await shutDown(daemon);
  }
});

test("the outbox keeps the newest events within its bounds and never drops a completion", async () => {
  const stateDirectory = await mkdtemp(path.join(os.tmpdir(), "clero-outbox-bounds-"));
  const counted = makeDaemon({ stateDirectory, codingTurnLimits: { eventsPerTurn: 5 } });
  const sized = makeDaemon({
    stateDirectory: path.join(stateDirectory, "sized"),
    codingTurnLimits: { eventsPerTurn: 100, bytesPerTurn: 20_000, totalBytes: 38_000 }
  });
  try {
    goOffline(counted.runtime);
    const chatty = codingTask("codex_chatty");
    for (let index = 0; index < 12; index += 1) emitEvent(counted.runtime, chatty, index);
    complete(counted.runtime, chatty);
    assert.deepEqual(outboxLines(stateDirectory).map(line => line.seq), [8, 9, 10, 11, 12, 13]);
    assert.equal(outboxLines(stateDirectory).at(-1)!.type, "local_task_completed");

    goOffline(sized.runtime);
    const filler = "x".repeat(3_000);
    const [oldest, middle, newest] = ["codex_a", "codex_b", "codex_c"].map(id => codingTask(id));
    for (let index = 0; index < 3; index += 1) emitEvent(sized.runtime, oldest!, index, filler);
    complete(sized.runtime, oldest!);
    for (const task of [middle!, newest!]) {
      for (let index = 0; index < 10; index += 1) emitEvent(sized.runtime, task, index, `${filler} ${index}`);
    }
    const sizedDirectory = path.join(stateDirectory, "sized", CODING_OUTBOX_DIRECTORY);
    const sizes = await Promise.all((await readdir(sizedDirectory)).map(async name => (await stat(path.join(sizedDirectory, name))).size));
    assert.ok(sizes.every(size => size <= 20_000), `per-turn files within 20000 bytes: ${sizes}`);
    assert.ok(sizes.reduce((total, size) => total + size, 0) <= 38_000, `outbox within 38000 bytes: ${sizes}`);
    const lines = outboxLines(path.join(stateDirectory, "sized"));
    const ofTurn = (taskId: string) => lines.filter(line => line.task_id === taskId);
    const oldestTurn = ofTurn("codex_a");
    assert.equal(oldestTurn.at(-1)!.type, "local_task_completed", "a completion is never dropped");
    assert.ok(oldestTurn.length < 4, "the oldest turn loses its events first");
    for (const taskId of ["codex_b", "codex_c"]) {
      const seqs: number[] = ofTurn(taskId).map(line => line.seq);
      assert.equal(seqs.at(-1), 10, "the newest event is kept");
      assert.ok(seqs[0]! > 1, "the oldest events are dropped");
      assert.deepEqual(seqs, Array.from({ length: seqs.length }, (_, index) => seqs[0]! + index), "what is kept is the newest run");
    }
  } finally {
    await shutDown(counted.daemon);
    await shutDown(sized.daemon);
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("the outbox survives a daemon restart and the next instance replays it", async () => {
  const stateDirectory = await mkdtemp(path.join(os.tmpdir(), "clero-outbox-restart-"));
  const first = makeDaemon({ stateDirectory });
  const task = codingTask("codex_restart");
  try {
    goOffline(first.runtime);
    emitEvent(first.runtime, task, 0);
    emitEvent(first.runtime, task, 4);
    complete(first.runtime, task);
  } finally {
    await shutDown(first.daemon);
  }
  const second = makeDaemon({ stateDirectory });
  try {
    second.runtime.websocket.start = async () => undefined;
    await second.daemon.start();
    const sent = goOnline(second.runtime);
    await connect(second.runtime);
    const types = sent.map(message => message.type);
    assert.ok(types.indexOf("hello") < types.indexOf("local_task_event"), "replay comes after hello");
    assert.deepEqual(codingMessages(sent).map(message => [message.seq, message.type, message.event?.index ?? null]), [
      [1, "local_task_event", 0],
      [2, "local_task_event", 4],
      [3, "local_task_completed", null]
    ]);
    assert.deepEqual(outboxLines(stateDirectory), []);
  } finally {
    await shutDown(second.daemon);
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("after a crash, leftover turns are reported interrupted and only the verified leftover process is stopped", async () => {
  const stateDirectory = await mkdtemp(path.join(os.tmpdir(), "clero-registry-"));
  const children: ChildProcess[] = [];
  const startChild = async () => {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    children.push(child);
    await once(child, "spawn");
    return child;
  };
  try {
    const leftover = await startChild();
    const stranger = await startChild();
    const unknown = await startChild();
    const leftoverStartedAt = await readProcessStartTime(leftover.pid!);
    assert.ok(leftoverStartedAt, "this platform reports process start times");
    const entry = (taskId: string, provider: string, pid: number | null, pidStartedAt: string | null, session: string | null) => ({
      task_id: taskId, request_id: `request-${taskId}`, provider, pid, pid_started_at: pidStartedAt,
      provider_session_id: session, session_key: null, cwd: "/tmp/project", worktree_path: null,
      agent_id: "agent-1", event_run_id: `run-${taskId}`, local_task_id: "local-1", started_at: new Date().toISOString()
    });
    await writeFile(path.join(stateDirectory, CODING_TURNS_FILE), JSON.stringify({
      version: 1,
      turns: [
        entry("claude_leftover", "claude-code", leftover.pid!, leftoverStartedAt, "claude-session-1"),
        entry("codex_reused_pid", "codex", stranger.pid!, "ps:Thu Jan  1 00:00:00 1970", "thread-2"),
        entry("cursor_no_start_time", "cursor", unknown.pid!, null, null),
        entry("antigravity_gone", "antigravity", null, null, "conversation-4")
      ]
    }));

    const { daemon, runtime } = makeDaemon({ stateDirectory });
    try {
      runtime.websocket.start = async () => undefined;
      await daemon.start();
      assert.equal(leftover.exitCode !== null || leftover.signalCode !== null || !isProcessAlive(leftover.pid!), true, "the verified leftover was stopped");
      assert.equal(isProcessAlive(stranger.pid!), true, "a process whose start time differs is left alone");
      assert.equal(isProcessAlive(unknown.pid!), true, "an unverifiable process is left alone");
      assert.deepEqual(JSON.parse(await readFile(path.join(stateDirectory, CODING_TURNS_FILE), "utf8")).turns, []);

      const sent = goOnline(runtime);
      await connect(runtime);
      const completions = codingMessages(sent);
      assert.deepEqual(completions.map(message => [message.task_id, message.status, message.result.interrupted_reason, message.result.process]), [
        ["claude_leftover", "interrupted", "daemon_restarted", "stopped"],
        ["codex_reused_pid", "interrupted", "daemon_restarted", "gone"],
        ["cursor_no_start_time", "interrupted", "daemon_restarted", "unverified"],
        ["antigravity_gone", "interrupted", "daemon_restarted", "gone"]
      ]);
      assert.ok(completions.every(message => message.seq === undefined), "restart reports carry no seq");
      const [claude, codex, , antigravity] = completions;
      assert.equal(claude!.result.provider_session_id, "claude-session-1");
      assert.equal(claude!.result.claude_session_id, "claude-session-1");
      assert.equal(codex!.result.codex_thread_id, "thread-2");
      assert.equal(antigravity!.result.antigravity_conversation_id, "conversation-4");
      assert.equal(claude!.event_run_id, "run-claude_leftover");
      assert.equal(claude!.result.final_message, null);
      assert.equal(claude!.result.exit_code, null);

      // Reported once: the next connection has nothing to replay.
      const again = goOnline(runtime);
      await connect(runtime);
      assert.deepEqual(codingMessages(again), []);
    } finally {
      await shutDown(daemon);
    }
  } finally {
    for (const child of children) child.kill("SIGKILL");
    await rm(stateDirectory, { recursive: true, force: true });
  }
});

test("a turn running when the daemon instance goes away is reported interrupted by the next start; a cancelled turn stays cancelled", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "clero-dropped-instance-"));
  const stateDirectory = path.join(directory, "state");
  let runningPid = 0;
  try {
    const command = await fakeClaudeCli(directory, 0);
    const first = claudeDaemon(directory, command, stateDirectory);
    let running: JsonObject;
    let cancelled: JsonObject;
    try {
      const sent = goOnline(first.runtime);
      const router = first.runtime.codingAgentAdapter;
      running = await router.startTask({ prompt: "keep going", cwd: directory }, codingContext);
      cancelled = await router.startTask({ prompt: "to be cancelled", cwd: directory }, codingContext);
      await until(() => [running, cancelled].every(task => codingMessages(sent, String(task.task_id)).some(isProgress)), "progress from both turns");
      runningPid = harnessTask(first.runtime, String(running.task_id)).pid ?? 0;
      assert.ok(runningPid > 0, "the adapter exposes the harness pid");
      await until(() => {
        const entry = registryTurns(stateDirectory).find(turn => turn.task_id === running.task_id);
        return Boolean(entry && entry.pid === runningPid && entry.pid_started_at && entry.provider_session_id === "claude-drop-session");
      }, "registry entry with pid, start time and session id");

      // Cancelled by a tool call while offline: buffered as cancelled.
      goOffline(first.runtime);
      await first.runtime.handleMessage({ type: "tool_call", request_id: "cancel-1", tool: "coding_agent.cancel", arguments: { task_id: cancelled.task_id } });
      await until(() => first.runtime.codingTurns.outbox.hasCompletion(String(cancelled.task_id)), "the buffered cancelled completion");
      // Progress of the running turn is buffered while offline.
      await until(() => first.runtime.codingTurns.outbox.messages(String(running.task_id)).length >= 2, "buffered progress");
    } finally {
      // stop() leaves the harness running here; the process going away is what the desktop app's kill does.
      await shutDown(first.daemon);
      dropInstance(first.runtime);
    }
    assert.equal(isProcessAlive(runningPid), true, "stop does not end the running harness");
    assert.deepEqual(registryTurns(stateDirectory).map(turn => turn.task_id), [String(running!.task_id)], "only the running turn stays registered");

    const second = claudeDaemon(directory, command, stateDirectory);
    try {
      second.runtime.websocket.start = async () => undefined;
      await second.daemon.start();
      await until(() => !isProcessAlive(runningPid), "the leftover harness to exit");
      assert.deepEqual(registryTurns(stateDirectory), []);
      const sent = goOnline(second.runtime);
      await connect(second.runtime);
      const completions = codingMessages(sent).filter(message => message.type === "local_task_completed");
      assert.equal(completions.length, 2);
      const byTask = new Map(completions.map(message => [message.task_id, message]));
      const interrupted = byTask.get(String(running!.task_id))!;
      assert.equal(interrupted.status, "interrupted");
      assert.equal(interrupted.result.interrupted_reason, "daemon_restarted");
      assert.equal(interrupted.result.process, "stopped");
      assert.equal(interrupted.result.provider_session_id, "claude-drop-session");
      assert.equal(interrupted.seq, undefined, "a restart report carries no seq");
      const cancelledCompletion = byTask.get(String(cancelled!.task_id))!;
      assert.equal(cancelledCompletion.status, "cancelled");
      assert.equal(typeof cancelledCompletion.seq, "number");
      const interruptedTurn = codingMessages(sent, String(running!.task_id));
      assert.ok(interruptedTurn.length >= 3, "buffered progress is replayed");
      assert.equal(interruptedTurn.at(-1)!.type, "local_task_completed", "events before the completion");
    } finally {
      await shutDown(second.daemon);
    }
  } finally {
    if (runningPid > 0 && isProcessAlive(runningPid)) process.kill(runningPid, "SIGKILL");
    await rm(directory, { recursive: true, force: true });
  }
});

test("coding_agent.reconcile reports known, ended and unknown turns and re-sends events after last_seq", async () => {
  const { daemon, runtime } = makeDaemon();
  try {
    assert.equal(runtime.registry.has("coding_agent.reconcile"), true);
    const capability = runtime.registry.capabilities().find(item => item.name === "coding_agent.reconcile")!;
    assert.equal(capability.access, "passive");
    assert.deepEqual(capability.groups, ["codex"]);
    assert.match(capability.description, /reconnect/);

    const { router, statuses } = fakeRouter();
    runtime.codingAgentAdapter = router;
    const running = String((await router.startTask({ prompt: "a" }, codingContext)).task_id);
    const ended = String((await router.startTask({ prompt: "b" }, codingContext)).task_id);
    // Half-open socket: sends succeed, the server sees nothing.
    goOnline(runtime);
    const runningTask = codingTask(running);
    for (const index of [0, 2, 5, 6]) emitEvent(runtime, runningTask, index);
    const endedTask = codingTask(ended);
    emitEvent(runtime, endedTask, 0);
    emitEvent(runtime, endedTask, 1);
    complete(runtime, endedTask);
    statuses.set(ended, "completed");

    const sent = goOnline(runtime);
    await runtime.handleMessage({
      type: "tool_call",
      request_id: "reconcile-1",
      tool: "coding_agent.reconcile",
      arguments: { tasks: [{ task_id: running, last_seq: 2 }, { task_id: ended, last_seq: 1 }, { task_id: "codex_unknown", last_seq: 0 }] }
    });
    assert.equal(sent[0]!.type, "tool_result", "the answer comes first");
    assert.equal(sent[0]!.status, "ok");
    const [known, finished, unknown] = sent[0]!.result.tasks;
    assert.deepEqual(known, { task_id: running, known: true, status: "running", last_seq: 4, provider_session_id: `thread-${running}`, completion: null });
    assert.equal(finished.known, true);
    assert.equal(finished.status, "completed");
    assert.equal(finished.last_seq, 3);
    assert.equal(finished.completion.type, "local_task_completed");
    assert.equal(finished.completion.seq, 3);
    assert.deepEqual(unknown, { task_id: "codex_unknown", known: false });
    assert.deepEqual(sent.slice(1).map(message => [message.task_id, message.type, message.seq]), [
      [running, "local_task_event", 3],
      [running, "local_task_event", 4],
      [ended, "local_task_event", 2]
    ], "events after last_seq are re-sent, never the completion");

    const tooMany = goOnline(runtime);
    await runtime.handleMessage({
      type: "tool_call",
      request_id: "reconcile-2",
      tool: "coding_agent.reconcile",
      arguments: { tasks: Array.from({ length: 51 }, (_, index) => ({ task_id: `t${index}`, last_seq: 0 })) }
    });
    assert.equal(tooMany[0]!.status, "error");
    assert.equal(tooMany[0]!.error_code, "invalid_arguments");
  } finally {
    await shutDown(daemon);
  }

  // Same enabling rules as the other coding_agent tools.
  const disabled = makeDaemon({ capabilities: { browser: { enabled: false }, codex: { enabled: false } } });
  try {
    assert.equal(disabled.runtime.registry.has("coding_agent.reconcile"), false);
    disabled.runtime.applyCodingAgentConfiguration({ enabled: true, provider: "codex", providers: ["codex"] });
    assert.equal(disabled.runtime.registry.has("coding_agent.reconcile"), true);
    disabled.runtime.applyCodingAgentConfiguration({ enabled: false, provider: "codex", providers: ["codex"] });
    assert.equal(disabled.runtime.registry.has("coding_agent.reconcile"), false);
  } finally {
    await shutDown(disabled.daemon);
  }
});

test("coding_agent.reconcile is refused for an agent run: no turn data, nothing re-sent; the server's agentless call still works", async () => {
  const { daemon, runtime } = makeDaemon();
  try {
    assert.match(runtime.registry.capabilities().find(item => item.name === "coding_agent.reconcile")!.description, /refused for agent runs/);
    const { router, statuses } = fakeRouter();
    runtime.codingAgentAdapter = router;
    const readStatus = router.getStatus.bind(router);
    let statusReads = 0;
    router.getStatus = async (taskId: string) => { statusReads += 1; return readStatus(taskId); };
    const ended = String((await router.startTask({ prompt: "b" }, codingContext)).task_id);
    goOnline(runtime);
    const endedTask = codingTask(ended);
    emitEvent(runtime, endedTask, 0);
    emitEvent(runtime, endedTask, 1);
    complete(runtime, endedTask);
    statuses.set(ended, "completed");
    const pendingResends = (runtime.codingTurns as unknown as { pendingResends: Map<string, unknown> }).pendingResends;

    // Shaped as the server sends a tool call: ids are null when absent, no task_id.
    const toolCall = (requestId: string, ids: { agent_id: number | null; event_run_id: number | null; task_id?: string }) => ({
      type: "tool_call",
      request_id: requestId,
      ...ids,
      runtime_generation: 1,
      requested_action_key: "local_runtime:7:coding_agent",
      tool: "coding_agent.reconcile",
      arguments: { tasks: [{ task_id: ended, last_seq: 0 }] },
      authorized_directories: []
    });
    for (const [requestId, ids] of [
      ["agent-reconcile", { agent_id: 12, event_run_id: 345 }],
      ["agent-id-reconcile", { agent_id: 12, event_run_id: null }],
      ["event-run-reconcile", { agent_id: null, event_run_id: 345 }],
      ["agent-task-reconcile", { agent_id: null, event_run_id: null, task_id: "agent-task-9" }]
    ] as const) {
      const sent = goOnline(runtime);
      runtime.enqueueMessage(toolCall(requestId, ids));
      await runtime.messageQueue;
      assert.equal(sent.length, 1, `${requestId}: only the refusal is sent, no event is re-sent`);
      assert.equal(sent[0]!.type, "tool_result");
      assert.equal(sent[0]!.request_id, requestId);
      assert.equal(sent[0]!.status, "error");
      assert.equal(sent[0]!.error_code, "approval_denied");
      assert.match(sent[0]!.message, /refused for agent runs/);
      assert.equal(sent[0]!.result, undefined, `${requestId}: no turn data`);
      assert.doesNotMatch(JSON.stringify(sent[0]), /done|local_task_completed/, `${requestId}: no completion`);
    }
    assert.equal(statusReads, 0, "refused before any status is read");
    assert.equal(pendingResends.size, 0, "no re-send queued");

    // The handler refuses on its own context too, whatever path called it.
    const handler = runtime.registry.list().find(definition => definition.name === "coding_agent.reconcile")!.handler;
    await assert.rejects(
      async () => handler({ tasks: [{ task_id: ended, last_seq: 0 }] }, { requestId: "direct", agentId: "12", taskId: "345", eventRunId: "345" }),
      (error: Error & { errorCode?: string }) => error.errorCode === "approval_denied"
    );
    assert.equal(statusReads, 0);
    assert.equal(pendingResends.size, 0);

    // The server's own agentless call, shaped as it sends it, still answers and re-sends.
    const sent = goOnline(runtime);
    runtime.enqueueMessage(toolCall("server-reconcile", { agent_id: null, event_run_id: null }));
    await runtime.messageQueue;
    assert.equal(sent[0]!.status, "ok");
    assert.equal(sent[0]!.result.tasks[0].completion.seq, 3);
    assert.deepEqual(sent.slice(1).map(message => [message.task_id, message.type, message.seq]), [
      [ended, "local_task_event", 1],
      [ended, "local_task_event", 2]
    ]);
    assert.equal(statusReads, 1);
    assert.equal(pendingResends.size, 0);
  } finally {
    await shutDown(daemon);
  }
});

test("a WebSocket drop does not stop the harness: progress is buffered, replayed on reconnect, completion delivered once", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "clero-ws-drop-"));
  try {
    const command = await fakeClaudeCli(directory, 40, 40);
    const { daemon, runtime } = claudeDaemon(directory, command, path.join(directory, "state"));
    try {
      runtime.websocket.start = async () => undefined;
      await daemon.start();
      const sent = goOnline(runtime);
      await connect(runtime);
      const router = runtime.codingAgentAdapter;
      const started = await router.startTask({ prompt: "long job", cwd: directory }, codingContext);
      const taskId = String(started.task_id);
      await until(() => codingMessages(sent, taskId).filter(isProgress).length >= 3, "live progress");

      goOffline(runtime);
      runtime.websocket.emit("close");
      const sentBeforeDrop = codingMessages(sent, taskId).length;
      await until(() => runtime.codingTurns.outbox.messages(taskId).length >= 5, "buffered progress");
      const harness = harnessTask(runtime, taskId);
      assert.equal(harness.status, "running");
      assert.equal(isProcessAlive(harness.pid!), true, "the harness keeps running while offline");
      assert.equal(codingMessages(sent, taskId).length, sentBeforeDrop, "nothing was sent while offline");

      goOnline(runtime, sent);
      await connect(runtime);
      await until(() => codingMessages(sent, taskId).some(m => m.type === "local_task_completed"), "the completion", 15_000);
      const turn = codingMessages(sent, taskId);
      assert.deepEqual(turn.map(message => message.seq), Array.from({ length: turn.length }, (_, index) => index + 1), "every message once, in order");
      const completions = turn.filter(message => message.type === "local_task_completed");
      assert.equal(completions.length, 1);
      assert.equal(completions[0]!.status, "completed");
      assert.equal(completions[0]!.result.final_message, "finished");
      assert.ok(turn.filter(isProgress).length >= 40, "all progress arrived");
      await until(() => runtime.codingTurns.outbox.taskIds().length === 0, "an empty outbox");
      assert.deepEqual(runtime.codingTurns.registry.list(), []);
    } finally {
      await shutDown(daemon);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
