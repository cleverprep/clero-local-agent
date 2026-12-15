import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { StaticApprovalProvider } from "@clero-local-agent/approvals";
import { ToolExecutionError } from "@clero-local-agent/mcp-runtime";
import type { JsonObject, JsonValue } from "@clero-local-agent/protocol";
import { WorkspacePolicy } from "@clero-local-agent/workspace";
import {
  AntigravityCliAdapter,
  ClaudeCodeAdapter,
  CodexCliAdapter,
  CursorCliAdapter,
  findStoredCodingSession,
  normalizeCodingTaskActions,
  type CodingAgentAdapter,
  type CodingSessionState,
  type CodingTaskEvent
} from "../src/index.ts";

test("each harness refuses to launch on a different branch without switching it", async (t) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "clero-branch-test-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: workspace });
  const options = {
    workspacePolicy: new WorkspacePolicy({ allowedDirectories: [workspace] }),
    command: await createFakeCodex(workspace, 0)
  };
  const context = { requestId: "branch", leaseId: "lease", agentId: "agent" };
  for (const Adapter of [CodexCliAdapter, ClaudeCodeAdapter, AntigravityCliAdapter, CursorCliAdapter]) {
    const adapter = new Adapter(options);
    await assert.rejects(
      adapter.startTask({ prompt: "inspect repo", expected_branch: "feature" }, context),
      /not on the expected branch/
    );
  }
  assert.equal(execFileSync("git", ["symbolic-ref", "HEAD"], { cwd: workspace, encoding: "utf8" }).trim(), "refs/heads/main");
  const adapter = new CodexCliAdapter(options);
  const start = await adapter.startTask({ prompt: "inspect repo", expected_branch: "main" }, context);
  const status = await waitForTerminalStatus(adapter, stringField(start, "task_id"));
  assert.equal(status.status, "completed");
});

test("runs codex exec as an async JSONL task", async (t) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "clero-codex-test-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const resolvedWorkspace = await realpath(workspace);
  const fakeCodex = await createFakeCodex(workspace, 0);
  const terminalTasks: Array<{ agent_id?: string; event_run_id?: string }> = [];
  const streamedEvents: CodingTaskEvent[] = [];
  const adapter = new CodexCliAdapter({
    workspacePolicy: new WorkspacePolicy({ allowedDirectories: [workspace] }),
    command: fakeCodex,
    defaultModel: "gpt-5.3-codex",
    defaultReasoningEffort: "high",
    onTaskEvent: (_task, event) => {
      streamedEvents.push(event);
    },
    onTaskTerminal: (task) => {
      terminalTasks.push(task);
    }
  });

  const start = await adapter.startTask(
    { prompt: "inspect repo" },
    {
      requestId: "req_1",
      leaseId: "lease_1",
      agentId: "agent_1",
      taskId: "task_1",
      eventRunId: "201"
    }
  );

  assert.equal(start.status, "running");
  assert.equal(start.sandbox, "read-only");
  const taskId = stringField(start, "task_id");
  const status = await waitForTerminalStatus(adapter, taskId);

  assert.equal(status.status, "completed");
  assert.equal(status.exit_code, 0);
  assert.equal(status.final_message, "done: inspect repo");
  assert.equal(terminalTasks[0]?.agent_id, "agent_1");
  assert.equal(terminalTasks[0]?.event_run_id, "201");
  assert.equal(streamedEvents.some((event) => event.type === "item.completed"), true);
  assert.equal(
    streamedEvents.some((event) => event.actions?.some((action) => (
      action.kind === "command" &&
      action.phase === "started" &&
      action.detail === "git status"
    ))),
    true
  );

  const output = await adapter.getOutput(taskId);
  assert.equal(output.final_message, "done: inspect repo");
  assert.match(stringField(output, "output"), /done: inspect repo/);
  assert.match(stringField(output, "message"), /done: inspect repo/);
  assert.doesNotMatch(stringField(output, "output"), /edited README/);
  const liveEvents = eventArray(output.events);
  const liveAgentMessage = liveEvents.find((event) => event.item_type === "agent_message");
  assert.equal(liveAgentMessage?.text, "done: inspect repo");
  const startedCommand = liveEvents
    .flatMap((event) => eventArrayOrEmpty(event.actions))
    .find((action) => action.phase === "started" && action.kind === "command");
  assert.ok(startedCommand);
  assert.equal(startedCommand.detail, "git status");
  assert.equal("stderr" in output, false);
  assert.equal("raw_output" in output, false);

  const debugOutput = await adapter.getOutput(taskId, { include_events: true, include_raw: true });
  assert.match(stringField(debugOutput, "stderr"), /fake stderr/);
  assert.match(stringField(debugOutput, "raw_output"), /edited README/);

  const events = eventArray(debugOutput.events);
  assert.equal(events.some((event) => event.type === "thread.started"), true);
  assert.equal(events.some((event) => event.type === "item.completed"), true);

  const processStarted = events.find((event) => event.type === "process.started");
  assert.ok(processStarted);
  const processData = objectField(processStarted, "data");
  const args = stringArrayField(processData, "args");
  assert.deepEqual(args.slice(0, 8), ["--ask-for-approval", "never", "exec", "--json", "--sandbox", "read-only", "--cd", resolvedWorkspace]);
  assert.deepEqual(args.slice(8, 12), ["--model", "gpt-5.3-codex", "--config", 'model_reasoning_effort="high"']);
  assert.equal(args.at(-1), "-");
});

