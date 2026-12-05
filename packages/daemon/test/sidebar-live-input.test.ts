import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ClaudeCodeAdapter, CodexCliAdapter, CodingAgentTools, type CodingAgentProvider } from "@clero-local-agent/coding-agents";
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
  test(provider + " accepts a second message inside the original process", async () => {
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
    out({ id: msg.id, result: { turnId: started.id } });
    out({ method: "item/completed", params: { threadId: "thread-1", item: { type: "agentMessage", text: msg.params.input.at(-1).text } } });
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
      const task = await router.startTask({ prompt: "First", cwd, session_key: sessionKey }, { requestId: "start" });
      const id = String(task.task_id);
      const requests = async () => (await readFile(recorder, "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
      await until(async () => (await requests()).some(row => row.msg.method === "turn/start" || row.msg.type === "user"));
      const result = await router.sendMessage(id, { session_key: sessionKey, message: "Use the new detail" });
      assert.equal(result.delivery, "stream");
      await until(async () => (await router.getStatus(id)).status === "completed");
      assert.equal((await router.getStatus(id)).final_message, "Use the new detail");
      const records = await requests();
      assert.equal(new Set(records.map(row => row.pid)).size, 1);
      if (provider === "codex") {
        const steer = records.find(row => row.msg.method === "turn/steer").msg;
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
      const send = new CodingAgentTools(router).definitions().find(tool => tool.name === "coding_agent.send_message")!;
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
          ? { injectSteps: [{ userMessage: "A new detail" }] }
          : { additional_context: "Messages from the user in the Clero sidebar:\nA new detail" });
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
