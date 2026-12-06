import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { setImmediate as nextTick } from "node:timers/promises";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AntigravityCliAdapter, ClaudeCodeAdapter, CodexCliAdapter, CodingAgentTools, CursorCliAdapter, type CodingAgentProvider } from "@clero-local-agent/coding-agents";
import { WorkspacePolicy } from "@clero-local-agent/workspace";
import { CodingAgentRouter } from "../src/daemon.ts";

const sessionKey = "project-group-chat-task:42:g2";

async function until(check: () => Promise<unknown>) {
  for (let i = 0; i < 200; i++) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.fail("The running harness did not reach the expected state.");
}

for (const provider of ["claude-code", "codex"] as const) {
  test(provider + " accepts a second message inside the original process", async (t) => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "clero-live-test-"));
    const command = path.join(cwd, "harness.mjs");
    const recorder = path.join(cwd, "requests");
    await writeFile(command, `#!/usr/bin/env node
import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";
const out = message => console.log(JSON.stringify(message));
const started = { id: "turn-1" };
let count = 0;
for await (const line of createInterface({ input: process.stdin })) {
  const msg = JSON.parse(line);
  appendFileSync(${JSON.stringify(recorder)}, JSON.stringify({ pid: process.pid, msg }) + "\\n");
  if (msg.type === "user") {
    if (++count === 2) out({ type: "result", subtype: "success", session_id: "claude-1", result: msg.message.content.at(-1).text });
  }
  if (msg.method === "initialize") out({ id: msg.id, result: {} });
  if (msg.method === "thread/start") out({ id: msg.id, result: { thread: { id: "thread-1" } } });
  if (msg.method === "turn/start") out({ id: msg.id, result: { turn: started } });
  if (msg.method === "turn/steer") {
    const text = msg.params.input.at(-1).text;
    if (text === "No acknowledgement") continue;
    if (text === "Reject this steer") {
      out({ id: msg.id, error: { code: -32602, message: "Test rejection" } });
      continue;
    }
    out({ id: msg.id, result: { turnId: started.id } });
    out({ method: "item/completed", params: { threadId: "thread-1", item: { type: "agentMessage", text, attachment: { type: "image", url: "data:image/png;base64,SECRET_IMAGE_BYTES" } } } });
    out({ method: "turn/completed", params: { threadId: "thread-1", turn: { ...started, status: "completed" } } });
  }
}`);
    await chmod(command, 0o700);
    const workspacePolicy = new WorkspacePolicy({ allowedDirectories: [cwd] });
    const router: CodingAgentRouter = new CodingAgentRouter({
      resolveProjectDirectory: () => cwd, signature: () => command,
      create: () => {
        const options = { workspacePolicy, command, onTaskTerminal: (task: {task_id: string}) => router.taskFinished(task.task_id) };
        return provider === "codex" ? new CodexCliAdapter(options) : new ClaudeCodeAdapter(options);
      }
    });
    router.configure(provider, [provider]);
    try {
      const task = await router.startTask({ prompt: "First", cwd, session_key: sessionKey, ephemeral: provider === "codex" }, { requestId: "start" });
      const id = String(task.task_id);
      const requests = async () => (await readFile(recorder, "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
      const followUp = { session_key: sessionKey, message: "Use the new detail", input_id: "follow-up" };
      if (provider === "codex") {
        // Send immediately while the fake app-server is still initializing.
        await assert.rejects(router.sendMessage(id, { ...followUp, message: "Reject this steer" }), /Test rejection/);
        t.mock.timers.enable({ apis: ["setTimeout"] });
        try {
          const unconfirmed = { ...followUp, input_id: "uncertain", message: "No acknowledgement" };
          const pending = router.sendMessage(id, unconfirmed);
          await nextTick(); // Let the adapter write the steer and arm its acknowledgement timer.
          const timedOut = assert.rejects(pending, /did not confirm turn\/steer/);
          t.mock.timers.tick(30000);
          await timedOut;
          await assert.rejects(router.sendMessage(id, unconfirmed), /did not confirm turn\/steer/);
        } finally {
          t.mock.timers.reset();
        }
      }
      const result = await router.sendMessage(id, followUp);
      assert.equal(result.delivery, "stream");
      await until(async () => (await router.getStatus(id)).status === "completed");
      assert.equal((await router.getStatus(id)).final_message, "Use the new detail");
      const records = await requests();
      assert.equal(new Set(records.map(row => row.pid)).size, 1);
      if (provider === "codex") {
        assert.equal(records.find(row => row.msg.method === "thread/start").msg.params.ephemeral, true);
        const steers = records.filter(row => row.msg.method === "turn/steer").map(row => row.msg);
        assert.deepEqual(steers.map(msg => msg.params.input.at(-1).text), ["Reject this steer", "No acknowledgement", followUp.message]);
        const stdout = String((await router.getOutput(id, { include_raw: true })).stdout);
        assert.match(stdout, /item.completed/);
        assert.doesNotMatch(stdout, /SECRET_IMAGE_BYTES/);
        const steer = steers.at(-1);
        assert.equal(steer.params.expectedTurnId, "turn-1");
        assert.equal(steer.params.threadId, "thread-1");
        assert.equal(records.filter(row => row.msg.method === "turn/start").length, 1);
      }
      await assert.rejects(router.sendMessage(id, { session_key: sessionKey, message: "Late" }));
    } finally {
      await router.dispose();
      await rm(cwd, { recursive: true, force: true });
    }
  });
}