test("resumes codex exec when continue_session uses the same session key", async (t) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "clero-codex-test-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const resolvedWorkspace = await realpath(workspace);
  const fakeCodex = await createFakeCodex(workspace, 0);
  const adapter = new CodexCliAdapter({
    workspacePolicy: new WorkspacePolicy({ allowedDirectories: [workspace] }),
    command: fakeCodex
  });

  const sessionKey = "agent_1:repo";
  const first = await adapter.startTask(
    { prompt: "first turn", cwd: workspace, continue_session: true, session_key: sessionKey },
    { requestId: "req_1", leaseId: "lease_1", agentId: "agent_1", taskId: "task_1" }
  );
  assert.equal(first.continue_session, true);
  assert.equal(first.resumed_session, false);
  assert.equal(first.session_key, sessionKey);

  const firstStatus = await waitForTerminalStatus(adapter, stringField(first, "task_id"));
  assert.equal(firstStatus.provider_session_id, "thread_fake");
  assert.equal(firstStatus.codex_thread_id, "thread_fake");

  const second = await adapter.startTask(
    { prompt: "second turn", cwd: workspace, continue_session: true, session_key: sessionKey },
    { requestId: "req_2", leaseId: "lease_1", agentId: "agent_1", taskId: "task_2" }
  );
  assert.equal(second.continue_session, true);
  assert.equal(second.resumed_session, true);
  assert.equal(second.provider_session_id, "thread_fake");
  assert.equal(second.codex_thread_id, "thread_fake");

  const secondStatus = await waitForTerminalStatus(adapter, stringField(second, "task_id"));
  assert.equal(secondStatus.status, "completed");

  const output = await adapter.getOutput(stringField(second, "task_id"), { include_events: true });
  const events = eventArray(output.events);
  const processStarted = events.find((event) => event.type === "process.started");
  assert.ok(processStarted);
  const processData = objectField(processStarted, "data");
  const args = stringArrayField(processData, "args");
  assert.deepEqual(args, [
    "--ask-for-approval",
    "never",
    "--sandbox",
    "read-only",
    "--cd",
    resolvedWorkspace,
    "exec",
    "resume",
    "--json",
    "--skip-git-repo-check",
    "thread_fake",
    "-"
  ]);
});

test("a rebuilt adapter sharing the session store resumes the previous session", async (t) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "clero-codex-test-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const fakeCodex = await createFakeCodex(workspace, 0);
  const sessions = new Map<string, CodingSessionState>();
  const context = { requestId: "req_1", leaseId: "lease_1", agentId: "agent_1", taskId: "task_1" };
  const first = new CodexCliAdapter({
    workspacePolicy: new WorkspacePolicy({ allowedDirectories: [workspace] }),
    command: fakeCodex,
    sessions
  });
  const started = await first.startTask({ prompt: "first turn", cwd: workspace, continue_session: true }, context);
  await waitForTerminalStatus(first, stringField(started, "task_id"));
  assert.equal(sessions.size, 1);

  const resolveCwd = () => realpath(workspace);
  const match = findStoredCodingSession(
    { prompt: "next", cwd: workspace, continue_session: true },
    context,
    () => [...sessions.values()][0]!.cwd,
    sessions
  );
  assert.equal(match?.provider_session_id, "thread_fake");
  assert.equal(match?.session_key, `agent_1:${await resolveCwd()}`);
  assert.equal(
    findStoredCodingSession({ prompt: "next", cwd: workspace }, context, () => workspace, sessions),
    undefined,
    "only continue_session calls resume"
  );

  const rebuilt = new CodexCliAdapter({
    workspacePolicy: new WorkspacePolicy({ allowedDirectories: [workspace] }),
    command: fakeCodex,
    sessions
  });
  const resumed = await rebuilt.startTask({ prompt: "second turn", cwd: workspace, continue_session: true }, context);
  assert.equal(resumed.resumed_session, true);
  assert.equal(resumed.provider_session_id, "thread_fake");
  await waitForTerminalStatus(rebuilt, stringField(resumed, "task_id"));
});

test("resumes an explicit provider session after the connector restarts", async (t) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "clero-codex-test-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const resolvedWorkspace = await realpath(workspace);
  const fakeCodex = await createFakeCodex(workspace, 0);
  const adapter = new CodexCliAdapter({
    workspacePolicy: new WorkspacePolicy({ allowedDirectories: [workspace] }),
    command: fakeCodex
  });

  const start = await adapter.startTask(
    {
      prompt: "continued after restart",
      cwd: workspace,
      continue_session: true,
      session_key: "agent_1:repo",
      provider_session_id: "thread_saved"
    },
    { requestId: "req_1", leaseId: "lease_1", agentId: "agent_1", taskId: "task_1" }
  );

  assert.equal(start.resumed_session, true);
  assert.equal(start.provider_session_id, "thread_saved");
  const output = await adapter.getOutput(stringField(start, "task_id"), { include_events: true });
  const processStarted = eventArray(output.events).find((event) => event.type === "process.started");
  assert.ok(processStarted);
  const args = stringArrayField(objectField(processStarted, "data"), "args");
  assert.deepEqual(args, [
    "--ask-for-approval",
    "never",
    "--sandbox",
    "read-only",
    "--cd",
    resolvedWorkspace,
    "exec",
    "resume",
    "--json",
    "--skip-git-repo-check",
    "thread_saved",
    "-"
  ]);

  const status = await waitForTerminalStatus(adapter, stringField(start, "task_id"));
  assert.equal(status.status, "completed");
});

test("requires approval before starting a writable codex exec task", async (t) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "clero-codex-test-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const adapter = new CodexCliAdapter({
    workspacePolicy: new WorkspacePolicy({ allowedDirectories: [workspace] }),
    approvalProvider: new StaticApprovalProvider(false, "not approved"),
    command: path.join(workspace, "should-not-run")
  });

  await assert.rejects(
    () =>
      adapter.startTask(
        { prompt: "edit files", cwd: workspace, sandbox: "workspace-write" },
        { requestId: "req_1", leaseId: "lease_1", agentId: "agent_1", taskId: "task_1" }
      ),
    (error: unknown) =>
      error instanceof ToolExecutionError &&
      error.errorCode === "approval_denied" &&
      error.message.includes("not approved")
  );
});

test("uses local workspace-write setting as Codex sandbox approval", async (t) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "clero-codex-test-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const fakeCodex = await createFakeCodex(workspace, 0);
  const adapter = new CodexCliAdapter({
    workspacePolicy: new WorkspacePolicy({ allowedDirectories: [workspace] }),
    approvalProvider: new StaticApprovalProvider(false, "not approved"),
    command: fakeCodex,
    allowWorkspaceWrite: true
  });

  const start = await adapter.startTask(
    { prompt: "edit files", cwd: workspace, sandbox: "workspace-write" },
    { requestId: "req_1", leaseId: "lease_1", agentId: "agent_1", taskId: "task_1" }
  );

  assert.equal(start.status, "running");
  assert.equal(start.approved, true);
  assert.equal(start.approval_reason, "Approved by local workspace-write setting");
  const status = await waitForTerminalStatus(adapter, stringField(start, "task_id"));
  assert.equal(status.status, "completed");
});

