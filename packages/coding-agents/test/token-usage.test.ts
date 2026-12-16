import assert from "node:assert/strict";
import { chmod, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import type { JsonObject, RunTokenUsage } from "@clero-local-agent/protocol";
import { WorkspacePolicy } from "@clero-local-agent/workspace";
import { ClaudeCodeAdapter, CodexCliAdapter, type CodingAgentAdapter, type CodingTask, type CodingTaskEvent } from "../src/index.ts";
import { addTokenUsage, claudeTokenUsage, codexLiveTokenUsage, codexTokenUsage } from "../src/token-usage.ts";

// Real payloads (Claude Code 2.1.332, codex-cli 0.167.0).
const claudeResult = {
  type: "result", subtype: "success", session_id: "claude-session", total_cost_usd: 0.0121,
  usage: { input_tokens: 2, cache_creation_input_tokens: 18089, cache_read_input_tokens: 28055, output_tokens: 5 },
  modelUsage: { "claude-haiku-5-5": { inputTokens: 4, outputTokens: 10, cacheReadInputTokens: 28055, cacheCreationInputTokens: 59231, costUSD: 0.0121 } }
};
const codexUsage = { input_tokens: 44945, cached_input_tokens: 35806, cache_write_input_tokens: 0, output_tokens: 10, reasoning_output_tokens: 0 };

test("Claude: modelUsage is the session total, usage the turn when there is no modelUsage", () => {
  assert.deepEqual(claudeTokenUsage(claudeResult), {
    scope: "session", session_id: "claude-session", input_tokens: 59235, cached_input_tokens: 28055, output_tokens: 10
  });
  const { modelUsage: _, ...withoutModels } = claudeResult;
  assert.deepEqual(claudeTokenUsage(withoutModels), {
    scope: "turn", session_id: "claude-session", input_tokens: 18091, cached_input_tokens: 28055, output_tokens: 5
  });
  assert.deepEqual(claudeTokenUsage({ ...withoutModels, modelUsage: { m: { inputTokens: 0, costUSD: 3 } } })?.scope, "turn");
  assert.equal(claudeTokenUsage({ type: "result", session_id: "s", total_cost_usd: 1 }), undefined);
});

test("Codex exec and live: input excludes the cached part, never below zero", () => {
  const expected = { scope: "session", session_id: "thread-1", input_tokens: 9139, cached_input_tokens: 35806, output_tokens: 10 };
  assert.deepEqual(codexTokenUsage(codexUsage, "thread-1"), expected);
  assert.deepEqual(codexLiveTokenUsage({
    threadId: "thread-1", turnId: "t",
    tokenUsage: { total: { inputTokens: 44945, cachedInputTokens: 35806, outputTokens: 10, totalTokens: 44955 }, last: { totalTokens: 1 }, modelContextWindow: 9 }
  }), expected);
  assert.deepEqual(codexTokenUsage({ input_tokens: 5, cached_input_tokens: 9, output_tokens: 1 }, undefined), {
    scope: "session", input_tokens: 0, cached_input_tokens: 9, output_tokens: 1
  });
  assert.equal(codexLiveTokenUsage({ threadId: "t", tokenUsage: { last: { inputTokens: 4 } } }), undefined);
});

test("only non-negative safe integers count; an all-zero report is none; ids are trimmed to 200", () => {
  assert.equal(codexTokenUsage({ input_tokens: 0, cached_input_tokens: 0, output_tokens: 0 }, "t"), undefined);
  assert.equal(codexTokenUsage({ input_tokens: -5, cached_input_tokens: "7", output_tokens: 1.5 }, "t"), undefined);
  assert.deepEqual(codexTokenUsage({ input_tokens: 2 ** 60, output_tokens: 3 }, "  " + "x".repeat(300)), {
    scope: "session", session_id: "x".repeat(200), input_tokens: 0, cached_input_tokens: 0, output_tokens: 3
  });
  assert.equal(codexTokenUsage({ output_tokens: 3 }, "   ")?.session_id, undefined);
  assert.equal(codexTokenUsage("usage", "t"), undefined);
});

test("per-turn reports of one task add up; a session total replaces them", () => {
  const turn = (n: number): RunTokenUsage => ({ scope: "turn", session_id: "s", input_tokens: n, cached_input_tokens: n, output_tokens: n });
  assert.deepEqual(addTokenUsage(addTokenUsage(undefined, turn(1)), turn(2)), turn(3));
  const session: RunTokenUsage = { scope: "session", session_id: "s", input_tokens: 9, cached_input_tokens: 0, output_tokens: 1 };
  assert.deepEqual(addTokenUsage(turn(3), session), session);
  const updated = addTokenUsage(addTokenUsage(session, turn(1)), turn(2));
  assert.deepEqual(updated, { ...session, input_tokens: 12, cached_input_tokens: 3, output_tokens: 4 });
  assert.deepEqual(addTokenUsage(updated, session), session);
  const other = { ...turn(1), session_id: "other" };
  assert.deepEqual(addTokenUsage(updated, other), other);
});

// ---------------------------------------------------------------- adapters (fake harness CLIs)

async function fakeCli(t: TestContext, script: string) {
  const cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), "clero-token-usage-")));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const command = path.join(cwd, "harness.mjs");
  await writeFile(command, `#!/usr/bin/env node\nimport { createInterface } from "node:readline";\nconst out = value => console.log(JSON.stringify(value));\n${script}`);
  await chmod(command, 0o700);
  return { cwd, command };
}