for (const provider of ["claude-code", "codex", "cursor", "antigravity"] as const) {
  test(provider + " keeps the sidebar open after a recoverable permission error", async (t) => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "clero-live-recovery-"));
    const command = path.join(cwd, "harness.mjs");
    t.after(() => rm(cwd, { recursive: true, force: true }));
    await writeFile(command, `#!/usr/bin/env node
import { createInterface } from "node:readline";
import { readFileSync } from "node:fs";
if (process.argv.includes("--help")) process.exit(0);
const provider = ${JSON.stringify(provider)};
const out = value => console.log(JSON.stringify(value));
const warning = "Permission denied on first attempt. Trying another directory.";
const finish = text => {
  if (text === "fail") {
    out({ type: "result", subtype: "error_during_execution", is_error: true, errors: ["Network unavailable"] });
    process.exitCode = 1;
  } else {
    out({ type: "result", subtype: "success", result: text });
  }
};
console.error("Operation not permitted");
if (provider === "cursor" || provider === "antigravity") {
  let prompt = process.argv.at(-1);
  if (provider === "antigravity") {
    prompt = "";
    for await (const chunk of process.stdin) prompt += chunk;
  }
  const file = JSON.parse(prompt.match(/"[^"]*messages.jsonl"/)[0]);
  out({ type: "assistant", text: warning });
  const timer = setInterval(() => {
    const line = readFileSync(file, "utf8").trim();
    if (!line) return;
    clearInterval(timer);
    finish(JSON.parse(line).text);
  }, 10);
} else {
  for await (const line of createInterface({ input: process.stdin })) {
    const msg = JSON.parse(line);
    if (msg.type === "user") {
      const text = msg.message.content.at(-1).text;
      if (text === "start") out({ type: "assistant", text: warning });
      else finish(text);
    }
    if (msg.method === "initialize") out({ id: msg.id, result: {} });
    if (msg.method === "thread/start") out({ id: msg.id, result: { thread: { id: "one" } } });
    if (msg.method === "turn/start" || msg.method === "turn/steer") {
      const start = msg.method === "turn/start";
      out({ id: msg.id, result: start ? { turn: { id: "t" } } : { turnId: "t" } });
      const text = start ? warning : msg.params.input.at(-1).text;
      if (text === "fail") {
        const turn = { id: "t", status: "failed", error: { message: "Network unavailable" } };
        out({ method: "turn/completed", params: { threadId: "one", turn } });
        continue;
      }
      out({ method: "item/completed", params: { threadId: "one", item: { type: "agentMessage", text } } });
      if (!start) out({ method: "turn/completed", params: { threadId: "one", turn: { id: "t", status: "completed" } } });
    }
  }
}
`, { mode: 0o700 });
    const Adapter = { "claude-code": ClaudeCodeAdapter, codex: CodexCliAdapter, cursor: CursorCliAdapter, antigravity: AntigravityCliAdapter }[provider];
    let sawWarning = false;
    const router: CodingAgentRouter = new CodingAgentRouter({
      resolveProjectDirectory: () => cwd, signature: () => command,
      create: () => new Adapter({
        command, workspacePolicy: new WorkspacePolicy({ allowedDirectories: [cwd] }),
        onTaskEvent: (_, event) => {
          if (event.type === "assistant" || event.type === "item.completed") sawWarning = true;
        },
        onTaskTerminal: task => router.taskFinished(task.task_id)
      })
    });
    t.after(() => router.dispose());
    router.configure(provider, [provider]);
    const task = await router.startTask({ prompt: "start", cwd, session_key: sessionKey }, { requestId: "start" });
    const id = String(task.task_id);
    await until(async () => sawWarning || (await router.getStatus(id)).status !== "running");
    assert.equal((await router.getStatus(id)).status, "running");
    await router.sendMessage(id, { session_key: sessionKey, message: "Use the workspace" });
    await until(async () => (await router.getStatus(id)).status !== "running");
    const status = await router.getStatus(id);
    assert.equal(status.status, "completed");
    assert.equal(status.final_message, "Use the workspace");
    assert.equal(status.blocked_reason, undefined);

    sawWarning = false;
    const next = await router.startTask({ prompt: "start", cwd, session_key: sessionKey }, { requestId: "next" });
    const nextId = String(next.task_id);
    await until(async () => sawWarning);
    await router.sendMessage(nextId, { session_key: sessionKey, message: "fail" });
    await until(async () => (await router.getStatus(nextId)).status !== "running");
    const failed = await router.getStatus(nextId);
    assert.equal(failed.status, "failed");
    assert.equal(failed.blocked_reason, undefined);
    assert.equal(failed.final_message, "Network unavailable");
    assert.equal((await router.getOutput(nextId)).message, "Network unavailable");
  });
}