test("uses local Codex danger-full-access default over a remote workspace-write request", async (t) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "clero-codex-test-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const resolvedWorkspace = await realpath(workspace);
  const fakeCodex = await createFakeCodex(workspace, 0);
  const adapter = new CodexCliAdapter({
    workspacePolicy: new WorkspacePolicy({ allowedDirectories: [workspace] }),
    command: fakeCodex,
    defaultSandbox: "danger-full-access",
    allowDangerFullAccess: true
  });

  const start = await adapter.startTask(
    { prompt: "edit files", cwd: workspace, sandbox: "workspace-write" },
    { requestId: "req_1", leaseId: "lease_1", agentId: "agent_1", taskId: "task_1" }
  );

  assert.equal(start.sandbox, "danger-full-access");
  assert.equal(start.approved, true);
  assert.equal(start.approval_reason, "Approved by local full-access setting");

  const output = await adapter.getOutput(stringField(start, "task_id"), { include_events: true });
  const events = eventArray(output.events);
  const processStarted = events.find((event) => event.type === "process.started");
  assert.ok(processStarted);
  const processData = objectField(processStarted, "data");
  const args = stringArrayField(processData, "args");
  assert.deepEqual(args.slice(0, 8), [
    "--ask-for-approval",
    "never",
    "exec",
    "--json",
    "--sandbox",
    "danger-full-access",
    "--cd",
    resolvedWorkspace
  ]);

  const status = await waitForTerminalStatus(adapter, stringField(start, "task_id"));
  assert.equal(status.status, "completed");
});

test("rejects a missing coding-agent working directory before spawning", async (t) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "clero-coding-cwd-test-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const adapter = new ClaudeCodeAdapter({
    workspacePolicy: new WorkspacePolicy({ allowedDirectories: [workspace] }),
    command: path.join(workspace, "should-not-run")
  });

  await assert.rejects(
    () =>
      adapter.startTask(
        { prompt: "inspect repo", cwd: path.join(workspace, "missing") },
        { requestId: "req_1", leaseId: "lease_1", agentId: "agent_1", taskId: "task_1" }
      ),
    (error: unknown) =>
      error instanceof ToolExecutionError &&
      error.errorCode === "invalid_arguments" &&
      error.message.includes("cwd does not exist")
  );
});

test("marks nonzero approval or sandbox exits as blocked", async (t) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "clero-codex-test-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const fakeCodex = await createFakeCodex(workspace, 2, "sandbox prevented this command");
  const adapter = new CodexCliAdapter({
    workspacePolicy: new WorkspacePolicy({ allowedDirectories: [workspace] }),
    command: fakeCodex
  });

  const start = await adapter.startTask(
    { prompt: "try blocked command", cwd: workspace },
    { requestId: "req_1", leaseId: "lease_1", agentId: "agent_1", taskId: "task_1" }
  );

  const status = await waitForTerminalStatus(adapter, stringField(start, "task_id"));

  assert.equal(status.status, "blocked");
  assert.match(stringField(status, "blocked_reason"), /sandbox/i);
});

test("marks Codex Linux bubblewrap failures reported in final text as blocked", async (t) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "clero-codex-test-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const fakeCodex = await createFakeCodexBwrapFailure(workspace);
  const adapter = new CodexCliAdapter({
    workspacePolicy: new WorkspacePolicy({ allowedDirectories: [workspace] }),
    command: fakeCodex
  });

  const start = await adapter.startTask(
    { prompt: "list files", cwd: workspace },
    { requestId: "req_1", leaseId: "lease_1", agentId: "agent_1", taskId: "task_1" }
  );

  const status = await waitForTerminalStatus(adapter, stringField(start, "task_id"));

  assert.equal(status.status, "blocked");
  assert.match(stringField(status, "blocked_reason"), /Codex Linux sandbox could not start/);
});

test("does not mark normal sandbox wording in Codex final text as blocked", async (t) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "clero-codex-test-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const message =
    "The test suite starts, but it cannot reach the configured PostgreSQL host db from this sandbox.";
  const fakeCodex = await createFakeCodexFinalMessage(workspace, message);
  const adapter = new CodexCliAdapter({
    workspacePolicy: new WorkspacePolicy({ allowedDirectories: [workspace] }),
    command: fakeCodex,
    allowWorkspaceWrite: true
  });

  const start = await adapter.startTask(
    { prompt: "run tests", cwd: workspace, sandbox: "workspace-write" },
    { requestId: "req_1", leaseId: "lease_1", agentId: "agent_1", taskId: "task_1" }
  );

  const status = await waitForTerminalStatus(adapter, stringField(start, "task_id"));

  assert.equal(status.status, "completed");
  assert.equal(status.blocked_reason, undefined);

  const output = await adapter.getOutput(stringField(start, "task_id"));
  assert.match(stringField(output, "output"), /PostgreSQL host db/);
});

test("marks policy-blocked codex tasks terminal even when the process keeps running", async (t) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "clero-codex-test-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const fakeCodex = await createFakeHangingBlockedCodex(workspace);
  const terminalTasks: unknown[] = [];
  const adapter = new CodexCliAdapter({
    workspacePolicy: new WorkspacePolicy({ allowedDirectories: [workspace] }),
    command: fakeCodex,
    onTaskTerminal: (task) => {
      terminalTasks.push(task);
    }
  });

  const start = await adapter.startTask(
    { prompt: "try blocked local command", cwd: workspace },
    { requestId: "req_1", leaseId: "lease_1", agentId: "agent_1", taskId: "task_1" }
  );

  const taskId = stringField(start, "task_id");
  const status = await waitForTerminalStatus(adapter, taskId);

  assert.equal(status.status, "blocked");
  assert.match(stringField(status, "blocked_reason"), /blocked by policy/i);
  assert.equal(terminalTasks.length, 1);

  const output = await adapter.getOutput(taskId, { include_events: true });
  const events = eventArray(output.events);
  assert.equal(events.some((event) => event.type === "process.blocked"), true);
});