/** Runs one task to its end; returns the token usage seen at each `token_usage.updated` and the task's event log. */
async function runTask(
  create: (options: { workspacePolicy: WorkspacePolicy; command: string; onTaskEvent: (task: CodingTask, event: CodingTaskEvent) => void; onTaskTerminal: () => void }) => CodingAgentAdapter,
  cli: { cwd: string; command: string },
  args: JsonObject = {}
) {
  const reports: RunTokenUsage[] = [];
  const indexes: number[] = [];
  let resolveFinished!: () => void;
  const finished = new Promise<void>(resolve => { resolveFinished = resolve; });
  let finalUsage: RunTokenUsage | undefined;
  const adapter = create({
    workspacePolicy: new WorkspacePolicy({ allowedDirectories: [cli.cwd] }), command: cli.command,
    onTaskEvent: (task, event) => {
      indexes.push(event.index);
      if (event.type === "token_usage.updated") reports.push({ ...task.tokenUsage! });
      finalUsage = task.tokenUsage;
    },
    onTaskTerminal: () => resolveFinished()
  });
  const task = await adapter.startTask({ prompt: "test", cwd: cli.cwd, ...args }, { requestId: "r", taskId: "t" });
  await finished;
  const snapshot = await adapter.getOutput(String(task.task_id));
  assert.equal(snapshot.status, "completed");
  assert.equal(new Set(indexes).size, indexes.length, "usage and recorded events have distinct indexes");
  assert.equal((snapshot.events as JsonObject[]).some(event => event.type === "token_usage.updated"), false, "not in the event log");
  assert.equal(JSON.stringify(await adapter.getStatus(String(task.task_id))).includes("tokenUsage"), false);
  return { reports, finalUsage };
}

test("Codex exec reports the thread total of turn.completed once", { skip: process.platform === "win32", timeout: 10000 }, async t => {
  const cli = await fakeCli(t, `process.stdin.resume();
process.stdin.on("end", () => {
  out({ type: "thread.started", thread_id: "thread-exec" });
  out({ type: "item.completed", item: { id: "i", type: "agent_message", text: "done" } });
  out({ type: "turn.completed", usage: ${JSON.stringify(codexUsage)} });
});`);
  const { reports, finalUsage } = await runTask(options => new CodexCliAdapter(options), cli);
  const expected = { scope: "session", session_id: "thread-exec", input_tokens: 9139, cached_input_tokens: 35806, output_tokens: 10 };
  assert.deepEqual(reports, [expected]);
  assert.deepEqual(finalUsage, expected);
});

test("Codex live reports the latest thread total once, when the turn ends", { skip: process.platform === "win32", timeout: 10000 }, async t => {
  const cli = await fakeCli(t, `const thread = "thread-live";
const usage = (input, cached, output) => ({ method: "thread/tokenUsage/updated", params: { threadId: thread, turnId: "turn-1",
  tokenUsage: { total: { inputTokens: input, cachedInputTokens: cached, outputTokens: output }, last: { totalTokens: 10 }, modelContextWindow: 1000 } } });
for await (const line of createInterface({ input: process.stdin })) {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") out({ id: msg.id, result: {} });
  if (msg.method === "thread/start") out({ id: msg.id, result: { thread: { id: thread } } });
  if (msg.method === "turn/start") {
    out({ id: msg.id, result: { turn: { id: "turn-1" } } });
    out(usage(100, 40, 7));
    out(usage(250, 100, 12));
    out({ method: "item/completed", params: { threadId: thread, item: { type: "agentMessage", text: "done" } } });
    out({ method: "turn/completed", params: { threadId: thread, turn: { id: "turn-1", status: "completed" } } });
  }
}`);
  const { reports } = await runTask(options => new CodexCliAdapter(options), cli, { live_input: true });
  assert.deepEqual(reports, [{ scope: "session", session_id: "thread-live", input_tokens: 150, cached_input_tokens: 100, output_tokens: 12 }]);
});

test("Claude Code reports the session total of its result, never cost", { skip: process.platform === "win32", timeout: 10000 }, async t => {
  const cli = await fakeCli(t, `process.stdin.resume();
process.stdin.on("end", () => {
  out({ type: "result", parent_tool_use_id: "child", session_id: "child", usage: { output_tokens: 99 } });
  out({ ...${JSON.stringify(claudeResult)}, result: "done" });
});`);
  const { reports, finalUsage } = await runTask(options => new ClaudeCodeAdapter(options), cli);
  const expected = { scope: "session", session_id: "claude-session", input_tokens: 59235, cached_input_tokens: 28055, output_tokens: 10 };
  assert.deepEqual(reports, [expected]);
  assert.deepEqual(finalUsage, expected);
  assert.doesNotMatch(JSON.stringify(finalUsage), /cost/i);
});