test("Claude sidebar accepts input across background commands, agents and resumptions", async (t) => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "clero-claude-agents-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const command = path.join(cwd, "claude.mjs");
  await writeFile(command, `#!/usr/bin/env node
import { createInterface } from "node:readline";
const out = event => console.log(JSON.stringify(event));
const agents = (...ids) => out({
  type: "system", subtype: "background_tasks_changed",
  tasks: ids.map(task_id => ({ task_id, task_type: "local_agent" }))
});
let turn = 0;
for await (const line of createInterface({ input: process.stdin })) {
  const text = JSON.parse(line).message.content.at(-1).text;
  if (text === "launch") agents("a", "b");
  if (text === "any updates?") {
    agents("b");
    out({ type: "system", subtype: "background_tasks_changed", parent_tool_use_id: "child", tasks: [] });
  }
  if (text === "resume") {
    agents();
    agents("a");
  }
  if (text === "finish") agents();
  if (text === "error") agents("a");
  if (text === "denied") {
    out({ type: "result", subtype: "success", is_error: true, result: "Permission denied for this operation" });
    continue;
  }
  if (text === "blocked") {
    process.stderr.write("Permission denied by sandbox policy", () => process.exit(1));
    break;
  }
  if (text === "network") {
    process.stderr.write("Permission denied on first attempt\\nConnection reset by peer\\n", () => process.exit(1));
    break;
  }
  if (text === "tests") out({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_type: "local_bash" }] });
  out({ type: "result", subtype: "success", is_error: text === "error", result: ++turn + " " + text });
}
`, { mode: 0o700 });
  const adapter = new ClaudeCodeAdapter({ command, workspacePolicy: new WorkspacePolicy({ allowedDirectories: [cwd] }) });
  async function launch(prompt: string) {
    const task = await adapter.startTask({ cwd, live_input: true, prompt }, { requestId: "start" });
    const id = String(task.task_id);
    t.after(async () => { await adapter.cancel(id); });
    return id;
  }

  const id = await launch("launch");
  for (const [reply, message] of [["1 launch", "any updates?"], ["2 any updates?", "resume"], ["3 resume", "tests"], ["4 tests", "finish"]]) {
    await until(async () => (await adapter.getStatus(id)).final_message === reply);
    assert.equal((await adapter.sendMessage(id, { message })).delivery, "stream");
  }
  await until(async () => (await adapter.getStatus(id)).status === "completed");
  assert.equal((await adapter.getStatus(id)).final_message, "5 finish");

  const failed = await launch("error");
  await until(async () => (await adapter.getStatus(failed)).status !== "running");
  assert.equal((await adapter.getStatus(failed)).status, "failed");
  assert.equal((await adapter.getStatus(failed)).exit_code, 0);
  const denied = await launch("denied");
  await until(async () => (await adapter.getStatus(denied)).status !== "running");
  const denial = await adapter.getStatus(denied);
  assert.equal(denial.exit_code, 0);
  assert.equal(denial.status, "blocked");
  assert.match(String(denial.blocked_reason), /Permission denied/);
  const blocked = await launch("blocked");
  await until(async () => (await adapter.getStatus(blocked)).status !== "running");
  assert.equal((await adapter.getStatus(blocked)).status, "blocked");
  assert.match(String((await adapter.getStatus(blocked)).blocked_reason), /Permission denied/);
  const network = await launch("network");
  await until(async () => (await adapter.getStatus(network)).status !== "running");
  const disconnected = await adapter.getStatus(network);
  assert.equal(disconnected.status, "failed");
  assert.equal(disconnected.final_message, "Connection reset by peer");
  assert.equal(disconnected.blocked_reason, undefined);
  const longRunning = await launch("tests");
  await until(async () => (await adapter.getStatus(longRunning)).final_message === "1 tests");
  assert.equal((await adapter.cancel(longRunning)).status, "cancelled");
});