test("runs claude code print mode as an async JSONL task", async (t) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "clero-claude-test-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const fakeClaude = await createFakeClaude(workspace, 0);
  const adapter = new ClaudeCodeAdapter({
    workspacePolicy: new WorkspacePolicy({ allowedDirectories: [workspace] }),
    command: fakeClaude,
    defaultModel: "claude-sonnet-4-5",
    defaultReasoningEffort: "high",
    permissionMode: "plan"
  });

  const start = await adapter.startTask(
    { prompt: "inspect repo", cwd: workspace },
    { requestId: "req_1", leaseId: "lease_1", agentId: "agent_1", taskId: "task_1" }
  );

  assert.equal(start.provider, "claude-code");
  assert.equal(start.permission_mode, "plan");
  const status = await waitForTerminalStatus(adapter, stringField(start, "task_id"));

  assert.equal(status.status, "completed");
  assert.equal(status.final_message, "done: inspect repo");

  const output = await adapter.getOutput(stringField(start, "task_id"), { include_events: true });
  const events = eventArray(output.events);
  const processStarted = events.find((event) => event.type === "process.started");
  assert.ok(processStarted);
  const processData = objectField(processStarted, "data");
  const args = stringArrayField(processData, "args");
  assert.deepEqual(args.slice(0, 8), [
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--permission-mode",
    "plan",
    "--model",
    "claude-sonnet-4-5"
  ]);
  assert.deepEqual(args.slice(8, 10), ["--effort", "high"]);
  assert.equal(args.includes("-"), false);
  assert.equal(args.includes("<prompt>"), false);
});

test("uses local workspace-write setting as Claude acceptEdits approval", async (t) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "clero-claude-test-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const fakeClaude = await createFakeClaude(workspace, 0);
  const adapter = new ClaudeCodeAdapter({
    workspacePolicy: new WorkspacePolicy({ allowedDirectories: [workspace] }),
    approvalProvider: new StaticApprovalProvider(false, "not approved"),
    command: fakeClaude,
    permissionMode: "acceptEdits",
    allowWorkspaceWrite: true
  });

  const start = await adapter.startTask(
    { prompt: "edit files", cwd: workspace },
    { requestId: "req_1", leaseId: "lease_1", agentId: "agent_1", taskId: "task_1" }
  );

  assert.equal(start.status, "running");
  assert.equal(start.permission_mode, "acceptEdits");
  assert.equal(start.approved, true);
  assert.equal(start.approval_reason, "Approved by local workspace-write setting");

  const status = await waitForTerminalStatus(adapter, stringField(start, "task_id"));
  assert.equal(status.status, "completed");
});

class RecordingApprovalProvider {
  readonly requests: Array<{ summary: string; metadata?: Record<string, unknown> }> = [];
  private readonly approved: boolean;
  private readonly reason: string;

  constructor(approved: boolean, reason = "recorded") {
    this.approved = approved;
    this.reason = reason;
  }

  async requestApproval(request: { summary: string; metadata?: Record<string, unknown> }) {
    this.requests.push(request);
    return { approved: this.approved, reason: this.reason };
  }
}

test("Claude bypassPermissions is approved by the local full-access setting without asking the approval provider", async (t) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "clero-claude-test-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const fakeClaude = await createFakeClaude(workspace, 0);
  const context = { requestId: "req_1", agentId: "agent_1", taskId: "task_1" };

  // Claude Code's configured mode is bypass: its own tasks and per-task requests are auto-approved.
  const cases: Array<{ permissionMode: "bypassPermissions"; args: JsonObject }> = [
    { permissionMode: "bypassPermissions", args: {} },
    { permissionMode: "bypassPermissions", args: { permission_mode: "bypassPermissions" } }
  ];
  for (const options of cases) {
    const approvals = new RecordingApprovalProvider(false, "No matching one-time user approval was found.");
    const adapter = new ClaudeCodeAdapter({
      workspacePolicy: new WorkspacePolicy({ allowedDirectories: [workspace] }),
      approvalProvider: approvals,
      command: fakeClaude,
      permissionMode: options.permissionMode,
      allowBypassPermissions: true
    });
    const start = await adapter.startTask({ prompt: "do it", cwd: workspace, ...options.args }, context);
    assert.equal(start.status, "running");
    assert.equal(start.permission_mode, "bypassPermissions");
    assert.equal(start.approval_required, true);
    assert.equal(start.approved, true);
    assert.equal(start.approval_reason, "Approved by local full-access setting");
    assert.equal(approvals.requests.length, 0, "no one-time user approval is requested");
    assert.equal((await waitForTerminalStatus(adapter, stringField(start, "task_id"))).status, "completed");
  }

  // Allowed, but Claude Code's configured mode is not bypass (an explicit full-access
  // grant, or one left over from another harness): a per-task bypass request asks for
  // approval as before, and an agent without a one-time approval is denied.
  for (const permissionMode of ["default", "acceptEdits", undefined] as const) {
    const approvals = new RecordingApprovalProvider(false, "No matching one-time user approval was found.");
    const adapter = new ClaudeCodeAdapter({
      workspacePolicy: new WorkspacePolicy({ allowedDirectories: [workspace] }),
      approvalProvider: approvals,
      command: fakeClaude,
      permissionMode,
      allowWorkspaceWrite: true,
      allowBypassPermissions: true
    });
    await assert.rejects(
      adapter.startTask({ prompt: "do it", cwd: workspace, permission_mode: "bypassPermissions" }, context),
      /Approval denied for Claude Code bypassPermissions task: No matching one-time user approval was found\./
    );
    assert.equal(approvals.requests.length, 1, String(permissionMode));
    const userApproved = new ClaudeCodeAdapter({
      workspacePolicy: new WorkspacePolicy({ allowedDirectories: [workspace] }),
      approvalProvider: new RecordingApprovalProvider(true, "approved by the user"),
      command: fakeClaude,
      permissionMode,
      allowBypassPermissions: true
    });
    const approvedStart = await userApproved.startTask({ prompt: "do it", cwd: workspace, permission_mode: "bypassPermissions" }, context);
    assert.equal(approvedStart.approval_reason, "approved by the user");
    await waitForTerminalStatus(userApproved, stringField(approvedStart, "task_id"));
  }

  // Not allowed locally: the same hard error as before, still without asking.
  for (const allowBypassPermissions of [false, undefined]) {
    const approvals = new RecordingApprovalProvider(true);
    const adapter = new ClaudeCodeAdapter({
      workspacePolicy: new WorkspacePolicy({ allowedDirectories: [workspace] }),
      approvalProvider: approvals,
      command: fakeClaude,
      permissionMode: "bypassPermissions",
      allowBypassPermissions
    });
    await assert.rejects(
      adapter.startTask({ prompt: "do it", cwd: workspace }, context),
      (error: unknown) =>
        error instanceof ToolExecutionError &&
        error.errorCode === "approval_denied" &&
        error.message === "Claude bypassPermissions mode is disabled in local settings."
    );
    assert.equal(approvals.requests.length, 0);
  }
});

