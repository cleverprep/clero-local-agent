import assert from "node:assert/strict";
import test from "node:test";
import { normalizeCodingTaskActions, type CodingTaskAction } from "../src/index.ts";
import type { JsonObject } from "@clero-local-agent/protocol";

test("Claude resumes through SendMessage only when a worker actually starts", () => {
  const state = new Map<string, CodingTaskAction>();
  const event = (value: JsonObject) => normalizeCodingTaskActions("claude-code", value, state);
  const send = (id: string, to: string) => event({ type: "tool_use", id, name: "SendMessage", input: { to, message: "private body" } });
  const ack = (id: string) => event({ type: "tool_result", tool_use_id: id });
  assert.equal(send("ordinary", "reviewer")[0]?.kind, "tool");
  assert.equal(ack("ordinary")[0]?.kind, "tool");
  assert.deepEqual(event({ type: "system", subtype: "task_started", task_type: "local_bash", task_id: "bash" }), []);
  assert.deepEqual(event({ type: "system", subtype: "task_notification", task_id: "bash", status: "completed" }), []);

  send("resume", "docs");
  const start = event({ type: "system", subtype: "task_started", task_id: "docs", tool_use_id: "resume",
    description: "Check documents", task_type: "local_agent", run_id: "01" });
  assert.deepEqual(start, [{ id: "resume", name: "running", phase: "started", kind: "subagent", detail: "Check documents" }]);
  assert.deepEqual(ack("resume"), []);
  const child = event({ type: "tool_use", id: "read", name: "Read", input: { file_path: "doc.ts" },
    parent_tool_use_id: "resume", agent_id: "docs" });
  assert.equal(child[0]?.id, "claude-child/resume/read");
  const notify = (run_id: string, status: string) => event({ type: "system", subtype: "task_notification", task_id: "docs", run_id, status });
  assert.equal(notify("01", "completed")[0]?.name, "finished");

  send("again", "docs");
  ack("again");
  const resumed = event({ type: "system", subtype: "task_started", task_id: "docs", run_id: "02", task_type: "local_agent" });
  assert.deepEqual(resumed, [{ ...start[0], id: "again" }]);
  event({ type: "tool_result", tool_use_id: "read", parent_tool_use_id: "resume", agent_id: "docs" });
  assert.deepEqual(notify("01", "failed"), []);
  assert.deepEqual(notify("02", "stopped").map(a => [a.id, a.name]), [["again", "stopped"]]);
  assert.deepEqual(ack("again"), []);
});

test("Claude matches simultaneous resumes when only the child tools identify their parent", () => {
  const state = new Map<string, CodingTaskAction>();
  const event = (value: JsonObject) => normalizeCodingTaskActions("claude-code", value, state);
  for (const to of ["docs", "sheets"]) {
    event({ type: "tool_use", id: "send-" + to, name: "SendMessage", input: { message: "private", to } });
    event({ type: "tool_result", tool_use_id: "send-" + to });
    const actions = event({ type: "tool_use", parent_tool_use_id: "send-" + to, id: "read", name: "Read", input: {} });
    assert.deepEqual(actions.map(a => a.id), ["send-" + to, "claude-child/send-" + to + "/read"]);
    assert.equal(actions[0]?.name, "running");
    assert.equal(actions[0]?.detail, to);
  }
  const finish = (task_id: string, status: string) => event({ type: "system", subtype: "task_notification", task_id, status });
  assert.deepEqual(finish("sheets", "completed").map(a => [a.id, a.name]), [["send-sheets", "finished"]]);
  assert.deepEqual(finish("docs", "failed").map(a => [a.id, a.name]), [["send-docs", "failed"]]);
});

test("Claude can track a task without a tool_use_id, including its report after reconnect", () => {
  const state = new Map<string, CodingTaskAction>();
  const event = (value: JsonObject) => normalizeCodingTaskActions("claude-code", value, state);
  const task = { type: "system", task_id: "docs" };
  const start = event({ ...task, subtype: "task_started", task_type: "local_agent", description: "Verify docs" })[0];
  assert.equal(start?.name, "running");
  assert.deepEqual(event({ ...task, subtype: "task_progress" }), []);
  const child = event({ type: "tool_use", parent_tool_use_id: "other-call", agent_id: "docs", id: "read", name: "Read", input: {} });
  assert.equal(child[0]?.id, "claude-child/" + encodeURIComponent(start!.id) + "/read");
  const result = event({ ...task, subtype: "task_notification", status: "completed" })[0];
  assert.equal(result?.id, start?.id);
  assert.equal(result?.name, "finished");
});

test("Claude can recover a resumed worker from child activity after a fresh turn", () => {
  const state = new Map<string, CodingTaskAction>();
  const event = (value: JsonObject) => normalizeCodingTaskActions("claude-code", value, state);
  const child = event({ type: "tool_use", name: "Bash", id: "b", input: { command: "pwd" },
    parent_tool_use_id: "p", agent_id: "docs" });
  assert.deepEqual(child.map(a => [a.id, a.name]), [["p", "running"], ["claude-child/p/b", "Bash"]]);
  const update = (status: string) => event({ type: "system", subtype: "task_updated", task_id: "docs", patch: { status } });
  assert.equal(update("failed")[0]?.name, "failed");
  assert.deepEqual(update("running"), []);
  assert.deepEqual(event({ type: "tool_result", tool_use_id: "b", parent_tool_use_id: "p" }).map(a => a.id), ["claude-child/p/b"]);
});

test("Claude groups nested calls by invocation and routes a task-only stop to the nested worker", () => {
  const state = new Map<string, CodingTaskAction>();
  const event = (value: JsonObject) => normalizeCodingTaskActions("claude-code", value, state);
  event({ type: "tool_use", id: "p", name: "Agent", input: { description: "Review" } });
  event({ type: "tool_use", id: "nested", parent_tool_use_id: "p", name: "Task", input: { description: "Verify" } });
  event({ type: "system", subtype: "task_started", tool_use_id: "nested", task_id: "n" });
  const result = event({ type: "system", subtype: "task_updated", task_id: "n", patch: { status: "killed" } });
  assert.deepEqual(result.map(a => [a.id, a.name]), [["claude-child/p/nested", "stopped"]]);
  assert.equal(event({ type: "tool_result", tool_use_id: "p" })[0]?.name, "finished");
});