test("Claude keeps input open when a follow-up is queued across a result", async (t) => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "clero-claude-queue-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const command = path.join(cwd, "claude.mjs");
  await writeFile(command, `#!/usr/bin/env node
import { createInterface } from "node:readline";
const out = event => console.log(JSON.stringify(event));
for await (const line of createInterface({ input: process.stdin })) {
  const { uuid, message } = JSON.parse(line);
  const text = message.content.at(-1).text;
  out({ type: "command_lifecycle", command_uuid: uuid, state: "queued" });
  if (text === "discard") {
    out({ type: "result", subtype: "error_during_execution", errors: ["Connection lost"] });
    continue; // Discard the queued command and wait for EOF.
  }
  if (text === "second") out({ type: "result", subtype: "success", result: "first" });
  out({ type: "command_lifecycle", command_uuid: uuid, state: "started" });
  if (text === "second") out({ type: "assistant", text: "working on second" });
  if (text === "third") out({ type: "result", subtype: "success", result: "all done" });
}
`, { mode: 0o700 });
  const adapter = new ClaudeCodeAdapter({ command, workspacePolicy: new WorkspacePolicy({ allowedDirectories: [cwd] }) });
  const task = await adapter.startTask({ cwd, live_input: true, prompt: "first" }, { requestId: "start" });
  const id = String(task.task_id);
  t.after(async () => { await adapter.cancel(id); });
  await adapter.sendMessage(id, { message: "second" });
  await until(async () => (await adapter.getStatus(id)).final_message === "working on second");
  await adapter.sendMessage(id, { message: "third" });
  await until(async () => (await adapter.getStatus(id)).status === "completed");
  assert.equal((await adapter.getStatus(id)).final_message, "all done");

  const next = await adapter.startTask({ cwd, live_input: true, prompt: "first" }, { requestId: "next" });
  const nextId = String(next.task_id);
  t.after(async () => { await adapter.cancel(nextId); });
  await adapter.sendMessage(nextId, { message: "discard" });
  await until(async () => (await adapter.getStatus(nextId)).status !== "running");
  const failed = await adapter.getStatus(nextId);
  assert.equal(failed.status, "failed");
  assert.equal(failed.exit_code, 0);
  assert.equal(failed.final_message, "Connection lost");
});