test("Claude auto and dontAsk modes still ask the approval provider; acceptEdits is unchanged", async (t) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "clero-claude-test-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const fakeClaude = await createFakeClaude(workspace, 0);
  const context = { requestId: "req_1", agentId: "agent_1", taskId: "task_1" };
  for (const permissionMode of ["auto", "dontAsk"] as const) {
    const approvals = new RecordingApprovalProvider(false, "not approved");
    const adapter = new ClaudeCodeAdapter({
      workspacePolicy: new WorkspacePolicy({ allowedDirectories: [workspace] }),
      approvalProvider: approvals,
      command: fakeClaude,
      permissionMode,
      allowWorkspaceWrite: true,
      allowBypassPermissions: true
    });
    await assert.rejects(adapter.startTask({ prompt: "do it", cwd: workspace }, context), /Approval denied for Claude Code/);
    assert.equal(approvals.requests.length, 1, permissionMode);
  }

  // acceptEdits: local setting approves, false denies, undefined asks.
  const approved = new RecordingApprovalProvider(false);
  const writable = new ClaudeCodeAdapter({
    workspacePolicy: new WorkspacePolicy({ allowedDirectories: [workspace] }),
    approvalProvider: approved,
    command: fakeClaude,
    permissionMode: "acceptEdits",
    allowWorkspaceWrite: true
  });
  const start = await writable.startTask({ prompt: "edit", cwd: workspace }, context);
  assert.equal(start.approval_reason, "Approved by local workspace-write setting");
  assert.equal(approved.requests.length, 0);
  await waitForTerminalStatus(writable, stringField(start, "task_id"));
  await assert.rejects(
    new ClaudeCodeAdapter({
      workspacePolicy: new WorkspacePolicy({ allowedDirectories: [workspace] }),
      approvalProvider: approved,
      command: fakeClaude,
      permissionMode: "acceptEdits",
      allowWorkspaceWrite: false
    }).startTask({ prompt: "edit", cwd: workspace }, context),
    /acceptEdits mode is disabled in local settings/
  );
  const asks = new RecordingApprovalProvider(false, "not approved");
  await assert.rejects(
    new ClaudeCodeAdapter({
      workspacePolicy: new WorkspacePolicy({ allowedDirectories: [workspace] }),
      approvalProvider: asks,
      command: fakeClaude,
      permissionMode: "acceptEdits"
    }).startTask({ prompt: "edit", cwd: workspace }, context),
    /Approval denied for Claude Code acceptEdits task/
  );
  assert.equal(asks.requests.length, 1);
});

test("runs antigravity cli as an async text task", async (t) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "clero-antigravity-test-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const fakeAntigravity = await createFakeAntigravity(workspace, 0);
  const adapter = new AntigravityCliAdapter({
    workspacePolicy: new WorkspacePolicy({ allowedDirectories: [workspace] }),
    approvalProvider: new StaticApprovalProvider(false, "not approved"),
    command: fakeAntigravity,
    allowWorkspaceWrite: true
  });

  const start = await adapter.startTask(
    { prompt: "inspect repo", cwd: workspace, sandbox: "workspace-write" },
    { requestId: "req_1", leaseId: "lease_1", agentId: "agent_1", taskId: "task_1" }
  );

  assert.equal(start.provider, "antigravity");
  assert.equal(start.sandbox, "workspace-write");
  assert.equal(start.approved, true);

  const status = await waitForTerminalStatus(adapter, stringField(start, "task_id"));
  assert.equal(status.status, "completed");
  assert.equal(status.final_message, "done: inspect repo");

  const output = await adapter.getOutput(stringField(start, "task_id"));
  assert.match(stringField(output, "output"), /done: inspect repo/);
  assert.equal("stdout" in output, false);
  assert.equal(eventArray(output.events).length > 0, true);

  const debugOutput = await adapter.getOutput(stringField(start, "task_id"), { include_events: true, include_raw: true });
  assert.match(stringField(debugOutput, "stdout"), /done: inspect repo/);
  const events = eventArray(debugOutput.events);
  const processStarted = events.find((event) => event.type === "process.started");
  assert.ok(processStarted);
  const processData = objectField(processStarted, "data");
  const args = stringArrayField(processData, "args");
  assert.deepEqual(args, ["--sandbox"]);
});

test("passes the configured antigravity model and reasoning effort to the cli", async (t) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "clero-antigravity-test-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const adapter = new AntigravityCliAdapter({
    workspacePolicy: new WorkspacePolicy({ allowedDirectories: [workspace] }),
    command: await createFakeAntigravity(workspace, 0),
    defaultModel: "gemini-4-hydrogen",
    defaultReasoningEffort: "high"
  });
  const context = { requestId: "req_1", leaseId: "lease_1", agentId: "agent_1", taskId: "task_1" };
  const startedArgs = async (taskArgs: JsonObject): Promise<string[]> => {
    const start = await adapter.startTask({ prompt: "inspect repo", cwd: workspace, ...taskArgs }, context);
    const taskId = stringField(start, "task_id");
    await waitForTerminalStatus(adapter, taskId);
    const output = await adapter.getOutput(taskId, { include_events: true, include_raw: true });
    const started = eventArray(output.events).find((event) => event.type === "process.started");
    assert.ok(started);
    return stringArrayField(objectField(started, "data"), "args");
  };

  assert.deepEqual(await startedArgs({}), ["--model", "gemini-4-hydrogen", "--effort", "high", "--sandbox"]);
  // A task may name its own model and effort.
  assert.deepEqual(await startedArgs({ model: "gemini-4-argon", reasoning_effort: "low" }), [
    "--model",
    "gemini-4-argon",
    "--effort",
    "low",
    "--sandbox"
  ]);
  // The configured effort goes with the configured model, never with a model a task names
  // (`agy` refused `--model "Neon" --effort "high"`).
  assert.deepEqual(await startedArgs({ model: "Neon" }), ["--model", "Neon", "--sandbox"]);
  // A model whose id carries its level (`agy models`: `gemini-4-neon-high`) never takes `--effort`.
  assert.deepEqual(await startedArgs({ model: "gemini-4-neon-high", reasoning_effort: "low" }), [
    "--model",
    "gemini-4-neon-high",
    "--sandbox"
  ]);
  await assert.rejects(startedArgs({ reasoning_effort: "extreme" }), /reasoning_effort must be one of/);
});