test("Claude sidebar keeps scheduled turns live until the wakeup fires or is stopped", async (t) => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "clero-claude-wakeup-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const command = path.join(cwd, "claude.mjs");
  await writeFile(command, `#!/usr/bin/env node
import { createInterface } from "node:readline";
const out = event => console.log(JSON.stringify(event));
const wakeup = (id, result, parent = null, failed = false) => {
  const tool = { type: "tool_use", id, name: "ScheduleWakeup", input: {} };
  const response = { type: "tool_result", tool_use_id: id, is_error: failed };
  out({ type: "assistant", parent_tool_use_id: parent, message: { content: [tool] } });
  out({ type: "user", parent_tool_use_id: parent, message: { content: [response] }, tool_use_result: result });
};
const start = scheduled_for => out({ type: "command_lifecycle", state: "started", wakeup_source: "loop_wakeup", scheduled_for });
const first = Date.now() + 60000;
for await (const line of createInterface({ input: process.stdin })) {
  const text = JSON.parse(line).message.content.at(-1).text;
  if (text === "schedule") wakeup("one", { scheduledFor: first });
  if (text === "again") {
    start(first);
    wakeup("two", { scheduledFor: first + 60000 });
  }
  if (text === "finish") start(first + 60000);
  if (text === "stop") wakeup("stop", { stopped: true, scheduledFor: 0 });
  if (text === "child") wakeup("nested", { scheduledFor: first }, "worker");
  if (text === "failed") wakeup("failed", { scheduledFor: first }, null, true);
  out({ type: "result", subtype: "success", result: text });
}
`, { mode: 0o700 });
  const adapter = new ClaudeCodeAdapter({ command, workspacePolicy: new WorkspacePolicy({ allowedDirectories: [cwd] }) });
  async function launch(prompt: string) {
    const task = await adapter.startTask({ cwd, live_input: true, prompt }, { requestId: "start" });
    const id = String(task.task_id);
    t.after(async () => { await adapter.cancel(id); });
    return id;
  }

  const id = await launch("schedule");
  for (const [reply, message] of [["schedule", "check progress"], ["check progress", "again"], ["again", "finish"]]) {
    await until(async () => (await adapter.getStatus(id)).final_message === reply);
    assert.equal((await adapter.getStatus(id)).status, "running");
    await adapter.sendMessage(id, { message });
  }
  await until(async () => (await adapter.getStatus(id)).status === "completed");
  assert.equal((await adapter.getStatus(id)).final_message, "finish");

  const stopped = await launch("schedule");
  await until(async () => (await adapter.getStatus(stopped)).final_message === "schedule");
  await adapter.sendMessage(stopped, { message: "stop" });
  await until(async () => (await adapter.getStatus(stopped)).status === "completed");

  const cancelled = await launch("schedule");
  await until(async () => (await adapter.getStatus(cancelled)).final_message === "schedule");
  assert.equal((await adapter.cancel(cancelled)).status, "cancelled");
  for (const prompt of ["child", "failed"]) {
    const other = await launch(prompt);
    await until(async () => (await adapter.getStatus(other)).status === "completed");
  }
});