test("drops the configured antigravity effort for a configured model that carries its level", async (t) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "clero-antigravity-test-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const adapter = new AntigravityCliAdapter({
    workspacePolicy: new WorkspacePolicy({ allowedDirectories: [workspace] }),
    command: await createFakeAntigravity(workspace, 0),
    defaultModel: "claude-opus-5-5-high",
    defaultReasoningEffort: "max"
  });
  const start = await adapter.startTask(
    { prompt: "inspect repo", cwd: workspace },
    { requestId: "req_1", leaseId: "lease_1", agentId: "agent_1", taskId: "task_1" }
  );
  const taskId = stringField(start, "task_id");
  assert.equal("reasoning_effort" in start, false);
  await waitForTerminalStatus(adapter, taskId);
  const output = await adapter.getOutput(taskId, { include_events: true, include_raw: true });
  const started = eventArray(output.events).find((event) => event.type === "process.started");
  assert.ok(started);
  assert.deepEqual(stringArrayField(objectField(started, "data"), "args"), ["--model", "claude-opus-5-5-high", "--sandbox"]);
});

test("an antigravity run that stops on a soft-denied call names the call on the blocked reason's first line", async (t) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "clero-antigravity-test-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  // Shaped like agy's headless notice; its exact wording is not verified against a real run.
  const refused = "Run required the run_command tool that headless mode cannot prompt for, so it was auto-denied.";
  const notice = `${refused} Add an allow-rule under permissions.allow in settings.json (e.g. command(git status -sb))`;
  const run = async (name: string, stdout: string, stderr: string, exitCode = 0): Promise<JsonObject> => {
    const command = path.join(workspace, `${name}.js`);
    await writeFile(command, `#!/usr/bin/env node
process.stdin.resume();
process.stdin.on("end", () => {
  process.stderr.write(${JSON.stringify(stderr)});
  process.stdout.write(${JSON.stringify(stdout)});
  process.exitCode = ${exitCode};
});
`);
    await chmod(command, 0o755);
    const adapter = new AntigravityCliAdapter({ workspacePolicy: new WorkspacePolicy({ allowedDirectories: [workspace] }), command });
    const start = await adapter.startTask({ prompt: "inspect repo", cwd: workspace }, { requestId: "r", taskId: name });
    return waitForTerminalStatus(adapter, stringField(start, "task_id"));
  };

  const blocked = await run("denied", "", `loading\n\u001b[33m${notice}\u001b[0m\n`);
  assert.equal(blocked.status, "blocked");
  // The reason says what was refused, never which allow-rule would permit it.
  assert.equal(stringField(blocked, "blocked_reason"), `Antigravity refused a call that requires approval: ${refused}`);
  // A reply after the denial means the run recovered.
  const recovered = await run("recovered", "Checked it another way.\n", `${notice}\n`);
  assert.equal(recovered.status, "completed");
  assert.equal("blocked_reason" in recovered, false);
  await t.test("a JSON reply counts as recovery in text mode", async () => {
    const json = await run("json", '{"ok":true}\n', `${notice}\n`);
    assert.equal(json.status, "completed");
    assert.equal("blocked_reason" in json, false);
  });
  await t.test("a later process failure takes precedence over the notice", async () => {
    const failed = await run("failed", "", `${notice}\nError: connection timed out\n`, 1);
    assert.equal(failed.status, "failed");
    assert.equal("blocked_reason" in failed, false);
  });
  const long = await run("long", "", `${refused.slice(0, -1)} ${"x".repeat(600)}\n`);
  const reason = stringField(long, "blocked_reason");
  assert.ok(!reason.includes("\n") && reason.endsWith("…") && reason.length < 460);
  // Without the notice nothing changes.
  assert.equal((await run("quiet", "", "")).status, "completed");
});

test("runs cursor agent as an async stream-json task", async (t) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "clero-cursor-test-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const resolvedWorkspace = await realpath(workspace);
  const fakeCursor = await createFakeCursor(workspace, 0);
  const adapter = new CursorCliAdapter({
    workspacePolicy: new WorkspacePolicy({ allowedDirectories: [workspace] }),
    approvalProvider: new StaticApprovalProvider(false, "not approved"),
    command: fakeCursor,
    defaultModel: "cursor-model",
    allowWorkspaceWrite: true
  });

  const start = await adapter.startTask(
    { prompt: "inspect repo", cwd: workspace, sandbox: "workspace-write" },
    { requestId: "req_1", leaseId: "lease_1", agentId: "agent_1", taskId: "task_1" }
  );

  assert.equal(start.provider, "cursor");
  assert.equal(start.sandbox, "workspace-write");
  assert.equal(start.model, "cursor-model");
  assert.equal(start.approved, true);

  const status = await waitForTerminalStatus(adapter, stringField(start, "task_id"));
  assert.equal(status.status, "completed");
  assert.equal(status.final_message, "done: inspect repo");
  assert.equal(status.cursor_chat_id, "cursor_chat_fake");

  const debugOutput = await adapter.getOutput(stringField(start, "task_id"), { include_events: true, include_raw: true });
  assert.match(stringField(debugOutput, "output"), /done: inspect repo/);
  const events = eventArray(debugOutput.events);
  const processStarted = events.find((event) => event.type === "process.started");
  assert.ok(processStarted);
  const processData = objectField(processStarted, "data");
  const args = stringArrayField(processData, "args");
  assert.deepEqual(args.slice(0, 7), [
    "-p",
    "--output-format",
    "stream-json",
    "--stream-partial-output",
    "--trust",
    "--workspace",
    resolvedWorkspace
  ]);
  assert.deepEqual(args.slice(7, 13), ["--model", "cursor-model", "--force", "--sandbox", "enabled", "inspect repo"]);
});