for (const provider of ["antigravity", "cursor"] as CodingAgentProvider[]) {
  test(provider + " exposes input to the active run and isolates other sessions", async () => {
    let prompt = "";
    let hookUrl = "";
    let starts = 0;
    let stops = 0;
    const router: CodingAgentRouter = new CodingAgentRouter({
      resolveProjectDirectory: () => "/project", signature: () => provider,
      create: () => ({
        async startTask(args) { starts++; prompt = String(args.prompt); hookUrl = String(args.live_hook_url); return { task_id: "active", status: "running" }; },
        async getStatus() { return { status: "running" }; },
        async getOutput() { return {}; },
        async cancel() { stops++; return {}; }
      })
    });
    router.configure(provider, [provider]);
    try {
      await router.startTask({ session_key: sessionKey, prompt: "Keep working" }, { requestId: "start" });
      const args = { task_id: "active", message: "A new detail", session_key: sessionKey, input_id: "a58c454c-6e58-4156-bb88-04b8e5f9a98e" };
      const send = new CodingAgentTools(router).sidebarInputDefinition();
      await assert.rejects(async () => send.handler(args, { requestId: "bad", agentId: "another" }));
      await assert.rejects(router.sendMessage("active", { ...args, session_key: "other" }));
      assert.deepEqual(await send.handler(args, { requestId: "from-sidebar" }), { delivery: "inbox" });
      assert.deepEqual(await send.handler(args, { requestId: "retry" }), { delivery: "inbox" });
      const match = prompt.match(/("(?:[^"\\]|\\.)*messages\.jsonl")/);
      assert.ok(match);
      const filename = JSON.parse(match[1]);
      assert.deepEqual(JSON.parse(await readFile(filename, "utf8")), { text: "A new detail" });
      assert.equal(starts, 1);
      assert.equal(stops, 0);
      if (process.env.CLERO_TEST_REQUIRE_HOOK_LOOPBACK) assert.ok(hookUrl);
      if (hookUrl) {
        const headers = { "x-clero-conversation": "original" };
        assert.deepEqual(await (await fetch(hookUrl, { headers })).json(), []);
        const next = { ...args, input_id: "hook-message", message: "Only through the hook" };
        await router.sendMessage("active", next);
        assert.deepEqual(JSON.parse(await readFile(filename, "utf8")), { text: args.message });
        const relativePath = "packages/coding-agents/src/sidebar-input-plugin/hooks/read-input.mjs";
        const script = existsSync(relativePath) ? relativePath : path.join("local-agent", relativePath);
        const hook = spawn(process.execPath, [script], { env: { ...process.env, CLERO_SIDEBAR_INPUT_URL: hookUrl } });
        const output: Buffer[] = [];
        hook.stdout.on("data", chunk => output.push(chunk));
        const exited = new Promise(resolve => hook.once("close", resolve));
        hook.stdin.end(JSON.stringify(provider === "antigravity"
          ? { conversationId: "original", hookEventName: "PreInvocation" }
          : { conversation_id: "original", hook_event_name: "postToolUse" }));
        assert.equal(await exited, 0);
        assert.deepEqual(JSON.parse(Buffer.concat(output).toString()), provider === "antigravity"
          ? { injectSteps: [{ userMessage: next.message }] }
          : { additional_context: "Messages from the user in the Clero sidebar:\nOnly through the hook" });
        assert.deepEqual(await (await fetch(hookUrl, { headers })).json(), []);
        assert.equal((await fetch(hookUrl, { headers: { "x-clero-conversation": "other" } })).status, 404);
      }
      router.taskFinished("active");
      await until(async () => readFile(filename).then(() => false, () => true));
      await assert.rejects(router.sendMessage("active", args));
    } finally {
      await router.dispose();
    }
  });
}