test("concatenates cursor assistant deltas without replacing or duplicating text", async (t) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "clero-cursor-delta-test-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const fakeCursor = await createFakeCursorWithPartialOutput(workspace);
  const streamedUpdates: string[] = [];
  const adapter = new CursorCliAdapter({
    workspacePolicy: new WorkspacePolicy({ allowedDirectories: [workspace] }),
    command: fakeCursor,
    onTaskEvent: (task, event) => {
      if (event.type === "assistant") {
        streamedUpdates.push(task.progress_update ?? "");
      }
    }
  });

  const start = await adapter.startTask(
    { prompt: "stream a greeting", cwd: workspace },
    { requestId: "req_delta", leaseId: "lease_delta", agentId: "agent_1", taskId: "task_delta" }
  );
  const taskId = stringField(start, "task_id");
  const status = await waitForTerminalStatus(adapter, taskId);
  const output = await adapter.getOutput(taskId, { include_raw: true });

  assert.equal(status.final_message, "Hello world");
  assert.equal(output.output, "Hello world");
  assert.equal(output.raw_output, "Hello world");
  assert.deepEqual(streamedUpdates, ["Hello", "Hello world", "Hello world", "Hello world"]);
  const assistantEvents = eventArray(output.events).filter((event) => event.type === "assistant");
  assert.equal(assistantEvents.every((event) => event.item_type === "assistant_delta"), true);
});

test("normalizes provider tool events into ordered coding actions", () => {
  const state = new Map();
  const codexStarted = normalizeCodingTaskActions(
    "codex",
    {
      type: "item.started",
      item: {
        id: "command_1",
        type: "command_execution",
        command: "pnpm test",
        status: "in_progress"
      }
    },
    state
  );
  const codexCompleted = normalizeCodingTaskActions(
    "codex",
    {
      type: "item.completed",
      item: {
        id: "command_1",
        type: "command_execution",
        command: "pnpm test",
        status: "completed"
      }
    },
    state
  );
  const claudeStarted = normalizeCodingTaskActions(
    "claude-code",
    {
      type: "assistant",
      message: {
        content: [{
          type: "tool_use",
          id: "tool_1",
          name: "Read",
          input: { file_path: "/srv/app/main.ts" }
        }]
      }
    },
    state
  );
  const claudeCompleted = normalizeCodingTaskActions(
    "claude-code",
    {
      type: "user",
      message: {
        content: [{
          type: "tool_result",
          tool_use_id: "tool_1",
          content: "ok"
        }]
      }
    },
    state
  );

  assert.deepEqual(codexStarted, [{
    id: "command_1",
    phase: "started",
    kind: "command",
    name: "command_execution",
    detail: "pnpm test"
  }]);
  assert.deepEqual(codexCompleted, [{
    id: "command_1",
    phase: "completed",
    kind: "command",
    name: "command_execution",
    detail: "pnpm test",
    success: true
  }]);
  assert.deepEqual(claudeStarted, [{
    id: "tool_1",
    phase: "started",
    kind: "read",
    name: "Read",
    detail: "/srv/app/main.ts"
  }]);
  assert.deepEqual(claudeCompleted, [{
    id: "tool_1",
    phase: "completed",
    kind: "read",
    name: "Read",
    detail: "/srv/app/main.ts",
    success: true
  }]);
});

test("creates a cursor chat before first continued session", async (t) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "clero-cursor-test-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const fakeCursor = await createFakeCursor(workspace, 0);
  const adapter = new CursorCliAdapter({
    workspacePolicy: new WorkspacePolicy({ allowedDirectories: [workspace] }),
    command: fakeCursor
  });

  const start = await adapter.startTask(
    { prompt: "first turn", cwd: workspace, continue_session: true, session_key: "agent_1:repo" },
    { requestId: "req_1", leaseId: "lease_1", agentId: "agent_1", taskId: "task_1" }
  );

  assert.equal(start.continue_session, true);
  assert.equal(start.resumed_session, false);
  assert.equal(start.provider_session_id, "cursor_chat_created");

  const status = await waitForTerminalStatus(adapter, stringField(start, "task_id"));
  assert.equal(status.status, "completed");
  const output = await adapter.getOutput(stringField(start, "task_id"), { include_events: true });
  const events = eventArray(output.events);
  const processStarted = events.find((event) => event.type === "process.started");
  assert.ok(processStarted);
  const processData = objectField(processStarted, "data");
  const args = stringArrayField(processData, "args");
  assert.equal(args.includes("--resume"), true);
  assert.equal(args[args.indexOf("--resume") + 1], "cursor_chat_created");
});

async function createFakeCodex(workspace: string, exitCode: number, errorMessage?: string): Promise<string> {
  const fakeCodex = path.join(workspace, `fake-codex-${exitCode}.js`);
  await writeFile(
    fakeCodex,
    `#!/usr/bin/env node
let prompt = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  prompt += chunk;
});
process.stdin.on("end", () => {
  console.error(${JSON.stringify(errorMessage ?? "fake stderr")});
  console.log(JSON.stringify({ type: "thread.started", thread_id: "thread_fake" }));
  console.log(JSON.stringify({ type: "item.completed", item: { id: "item_1", type: "agent_message", text: "done: " + prompt.trim() } }));
  console.log(JSON.stringify({ type: "item.started", item: { id: "item_2", type: "command_execution", command: "git status", status: "in_progress" } }));
  console.log(JSON.stringify({ type: "item.completed", item: { id: "item_2", type: "command_execution", command: "git status", status: "completed", output: "edited README.md\\nM README.md\\n" } }));
  console.log(JSON.stringify({ type: ${JSON.stringify(errorMessage ? "error" : "turn.completed")}, message: ${JSON.stringify(errorMessage ?? "ok")} }));
  process.exit(${exitCode});
});
`
  );
  await chmod(fakeCodex, 0o755);
  return fakeCodex;
}

async function createFakeHangingBlockedCodex(workspace: string): Promise<string> {
  const fakeCodex = path.join(workspace, "fake-codex-blocked-hanging.js");
  await writeFile(
    fakeCodex,
    `#!/usr/bin/env node
process.stdin.resume();
process.stdin.on("end", () => {
  console.error("exec_command failed: Rejected: blocked by policy");
  setInterval(() => {}, 1000);
});
`
  );
  await chmod(fakeCodex, 0o755);
  return fakeCodex;
}

async function createFakeCodexBwrapFailure(workspace: string): Promise<string> {
  const fakeCodex = path.join(workspace, "fake-codex-bwrap.js");
  await writeFile(
    fakeCodex,
    `#!/usr/bin/env node
process.stdin.resume();
process.stdin.on("end", () => {
  console.log(JSON.stringify({ type: "thread.started", thread_id: "thread_fake" }));
  console.log(JSON.stringify({ type: "item.completed", item: { id: "item_1", type: "agent_message", text: "The command could not run because the sandbox wrapper failed before execution:\\n\\nbwrap: loopback: Failed RTM_NEWADDR: Operation not permitted" } }));
  console.log(JSON.stringify({ type: "turn.completed" }));
  process.exit(0);
});
`
  );
  await chmod(fakeCodex, 0o755);
  return fakeCodex;
}

async function createFakeCodexFinalMessage(workspace: string, message: string): Promise<string> {
  const fakeCodex = path.join(workspace, "fake-codex-final-message.js");
  await writeFile(
    fakeCodex,
    `#!/usr/bin/env node
process.stdin.resume();
process.stdin.on("end", () => {
  console.log(JSON.stringify({ type: "thread.started", thread_id: "thread_fake" }));
  console.log(JSON.stringify({ type: "item.completed", item: { id: "item_1", type: "agent_message", text: ${JSON.stringify(message)} } }));
  console.log(JSON.stringify({ type: "turn.completed" }));
  process.exit(0);
});
`
  );
  await chmod(fakeCodex, 0o755);
  return fakeCodex;
}

async function createFakeAntigravity(workspace: string, exitCode: number): Promise<string> {
  const fakeAntigravity = path.join(workspace, `fake-antigravity-${exitCode}.js`);
  await writeFile(
    fakeAntigravity,
    `#!/usr/bin/env node
let prompt = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  prompt += chunk;
});
process.stdin.on("end", () => {
  console.log("done: " + prompt.trim());
  process.exit(${exitCode});
});
`
  );
  await chmod(fakeAntigravity, 0o755);
  return fakeAntigravity;
}

async function createFakeCursor(workspace: string, exitCode: number): Promise<string> {
  const fakeCursor = path.join(workspace, `fake-cursor-${exitCode}.js`);
  await writeFile(
    fakeCursor,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "create-chat") {
  console.log("cursor_chat_created");
  process.exit(0);
}
const prompt = args[args.length - 1] || "";
const resumeIndex = args.indexOf("--resume");
const chatId = resumeIndex >= 0 ? args[resumeIndex + 1] : "cursor_chat_fake";
console.log(JSON.stringify({ type: "system", subtype: "init", chat_id: chatId, model: "fake" }));
console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "done: " + prompt.trim() }] } }));
console.log(JSON.stringify({ type: "result", result: "done: " + prompt.trim(), chat_id: chatId }));
process.exit(${exitCode});
`
  );
  await chmod(fakeCursor, 0o755);
  return fakeCursor;
}

async function createFakeCursorWithPartialOutput(workspace: string): Promise<string> {
  const fakeCursor = path.join(workspace, "fake-cursor-partial.js");
  await writeFile(
    fakeCursor,
    `#!/usr/bin/env node
console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "cursor_partial" }));
console.log(JSON.stringify({ type: "user", message: { content: [{ type: "text", text: "stream a greeting" }] } }));
console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Hello" }] } }));
console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: " world" }] } }));
console.log(JSON.stringify({ type: "assistant", model_call_id: "call_1", message: { content: [{ type: "text", text: " world" }] } }));
console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Hello world" }] } }));
console.log(JSON.stringify({ type: "result", result: "Hello world", session_id: "cursor_partial" }));
process.exit(0);
`
  );
  await chmod(fakeCursor, 0o755);
  return fakeCursor;
}

async function createFakeClaude(workspace: string, exitCode: number): Promise<string> {
  const fakeClaude = path.join(workspace, `fake-claude-${exitCode}.js`);
  await writeFile(
    fakeClaude,
    `#!/usr/bin/env node
let prompt = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  prompt += chunk;
});
process.stdin.on("end", () => {
  console.log(JSON.stringify({ type: "system", subtype: "init" }));
  console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "done: " + prompt.trim() }] } }));
  console.log(JSON.stringify({ type: "result", result: "done: " + prompt.trim() }));
  process.exit(${exitCode});
});
`
  );
  await chmod(fakeClaude, 0o755);
  return fakeClaude;
}

async function waitForTerminalStatus(adapter: CodingAgentAdapter, taskId: string): Promise<JsonObject> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const status = await adapter.getStatus(taskId);
    if (status.status !== "running") {
      return status;
    }
    await delay(20);
  }

  throw new Error("Timed out waiting for Codex task to finish");
}

function stringField(object: JsonObject, key: string): string {
  const value = object[key];
  assert.equal(typeof value, "string");
  return value as string;
}

function objectField(object: JsonObject, key: string): JsonObject {
  const value = object[key];
  assert.equal(typeof value, "object");
  assert.notEqual(value, null);
  assert.equal(Array.isArray(value), false);
  return value as JsonObject;
}

function stringArrayField(object: JsonObject, key: string): string[] {
  const value = object[key];
  assert.equal(Array.isArray(value), true);
  return (value as JsonValue[]).map((item) => {
    assert.equal(typeof item, "string");
    return item as string;
  });
}

function eventArray(value: JsonValue | undefined): JsonObject[] {
  assert.equal(Array.isArray(value), true);
  return (value as JsonValue[]).map((event) => objectFromJsonValue(event));
}

function eventArrayOrEmpty(value: JsonValue | undefined): JsonObject[] {
  return Array.isArray(value)
    ? value.map((event) => objectFromJsonValue(event))
    : [];
}

function objectFromJsonValue(value: JsonValue): JsonObject {
  assert.equal(typeof value, "object");
  assert.notEqual(value, null);
  assert.equal(Array.isArray(value), false);
  return value as JsonObject;
}
