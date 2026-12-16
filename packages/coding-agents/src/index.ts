import { TurnChanges, type ChangeReport } from "./turn-changes.ts";
import { codingMessagePreview } from "./message-preview.ts";
import { fileURLToPath } from "node:url";
import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, accessSync, constants as fsConstants, statSync } from "node:fs";
import { mkdir, writeFile, readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ApprovalProvider } from "@clero-local-agent/approvals";
import { ToolExecutionError, type ToolDefinition, type ToolExecutionContext } from "@clero-local-agent/mcp-runtime";
import { isJsonObject, type JsonObject, type JsonValue, type RunTokenUsage } from "@clero-local-agent/protocol";
import type { WorkspacePolicy } from "@clero-local-agent/workspace";
import { CodexLiveTurn } from "./codex-live-turn.ts";
import { addTokenUsage, claudeTokenUsage, codexTokenUsage } from "./token-usage.ts";
import { isAgentRunCall } from "./open-in-app.ts";
import { harnessEnvironment, harnessLookupEnvironment, isAppBundleHarnessDirectory } from "./harness-path.ts";
import {
  TurnImageStore,
  claudeStreamJsonUserMessage,
  codexImageArgs,
  parseTurnImages,
  redactHarnessEventImages,
  refuseTurnImages,
  summarizeTurnImages,
  turnImagesNote,
  type TurnImage,
  type TurnImageSummary
} from "./turn-images.ts";

const sidebarPlugin = fileURLToPath(new URL("./sidebar-input-plugin/", import.meta.url));
const sidebarHook = path.join(sidebarPlugin, "hooks", "read-input.mjs");

export type CodingTaskStatus = "running" | "completed" | "failed" | "blocked" | "cancelled";
export type CodingAgentProvider = "codex" | "claude-code" | "antigravity" | "cursor";
export type CodexSandbox = "read-only" | "workspace-write" | "danger-full-access";
export type CodexReasoningEffort = "low" | "medium" | "high" | "xhigh";
export type ClaudeCodePermissionMode = "default" | "acceptEdits" | "plan" | "auto" | "dontAsk" | "bypassPermissions";
export type ClaudeCodeReasoningEffort = "low" | "medium" | "high" | "xhigh" | "max";
export type AntigravityReasoningEffort = "low" | "medium" | "high" | "xhigh" | "max";

export const CODING_AGENT_PROVIDERS: readonly CodingAgentProvider[] = ["codex", "claude-code", "antigravity", "cursor"];

export function isCodingAgentProvider(value: unknown): value is CodingAgentProvider {
  return typeof value === "string" && (CODING_AGENT_PROVIDERS as readonly string[]).includes(value);
}

/**
 * Normalizes the default harness and the enabled harness list together.
 * Unknown values are dropped, duplicates are removed in order, a missing or
 * empty list means only the default harness, and the default always belongs
 * to the list: a valid default that is missing from the list is appended (an
 * explicit default wins over a stale list); an invalid default falls back to
 * the first enabled harness.
 */
export function normalizeCodingAgentProviders(
  provider: unknown,
  providers: unknown
): { provider: CodingAgentProvider; providers: CodingAgentProvider[] } {
  const enabled: CodingAgentProvider[] = [];
  if (Array.isArray(providers)) {
    for (const value of providers) {
      if (isCodingAgentProvider(value) && !enabled.includes(value)) {
        enabled.push(value);
      }
    }
  }
  if (enabled.length === 0) {
    const fallback = isCodingAgentProvider(provider) ? provider : "codex";
    return { provider: fallback, providers: [fallback] };
  }
  if (!isCodingAgentProvider(provider)) {
    return { provider: enabled[0]!, providers: enabled };
  }
  if (!enabled.includes(provider)) {
    enabled.push(provider);
  }
  return { provider, providers: enabled };
}

export type CodingTaskActionKind = "command" | "file_change" | "read" | "search" | "plan" | "tool" | "subagent";
export type CodingTaskActionPhase = "started" | "completed";
export type CodingTaskAction = {
  id: string;
  phase: CodingTaskActionPhase;
  kind: CodingTaskActionKind;
  name: string;
  detail?: string;
  success?: boolean;
  error?: string;
};

export type CodingTaskEvent = {
  index: number;
  at: string;
  source: "codex" | "claude" | "antigravity" | "cursor" | "stdout" | "stderr" | "process";
  type: string;
  data?: JsonObject;
  text?: string;
  actions?: CodingTaskAction[];
};

export type CodingTask = {
  turnChanges?: ChangeReport;
  /** Token counts the harness printed at its latest turn boundary; sent as `token_usage`, never in the event log. */
  tokenUsage?: RunTokenUsage;
  task_id: string;
  request_id: string;
  provider: CodingAgentProvider;
  status: CodingTaskStatus;
  cwd: string;
  git_branch?: string;
  sandbox: CodexSandbox;
  model?: string;
  reasoning_effort?: string;
  permission_mode?: string;
  approval_required: boolean;
  approved: boolean | null;
  approval_reason?: string;
  output: string;
  agent_output: string;
  progress_update?: string;
  stdout: string;
  stderr: string;
  final_message: string | null;
  exit_code: number | null;
  started_at: string;
  finished_at: string | null;
  codex_thread_id?: string;
  events_count: number;
  last_event_type: string | null;
  blocked_reason?: string;
  lease_id?: string;
  agent_id?: string;
  local_task_id?: string;
  event_run_id?: string;
  session_key?: string;
  continue_session?: boolean;
  resumed_session?: boolean;
  provider_session_id?: string;
  claude_session_id?: string;
  antigravity_conversation_id?: string;
  antigravity_log_file?: string;
  antigravity_log_start_byte?: number;
  cursor_chat_id?: string;
  /** The harness process id while it runs, for the daemon's registry of running turns. */
  pid?: number | null;
  /** The images attached to this turn: name, type and size only, never their bytes. */
  images?: TurnImageSummary[];
  /** Why a failed turn failed, when it is known: a resumed Codex thread held by another writer (the Codex app). */
  failure_code?: "session_in_use";
};

/**
 * The shared access grants (`allow_workspace_write`, `allow_danger_full_access`)
 * implied by the coding settings:
 * - the default sandbox counts only while a sandbox harness (Codex, Cursor,
 *   Antigravity) is enabled: workspace-write gives write, danger-full-access
 *   gives write and full access;
 * - the Claude Code permission mode counts only while Claude Code is enabled:
 *   acceptEdits gives write, bypassPermissions gives full access.
 * The sandbox is not a Claude Code setting, so it never grants Claude Code
 * access. Consequence: a Claude-only config with a leftover write/full sandbox
 * and no stored grant no longer gets that access (older versions derived it).
 * The desktop app mirrors this in `derived_coding_grants`
 * (apps/desktop/src-tauri/src/lib.rs) and apps/desktop/coding-config.ts; all
 * three test suites read the shared cases in
 * packages/daemon/test/fixtures/coding-grant-cases.json.
 */
/**
 * Version of the coding-grant rules this connector applies, reported to Clero
 * as the read-only `grant_rules` field of the coding-agent config responses.
 * Bump it whenever the grant derivation (derivedCodingAgentGrants) or the
 * grants-on-list-change behaviour changes.
 * 2: default_sandbox counts only when a sandbox harness is enabled; Claude mode
 *    counts only when claude-code is enabled; stored and payload grants are
 *    dropped and recomputed when the enabled list changes.
 */
export const CODING_AGENT_GRANT_RULES_VERSION = 2;

export function derivedCodingAgentGrants(settings: {
  provider?: unknown;
  providers?: unknown;
  default_sandbox?: string;
  claude_permission_mode?: string;
}): { allow_workspace_write: boolean; allow_danger_full_access: boolean } {
  const { providers } = normalizeCodingAgentProviders(settings.provider, settings.providers);
  const claudeEnabled = providers.includes("claude-code");
  const sandboxHarnessEnabled = providers.some(provider => provider !== "claude-code");
  const sandbox = sandboxHarnessEnabled ? settings.default_sandbox : undefined;
  const permissionMode = claudeEnabled ? settings.claude_permission_mode : undefined;
  return {
    allow_workspace_write:
      sandbox === "workspace-write" ||
      sandbox === "danger-full-access" ||
      permissionMode === "acceptEdits",
    allow_danger_full_access:
      sandbox === "danger-full-access" ||
      permissionMode === "bypassPermissions"
  };
}

export type CodingSessionMatch = {
  session_key: string;
  provider_session_id: string;
  updated_at: string;
};

/** The executable each adapter runs when no command is configured. */
export const DEFAULT_CODING_AGENT_COMMANDS: Readonly<Record<CodingAgentProvider, string>> = {
  codex: "codex",
  "claude-code": "claude",
  antigravity: "agy",
  cursor: "agent"
};

/** Environment variables the daemon falls back to when no command is configured. */
export const CODING_AGENT_COMMAND_ENV: Readonly<Record<CodingAgentProvider, string>> = {
  codex: "CLERO_LOCAL_AGENT_CODEX_BIN",
  "claude-code": "CLERO_LOCAL_AGENT_CLAUDE_BIN",
  antigravity: "CLERO_LOCAL_AGENT_ANTIGRAVITY_BIN",
  cursor: "CLERO_LOCAL_AGENT_CURSOR_BIN"
};

/** The command the daemon runs for a harness: configured, else the env override, else the default name. */
export function codingAgentCommand(
  provider: CodingAgentProvider,
  configured: string | undefined,
  env: NodeJS.ProcessEnv = process.env
): string {
  return configured?.trim() || env[CODING_AGENT_COMMAND_ENV[provider]]?.trim() || DEFAULT_CODING_AGENT_COMMANDS[provider];
}

export type CodingAgentCommandResolution = { installed: boolean; path: string | null };

export type CodingAgentCommandLookup = {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
};

/**
 * The files Node's child_process.spawn (no shell, as the adapters use it) could
 * run for a command, in lookup order, without touching the filesystem.
 * Empty when the answer would depend on the task: a relative path (adapters
 * spawn in the task's directory, Cursor's create-chat in none) or, on Windows,
 * a bare name found only in the task's directory. `~` is not expanded, as
 * spawn does not expand it. A bare name is looked up on PATH; on Windows a
 * name with an extension is tried as is, then with .COM and .EXE (libuv's
 * search), quoted PATH entries are unquoted, and .cmd/.bat files are never
 * candidates because Node refuses to spawn them without a shell. Without
 * `lookup.env` the PATH is this process's widened to the harness search path
 * (harness-path.ts), which is where the adapters find it (harnessSpawnCommand).
 */
export function codingAgentCommandCandidates(command: string, lookup: CodingAgentCommandLookup = {}): string[] {
  const env = lookup.env ?? harnessLookupEnvironment();
  const windows = (lookup.platform ?? process.platform) === "win32";
  const paths = windows ? path.win32 : path.posix;
  const trimmed = command.trim();
  if (!trimmed || (windows && /\.(cmd|bat)$/i.test(trimmed))) {
    return [];
  }

  const extensions = windows ? windowsCommandExtensions(trimmed) : [""];
  const hasSeparator = trimmed.includes("/") || (windows && (trimmed.includes("\\") || trimmed.includes(":")));
  if (hasSeparator) {
    return paths.isAbsolute(trimmed) ? extensions.map(extension => paths.normalize(trimmed) + extension) : [];
  }
  const directories = (pathEnvironment(env, windows) ?? "")
    .split(windows ? ";" : ":")
    .map(directory => (windows ? unquotePathEntry(directory) : directory))
    .filter(directory => directory && paths.isAbsolute(directory));
  return directories.flatMap(directory => extensions.map(extension => paths.join(directory, trimmed) + extension));
}

/**
 * Resolves a coding-agent command the way the adapters spawn it (see
 * codingAgentCommandCandidates): the first candidate that is a regular file,
 * with an executable bit outside Windows. Nothing is executed.
 */
export function resolveCodingAgentCommand(
  command: string,
  lookup: CodingAgentCommandLookup = {}
): CodingAgentCommandResolution {
  const windows = (lookup.platform ?? process.platform) === "win32";
  for (const candidate of codingAgentCommandCandidates(command, lookup)) {
    if (isExecutableFile(candidate, windows)) {
      return { installed: true, path: candidate };
    }
  }
  return { installed: false, path: null };
}

/**
 * What an adapter passes to spawn for `command`, started with
 * harnessEnvironment(): the command itself, except a bare name that is found
 * only in an app bundle folder (the Codex app's bundled CLI), which is not on
 * the child's PATH and is therefore given as its absolute path.
 */
export function harnessSpawnCommand(command: string): string {
  const trimmed = command.trim();
  if (!trimmed || trimmed.includes("/") || (process.platform === "win32" && trimmed.includes("\\"))) return command;
  const resolved = resolveCodingAgentCommand(trimmed, { env: harnessLookupEnvironment() });
  return resolved.installed && resolved.path && isAppBundleHarnessDirectory(path.dirname(resolved.path)) ? resolved.path : command;
}

export type DetectedCodingAgent = {
  provider: CodingAgentProvider;
  installed: boolean;
  command: string;
  path: string | null;
};

/**
 * One entry per harness, in canonical order, for the commands configured in
 * a coding-agent config (`command`, `claude_command`, `antigravity_command`,
 * `cursor_command`).
 */
export function detectCodingAgents(
  config: { command?: unknown; claude_command?: unknown; antigravity_command?: unknown; cursor_command?: unknown },
  lookup: CodingAgentCommandLookup = {}
): DetectedCodingAgent[] {
  const configured: Record<CodingAgentProvider, unknown> = {
    codex: config.command,
    "claude-code": config.claude_command,
    antigravity: config.antigravity_command,
    cursor: config.cursor_command
  };
  const resolvedLookup = { ...lookup, env: lookup.env ?? harnessLookupEnvironment() };
  return CODING_AGENT_PROVIDERS.map(provider => {
    const value = configured[provider];
    const command = codingAgentCommand(provider, typeof value === "string" ? value : undefined, resolvedLookup.env);
    return { provider, command, ...resolveCodingAgentCommand(command, resolvedLookup) };
  });
}

function pathEnvironment(env: NodeJS.ProcessEnv, windows: boolean): string | undefined {
  if (!windows) {
    return env.PATH;
  }
  const key = Object.keys(env).find(name => name.toUpperCase() === "PATH");
  return key ? env[key] : undefined;
}

function unquotePathEntry(entry: string): string {
  const trimmed = entry.trim();
  const quote = trimmed[0];
  if ((quote === '"' || quote === "'") && trimmed.length >= 2 && trimmed.endsWith(quote)) {
    return trimmed.slice(1, -1);
  }
  return trimmed.replace(/^["']|["']$/g, "");
}

function windowsCommandExtensions(command: string): string[] {
  // Node's spawn (libuv) tries a name that has an extension as is, then .com and .exe.
  return path.win32.extname(command) ? ["", ".COM", ".EXE"] : [".COM", ".EXE"];
}

function isExecutableFile(candidate: string, windows: boolean): boolean {
  try {
    if (!statSync(candidate).isFile()) {
      return false;
    }
    if (!windows) {
      accessSync(candidate, fsConstants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

export interface CodingAgentAdapter {
  startTask(args: JsonObject, context: ToolExecutionContext): Promise<JsonObject>;
  getStatus(taskId: string): Promise<JsonObject>;
  getOutput(taskId: string, args?: JsonObject): Promise<JsonObject>;
  cancel(taskId: string): Promise<JsonObject>;
  sendMessage?(taskId: string, args: JsonObject): Promise<JsonObject>;
  dispose?(): Promise<void>;
}

export class CodingAgentTools {
  private readonly adapter: CodingAgentAdapter;

  constructor(adapter: CodingAgentAdapter) {
    this.adapter = adapter;
  }

  definitions(): ToolDefinition[] {
    return [
      {
        name: "coding_agent.start_task",
        description: "Start a non-interactive local Codex, Claude Code, Antigravity, or Cursor task in a discovered project. Prefer project over absolute cwd. Pass provider to choose one of the enabled coding harnesses; omit it to use the default. Pass images to attach pictures to the turn (Codex and Claude Code only).",
        handler: (args, context) => this.adapter.startTask(args, context)
      },
      {
        name: "coding_agent.get_status",
        description: "Get local coding-agent task status.",
        handler: (args) => this.adapter.getStatus(requiredString(args, "task_id"))
      },
      {
        name: "coding_agent.get_output",
        description: "Get the local coding-agent message output. Raw events and streams are opt-in for diagnostics.",
        handler: (args) => this.adapter.getOutput(requiredString(args, "task_id"), args)
      },
      {
        name: "coding_agent.cancel",
        description: "Cancel a local coding-agent task.",
        handler: (args) => this.adapter.cancel(requiredString(args, "task_id"))
      }
    ];
  }

  sidebarInputDefinition(): ToolDefinition {
    return {
      name: "coding_agent.send_message",
      description: "Deliver user input to an existing sidebar run on this computer.",
      handler: (args, context) => {
        if (isAgentRunCall(context) || !this.adapter.sendMessage) {
          throw new ToolExecutionError("approval_denied", "Only the sidebar can message a running harness.");
        }
        return this.adapter.sendMessage(requiredString(args, "task_id"), args);
      }
    };
  }
}

export type CodexCliAdapterOptions = {
  workspacePolicy: WorkspacePolicy;
  approvalProvider?: ApprovalProvider;
  command?: string;
  defaultModel?: string;
  defaultReasoningEffort?: CodexReasoningEffort;
  defaultSandbox?: CodexSandbox;
  allowWorkspaceWrite?: boolean;
  allowDangerFullAccess?: boolean;
  maxEvents?: number;
  maxOutputBytes?: number;
  /** Session store to use; pass the same map to a rebuilt adapter to keep its resumable sessions. */
  sessions?: Map<string, CodingSessionState>;
  onTaskHeartbeat?: (task: CodingTask) => void;
  onTaskEvent?: (task: CodingTask, event: CodingTaskEvent) => void;
  onTaskTerminal?: (task: CodingTask) => void;
};

export type ClaudeCodeAdapterOptions = {
  workspacePolicy: WorkspacePolicy;
  approvalProvider?: ApprovalProvider;
  command?: string;
  defaultModel?: string;
  defaultReasoningEffort?: ClaudeCodeReasoningEffort;
  permissionMode?: ClaudeCodePermissionMode;
  allowWorkspaceWrite?: boolean;
  allowBypassPermissions?: boolean;
  maxEvents?: number;
  maxOutputBytes?: number;
  /** Session store to use; pass the same map to a rebuilt adapter to keep its resumable sessions. */
  sessions?: Map<string, CodingSessionState>;
  onTaskHeartbeat?: (task: CodingTask) => void;
  onTaskEvent?: (task: CodingTask, event: CodingTaskEvent) => void;
  onTaskTerminal?: (task: CodingTask) => void;
};

export type AntigravityCliAdapterOptions = {
  workspacePolicy: WorkspacePolicy;
  approvalProvider?: ApprovalProvider;
  command?: string;
  /** Passed as `agy --model`; unset keeps the CLI's own model. */
  defaultModel?: string;
  /**
   * Passed as `agy --effort` with the configured model only: never with a model a task names
   * (unless the task names an effort too) or a model whose id carries its level
   * (`gemini-4-neon-high`, see `antigravityEffortFor`); unset keeps the model's own level.
   */
  defaultReasoningEffort?: AntigravityReasoningEffort;
  defaultSandbox?: CodexSandbox;
  allowWorkspaceWrite?: boolean;
  allowDangerFullAccess?: boolean;
  maxEvents?: number;
  maxOutputBytes?: number;
  /** Session store to use; pass the same map to a rebuilt adapter to keep its resumable sessions. */
  sessions?: Map<string, CodingSessionState>;
  onTaskHeartbeat?: (task: CodingTask) => void;
  onTaskEvent?: (task: CodingTask, event: CodingTaskEvent) => void;
  onTaskTerminal?: (task: CodingTask) => void;
};

export type CursorCliAdapterOptions = {
  workspacePolicy: WorkspacePolicy;
  approvalProvider?: ApprovalProvider;
  command?: string;
  defaultModel?: string;
  defaultSandbox?: CodexSandbox;
  allowWorkspaceWrite?: boolean;
  allowDangerFullAccess?: boolean;
  maxEvents?: number;
  maxOutputBytes?: number;
  /** Session store to use; pass the same map to a rebuilt adapter to keep its resumable sessions. */
  sessions?: Map<string, CodingSessionState>;
  onTaskHeartbeat?: (task: CodingTask) => void;
  onTaskEvent?: (task: CodingTask, event: CodingTaskEvent) => void;
  onTaskTerminal?: (task: CodingTask) => void;
};

type StoredCodingTask = CodingTask & {
  tracker?: TurnChanges;
  liveInput: boolean;
  terminalError?: string;
  liveCodex?: CodexLiveTurn;
  claudeInput?: {
    pending: Set<string>;
    tracksCommands: boolean;
    hasBackgroundTasks: boolean;
    wakeupAt?: number;
  };
  process: ChildProcessWithoutNullStreams | null;
  events: CodingTaskEvent[];
  nextEventIndex: number;
  stdoutBuffer: string;
  leaseHeartbeatTimer: ReturnType<typeof setInterval> | null;
  actionState: Map<string, CodingTaskAction>;
  cursorLastAssistantText?: string;
  cursorLastAssistantHadModelCallId?: boolean;
  terminalCallbackCalled?: boolean;
};

type ApprovalMetadata = {
  required: boolean;
  approved: boolean | null;
  reason?: string;
};

export type CodingSessionState = {
  providerSessionId: string;
  cwd: string;
  updatedAt: string;
};

type CodingSessionPlan = {
  key?: string;
  continueSession: boolean;
  providerSessionId?: string;
  resumed: boolean;
};

type CodingOutputOptions = {
  includeEvents: boolean;
  includeRaw: boolean;
  sinceEventIndex?: number;
  maxEvents?: number;
};

const SANDBOX_VALUES: CodexSandbox[] = ["read-only", "workspace-write", "danger-full-access"];
const REASONING_EFFORT_VALUES: CodexReasoningEffort[] = ["low", "medium", "high", "xhigh"];
const CLAUDE_PERMISSION_MODES: ClaudeCodePermissionMode[] = [
  "default",
  "acceptEdits",
  "plan",
  "auto",
  "dontAsk",
  "bypassPermissions"
];
const CLAUDE_REASONING_EFFORT_VALUES: ClaudeCodeReasoningEffort[] = ["low", "medium", "high", "xhigh", "max"];
const ANTIGRAVITY_REASONING_EFFORT_VALUES: AntigravityReasoningEffort[] = ["low", "medium", "high", "xhigh", "max"];
const DEFAULT_MAX_EVENTS = 1_000;
const DEFAULT_MAX_OUTPUT_BYTES = 1_000_000;

export class CodexCliAdapter implements CodingAgentAdapter {
  private readonly command: string;
  private readonly tasks = new Map<string, StoredCodingTask>();
  private readonly sessions: Map<string, CodingSessionState>;
  private readonly options: CodexCliAdapterOptions;
  private readonly maxEvents: number;
  private readonly maxOutputBytes: number;
  private readonly turnImages = new TurnImageStore();

  constructor(options: CodexCliAdapterOptions) {
    this.options = options;
    this.command = options.command ?? DEFAULT_CODING_AGENT_COMMANDS.codex;
    this.maxEvents = options.maxEvents ?? DEFAULT_MAX_EVENTS;
    this.maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    this.sessions = options.sessions ?? new Map();
  }

  async startTask(args: JsonObject, context: ToolExecutionContext): Promise<JsonObject> {
    const prompt = requiredString(args, "prompt");
    const images = parseTurnImages(args);
    const cwd = this.options.workspacePolicy.resolveProjectDirectory(optionalString(args, "project") ?? optionalString(args, "cwd"));
    await ensureExistingDirectory(cwd);
    let gitBranch = await gitBranchFromDirectory(cwd);
    const sandbox = effectiveSandbox(args, this.options.defaultSandbox);
    const reasoningEffort = reasoningEffortArg(args, "reasoning_effort") ?? this.options.defaultReasoningEffort;
    const sessionPlan = codingSessionPlan(args, context, cwd, this.sessions);
    if (args.live_input === true && sessionPlan.resumed && args.ephemeral === true) {
      throw new ToolExecutionError("invalid_arguments", "Codex cannot resume a sidebar session in ephemeral mode. Start a new ephemeral session.");
    }
    const approval = await this.ensureSandboxApproval(sandbox, cwd, promptWithImagesNote(prompt, images));
    const taskId = `codex_${randomUUID()}`;
    const tracker = this.options.onTaskTerminal
      ? await TurnChanges.prepare(cwd, this.options.workspacePolicy.listAllowedDirectories())
      : undefined;
    const imageFiles = await this.turnImages.write(taskId, images);
    // Release staged images if argument construction or spawn fails.
    let cliArgs: string[];
    let child: ChildProcessWithoutNullStreams;
    try {
      cliArgs = args.live_input === true ? ["app-server"] : this.codexExecArgs(
        args,
        cwd,
        sandbox,
        sessionPlan,
        reasoningEffort,
        gitBranch === undefined,
        codexImageArgs(imageFiles?.paths ?? [])
      );
      // A bare name is found on the harness search path, which the process also gets.
      gitBranch = await checkedLaunchBranch(cwd, args, gitBranch);
      child = spawn(harnessSpawnCommand(this.command),cliArgs, {
        cwd,
        stdio: "pipe",
        env: harnessEnvironment()
      });
    } catch (error: unknown) {
      await this.turnImages.release(taskId);
      throw error;
    }

    const task: StoredCodingTask = {
      liveInput: args.live_input === true,
      task_id: taskId,
      request_id: context.requestId,
      provider: "codex",
      status: "running",
      cwd,
      git_branch: gitBranch,
      sandbox,
      model: optionalString(args, "model") ?? this.options.defaultModel,
      reasoning_effort: reasoningEffort,
      approval_required: approval.required,
      approved: approval.approved,
      approval_reason: approval.reason,
      output: "",
      agent_output: "",
      stdout: "",
      stderr: "",
      final_message: null,
      exit_code: null,
      started_at: new Date().toISOString(),
      finished_at: null,
      events_count: 0,
      last_event_type: null,
      lease_id: context.leaseId,
      agent_id: context.agentId,
      local_task_id: context.taskId,
      event_run_id: context.eventRunId,
      session_key: sessionPlan.key,
      continue_session: sessionPlan.continueSession,
      resumed_session: sessionPlan.resumed,
      provider_session_id: sessionPlan.providerSessionId,
      codex_thread_id: sessionPlan.providerSessionId,
      process: child,
      pid: child.pid ?? null,
      events: [],
      nextEventIndex: 0,
      stdoutBuffer: "",
      leaseHeartbeatTimer: null,
      actionState: new Map(),
      ...(images.length > 0 ? { images: summarizeTurnImages(images) } : {})
    };

    task.tracker = tracker;
    tracker?.start();
    this.tasks.set(taskId, task);
    this.startLeaseHeartbeat(task);
    this.appendProcessEvent(task, "process.started", {
      command: this.command,
      args: cliArgs,
      cwd,
      sandbox,
      ...(task.images ? { images: task.images as unknown as JsonValue } : {})
    });

    if (args.live_input === true) {
      task.liveCodex = new CodexLiveTurn(child, rawEvent => {
        const event = redactHarnessEventImages(rawEvent);
        task.stdout = appendBounded(task.stdout, JSON.stringify(event) + "\n", this.maxOutputBytes);
        this.handleCodexEvent(task, event);
        if (event.type === "turn.failed" && isJsonObject(event.error)) {
          const message = String(event.error.message);
          task.stderr = appendBounded(task.stderr, message, this.maxOutputBytes);
          task.output = appendBounded(task.output, message, this.maxOutputBytes);
        }
      }, usage => reportTokenUsage(task, usage, this.options.onTaskEvent));
    } else {
      child.stdout.on("data", (chunk: Buffer) => this.handleStdoutChunk(task, chunk.toString("utf8")));
    }
    child.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      task.stderr = appendBounded(task.stderr, text, this.maxOutputBytes);
      task.output = appendBounded(task.output, text, this.maxOutputBytes);
      this.appendTextEvent(task, "stderr", "stderr.chunk", text);
      this.markBlockedFromText(task, text);
    });
    child.on("error", (error) => {
      void this.turnImages.release(taskId);
      task.status = "failed";
      task.stderr = appendBounded(task.stderr, `${error.message}\n`, this.maxOutputBytes);
      task.output = appendBounded(task.output, `${error.message}\n`, this.maxOutputBytes);
      task.finished_at = new Date().toISOString();
      task.process = null;
      this.appendProcessEvent(task, "process.error", { message: error.message });
      this.notifyTerminal(task);
    });
    child.on("close", (code) => {
      void this.turnImages.release(taskId);
      this.flushStdoutBuffer(task);
      task.exit_code = code;
      if (task.status !== "cancelled") {
        task.status = statusFromExit(task, task.liveCodex?.failed ? 1 : code, "Codex");
      }
      if (task.status === "failed" && task.resumed_session && task.stderr.includes("already has an active writer")) {
        task.failure_code = "session_in_use";
      }
      task.finished_at = new Date().toISOString();
      task.process = null;
      this.appendProcessEvent(task, "process.closed", {
        exit_code: code,
        status: task.status
      });
      this.notifyTerminal(task);
    });

    child.stdin.on("error", () => undefined);
    if (task.liveCodex) {
      const input: JsonValue[] = (imageFiles?.paths ?? []).map(imagePath => ({ type: "localImage", path: imagePath }));
      input.push({ type: "text", text: prompt, text_elements: [] });
      task.liveCodex.start({
        cwd, sandbox, approvalPolicy: "never",
        ...(task.model ? { model: task.model } : {}),
        ...(args.ephemeral === true ? { ephemeral: true } : {})
      }, sessionPlan.providerSessionId, input, task.reasoning_effort);
    } else {
      child.stdin.end(prompt);
    }
    return this.publicTask(task);
  }

  async sendMessage(taskId: string, args: JsonObject): Promise<JsonObject> {
    const task = this.requireTask(taskId);
    if (!task.liveCodex || task.status !== "running") throw new Error("This Codex run cannot take live input.");
    const input: JsonValue[] = parseTurnImages(args).map(image => ({
      type: "image", url: "data:" + image.mimeType + ";base64," + image.data.toString("base64")
    }));
    input.push({ type: "text", text: String(args.message ?? ""), text_elements: [] });
    await task.liveCodex.send(input);
    return { delivery: "stream" };
  }

  async dispose(): Promise<void> {
    await this.turnImages.releaseAll();
  }

  async getStatus(taskId: string): Promise<JsonObject> {
    return this.publicTask(this.requireTask(taskId));
  }

  async getOutput(taskId: string, args: JsonObject = {}): Promise<JsonObject> {
    const task = this.requireTask(taskId);
    const options = outputOptions(args);
    const result = codingTaskOutputResult(task, options);
    if (options.includeEvents) {
      result.events = this.selectEvents(task, options.sinceEventIndex, options.maxEvents) as unknown as JsonValue;
    }
    return result;
  }

  async cancel(taskId: string): Promise<JsonObject> {
    const task = this.requireTask(taskId);
    if (task.process && task.status === "running") {
      task.status = "cancelled";
      task.finished_at = new Date().toISOString();
      task.process.kill("SIGTERM");
      this.appendProcessEvent(task, "process.cancelled", { reason: "cancelled by tool call" });
      this.notifyTerminal(task);
    }

    return this.publicTask(task);
  }

  private codexExecArgs(
    args: JsonObject,
    cwd: string,
    sandbox: CodexSandbox,
    sessionPlan: CodingSessionPlan,
    reasoningEffort: CodexReasoningEffort | undefined,
    workspaceNeedsGitCheckBypass: boolean,
    imageArgs: string[] = []
  ): string[] {
    if (sessionPlan.resumed && sessionPlan.providerSessionId) {
      const cliArgs = ["--ask-for-approval", "never", "--sandbox", sandbox, "--cd", cwd, "exec", "resume", ...imageArgs, "--json"];
      const model = optionalString(args, "model") ?? this.options.defaultModel;
      if (model) {
        cliArgs.push("--model", model);
      }
      if (reasoningEffort) {
        cliArgs.push("--config", `model_reasoning_effort=${JSON.stringify(reasoningEffort)}`);
      }
      if (booleanArg(args, "ephemeral")) {
        cliArgs.push("--ephemeral");
      }
      if (workspaceNeedsGitCheckBypass || booleanArg(args, "skip_git_repo_check")) {
        cliArgs.push("--skip-git-repo-check");
      }
      cliArgs.push(sessionPlan.providerSessionId, "-");
      return cliArgs;
    }

    const cliArgs = ["--ask-for-approval", "never", "exec", ...imageArgs, "--json", "--sandbox", sandbox, "--cd", cwd];
    const model = optionalString(args, "model") ?? this.options.defaultModel;
    if (model) {
      cliArgs.push("--model", model);
    }
    if (reasoningEffort) {
      cliArgs.push("--config", `model_reasoning_effort=${JSON.stringify(reasoningEffort)}`);
    }
    if (booleanArg(args, "ephemeral")) {
      cliArgs.push("--ephemeral");
    }
    if (workspaceNeedsGitCheckBypass || booleanArg(args, "skip_git_repo_check")) {
      cliArgs.push("--skip-git-repo-check");
    }
    cliArgs.push("-");
    return cliArgs;
  }

  private async ensureSandboxApproval(sandbox: CodexSandbox, cwd: string, prompt: string): Promise<ApprovalMetadata> {
    if (sandbox === "read-only") {
      return { required: false, approved: null, reason: "No approval required for read-only sandbox" };
    }

    if (sandbox === "workspace-write" && this.options.allowWorkspaceWrite === false) {
      throw new ToolExecutionError("approval_denied", "Codex workspace-write sandbox is disabled in local settings.", {
        sandbox,
        cwd
      });
    }
    if (sandbox === "workspace-write" && this.options.allowWorkspaceWrite === true) {
      return {
        required: true,
        approved: true,
        reason: "Approved by local workspace-write setting"
      };
    }

    if (sandbox === "danger-full-access" && this.options.allowDangerFullAccess !== true) {
      throw new ToolExecutionError("approval_denied", "Codex danger-full-access sandbox is disabled in local settings.", {
        sandbox,
        cwd
      });
    }
    if (sandbox === "danger-full-access" && this.options.allowDangerFullAccess === true) {
      return {
        required: true,
        approved: true,
        reason: "Approved by local full-access setting"
      };
    }

    if (!this.options.approvalProvider) {
      throw new ToolExecutionError(
        "approval_denied",
        `Approval is required to run Codex with ${sandbox} sandbox, but no approval provider is configured.`,
        { sandbox, cwd }
      );
    }

    const decision = await this.options.approvalProvider.requestApproval({
      tool: "coding_agent.start_task",
      summary: `Run Codex with ${sandbox} sandbox in ${cwd}`,
      metadata: {
        cwd,
        sandbox,
        prompt_preview: prompt.slice(0, 500)
      }
    });

    if (!decision.approved) {
      throw new ToolExecutionError(
        "approval_denied",
        `Approval denied for Codex ${sandbox} task: ${decision.reason ?? "No reason provided"}`,
        { sandbox, cwd, reason: decision.reason ?? null }
      );
    }

    return { required: true, approved: true, reason: decision.reason };
  }

  private handleStdoutChunk(task: StoredCodingTask, text: string): void {
    // task.stdout gets each complete line in handleStdoutLine, once its image bytes are gone.
    task.stdoutBuffer += text;

    const lines = task.stdoutBuffer.split(/\r?\n/);
    task.stdoutBuffer = lines.pop() ?? "";
    for (const line of lines) {
      this.handleStdoutLine(task, line);
    }
  }

  private flushStdoutBuffer(task: StoredCodingTask): void {
    if (!task.stdoutBuffer) {
      return;
    }
    this.handleStdoutLine(task, task.stdoutBuffer);
    task.stdoutBuffer = "";
  }

  private handleStdoutLine(task: StoredCodingTask, line: string): void {
    if (line.trim().length === 0) {
      return;
    }

    const rawEvent = parseJsonObject(line);
    if (!rawEvent) {
      task.stdout = appendBounded(task.stdout, `${line}\n`, this.maxOutputBytes);
      task.output = appendBounded(task.output, `${line}\n`, this.maxOutputBytes);
      this.appendTextEvent(task, "stdout", "stdout.line", line);
      this.markBlockedFromText(task, line);
      return;
    }

    // Raw stdout (get_output include_raw) keeps the line, without image bytes.
    const event = redactHarnessEventImages(rawEvent);
    task.stdout = appendBounded(task.stdout, `${event === rawEvent ? line : JSON.stringify(event)}\n`, this.maxOutputBytes);
    this.handleCodexEvent(task, event);
  }

  /** `event` has lost its image bytes already (redactHarnessEventImages). */
  private handleCodexEvent(task: StoredCodingTask, event: JsonObject): void {
    const type = stringValue(event.type) ?? "codex.event";
    const actions = normalizeCodingTaskActions("codex", event, task.actionState);
    this.appendEvent(task, {
      at: new Date().toISOString(),
      source: "codex",
      type,
      data: event,
      ...(actions.length > 0 ? { actions } : {})
    });

    if (type === "thread.started" && typeof event.thread_id === "string") {
      task.codex_thread_id = event.thread_id;
      task.provider_session_id = event.thread_id;
      rememberCodingSession(this.sessions, task, event.thread_id);
    }

    if (type === "item.completed" && isJsonObject(event.item)) {
      this.handleCompletedItem(task, event.item);
    }

    if (type === "turn.completed") {
      reportTokenUsage(task, codexTokenUsage(event.usage, task.codex_thread_id), this.options.onTaskEvent);
    }

    if (task.liveInput) {
      task.terminalError ??= terminalErrorFromEvent(event);
      return;
    }
    const blockedReason = blockedReasonFromEvent(event);
    if (blockedReason) {
      this.markTaskBlocked(task, blockedReason);
    }
  }

  private handleCompletedItem(task: StoredCodingTask, item: JsonObject): void {
    if (item.type === "agent_message" && typeof item.text === "string") {
      task.final_message = item.text;
      task.output = appendBounded(task.output, `${item.text}\n`, this.maxOutputBytes);
      appendAgentOutput(task, item.text, this.maxOutputBytes);
      this.markBlockedFromText(task, item.text);
    }

    if (item.type === "command_execution" && typeof item.output === "string") {
      task.output = appendBounded(task.output, item.output, this.maxOutputBytes);
      this.markBlockedFromText(task, item.output);
    }
  }

  private markBlockedFromText(task: StoredCodingTask, text: string): void {
    if (task.liveInput) return;
    const blockedReason = blockedReasonFromText(text);
    if (blockedReason) {
      this.markTaskBlocked(task, blockedReason);
    }
  }

  private markTaskBlocked(task: StoredCodingTask, reason: string): void {
    task.blocked_reason ??= reason;
    if (!task.output.includes(reason)) {
      task.output = appendBounded(task.output, `${reason}\n`, this.maxOutputBytes);
    }
    if (!task.agent_output.includes(reason)) {
      appendAgentOutput(task, reason, this.maxOutputBytes);
    }
    if (task.status !== "running") {
      return;
    }

    task.status = "blocked";
    task.finished_at = new Date().toISOString();
    this.appendProcessEvent(task, "process.blocked", { reason: task.blocked_reason });
    task.process?.kill("SIGTERM");
    this.notifyTerminal(task);
  }

  private appendProcessEvent(task: StoredCodingTask, type: string, data: JsonObject): void {
    this.appendEvent(task, {
      at: new Date().toISOString(),
      source: "process",
      type,
      data
    });
  }

  private appendTextEvent(task: StoredCodingTask, source: "stdout" | "stderr", type: string, text: string): void {
    this.appendEvent(task, {
      at: new Date().toISOString(),
      source,
      type,
      text
    });
  }

  private appendEvent(task: StoredCodingTask, event: Omit<CodingTaskEvent, "index">): void {
    const indexedEvent = {
      ...event,
      index: task.nextEventIndex++
    };
    task.tracker?.observe(indexedEvent);
    task.events.push(indexedEvent);
    task.events_count = task.nextEventIndex;
    task.last_event_type = indexedEvent.type;
    this.options.onTaskEvent?.(task, indexedEvent);

    while (task.events.length > this.maxEvents) {
      task.events.shift();
    }
  }

  private selectEvents(task: StoredCodingTask, sinceEventIndex?: number, maxEvents?: number): CodingTaskEvent[] {
    const selected =
      sinceEventIndex === undefined ? task.events : task.events.filter((event) => event.index >= sinceEventIndex);
    const limit = maxEvents === undefined ? selected.length : Math.max(0, Math.floor(maxEvents));
    return selected.slice(0, limit);
  }

  private requireTask(taskId: string): StoredCodingTask {
    const task = this.tasks.get(taskId);
    if (!task) {
      throw new Error(`Unknown coding task: ${taskId}`);
    }

    return task;
  }

  private publicTask(task: CodingTask): JsonObject {
    return publicTask(task);
  }

  private notifyTerminal(task: StoredCodingTask): void {
    if (task.terminalCallbackCalled) {
      return;
    }

    task.terminalCallbackCalled = true;
    this.stopLeaseHeartbeat(task);
    void this.turnImages.release(task.task_id);
    notifyWithChanges(task, this.options.onTaskTerminal);
  }

  private startLeaseHeartbeat(task: StoredCodingTask): void {
    if (!task.lease_id || !this.options.onTaskHeartbeat) {
      return;
    }

    task.leaseHeartbeatTimer = setInterval(() => {
      this.options.onTaskHeartbeat?.(task);
    }, 30_000);
    task.leaseHeartbeatTimer.unref?.();
  }

  private stopLeaseHeartbeat(task: StoredCodingTask): void {
    if (!task.leaseHeartbeatTimer) {
      return;
    }

    clearInterval(task.leaseHeartbeatTimer);
    task.leaseHeartbeatTimer = null;
  }
}

export class AntigravityCliAdapter implements CodingAgentAdapter {
  private readonly command: string;
  private readonly tasks = new Map<string, StoredCodingTask>();
  private readonly sessions: Map<string, CodingSessionState>;
  private readonly options: AntigravityCliAdapterOptions;
  private readonly maxEvents: number;
  private readonly maxOutputBytes: number;

  constructor(options: AntigravityCliAdapterOptions) {
    this.options = options;
    this.command = options.command ?? DEFAULT_CODING_AGENT_COMMANDS.antigravity;
    this.maxEvents = options.maxEvents ?? DEFAULT_MAX_EVENTS;
    this.maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    this.sessions = options.sessions ?? new Map();
  }

  async startTask(args: JsonObject, context: ToolExecutionContext): Promise<JsonObject> {
    const prompt = requiredString(args, "prompt");
    refuseTurnImages(args, "antigravity", "Antigravity");
    const cwd = this.options.workspacePolicy.resolveProjectDirectory(optionalString(args, "project") ?? optionalString(args, "cwd"));
    await ensureExistingDirectory(cwd);
    const sandbox = effectiveSandbox(args, this.options.defaultSandbox);
    const approval = await this.ensureSandboxApproval(sandbox, cwd, prompt);
    const sessionPlan = codingSessionPlan(args, context, cwd, this.sessions);
    const taskId = `antigravity_${randomUUID()}`;
    const tracker = this.options.onTaskTerminal
      ? await TurnChanges.prepare(cwd, this.options.workspacePolicy.listAllowedDirectories())
      : undefined;
    const antigravityLogFile = antigravityCliLogFile();
    const antigravityLogStartByte = await fileSize(antigravityLogFile);
    const runModel = optionalString(args, "model");
    const model = runModel ?? this.options.defaultModel;
    const reasoningEffort = antigravityEffortFor(
      model,
      // The configured effort goes with the configured model: a task that names its own model
      // gets an effort only when it names one too.
      antigravityReasoningEffortArg(args, "reasoning_effort") ?? (runModel ? undefined : this.options.defaultReasoningEffort)
    );
    const cliArgs = this.antigravityArgs(sandbox, sessionPlan, model, reasoningEffort);
    const sidebarUrl = optionalString(args, "live_hook_url");
    if (sidebarUrl) await ensureAntigravitySidebarHook().catch(() => undefined);
    await checkedLaunchBranch(cwd, args);
    const child = this.spawnAntigravityProcess(cliArgs, cwd, sidebarUrl);

    const task: StoredCodingTask = {
      liveInput: args.live_input === true,
      task_id: taskId,
      request_id: context.requestId,
      provider: "antigravity",
      status: "running",
      model,
      reasoning_effort: reasoningEffort,
      cwd,
      sandbox,
      permission_mode: this.permissionModeFromSandbox(sandbox),
      approval_required: approval.required,
      approved: approval.approved,
      approval_reason: approval.reason,
      output: "",
      agent_output: "",
      stdout: "",
      stderr: "",
      final_message: null,
      exit_code: null,
      started_at: new Date().toISOString(),
      finished_at: null,
      events_count: 0,
      last_event_type: null,
      lease_id: context.leaseId,
      agent_id: context.agentId,
      local_task_id: context.taskId,
      event_run_id: context.eventRunId,
      session_key: sessionPlan.key,
      continue_session: sessionPlan.continueSession,
      resumed_session: sessionPlan.resumed,
      provider_session_id: sessionPlan.providerSessionId,
      antigravity_conversation_id: sessionPlan.providerSessionId,
      antigravity_log_file: antigravityLogFile,
      antigravity_log_start_byte: antigravityLogStartByte,
      process: child,
      pid: child.pid ?? null,
      events: [],
      nextEventIndex: 0,
      stdoutBuffer: "",
      leaseHeartbeatTimer: null,
      actionState: new Map()
    };

    task.tracker = tracker;
    tracker?.start();
    this.tasks.set(taskId, task);
    this.startLeaseHeartbeat(task);
    this.appendProcessEvent(task, "process.started", {
      command: this.command,
      args: cliArgs,
      cwd,
      sandbox
    });

    child.stdout.on("data", (chunk: Buffer) => {
      this.handleStdoutChunk(task, chunk.toString("utf8"));
    });
    child.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      task.stderr = appendBounded(task.stderr, text, this.maxOutputBytes);
      task.output = appendBounded(task.output, text, this.maxOutputBytes);
      this.appendTextEvent(task, "stderr", "stderr.chunk", text);
      this.markBlockedFromText(task, text);
    });
    child.on("error", (error) => {
      task.status = "failed";
      task.stderr = appendBounded(task.stderr, `${error.message}\n`, this.maxOutputBytes);
      task.output = appendBounded(task.output, `${error.message}\n`, this.maxOutputBytes);
      task.finished_at = new Date().toISOString();
      task.process = null;
      this.appendProcessEvent(task, "process.error", { message: error.message });
      this.notifyTerminal(task);
    });
    child.on("close", (code) => {
      void this.handleAntigravityClose(task, code);
    });

    child.stdin.end(`${prompt.trimEnd()}\n`);
    return this.publicTask(task);
  }

  private async handleAntigravityClose(task: StoredCodingTask, code: number | null): Promise<void> {
    this.flushStdoutBuffer(task);
    task.exit_code = code;
    if (task.status !== "cancelled") {
      // Only infer a soft denial on a silent success. In text mode a JSON reply can
      // leave final_message empty, so check stdout directly.
      if (!task.liveInput && code === 0 && !task.stdout.trim()) {
        task.blocked_reason ??= antigravityRefusalFromStderr(task.stderr);
      }
      task.status = statusFromExit(task, code, "Antigravity");
    }
    task.finished_at = new Date().toISOString();
    task.process = null;
    await this.captureAntigravityConversationId(task);
    this.appendProcessEvent(task, "process.closed", {
      exit_code: code,
      status: task.status
    });
    this.notifyTerminal(task);
  }

  private async captureAntigravityConversationId(task: StoredCodingTask): Promise<void> {
    if (task.provider_session_id || !task.antigravity_log_file) {
      return;
    }

    const conversationId = await antigravityConversationIdFromLog(
      task.antigravity_log_file,
      task.antigravity_log_start_byte ?? 0
    );
    if (!conversationId) {
      return;
    }

    task.antigravity_conversation_id = conversationId;
    task.provider_session_id = conversationId;
    rememberCodingSession(this.sessions, task, conversationId);
    this.appendProcessEvent(task, "antigravity.session_detected", {
      conversation_id: conversationId,
      source: "cli.log"
    });
  }

  async getStatus(taskId: string): Promise<JsonObject> {
    return this.publicTask(this.requireTask(taskId));
  }

  async getOutput(taskId: string, args: JsonObject = {}): Promise<JsonObject> {
    const task = this.requireTask(taskId);
    const options = outputOptions(args);
    const result = codingTaskOutputResult(task, options);
    if (options.includeEvents) {
      result.events = this.selectEvents(task, options.sinceEventIndex, options.maxEvents) as unknown as JsonValue;
    }
    return result;
  }

  async cancel(taskId: string): Promise<JsonObject> {
    const task = this.requireTask(taskId);
    if (task.process && task.status === "running") {
      task.status = "cancelled";
      task.finished_at = new Date().toISOString();
      task.process.kill("SIGTERM");
      this.appendProcessEvent(task, "process.cancelled", { reason: "cancelled by tool call" });
      this.notifyTerminal(task);
    }

    return this.publicTask(task);
  }

  private antigravityArgs(
    sandbox: CodexSandbox,
    sessionPlan: CodingSessionPlan,
    model?: string,
    reasoningEffort?: AntigravityReasoningEffort
  ): string[] {
    const cliArgs: string[] = [];
    if (sessionPlan.resumed && sessionPlan.providerSessionId) {
      cliArgs.push("--conversation", sessionPlan.providerSessionId);
    }
    if (model) {
      cliArgs.push("--model", model);
    }
    if (reasoningEffort) {
      cliArgs.push("--effort", reasoningEffort);
    }
    if (sandbox === "danger-full-access") {
      cliArgs.push("--dangerously-skip-permissions");
      return cliArgs;
    }

    cliArgs.push("--sandbox");
    return cliArgs;
  }

  private spawnAntigravityProcess(cliArgs: string[], cwd: string, sidebarUrl?: string): ChildProcessWithoutNullStreams {
    return spawn(harnessSpawnCommand(this.command),cliArgs, {
      cwd,
      stdio: "pipe",
      env: {
        ...harnessEnvironment(),
        CLERO_SIDEBAR_INPUT_URL: sidebarUrl ?? "",
        CI: process.env.CI ?? "1",
        TERM: process.env.TERM ?? "dumb",
        NO_COLOR: process.env.NO_COLOR ?? "1"
      }
    });
  }

  private permissionModeFromSandbox(sandbox: CodexSandbox): string {
    if (sandbox === "danger-full-access") {
      return "dangerously-skip-permissions";
    }

    return "sandbox";
  }

  private async ensureSandboxApproval(sandbox: CodexSandbox, cwd: string, prompt: string): Promise<ApprovalMetadata> {
    if (sandbox === "read-only") {
      return { required: false, approved: null, reason: "No approval required for Antigravity read-only task" };
    }

    if (sandbox === "workspace-write" && this.options.allowWorkspaceWrite === false) {
      throw new ToolExecutionError("approval_denied", "Antigravity workspace-write sandbox is disabled in local settings.", {
        sandbox,
        cwd
      });
    }
    if (sandbox === "workspace-write" && this.options.allowWorkspaceWrite === true) {
      return {
        required: true,
        approved: true,
        reason: "Approved by local workspace-write setting"
      };
    }

    if (sandbox === "danger-full-access" && this.options.allowDangerFullAccess !== true) {
      throw new ToolExecutionError("approval_denied", "Antigravity danger-full-access mode is disabled in local settings.", {
        sandbox,
        cwd
      });
    }
    if (sandbox === "danger-full-access" && this.options.allowDangerFullAccess === true) {
      return {
        required: true,
        approved: true,
        reason: "Approved by local full-access setting"
      };
    }

    if (!this.options.approvalProvider) {
      throw new ToolExecutionError(
        "approval_denied",
        `Approval is required to run Antigravity with ${sandbox} sandbox, but no approval provider is configured.`,
        { sandbox, cwd }
      );
    }

    const decision = await this.options.approvalProvider.requestApproval({
      tool: "coding_agent.start_task",
      summary: `Run Antigravity with ${sandbox} sandbox in ${cwd}`,
      metadata: {
        cwd,
        sandbox,
        prompt_preview: prompt.slice(0, 500)
      }
    });

    if (!decision.approved) {
      throw new ToolExecutionError(
        "approval_denied",
        `Approval denied for Antigravity ${sandbox} task: ${decision.reason ?? "No reason provided"}`,
        { sandbox, cwd, reason: decision.reason ?? null }
      );
    }

    return { required: true, approved: true, reason: decision.reason };
  }

  private handleStdoutChunk(task: StoredCodingTask, text: string): void {
    task.stdout = appendBounded(task.stdout, text, this.maxOutputBytes);
    task.stdoutBuffer += text;

    const lines = task.stdoutBuffer.split(/\r?\n/);
    task.stdoutBuffer = lines.pop() ?? "";
    for (const line of lines) {
      this.handleStdoutLine(task, line);
    }
  }

  private flushStdoutBuffer(task: StoredCodingTask): void {
    if (!task.stdoutBuffer) {
      return;
    }
    this.handleStdoutLine(task, task.stdoutBuffer);
    task.stdoutBuffer = "";
  }

  private handleStdoutLine(task: StoredCodingTask, line: string): void {
    if (line.trim().length === 0) {
      return;
    }

    const event = parseJsonObject(line);
    if (!event) {
      task.final_message = line;
      task.output = appendBounded(task.output, `${line}\n`, this.maxOutputBytes);
      appendAgentOutput(task, line, this.maxOutputBytes);
      this.appendTextEvent(task, "stdout", "stdout.line", line);
      this.markBlockedFromText(task, line);
      return;
    }

    this.handleAntigravityEvent(task, event);
  }

  private handleAntigravityEvent(task: StoredCodingTask, event: JsonObject): void {
    const type = stringValue(event.type) ?? "antigravity.event";
    const actions = normalizeCodingTaskActions("antigravity", event, task.actionState);
    this.appendEvent(task, {
      at: new Date().toISOString(),
      source: "antigravity",
      type,
      data: event,
      ...(actions.length > 0 ? { actions } : {})
    });

    const text = structuredTextFromEvent(event);
    if (text) {
      task.final_message = text;
      task.output = appendBounded(task.output, `${text}\n`, this.maxOutputBytes);
      appendAgentOutput(task, text, this.maxOutputBytes);
      this.markBlockedFromText(task, text);
    }

    const conversationId = stringValue(event.conversation_id) ?? stringValue(event.conversationId);
    if (conversationId) {
      task.antigravity_conversation_id = conversationId;
      task.provider_session_id = conversationId;
      rememberCodingSession(this.sessions, task, conversationId);
    }

    if (task.liveInput) {
      task.terminalError ??= terminalErrorFromEvent(event);
      return;
    }
    const blockedReason = blockedReasonFromEvent(event);
    if (blockedReason) {
      this.markTaskBlocked(task, blockedReason);
    }
  }

  private markBlockedFromText(task: StoredCodingTask, text: string): void {
    if (task.liveInput) return;
    const blockedReason = blockedReasonFromText(text);
    if (blockedReason) {
      this.markTaskBlocked(task, blockedReason);
    }
  }

  private markTaskBlocked(task: StoredCodingTask, reason: string): void {
    task.blocked_reason ??= reason;
    if (!task.output.includes(reason)) {
      task.output = appendBounded(task.output, `${reason}\n`, this.maxOutputBytes);
    }
    if (!task.agent_output.includes(reason)) {
      appendAgentOutput(task, reason, this.maxOutputBytes);
    }
    if (task.status !== "running") {
      return;
    }

    task.status = "blocked";
    task.finished_at = new Date().toISOString();
    this.appendProcessEvent(task, "process.blocked", { reason: task.blocked_reason });
    task.process?.kill("SIGTERM");
    this.notifyTerminal(task);
  }

  private appendProcessEvent(task: StoredCodingTask, type: string, data: JsonObject): void {
    this.appendEvent(task, {
      at: new Date().toISOString(),
      source: "process",
      type,
      data
    });
  }

  private appendTextEvent(task: StoredCodingTask, source: "stdout" | "stderr", type: string, text: string): void {
    this.appendEvent(task, {
      at: new Date().toISOString(),
      source,
      type,
      text
    });
  }

  private appendEvent(task: StoredCodingTask, event: Omit<CodingTaskEvent, "index">): void {
    const indexedEvent = {
      ...event,
      index: task.nextEventIndex++
    };
    task.tracker?.observe(indexedEvent);
    task.events.push(indexedEvent);
    task.events_count = task.nextEventIndex;
    task.last_event_type = indexedEvent.type;
    this.options.onTaskEvent?.(task, indexedEvent);

    while (task.events.length > this.maxEvents) {
      task.events.shift();
    }
  }

  private selectEvents(task: StoredCodingTask, sinceEventIndex?: number, maxEvents?: number): CodingTaskEvent[] {
    const selected =
      sinceEventIndex === undefined ? task.events : task.events.filter((event) => event.index >= sinceEventIndex);
    const limit = maxEvents === undefined ? selected.length : Math.max(0, Math.floor(maxEvents));
    return selected.slice(0, limit);
  }

  private requireTask(taskId: string): StoredCodingTask {
    const task = this.tasks.get(taskId);
    if (!task) {
      throw new Error(`Unknown coding task: ${taskId}`);
    }

    return task;
  }

  private publicTask(task: CodingTask): JsonObject {
    return publicTask(task);
  }

  private notifyTerminal(task: StoredCodingTask): void {
    if (task.terminalCallbackCalled) {
      return;
    }

    task.terminalCallbackCalled = true;
    this.stopLeaseHeartbeat(task);
    notifyWithChanges(task, this.options.onTaskTerminal);
  }

  private startLeaseHeartbeat(task: StoredCodingTask): void {
    if (!task.lease_id || !this.options.onTaskHeartbeat) {
      return;
    }

    task.leaseHeartbeatTimer = setInterval(() => {
      this.options.onTaskHeartbeat?.(task);
    }, 30_000);
    task.leaseHeartbeatTimer.unref?.();
  }

  private stopLeaseHeartbeat(task: StoredCodingTask): void {
    if (!task.leaseHeartbeatTimer) {
      return;
    }

    clearInterval(task.leaseHeartbeatTimer);
    task.leaseHeartbeatTimer = null;
  }
}

export class CursorCliAdapter implements CodingAgentAdapter {
  private readonly command: string;
  private readonly tasks = new Map<string, StoredCodingTask>();
  private readonly sessions: Map<string, CodingSessionState>;
  private readonly options: CursorCliAdapterOptions;
  private readonly maxEvents: number;
  private readonly maxOutputBytes: number;

  constructor(options: CursorCliAdapterOptions) {
    this.options = options;
    this.command = options.command ?? DEFAULT_CODING_AGENT_COMMANDS.cursor;
    this.maxEvents = options.maxEvents ?? DEFAULT_MAX_EVENTS;
    this.maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    this.sessions = options.sessions ?? new Map();
  }

  async startTask(args: JsonObject, context: ToolExecutionContext): Promise<JsonObject> {
    const prompt = requiredString(args, "prompt");
    refuseTurnImages(args, "cursor", "Cursor");
    const cwd = this.options.workspacePolicy.resolveProjectDirectory(optionalString(args, "project") ?? optionalString(args, "cwd"));
    await ensureExistingDirectory(cwd);
    const sandbox = effectiveSandbox(args, this.options.defaultSandbox);
    const approval = await this.ensureSandboxApproval(sandbox, cwd, prompt);
    let sessionPlan = codingSessionPlan(args, context, cwd, this.sessions);
    if (sessionPlan.continueSession && !sessionPlan.providerSessionId) {
      const chatId = await this.createCursorChatId();
      if (chatId) {
        sessionPlan = {
          ...sessionPlan,
          providerSessionId: chatId,
          resumed: false
        };
      }
    }
    const taskId = `cursor_${randomUUID()}`;
    const tracker = this.options.onTaskTerminal
      ? await TurnChanges.prepare(cwd, this.options.workspacePolicy.listAllowedDirectories())
      : undefined;
    const model = optionalString(args, "model") ?? this.options.defaultModel;
    const cliArgs = this.cursorArgs(prompt, cwd, sandbox, model, sessionPlan);
    const sidebarUrl = optionalString(args, "live_hook_url");
    if (sidebarUrl && existsSync(sidebarHook) && await this.supportsSidebarPlugin()) {
      cliArgs.unshift("--plugin-dir", sidebarPlugin);
    }
    await checkedLaunchBranch(cwd, args);
    const child = this.spawnCursorProcess(cliArgs, cwd, sidebarUrl);

    const task: StoredCodingTask = {
      liveInput: args.live_input === true,
      task_id: taskId,
      request_id: context.requestId,
      provider: "cursor",
      status: "running",
      cwd,
      sandbox,
      model,
      permission_mode: this.permissionModeFromSandbox(sandbox),
      approval_required: approval.required,
      approved: approval.approved,
      approval_reason: approval.reason,
      output: "",
      agent_output: "",
      stdout: "",
      stderr: "",
      final_message: null,
      exit_code: null,
      started_at: new Date().toISOString(),
      finished_at: null,
      events_count: 0,
      last_event_type: null,
      lease_id: context.leaseId,
      agent_id: context.agentId,
      local_task_id: context.taskId,
      event_run_id: context.eventRunId,
      session_key: sessionPlan.key,
      continue_session: sessionPlan.continueSession,
      resumed_session: sessionPlan.resumed,
      provider_session_id: sessionPlan.providerSessionId,
      cursor_chat_id: sessionPlan.providerSessionId,
      process: child,
      pid: child.pid ?? null,
      events: [],
      nextEventIndex: 0,
      stdoutBuffer: "",
      leaseHeartbeatTimer: null,
      actionState: new Map()
    };

    task.tracker = tracker;
    tracker?.start();
    this.tasks.set(taskId, task);
    if (task.provider_session_id) {
      rememberCodingSession(this.sessions, task, task.provider_session_id);
    }
    this.startLeaseHeartbeat(task);
    this.appendProcessEvent(task, "process.started", {
      command: this.command,
      args: cliArgs,
      cwd,
      sandbox
    });

    child.stdout.on("data", (chunk: Buffer) => {
      this.handleStdoutChunk(task, chunk.toString("utf8"));
    });
    child.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      task.stderr = appendBounded(task.stderr, text, this.maxOutputBytes);
      task.output = appendBounded(task.output, text, this.maxOutputBytes);
      this.appendTextEvent(task, "stderr", "stderr.chunk", text);
      this.markBlockedFromText(task, text);
    });
    child.on("error", (error) => {
      task.status = "failed";
      task.stderr = appendBounded(task.stderr, `${error.message}\n`, this.maxOutputBytes);
      task.output = appendBounded(task.output, `${error.message}\n`, this.maxOutputBytes);
      task.finished_at = new Date().toISOString();
      task.process = null;
      this.appendProcessEvent(task, "process.error", { message: error.message });
      this.notifyTerminal(task);
    });
    child.on("close", (code) => {
      this.flushStdoutBuffer(task);
      task.exit_code = code;
      if (task.status !== "cancelled") {
        task.status = statusFromExit(task, code, "Cursor");
      }
      task.finished_at = new Date().toISOString();
      task.process = null;
      this.appendProcessEvent(task, "process.closed", {
        exit_code: code,
        status: task.status
      });
      this.notifyTerminal(task);
    });

    child.stdin.end();
    return this.publicTask(task);
  }

  async getStatus(taskId: string): Promise<JsonObject> {
    return this.publicTask(this.requireTask(taskId));
  }

  async getOutput(taskId: string, args: JsonObject = {}): Promise<JsonObject> {
    const task = this.requireTask(taskId);
    const options = outputOptions(args);
    const result = codingTaskOutputResult(task, options);
    if (options.includeEvents) {
      result.events = this.selectEvents(task, options.sinceEventIndex, options.maxEvents) as unknown as JsonValue;
    }
    return result;
  }

  async cancel(taskId: string): Promise<JsonObject> {
    const task = this.requireTask(taskId);
    if (task.process && task.status === "running") {
      task.status = "cancelled";
      task.finished_at = new Date().toISOString();
      task.process.kill("SIGTERM");
      this.appendProcessEvent(task, "process.cancelled", { reason: "cancelled by tool call" });
      this.notifyTerminal(task);
    }

    return this.publicTask(task);
  }

  private cursorArgs(
    prompt: string,
    cwd: string,
    sandbox: CodexSandbox,
    model: string | undefined,
    sessionPlan: CodingSessionPlan
  ): string[] {
    const cliArgs = ["-p", "--output-format", "stream-json", "--stream-partial-output", "--trust", "--workspace", cwd];
    if (sessionPlan.providerSessionId) {
      cliArgs.push("--resume", sessionPlan.providerSessionId);
    }
    if (model) {
      cliArgs.push("--model", model);
    }
    if (sandbox === "read-only") {
      cliArgs.push("--mode", "ask", "--sandbox", "enabled");
    } else {
      cliArgs.push("--force", "--sandbox", sandbox === "danger-full-access" ? "disabled" : "enabled");
    }
    cliArgs.push(prompt);
    return cliArgs;
  }

  private pluginSupport?: Promise<boolean>;
  private supportsSidebarPlugin(): Promise<boolean> {
    this.pluginSupport ??= new Promise(resolve => {
      execFile(harnessSpawnCommand(this.command), ["--help"], { timeout: 3000, windowsHide: true, env: harnessEnvironment() },
        (error, stdout) => resolve(!error && /(?:^|\s)--plugin-dir(?:\s|=|$)/m.test(stdout)));
    });
    return this.pluginSupport;
  }

  private spawnCursorProcess(cliArgs: string[], cwd: string, sidebarUrl?: string): ChildProcessWithoutNullStreams {
    return spawn(harnessSpawnCommand(this.command),cliArgs, {
      cwd,
      stdio: "pipe",
      env: {
        ...harnessEnvironment(),
        CLERO_SIDEBAR_INPUT_URL: sidebarUrl ?? "",
        ...(sidebarUrl ? { PATH: path.dirname(process.execPath) + path.delimiter + (harnessEnvironment().PATH ?? "") } : {}),
        CI: process.env.CI ?? "1",
        TERM: process.env.TERM ?? "dumb",
        NO_COLOR: process.env.NO_COLOR ?? "1"
      }
    });
  }

  private async createCursorChatId(): Promise<string | undefined> {
    return new Promise((resolve) => {
      const child = spawn(harnessSpawnCommand(this.command),["create-chat"], {
        stdio: "pipe",
        env: {
          ...harnessEnvironment(),
          CI: process.env.CI ?? "1",
          TERM: process.env.TERM ?? "dumb",
          NO_COLOR: process.env.NO_COLOR ?? "1"
        }
      });
      let output = "";
      const finish = () => {
        resolve(cursorChatIdFromText(output));
      };
      child.stdout.on("data", (chunk: Buffer) => {
        output += chunk.toString("utf8");
      });
      child.stderr.on("data", (chunk: Buffer) => {
        output += chunk.toString("utf8");
      });
      child.on("error", () => resolve(undefined));
      child.on("close", finish);
    });
  }

  private permissionModeFromSandbox(sandbox: CodexSandbox): string {
    if (sandbox === "read-only") {
      return "ask";
    }
    if (sandbox === "danger-full-access") {
      return "force:sandbox-disabled";
    }
    return "force:sandbox-enabled";
  }

  private async ensureSandboxApproval(sandbox: CodexSandbox, cwd: string, prompt: string): Promise<ApprovalMetadata> {
    if (sandbox === "read-only") {
      return { required: false, approved: null, reason: "No approval required for Cursor ask mode" };
    }

    if (sandbox === "workspace-write" && this.options.allowWorkspaceWrite === false) {
      throw new ToolExecutionError("approval_denied", "Cursor workspace-write mode is disabled in local settings.", {
        sandbox,
        cwd
      });
    }
    if (sandbox === "workspace-write" && this.options.allowWorkspaceWrite === true) {
      return {
        required: true,
        approved: true,
        reason: "Approved by local workspace-write setting"
      };
    }

    if (sandbox === "danger-full-access" && this.options.allowDangerFullAccess !== true) {
      throw new ToolExecutionError("approval_denied", "Cursor danger-full-access mode is disabled in local settings.", {
        sandbox,
        cwd
      });
    }
    if (sandbox === "danger-full-access" && this.options.allowDangerFullAccess === true) {
      return {
        required: true,
        approved: true,
        reason: "Approved by local full-access setting"
      };
    }

    if (!this.options.approvalProvider) {
      throw new ToolExecutionError(
        "approval_denied",
        `Approval is required to run Cursor with ${sandbox} sandbox, but no approval provider is configured.`,
        { sandbox, cwd }
      );
    }

    const decision = await this.options.approvalProvider.requestApproval({
      tool: "coding_agent.start_task",
      summary: `Run Cursor with ${sandbox} sandbox in ${cwd}`,
      metadata: {
        cwd,
        sandbox,
        prompt_preview: prompt.slice(0, 500)
      }
    });

    if (!decision.approved) {
      throw new ToolExecutionError(
        "approval_denied",
        `Approval denied for Cursor ${sandbox} task: ${decision.reason ?? "No reason provided"}`,
        { sandbox, cwd, reason: decision.reason ?? null }
      );
    }

    return { required: true, approved: true, reason: decision.reason };
  }

  private handleStdoutChunk(task: StoredCodingTask, text: string): void {
    task.stdout = appendBounded(task.stdout, text, this.maxOutputBytes);
    task.stdoutBuffer += text;

    const lines = task.stdoutBuffer.split(/\r?\n/);
    task.stdoutBuffer = lines.pop() ?? "";
    for (const line of lines) {
      this.handleStdoutLine(task, line);
    }
  }

  private flushStdoutBuffer(task: StoredCodingTask): void {
    if (!task.stdoutBuffer) {
      return;
    }
    this.handleStdoutLine(task, task.stdoutBuffer);
    task.stdoutBuffer = "";
  }

  private handleStdoutLine(task: StoredCodingTask, line: string): void {
    if (line.trim().length === 0) {
      return;
    }

    const event = parseJsonObject(line);
    if (!event) {
      task.final_message = line;
      task.output = appendBounded(task.output, `${line}\n`, this.maxOutputBytes);
      appendAgentOutput(task, line, this.maxOutputBytes);
      this.appendTextEvent(task, "stdout", "stdout.line", line);
      this.markBlockedFromText(task, line);
      return;
    }

    this.handleCursorEvent(task, event);
  }

  private handleCursorEvent(task: StoredCodingTask, event: JsonObject): void {
    const type = stringValue(event.type) ?? "cursor.event";
    const actions = normalizeCodingTaskActions("cursor", event, task.actionState);
    const text = cursorTextFromEvent(event);
    if (text) {
      this.updateCursorText(task, event, text);
    }

    this.appendEvent(task, {
      at: new Date().toISOString(),
      source: "cursor",
      type,
      data: event,
      ...(text ? { text } : {}),
      ...(actions.length > 0 ? { actions } : {})
    });
    if (text) {
      this.markBlockedFromText(task, text);
    }

    const chatId = cursorChatIdFromEvent(event);
    if (chatId) {
      task.cursor_chat_id = chatId;
      task.provider_session_id = chatId;
      rememberCodingSession(this.sessions, task, chatId);
    }

    if (task.liveInput) {
      task.terminalError ??= terminalErrorFromEvent(event);
      return;
    }
    const blockedReason = blockedReasonFromEvent(event);
    if (blockedReason) {
      this.markTaskBlocked(task, blockedReason);
    }
  }

  private updateCursorText(task: StoredCodingTask, event: JsonObject, text: string): void {
    if (event.type === "result") {
      const finalText = text.trimEnd();
      task.final_message = finalText;
      task.agent_output = appendBounded("", finalText, this.maxOutputBytes);
      task.progress_update = appendBounded("", finalText, Math.min(this.maxOutputBytes, 20_000));
      task.output = appendBounded("", finalText, this.maxOutputBytes);
      return;
    }

    const hasModelCallId = typeof event.model_call_id === "string" && event.model_call_id.length > 0;
    const isMirroredDelta = task.cursorLastAssistantText === text &&
      task.cursorLastAssistantHadModelCallId === false &&
      hasModelCallId;
    const mergedText = isMirroredDelta ? task.agent_output : mergeCursorAssistantText(task.agent_output, text);
    task.agent_output = appendBounded("", mergedText, this.maxOutputBytes);
    task.progress_update = appendBounded("", task.agent_output, Math.min(this.maxOutputBytes, 20_000));
    task.output = appendBounded("", task.agent_output, this.maxOutputBytes);
    task.cursorLastAssistantText = text;
    task.cursorLastAssistantHadModelCallId = hasModelCallId;
  }

  private markBlockedFromText(task: StoredCodingTask, text: string): void {
    if (task.liveInput) return;
    const blockedReason = blockedReasonFromText(text);
    if (blockedReason) {
      this.markTaskBlocked(task, blockedReason);
    }
  }

  private markTaskBlocked(task: StoredCodingTask, reason: string): void {
    task.blocked_reason ??= reason;
    if (!task.output.includes(reason)) {
      task.output = appendBounded(task.output, `${reason}\n`, this.maxOutputBytes);
    }
    if (!task.agent_output.includes(reason)) {
      appendAgentOutput(task, reason, this.maxOutputBytes);
    }
    if (task.status !== "running") {
      return;
    }

    task.status = "blocked";
    task.finished_at = new Date().toISOString();
    this.appendProcessEvent(task, "process.blocked", { reason: task.blocked_reason });
    task.process?.kill("SIGTERM");
    this.notifyTerminal(task);
  }

  private appendProcessEvent(task: StoredCodingTask, type: string, data: JsonObject): void {
    this.appendEvent(task, {
      at: new Date().toISOString(),
      source: "process",
      type,
      data
    });
  }

  private appendTextEvent(task: StoredCodingTask, source: "stdout" | "stderr", type: string, text: string): void {
    this.appendEvent(task, {
      at: new Date().toISOString(),
      source,
      type,
      text
    });
  }

  private appendEvent(task: StoredCodingTask, event: Omit<CodingTaskEvent, "index">): void {
    const indexedEvent = {
      ...event,
      index: task.nextEventIndex++
    };
    task.tracker?.observe(indexedEvent);
    task.events.push(indexedEvent);
    task.events_count = task.nextEventIndex;
    task.last_event_type = indexedEvent.type;
    this.options.onTaskEvent?.(task, indexedEvent);

    while (task.events.length > this.maxEvents) {
      task.events.shift();
    }
  }

  private selectEvents(task: StoredCodingTask, sinceEventIndex?: number, maxEvents?: number): CodingTaskEvent[] {
    const selected =
      sinceEventIndex === undefined ? task.events : task.events.filter((event) => event.index >= sinceEventIndex);
    const limit = maxEvents === undefined ? selected.length : Math.max(0, Math.floor(maxEvents));
    return selected.slice(0, limit);
  }

  private requireTask(taskId: string): StoredCodingTask {
    const task = this.tasks.get(taskId);
    if (!task) {
      throw new Error(`Unknown coding task: ${taskId}`);
    }

    return task;
  }

  private publicTask(task: CodingTask): JsonObject {
    return publicTask(task);
  }

  private notifyTerminal(task: StoredCodingTask): void {
    if (task.terminalCallbackCalled) {
      return;
    }

    task.terminalCallbackCalled = true;
    this.stopLeaseHeartbeat(task);
    notifyWithChanges(task, this.options.onTaskTerminal);
  }

  private startLeaseHeartbeat(task: StoredCodingTask): void {
    if (!task.lease_id || !this.options.onTaskHeartbeat) {
      return;
    }

    task.leaseHeartbeatTimer = setInterval(() => {
      this.options.onTaskHeartbeat?.(task);
    }, 30_000);
    task.leaseHeartbeatTimer.unref?.();
  }

  private stopLeaseHeartbeat(task: StoredCodingTask): void {
    if (!task.leaseHeartbeatTimer) {
      return;
    }

    clearInterval(task.leaseHeartbeatTimer);
    task.leaseHeartbeatTimer = null;
  }
}

export class ClaudeCodeAdapter implements CodingAgentAdapter {
  private readonly command: string;
  private readonly tasks = new Map<string, StoredCodingTask>();
  private readonly sessions: Map<string, CodingSessionState>;
  private readonly options: ClaudeCodeAdapterOptions;
  private readonly maxEvents: number;
  private readonly maxOutputBytes: number;

  constructor(options: ClaudeCodeAdapterOptions) {
    this.options = options;
    this.command = options.command ?? DEFAULT_CODING_AGENT_COMMANDS["claude-code"];
    this.maxEvents = options.maxEvents ?? DEFAULT_MAX_EVENTS;
    this.maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    this.sessions = options.sessions ?? new Map();
  }

  async startTask(args: JsonObject, context: ToolExecutionContext): Promise<JsonObject> {
    const prompt = requiredString(args, "prompt");
    const images = parseTurnImages(args);
    const cwd = this.options.workspacePolicy.resolveProjectDirectory(optionalString(args, "project") ?? optionalString(args, "cwd"));
    await ensureExistingDirectory(cwd);
    const permissionMode = claudePermissionModeArg(args, "permission_mode") ?? this.options.permissionMode ?? "default";
    const approval = await this.ensurePermissionApproval(permissionMode, cwd, promptWithImagesNote(prompt, images));
    const sessionPlan = codingSessionPlan(args, context, cwd, this.sessions);
    const taskId = `claude_${randomUUID()}`;
    const tracker = this.options.onTaskTerminal
      ? await TurnChanges.prepare(cwd, this.options.workspacePolicy.listAllowedDirectories())
      : undefined;
    const model = optionalString(args, "model") ?? this.options.defaultModel;
    const reasoningEffort =
      claudeReasoningEffortArg(args, "reasoning_effort") ?? this.options.defaultReasoningEffort;
    const liveInput = args.live_input === true;
    const cliArgs = this.claudeArgs(permissionMode, model, reasoningEffort, sessionPlan, liveInput || images.length > 0);
    const env = harnessEnvironment();
    // In print mode, let background workers finish even when the parent is idle overnight.
    env.CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS ??= "0";
    // A bare name is found on the harness search path, which the process also gets.
    await checkedLaunchBranch(cwd, args);
    const child = spawn(harnessSpawnCommand(this.command), cliArgs, {
      cwd,
      stdio: "pipe",
      env
    });

    const task: StoredCodingTask = {
      liveInput: args.live_input === true,
      task_id: taskId,
      request_id: context.requestId,
      provider: "claude-code",
      status: "running",
      cwd,
      sandbox: "read-only",
      model,
      reasoning_effort: reasoningEffort,
      permission_mode: permissionMode,
      approval_required: approval.required,
      approved: approval.approved,
      approval_reason: approval.reason,
      output: "",
      agent_output: "",
      stdout: "",
      stderr: "",
      final_message: null,
      exit_code: null,
      started_at: new Date().toISOString(),
      finished_at: null,
      events_count: 0,
      last_event_type: null,
      lease_id: context.leaseId,
      agent_id: context.agentId,
      local_task_id: context.taskId,
      event_run_id: context.eventRunId,
      session_key: sessionPlan.key,
      continue_session: sessionPlan.continueSession,
      resumed_session: sessionPlan.resumed,
      provider_session_id: sessionPlan.providerSessionId,
      claude_session_id: sessionPlan.providerSessionId,
      process: child,
      pid: child.pid ?? null,
      events: [],
      nextEventIndex: 0,
      stdoutBuffer: "",
      leaseHeartbeatTimer: null,
      actionState: new Map(),
      ...(images.length > 0 ? { images: summarizeTurnImages(images) } : {})
    };

    task.tracker = tracker;
    tracker?.start();
    this.tasks.set(taskId, task);
    this.startLeaseHeartbeat(task);
    this.appendProcessEvent(task, "process.started", {
      command: this.command,
      args: cliArgs,
      cwd,
      permission_mode: permissionMode,
      ...(task.images ? { images: task.images as unknown as JsonValue } : {})
    });

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (text: string) => this.handleStdoutChunk(task, text));
    child.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      task.stderr = appendBounded(task.stderr, text, this.maxOutputBytes);
      task.output = appendBounded(task.output, text, this.maxOutputBytes);
      this.appendTextEvent(task, "stderr", "stderr.chunk", text);
      this.markBlockedFromText(task, text);
    });
    child.on("error", (error) => {
      task.status = "failed";
      task.stderr = appendBounded(task.stderr, `${error.message}\n`, this.maxOutputBytes);
      task.output = appendBounded(task.output, `${error.message}\n`, this.maxOutputBytes);
      task.finished_at = new Date().toISOString();
      task.process = null;
      this.appendProcessEvent(task, "process.error", { message: error.message });
      this.notifyTerminal(task);
    });
    child.on("close", (code) => {
      this.flushStdoutBuffer(task);
      task.exit_code = code;
      if (task.status !== "cancelled") {
        task.status = statusFromExit(task, code, "Claude Code");
      }
      task.finished_at = new Date().toISOString();
      task.process = null;
      this.appendProcessEvent(task, "process.closed", {
        exit_code: code,
        status: task.status
      });
      this.notifyTerminal(task);
    });

    child.stdin.on("error", () => undefined);
    if (liveInput) {
      const uuid = randomUUID();
      task.claudeInput = { pending: new Set([uuid]), tracksCommands: false, hasBackgroundTasks: false };
      child.stdin.write(claudeStreamJsonUserMessage(prompt, images, uuid));
    } else {
      child.stdin.end(images.length > 0 ? claudeStreamJsonUserMessage(prompt, images) : prompt);
    }
    return this.publicTask(task);
  }

  async sendMessage(taskId: string, args: JsonObject): Promise<JsonObject> {
    const task = this.requireTask(taskId);
    const input = task.process?.stdin;
    const live = task.claudeInput;
    if (!live || task.status !== "running" || !input?.writable || input.writableEnded) {
      throw new ToolExecutionError("tool_failed", "Claude Code has finished taking input for this run.");
    }
    const uuid = randomUUID();
    const message = claudeStreamJsonUserMessage(String(args.message ?? ""), parseTurnImages(args), uuid);
    live.pending.add(uuid);
    try {
      await new Promise<void>((resolve, reject) => input.write(message, error => error ? reject(error) : resolve()));
    } catch (error) {
      live.pending.delete(uuid);
      throw error;
    }
    return { delivery: "stream" };
  }

  async getStatus(taskId: string): Promise<JsonObject> {
    return this.publicTask(this.requireTask(taskId));
  }

  async getOutput(taskId: string, args: JsonObject = {}): Promise<JsonObject> {
    const task = this.requireTask(taskId);
    const options = outputOptions(args);
    const result = codingTaskOutputResult(task, options);
    if (options.includeEvents) {
      result.events = this.selectEvents(task, options.sinceEventIndex, options.maxEvents) as unknown as JsonValue;
    }
    return result;
  }

  async cancel(taskId: string): Promise<JsonObject> {
    const task = this.requireTask(taskId);
    if (task.process && task.status === "running") {
      task.status = "cancelled";
      task.finished_at = new Date().toISOString();
      task.process.kill("SIGTERM");
      this.appendProcessEvent(task, "process.cancelled", { reason: "cancelled by tool call" });
      this.notifyTerminal(task);
    }

    return this.publicTask(task);
  }

  private claudeArgs(
    permissionMode: ClaudeCodePermissionMode,
    model?: string,
    reasoningEffort?: ClaudeCodeReasoningEffort,
    sessionPlan?: CodingSessionPlan,
    withImages = false
  ): string[] {
    const cliArgs = ["-p", "--output-format", "stream-json", "--verbose", "--permission-mode", permissionMode];
    if (withImages) {
      // The turn arrives as one stream-json user message carrying the image blocks.
      cliArgs.push("--input-format", "stream-json");
    }
    if (sessionPlan?.resumed && sessionPlan.providerSessionId) {
      cliArgs.push("--resume", sessionPlan.providerSessionId);
    }
    if (model) {
      cliArgs.push("--model", model);
    }
    if (reasoningEffort) {
      cliArgs.push("--effort", reasoningEffort);
    }
    return cliArgs;
  }

  private async ensurePermissionApproval(
    permissionMode: ClaudeCodePermissionMode,
    cwd: string,
    prompt: string
  ): Promise<ApprovalMetadata> {
    if (permissionMode === "default" || permissionMode === "plan") {
      return { required: false, approved: null, reason: `No local approval required for Claude ${permissionMode} mode` };
    }

    if (permissionMode === "acceptEdits" && this.options.allowWorkspaceWrite === false) {
      throw new ToolExecutionError("approval_denied", "Claude Code acceptEdits mode is disabled in local settings.", {
        permission_mode: permissionMode,
        cwd
      });
    }

    if (permissionMode === "acceptEdits" && this.options.allowWorkspaceWrite === true) {
      return {
        required: true,
        approved: true,
        reason: "Approved by local workspace-write setting"
      };
    }

    if (permissionMode === "bypassPermissions" && this.options.allowBypassPermissions !== true) {
      throw new ToolExecutionError("approval_denied", "Claude bypassPermissions mode is disabled in local settings.", {
        permission_mode: permissionMode,
        cwd
      });
    }

    // The local full-access setting is the approval, as for a Codex/Cursor/Antigravity
    // danger-full-access task (agent-started tasks have no one-time user approval to
    // give), but only when the user chose bypass for Claude Code itself: its configured
    // permission mode on this computer is bypassPermissions. A full-access grant alone
    // (an explicit --allow-danger-full-access, or one left over from another harness)
    // still asks for approval, as before.
    if (permissionMode === "bypassPermissions" && this.options.permissionMode === "bypassPermissions") {
      return {
        required: true,
        approved: true,
        reason: "Approved by local full-access setting"
      };
    }

    if (!this.options.approvalProvider) {
      throw new ToolExecutionError(
        "approval_denied",
        `Approval is required to run Claude Code with ${permissionMode} permission mode, but no approval provider is configured.`,
        { permission_mode: permissionMode, cwd }
      );
    }

    const decision = await this.options.approvalProvider.requestApproval({
      tool: "coding_agent.start_task",
      summary: `Run Claude Code with ${permissionMode} permissions in ${cwd}`,
      metadata: {
        cwd,
        permission_mode: permissionMode,
        prompt_preview: prompt.slice(0, 500)
      }
    });

    if (!decision.approved) {
      throw new ToolExecutionError(
        "approval_denied",
        `Approval denied for Claude Code ${permissionMode} task: ${decision.reason ?? "No reason provided"}`,
        { permission_mode: permissionMode, cwd, reason: decision.reason ?? null }
      );
    }

    return { required: true, approved: true, reason: decision.reason };
  }

  private handleStdoutChunk(task: StoredCodingTask, text: string): void {
    // task.stdout gets each complete line in handleStdoutLine, once its image bytes are gone.
    task.stdoutBuffer += text;

    const lines = task.stdoutBuffer.split(/\r?\n/);
    task.stdoutBuffer = lines.pop() ?? "";
    for (const line of lines) {
      this.handleStdoutLine(task, line);
    }
  }

  private flushStdoutBuffer(task: StoredCodingTask): void {
    if (!task.stdoutBuffer) {
      return;
    }
    this.handleStdoutLine(task, task.stdoutBuffer);
    task.stdoutBuffer = "";
  }

  private handleStdoutLine(task: StoredCodingTask, line: string): void {
    if (line.trim().length === 0) {
      return;
    }

    const rawEvent = parseJsonObject(line);
    if (!rawEvent) {
      task.stdout = appendBounded(task.stdout, `${line}\n`, this.maxOutputBytes);
      task.output = appendBounded(task.output, `${line}\n`, this.maxOutputBytes);
      this.appendTextEvent(task, "stdout", "stdout.line", line);
      this.markBlockedFromText(task, line);
      return;
    }

    // Raw stdout (get_output include_raw) keeps the line, without image bytes.
    const event = redactHarnessEventImages(rawEvent);
    task.stdout = appendBounded(task.stdout, `${event === rawEvent ? line : JSON.stringify(event)}\n`, this.maxOutputBytes);
    this.handleClaudeEvent(task, event);
  }

  /** `event` has lost its image bytes already (redactHarnessEventImages). */
  private handleClaudeEvent(task: StoredCodingTask, event: JsonObject): void {
    const type = stringValue(event.type) ?? "claude.event";
    const actions = normalizeCodingTaskActions("claude-code", event, task.actionState);
    const at = new Date().toISOString();
    if (event.parent_tool_use_id) {
      // Retain the worker's redacted payload for diagnostics, then skip parent state updates.
      this.appendEvent(task, { at, source: "claude", type, data: event, ...(actions.length ? { actions } : {}) });
      return;
    }
    this.updateLiveInput(task, event, actions);
    const text = type === "assistant" || type === "result" ? claudeTextFromEvent(event) : undefined;
    const preview = text && codingMessagePreview(text.trim());
    if (type === "assistant" && preview && actions.length) {
      this.appendEvent(task, { at, source: "claude", type, text: preview });
    }
    this.appendEvent(task, {
      at, source: "claude", type, data: event,
      ...(preview && !actions.length ? { text: preview } : {}),
      ...(actions.length ? { actions } : {})
    });

    if (text) {
      task.final_message = text;
      task.output = appendBounded(task.output, `${text}\n`, this.maxOutputBytes);
      appendAgentOutput(task, text, this.maxOutputBytes);
      this.markBlockedFromText(task, text);
    }

    const sessionId = stringValue(event.session_id) ?? stringValue(event.sessionId);
    if (sessionId) {
      task.claude_session_id = sessionId;
      task.provider_session_id = sessionId;
      rememberCodingSession(this.sessions, task, sessionId);
    }

    if (type === "result") {
      reportTokenUsage(task, claudeTokenUsage(event), this.options.onTaskEvent);
    }

    if (task.liveInput) {
      task.terminalError ??= terminalErrorFromEvent(event);
      return;
    }
    const blockedReason = blockedReasonFromEvent(event);
    if (blockedReason) {
      this.markTaskBlocked(task, blockedReason);
    }
  }

  private updateLiveInput(task: StoredCodingTask, event: JsonObject, actions: CodingTaskAction[]): void {
    const input = task.process?.stdin;
    const live = task.claudeInput;
    if (!live || !input?.writable || input.writableEnded) return;

    // A result for the previous prompt can arrive before Claude starts the next
    // one. Only rely on command IDs when the CLI actually acknowledges them.
    if (event.type === "command_lifecycle" && typeof event.command_uuid === "string" &&
        (event.state === "started" || event.state === "completed") && live.pending.delete(event.command_uuid)) {
      live.tracksCommands = true;
    }

    // Claude reports a result after each turn, including while waiting for a
    // command or worker. Its snapshot covers every kind of background task.
    // An empty snapshot still precedes the parent's response to the completion.
    if (event.type === "system" && event.subtype === "background_tasks_changed" && Array.isArray(event.tasks)) {
      live.hasBackgroundTasks = event.tasks.length > 0;
    }

    // Closing stdin also cancels Claude's native wakeup.
    const result = event.tool_use_result;
    if (isJsonObject(result) && actions.some(action => action.name === "ScheduleWakeup" && action.success)) {
      if (result.stopped === true) {
        delete live.wakeupAt;
      } else if (typeof result.scheduledFor === "number" && result.scheduledFor > 0) {
        live.wakeupAt = result.scheduledFor;
      }
    }
    if (event.type === "command_lifecycle" && event.state === "started" &&
        event.wakeup_source === "loop_wakeup" && event.scheduled_for === live.wakeupAt) {
      delete live.wakeupAt;
    }
    if (event.type !== "result") return;
    // After a failed turn Claude may discard queued commands and wait for EOF.
    const success = event.subtype === "success" && !isErrorResult(event);
    if (success && live.tracksCommands && live.pending.size > 0) return;
    live.pending.clear();
    if (success && (live.wakeupAt || live.hasBackgroundTasks)) return;
    input.end();
  }

  private markBlockedFromText(task: StoredCodingTask, text: string): void {
    if (task.liveInput) return;
    const blockedReason = blockedReasonFromText(text);
    if (blockedReason) {
      this.markTaskBlocked(task, blockedReason);
    }
  }

  private markTaskBlocked(task: StoredCodingTask, reason: string): void {
    task.blocked_reason ??= reason;
    if (!task.output.includes(reason)) {
      task.output = appendBounded(task.output, `${reason}\n`, this.maxOutputBytes);
    }
    if (!task.agent_output.includes(reason)) {
      appendAgentOutput(task, reason, this.maxOutputBytes);
    }
    if (task.status !== "running") {
      return;
    }

    task.status = "blocked";
    task.finished_at = new Date().toISOString();
    this.appendProcessEvent(task, "process.blocked", { reason: task.blocked_reason });
    task.process?.kill("SIGTERM");
    this.notifyTerminal(task);
  }

  private appendProcessEvent(task: StoredCodingTask, type: string, data: JsonObject): void {
    this.appendEvent(task, {
      at: new Date().toISOString(),
      source: "process",
      type,
      data
    });
  }

  private appendTextEvent(task: StoredCodingTask, source: "stdout" | "stderr", type: string, text: string): void {
    this.appendEvent(task, {
      at: new Date().toISOString(),
      source,
      type,
      text
    });
  }

  private appendEvent(task: StoredCodingTask, event: Omit<CodingTaskEvent, "index">): void {
    const indexedEvent = {
      ...event,
      index: task.nextEventIndex++
    };
    task.tracker?.observe(indexedEvent);
    task.events.push(indexedEvent);
    task.events_count = task.nextEventIndex;
    task.last_event_type = indexedEvent.type;
    if (isParentTimelineEvent(indexedEvent)) {
      this.options.onTaskEvent?.(task, indexedEvent);
    }

    while (task.events.length > this.maxEvents) {
      task.events.shift();
    }
  }

  private selectEvents(task: StoredCodingTask, sinceEventIndex?: number, maxEvents?: number): CodingTaskEvent[] {
    const selected =
      sinceEventIndex === undefined ? task.events : task.events.filter((event) => event.index >= sinceEventIndex);
    const limit = maxEvents === undefined ? selected.length : Math.max(0, Math.floor(maxEvents));
    return selected.slice(0, limit);
  }

  private requireTask(taskId: string): StoredCodingTask {
    const task = this.tasks.get(taskId);
    if (!task) {
      throw new Error(`Unknown coding task: ${taskId}`);
    }

    return task;
  }

  private publicTask(task: CodingTask): JsonObject {
    return publicTask(task);
  }

  private notifyTerminal(task: StoredCodingTask): void {
    if (task.terminalCallbackCalled) {
      return;
    }

    task.terminalCallbackCalled = true;
    this.stopLeaseHeartbeat(task);
    notifyWithChanges(task, this.options.onTaskTerminal);
  }

  private startLeaseHeartbeat(task: StoredCodingTask): void {
    if (!task.lease_id || !this.options.onTaskHeartbeat) {
      return;
    }

    task.leaseHeartbeatTimer = setInterval(() => {
      this.options.onTaskHeartbeat?.(task);
    }, 30_000);
    task.leaseHeartbeatTimer.unref?.();
  }

  private stopLeaseHeartbeat(task: StoredCodingTask): void {
    if (!task.leaseHeartbeatTimer) {
      return;
    }

    clearInterval(task.leaseHeartbeatTimer);
    task.leaseHeartbeatTimer = null;
  }
}

/** Characters the images note may take of a 500-character approval preview, so the prompt always shows. */
const IMAGES_NOTE_PREVIEW_MAX = 120;

/** The prompt as an approval preview shows it: the text plus a note naming the attached images, cut short when long. */
function promptWithImagesNote(prompt: string, images: readonly TurnImage[]): string {
  if (images.length === 0) return prompt;
  const note = turnImagesNote(images);
  const shown = note.length <= IMAGES_NOTE_PREVIEW_MAX ? note : `${note.slice(0, IMAGES_NOTE_PREVIEW_MAX - 4)}...]`;
  return `${shown}\n${prompt}`;
}

function requiredString(args: JsonObject, key: string): string {
  const value = args[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${key} is required`);
  }
  return value;
}

function optionalString(args: JsonObject, key: string): string | undefined {
  const value = args[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function optionalNumber(args: JsonObject, key: string): number | undefined {
  const value = args[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function booleanArg(args: JsonObject, key: string): boolean {
  return args[key] === true;
}

function outputOptions(args: JsonObject): CodingOutputOptions {
  const sinceEventIndex = optionalNumber(args, "since_event_index");
  const maxEvents = optionalNumber(args, "max_events");
  return {
    includeEvents:
      booleanArg(args, "include_events") ||
      booleanArg(args, "debug") ||
      sinceEventIndex !== undefined ||
      maxEvents !== undefined,
    includeRaw: booleanArg(args, "include_raw") || booleanArg(args, "debug"),
    sinceEventIndex,
    maxEvents
  };
}

function sandboxArg(args: JsonObject, key: string): CodexSandbox | undefined {
  const value = args[key];
  if (typeof value !== "string") {
    return undefined;
  }
  if (SANDBOX_VALUES.includes(value as CodexSandbox)) {
    return value as CodexSandbox;
  }
  throw new Error(`${key} must be one of ${SANDBOX_VALUES.join(", ")}`);
}

function effectiveSandbox(args: JsonObject, defaultSandbox?: CodexSandbox): CodexSandbox {
  const requestedSandbox = sandboxArg(args, "sandbox");

  if (defaultSandbox === "danger-full-access") {
    return "danger-full-access";
  }

  return requestedSandbox ?? defaultSandbox ?? "read-only";
}

function reasoningEffortArg(args: JsonObject, key: string): CodexReasoningEffort | undefined {
  const value = args[key];
  if (typeof value !== "string") {
    return undefined;
  }
  if (REASONING_EFFORT_VALUES.includes(value as CodexReasoningEffort)) {
    return value as CodexReasoningEffort;
  }
  throw new Error(`${key} must be one of ${REASONING_EFFORT_VALUES.join(", ")}`);
}

function claudePermissionModeArg(args: JsonObject, key: string): ClaudeCodePermissionMode | undefined {
  const value = args[key];
  if (typeof value !== "string") {
    return undefined;
  }
  if (CLAUDE_PERMISSION_MODES.includes(value as ClaudeCodePermissionMode)) {
    return value as ClaudeCodePermissionMode;
  }
  throw new Error(`${key} must be one of ${CLAUDE_PERMISSION_MODES.join(", ")}`);
}

function claudeReasoningEffortArg(args: JsonObject, key: string): ClaudeCodeReasoningEffort | undefined {
  const value = args[key];
  if (typeof value !== "string") {
    return undefined;
  }
  if (CLAUDE_REASONING_EFFORT_VALUES.includes(value as ClaudeCodeReasoningEffort)) {
    return value as ClaudeCodeReasoningEffort;
  }
  throw new Error(`${key} must be one of ${CLAUDE_REASONING_EFFORT_VALUES.join(", ")}`);
}

// `agy models` lists a model per level (`gemini-4-neon-high`, `claude-opus-5-5-low`), and `agy`
// refuses `--effort` for such a model ("--effort is not supported for model ..."); only a custom
// model without the level in its id takes one.
const ANTIGRAVITY_LEVEL_IN_MODEL_ID = /-(?:low|medium|high|xhigh|max)$/i;

/** The `--effort` to pass with `model`: none for a model whose id carries its level. */
export function antigravityEffortFor(
  model: string | undefined,
  effort: AntigravityReasoningEffort | undefined
): AntigravityReasoningEffort | undefined {
  return model && ANTIGRAVITY_LEVEL_IN_MODEL_ID.test(model) ? undefined : effort;
}

function antigravityReasoningEffortArg(args: JsonObject, key: string): AntigravityReasoningEffort | undefined {
  const value = args[key];
  if (typeof value !== "string") {
    return undefined;
  }
  if (ANTIGRAVITY_REASONING_EFFORT_VALUES.includes(value as AntigravityReasoningEffort)) {
    return value as AntigravityReasoningEffort;
  }
  throw new Error(`${key} must be one of ${ANTIGRAVITY_REASONING_EFFORT_VALUES.join(", ")}`);
}

function codingSessionPlan(
  args: JsonObject,
  context: ToolExecutionContext,
  cwd: string,
  sessions: Map<string, CodingSessionState>
): CodingSessionPlan {
  const continueSession = booleanArg(args, "continue_session");
  const explicitKey = optionalString(args, "session_key");
  const explicitProviderSessionId = optionalString(args, "provider_session_id");
  const key = explicitKey ?? (continueSession ? `${context.agentId ?? "agent"}:${cwd}` : undefined);
  const stored = key ? sessions.get(key) : undefined;
  const providerSessionId = continueSession
    ? explicitProviderSessionId ?? stored?.providerSessionId
    : undefined;
  return {
    key,
    continueSession,
    providerSessionId,
    resumed: continueSession && Boolean(providerSessionId)
  };
}

/**
 * The stored session in `sessions` that a start_task call with these
 * arguments would resume, using the same key rules as the adapters.
 * `resolveCwd` is only called when the key depends on the project directory;
 * an unresolvable project yields no match (startTask reports that error).
 */
export function findStoredCodingSession(
  args: JsonObject,
  context: ToolExecutionContext,
  resolveCwd: () => string,
  sessions: Map<string, CodingSessionState>
): CodingSessionMatch | undefined {
  if (!booleanArg(args, "continue_session") || sessions.size === 0) {
    return undefined;
  }
  const explicitProviderSessionId = optionalString(args, "provider_session_id");
  if (explicitProviderSessionId) {
    for (const [key, state] of sessions) {
      if (state.providerSessionId === explicitProviderSessionId) {
        return { session_key: key, provider_session_id: state.providerSessionId, updated_at: state.updatedAt };
      }
    }
    return undefined;
  }
  let key = optionalString(args, "session_key");
  if (!key) {
    let cwd: string;
    try {
      cwd = resolveCwd();
    } catch {
      return undefined;
    }
    key = codingSessionPlan(args, context, cwd, sessions).key;
  }
  const stored = key ? sessions.get(key) : undefined;
  return key && stored
    ? { session_key: key, provider_session_id: stored.providerSessionId, updated_at: stored.updatedAt }
    : undefined;
}

function rememberCodingSession(
  sessions: Map<string, CodingSessionState>,
  task: StoredCodingTask,
  providerSessionId: string
): void {
  if (!task.session_key) {
    return;
  }

  sessions.set(task.session_key, {
    providerSessionId,
    cwd: task.cwd,
    updatedAt: new Date().toISOString()
  });
}

/** At harness turn boundaries only. Kept out of publicTask, get_output and the event log. */
function reportTokenUsage(task: StoredCodingTask, usage: RunTokenUsage | undefined, notify?: (task: CodingTask, event: CodingTaskEvent) => void) {
  if (!usage) return;
  task.tokenUsage = addTokenUsage(task.tokenUsage, usage);
  if (!notify) return;
  // The daemon merges by index even for notifications omitted from the event log.
  const index = task.nextEventIndex++;
  task.events_count = task.nextEventIndex;
  notify(task, { index, at: new Date().toISOString(), source: "process", type: "token_usage.updated" });
}

function publicTask(task: CodingTask): JsonObject {
  const result: JsonObject = {
    task_id: task.task_id,
    provider: task.provider,
    status: task.status,
    cwd: task.cwd,
    sandbox: task.sandbox,
    approval_required: task.approval_required,
    approved: task.approved,
    exit_code: task.exit_code,
    started_at: task.started_at,
    finished_at: task.finished_at,
    final_message: task.final_message,
    events_count: task.events_count,
    last_event_type: task.last_event_type,
    continue_session: task.continue_session ?? false,
    resumed_session: task.resumed_session ?? false
  };
  if (task.git_branch) {
    result.git_branch = task.git_branch;
  }
  if (task.session_key) {
    result.session_key = task.session_key;
  }
  if (task.provider_session_id) {
    result.provider_session_id = task.provider_session_id;
  }
  if (task.model) {
    result.model = task.model;
  }
  if (task.reasoning_effort) {
    result.reasoning_effort = task.reasoning_effort;
  }
  if (task.permission_mode) {
    result.permission_mode = task.permission_mode;
  }
  if (task.approval_reason) {
    result.approval_reason = task.approval_reason;
  }
  if (task.blocked_reason) {
    result.blocked_reason = task.blocked_reason;
  }
  if (task.codex_thread_id) {
    result.codex_thread_id = task.codex_thread_id;
  }
  if (task.claude_session_id) {
    result.claude_session_id = task.claude_session_id;
  }
  if (task.antigravity_conversation_id) {
    result.antigravity_conversation_id = task.antigravity_conversation_id;
  }
  if (task.cursor_chat_id) {
    result.cursor_chat_id = task.cursor_chat_id;
  }
  if (task.lease_id) {
    result.lease_id = task.lease_id;
  }
  if (task.images?.length) {
    result.images = task.images as unknown as JsonValue;
  }
  return result;
}

function codingTaskOutputResult(task: StoredCodingTask, options: CodingOutputOptions): JsonObject {
  const output = agentVisibleOutput(task);
  const result: JsonObject = {
    ...publicTask(task),
    output,
    message: output,
    final_message: task.final_message,
    next_event_index: task.nextEventIndex,
    events: (task.provider === "claude-code" ? task.events.filter(isParentTimelineEvent) : task.events)
      .slice(-100).map(publicCodingTaskEvent)
  };

  if (options.includeRaw) {
    result.raw_output = task.output;
    result.stdout = task.stdout;
    result.stderr = task.stderr;
  }

  return result;
}

function isParentTimelineEvent(event: CodingTaskEvent): boolean {
  return event.source !== "claude" || !event.data?.parent_tool_use_id || Boolean(event.actions?.length);
}

/** A Claude reply is prose. Use the same prefix preview in push and poll responses. */
export function claudeReplyPreview(event: CodingTaskEvent): string | undefined {
  if (event.source !== "claude" || event.actions?.length ||
      (event.type !== "assistant" && event.type !== "result")) return undefined;
  return event.text ?? "";
}

function publicCodingTaskEvent(event: CodingTaskEvent): JsonObject {
  const result: JsonObject = {
    index: event.index,
    at: event.at,
    source: event.source,
    type: event.type
  };
  const preview = claudeReplyPreview(event);
  const text = preview ?? publicCodingTaskEventText(event);
  if (text) {
    result.text = preview ?? appendBounded("", text, 4_000);
  }
  if (event.actions?.length) {
    result.actions = event.actions as unknown as JsonValue;
  }
  const itemType = codingTaskEventItemType(event);
  if (itemType) {
    result.item_type = itemType;
  }
  return result;
}

function publicCodingTaskEventText(event: CodingTaskEvent): string | undefined {
  if (event.actions?.[0]) {
    const action = event.actions[0];
    return action.detail || action.error || action.name;
  }
  if (event.text?.trim()) {
    return event.text.trim();
  }
  const data = event.data;
  if (!data) {
    return undefined;
  }
  if (isJsonObject(data.item)) {
    const itemText = stringValue(data.item.text) ?? stringValue(data.item.output);
    if (itemText?.trim()) {
      return itemText.trim();
    }
  }
  const directText =
    stringValue(data.result) ??
    stringValue(data.text) ??
    stringValue(data.message);
  if (directText?.trim()) {
    return directText.trim();
  }
  if (isJsonObject(data.message)) {
    return claudeContentText(data.message.content)?.trim();
  }
  return undefined;
}

function agentVisibleOutput(task: StoredCodingTask): string {
  if (task.liveInput && (task.status === "failed" || task.status === "blocked")) {
    return task.blocked_reason || task.final_message || task.agent_output;
  }
  return task.agent_output || task.final_message || task.blocked_reason || "";
}

function appendAgentOutput(task: StoredCodingTask, text: string, maxBytes: number): void {
  const trimmed = text.trimEnd();
  if (!trimmed) {
    return;
  }

  task.agent_output = appendBounded(task.agent_output, `${trimmed}\n`, maxBytes);
  task.progress_update = task.provider === "claude-code"
    ? codingMessagePreview(trimmed, maxBytes)
    : appendBounded("", trimmed, Math.min(maxBytes, 4_000));
}

function stringValue(value: JsonValue | undefined): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function parseJsonObject(line: string): JsonObject | undefined {
  try {
    const value = JSON.parse(line) as unknown;
    return isJsonObject(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function antigravityCliLogFile(): string {
  return path.join(os.homedir(), ".gemini", "antigravity-cli", "cli.log");
}

async function fileSize(file: string): Promise<number> {
  try {
    const result = await stat(file);
    return result.size;
  } catch {
    return 0;
  }
}

async function antigravityConversationIdFromLog(file: string, startByte: number): Promise<string | undefined> {
  let log: string;
  try {
    log = await readFile(file, "utf8");
  } catch {
    return undefined;
  }

  const start = startByte > log.length ? 0 : startByte;
  const segment = log.slice(start);
  return antigravityConversationIdFromText(segment) ?? antigravityConversationIdFromText(log);
}

function antigravityConversationIdFromText(text: string): string | undefined {
  const matches = Array.from(
    text.matchAll(
      /(?:Created conversation |Print mode: conversation=)([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/g
    )
  );
  return matches.at(-1)?.[1];
}

async function ensureExistingDirectory(directory: string): Promise<void> {
  try {
    const result = await stat(directory);
    if (!result.isDirectory()) {
      throw new ToolExecutionError("invalid_arguments", `cwd is not a directory: ${directory}`);
    }
  } catch (error: unknown) {
    if (error instanceof ToolExecutionError) {
      throw error;
    }
    throw new ToolExecutionError("invalid_arguments", `cwd does not exist: ${directory}`);
  }
}

/** Last check after any async approval, session setup, or attachment writes.
 * Git resolves linked worktrees and subdirectories without changing the checkout.
 */
async function checkedLaunchBranch(cwd: string, args: JsonObject, observed?: string): Promise<string | undefined> {
  const expected = args.expected_branch;
  if (expected === undefined) return observed;
  const ref = await new Promise<string | null>(resolve => {
    execFile("git", ["symbolic-ref", "--quiet", "HEAD"], { cwd, timeout: 5000, windowsHide: true },
      (error, stdout) => resolve(error ? null : stdout.trimEnd()));
  });
  if (typeof expected !== "string" || !expected || ref !== `refs/heads/${expected}`) {
    throw new ToolExecutionError("tool_failed", "The folder is not on the expected branch. No harness was launched.");
  }
  return expected;
}

async function gitBranchFromDirectory(directory: string): Promise<string | undefined> {
  const gitEntry = path.join(directory, ".git");

  try {
    const gitEntryStat = await stat(gitEntry);
    let gitDirectory = gitEntry;

    if (gitEntryStat.isFile()) {
      const pointer = await readFile(gitEntry, "utf8");
      const match = /^gitdir:\s*(.+)$/m.exec(pointer);
      if (!match?.[1]) {
        return undefined;
      }
      gitDirectory = path.resolve(directory, match[1].trim());
    } else if (!gitEntryStat.isDirectory()) {
      return undefined;
    }

    const head = (await readFile(path.join(gitDirectory, "HEAD"), "utf8")).trim();
    const branch = /^ref:\s+refs\/heads\/(.+)$/.exec(head)?.[1];
    if (branch) {
      return branch;
    }
    if (/^[0-9a-f]{7,64}$/i.test(head)) {
      return `detached@${head.slice(0, 7)}`;
    }
  } catch {
    return undefined;
  }

  return undefined;
}

function structuredTextFromEvent(event: JsonObject): string | undefined {
  return claudeTextFromEvent(event);
}

function cursorTextFromEvent(event: JsonObject): string | undefined {
  if (event.type !== "assistant" && event.type !== "result") {
    return undefined;
  }
  return claudeTextFromEvent(event);
}

function mergeCursorAssistantText(current: string, incoming: string): string {
  if (!current) {
    return incoming;
  }
  if (incoming.startsWith(current)) {
    return incoming;
  }
  return `${current}${incoming}`;
}

export function codingTaskEventItemType(event: CodingTaskEvent): string {
  if (event.actions?.[0]) {
    return event.actions[0].kind;
  }

  if (event.source === "cursor" && event.type === "assistant") {
    return "assistant_delta";
  }

  if (!isJsonObject(event.data)) {
    return "";
  }

  if (isJsonObject(event.data.item) && typeof event.data.item.type === "string") {
    return event.data.item.type;
  }

  if (isJsonObject(event.data.message) && Array.isArray(event.data.message.content)) {
    const toolUse = event.data.message.content.find((part) => isJsonObject(part) && part.type === "tool_use");
    if (isJsonObject(toolUse)) {
      return "tool_use";
    }
  }

  return "";
}

function cursorChatIdFromEvent(event: JsonObject): string | undefined {
  return (
    stringValue(event.chat_id) ??
    stringValue(event.chatId) ??
    stringValue(event.session_id) ??
    stringValue(event.sessionId) ??
    stringValue(event.thread_id) ??
    stringValue(event.threadId) ??
    stringValue(event.conversation_id) ??
    stringValue(event.conversationId)
  );
}

function cursorChatIdFromText(text: string): string | undefined {
  const json = parseJsonObject(text.trim());
  if (json) {
    return cursorChatIdFromEvent(json) ?? stringValue(json.id);
  }

  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => /^[A-Za-z0-9_-]{8,}$/.test(line));
}

function claudeTextFromEvent(event: JsonObject): string | undefined {
  if (typeof event.result === "string" && event.result.trim().length > 0) {
    return event.result;
  }
  if (typeof event.text === "string" && event.text.trim().length > 0) {
    return event.text;
  }
  if (isJsonObject(event.message)) {
    const contentText = claudeContentText(event.message.content);
    if (contentText) {
      return contentText;
    }
  }
  return claudeContentText(event.content);
}

function claudeContentText(value: JsonValue | undefined): string | undefined {
  if (typeof value === "string") {
    return value;
  }
  if (!Array.isArray(value)) {
    return undefined;
  }

  const chunks = value
    .map((item) => (isJsonObject(item) && typeof item.text === "string" ? item.text : undefined))
    .filter((text): text is string => Boolean(text && text.trim().length > 0));
  return chunks.length > 0 ? chunks.join("\n") : undefined;
}

export function normalizeCodingTaskActions(
  provider: CodingAgentProvider,
  event: JsonObject,
  state: Map<string, CodingTaskAction> = new Map()
): CodingTaskAction[] {
  let actions: CodingTaskAction[] = [];
  if (provider === "codex") {
    actions = codexActionsFromEvent(event);
  } else if (provider === "claude-code") {
    actions = claudeActionsFromEvent(event, state);
  } else if (provider === "cursor") {
    actions = cursorActionsFromEvent(event);
  } else if (provider === "antigravity") {
    actions = antigravityActionsFromEvent(event, state);
  }

  return rememberNormalizedActions(actions, state);
}

function codexActionsFromEvent(event: JsonObject): CodingTaskAction[] {
  if (!isJsonObject(event.item)) {
    return [];
  }

  const item = event.item;
  const itemType = normalizedActionName(stringValue(item.type) ?? "");
  if (!isActionItemType(itemType)) {
    return [];
  }

  const phase = actionPhaseFromEvent(event, item);
  if (!phase) {
    return [];
  }

  const name = codexActionName(itemType, item);
  const detail = actionDetail(actionKindFromName(`${itemType} ${name}`), item);
  const id = stringValue(item.id) ?? actionFallbackId(itemType, detail);
  const error = actionError(item);
  return [{
    id,
    phase,
    kind: actionKindFromName(`${itemType} ${name}`),
    name,
    ...(detail ? { detail } : {}),
    ...(phase === "completed" ? { success: !error && !isFailedStatus(item.status) } : {}),
    ...(error ? { error } : {})
  }];
}

function subagentAction(id: string, name: "starting" | "running" | "launched" | "finished" | "failed" | "stopped", detail?: string): CodingTaskAction {
  const terminal = name === "finished" || name === "failed" || name === "stopped";
  return {
    id, kind: "subagent", name, phase: terminal || name === "launched" ? "completed" : "started",
    ...(terminal && name !== "stopped" ? { success: name === "finished" } : {}),
    ...(detail ? { detail: trimmedActionDetail(detail) } : {})
  };
}

// A Claude task survives a resume, but its invocation (and sometimes its run_id)
// changes. Keep these aliases local to the turn, including nested invocations.
type ClaudeWorker = {
  call: string;
  id: string;
  recipient?: string;
  runId?: string;
  background?: boolean;
  confirmed?: boolean;
  resumed?: boolean;
};
type ClaudeWorkers = {
  calls: Map<string, ClaudeWorker>;
  tasks: Map<string, { worker: ClaudeWorker; retiredRuns: Set<string> }>;
  messages: Map<string, string>;
};

// A child can confirm a resume before task_started supplies the new run ID.
// Retain earlier run IDs so a delayed event cannot claim the new invocation.
function bindClaudeTask(workers: ClaudeWorkers, task: string, worker: ClaudeWorker): void {
  const current = workers.tasks.get(task);
  if (!current) {
    workers.tasks.set(task, { worker, retiredRuns: new Set() });
  } else if (current.worker !== worker) {
    if (current.worker.runId) current.retiredRuns.add(current.worker.runId);
    current.worker = worker;
  }
}

function claudeChildId(parent: string | undefined, id: string): string {
  return parent ? `claude-child/${encodeURIComponent(parent)}/${id}` : id;
}

function claudeTaskActions(
  event: JsonObject, state: Map<string, CodingTaskAction>, workers: ClaudeWorkers
): CodingTaskAction[] {
  const { subtype } = event;
  if (event.ambient === true || (subtype !== "task_started" && subtype !== "task_progress" &&
      subtype !== "task_updated" && subtype !== "task_notification")) return [];
  if (event.task_type && event.task_type !== "local_agent" && event.task_type !== "remote_agent") return [];

  const task = stringValue(event.task_id);
  const run = stringValue(event.run_id);
  const tracked = task ? workers.tasks.get(task) : undefined;
  const prior = tracked?.worker;
  if (run && (tracked?.retiredRuns.has(run) || (prior?.runId && run < prior.runId))) return [];
  const start = subtype === "task_started";
  const call = stringValue(event.tool_use_id) || (start && task ? workers.messages.get(task) : undefined);
  const parent = stringValue(event.parent_tool_use_id) || workers.tasks.get(stringValue(event.parent_task_id) ?? "")?.worker.call;
  const invoked = call ? workers.calls.get(call) : undefined;
  let worker = invoked ?? prior;
  // A resumed task can start without a tool invocation in this turn. Never
  // synthesize a worker for an untyped, unlinked task (e.g. a background shell).
  const newRun = run && worker?.runId && run !== worker.runId;
  if (start && (!worker || newRun || (call && !invoked))) {
    if ((!call && !task) || (!event.task_type && !event.subagent_type && !prior)) return [];
    const id = call && !invoked ? call : `claude-task:${run || task}`;
    worker = { call: id, id: claudeChildId(parent, id), resumed: true };
    workers.calls.set(id, worker);
    // Claude can reuse a tool ID even when the new run needs a distinct row.
    if (call && call !== id) workers.calls.set(call, worker);
  }
  if (!worker || (run && worker.runId && run !== worker.runId)) return [];
  if (!start && prior && invoked && prior !== invoked) return [];
  if (task) {
    bindClaudeTask(workers, task, worker);
    if (start) workers.messages.delete(task);
  }
  if (run) worker.runId = run;
  const previous = state.get(worker.id);
  if (previous?.kind === "subagent" && previous.phase === "completed" && previous.name !== "launched") return [];

  const patch = isJsonObject(event.patch) ? event.patch : {};
  if (event.is_backgrounded === true || patch.is_backgrounded === true) worker.background = true;
  const description = start ? stringValue(event.description) : undefined;
  const detail = (worker.resumed && description) || (previous?.kind === "subagent" && previous.detail) ||
    (prior && state.get(prior.id)?.detail) || description || stringValue(event.subagent_type);
  const status = subtype === "task_updated" ? patch.status : event.status;
  if (status === "completed" || status === "failed" || status === "stopped" || status === "killed") {
    return [subagentAction(worker.id, status === "completed" ? "finished" : status === "killed" ? "stopped" : status, detail)];
  }
  if (!start && subtype !== "task_progress" && status !== "running") return [];
  worker.confirmed = true;
  return [subagentAction(worker.id, "running", detail)];
}

function claudeActionsFromEvent(
  event: JsonObject,
  state: Map<string, CodingTaskAction> & { claude?: ClaudeWorkers }
): CodingTaskAction[] {
  const workers = state.claude ??= { calls: new Map(), tasks: new Map(), messages: new Map() };
  if (event.type === "system") return claudeTaskActions(event, state, workers);
  const blocks = claudeActionBlocks(event);
  const actions: CodingTaskAction[] = [];
  const parent = stringValue(event.parent_tool_use_id);
  const agent = stringValue(event.agent_id);
  const current = agent ? workers.tasks.get(agent)?.worker : undefined;
  let owner = (parent ? workers.calls.get(parent) : undefined) ?? current;
  if (parent && blocks.length) {
    // A resumed session may send child tools before (or without) task_started.
    owner ??= { call: parent, id: parent, resumed: true };
    // A later tool_result may have only the parent alias, without agent_id.
    workers.calls.set(parent, owner);
    // Delayed steps from an earlier invocation must not steal the current task's notifications.
    const task = agent || owner.recipient;
    if (task && (!workers.tasks.has(task) || workers.messages.get(task) === parent)) {
      bindClaudeTask(workers, task, owner);
    }
    owner.confirmed = true;
    const previous = state.get(owner.id);
    if (!previous || previous.kind !== "subagent" || previous.name === "launched") {
      actions.push(subagentAction(owner.id, "running", previous?.detail));
    }
  }
  const scopedId = (id: string) => claudeChildId(owner?.call ?? parent, id);

  for (const block of blocks) {
    if (block.type === "tool_use") {
      const name = stringValue(block.name) ?? "tool";
      const input = isJsonObject(block.input) ? block.input : {};
      if ((name === "Agent" || name === "Task") && typeof block.id === "string") {
        const detail = [stringValue(input.subagent_type), stringValue(input.description) || stringValue(input.prompt)].filter(Boolean).join(" · ");
        const id = scopedId(block.id);
        const action = subagentAction(id, "running", detail);
        workers.calls.set(block.id, { call: block.id, id, background: input.run_in_background === true });
        actions.push(action);
        continue;
      }
      const recipient = stringValue(input.to) || stringValue(input.recipient);
      if (name === "SendMessage" && typeof block.id === "string") {
        // Remember a possible resume, but leave plain messages as tools until a
        // matching task event or a child tool confirms the delegation.
        workers.calls.set(block.id, { call: block.id, id: scopedId(block.id), resumed: true, recipient });
        if (recipient && recipient !== "*") workers.messages.set(recipient, block.id);
      }
      // Generic detail extraction can fall back to the message body.
      const detail = name === "SendMessage" ? trimmedActionDetail(recipient) : actionDetail(actionKindFromName(name), input);
      actions.push({
        id: scopedId(stringValue(block.id) ?? actionFallbackId(name, detail)),
        phase: "started",
        kind: actionKindFromName(name),
        name,
        ...(detail ? { detail } : {})
      });
      continue;
    }

    if (block.type !== "tool_result") {
      continue;
    }

    const toolId = stringValue(block.tool_use_id) ?? stringValue(block.id);
    if (!toolId) {
      continue;
    }
    const id = scopedId(toolId);
    const previous = state.get(id);
    if (previous?.kind === "subagent") {
      if (block.is_error === true && (previous.phase === "started" || previous.name === "launched" || previous.name === "failed")) {
        actions.push({
          ...subagentAction(id, "failed", previous.detail),
          error: trimmedActionDetail(claudeContentText(block.content)) ?? previous.error ?? "Tool execution failed"
        });
        continue;
      }
      if (previous.phase === "completed" && previous.name !== "launched") continue;
      const result = isJsonObject(event.tool_use_result) ? event.tool_use_result : {};
      // Acknowledging a message or a background launch does not finish the worker.
      const worker = workers.calls.get(toolId);
      const background = worker?.background || result.status === "async_launched";
      if (worker?.resumed || (background && worker?.confirmed)) continue;
      actions.push(subagentAction(id, background ? "launched" : "finished", previous.detail));
      continue;
    }
    const error = block.is_error === true
      ? claudeContentText(block.content) ?? "Tool execution failed"
      : undefined;
    actions.push({
      id,
      phase: "completed",
      kind: previous?.kind ?? "tool",
      name: previous?.name ?? "tool",
      ...(previous?.detail ? { detail: previous.detail } : {}),
      success: !error,
      ...(error ? { error } : {})
    });
  }

  return actions;
}

function claudeActionBlocks(event: JsonObject): JsonObject[] {
  const blocks: JsonObject[] = [];
  const add = (value: JsonValue | undefined) => {
    if (isJsonObject(value) && (value.type === "tool_use" || value.type === "tool_result")) {
      blocks.push(value);
      return;
    }
    if (Array.isArray(value)) {
      value.forEach(add);
    }
  };

  add(event);
  add(event.content);
  if (isJsonObject(event.message)) {
    add(event.message.content);
  }
  if (isJsonObject(event.event)) {
    add(event.event.content_block);
    add(event.event.content);
  }
  return blocks;
}

function cursorActionsFromEvent(event: JsonObject): CodingTaskAction[] {
  if (event.type !== "tool_call" || !isJsonObject(event.tool_call)) {
    return [];
  }

  const toolCall = event.tool_call;
  const namedEntry = Object.entries(toolCall)
    .find(([key, value]) => /toolCall$/i.test(key) && isJsonObject(value));
  const rawName = namedEntry?.[0] ?? stringValue(toolCall.name) ?? stringValue(event.name) ?? "tool";
  const body = namedEntry && isJsonObject(namedEntry[1]) ? namedEntry[1] : toolCall;
  const input = isJsonObject(body.args)
    ? body.args
    : isJsonObject(body.input)
      ? body.input
      : body;
  const name = rawName.replace(/ToolCall$/i, "") || rawName;
  const phase: CodingTaskActionPhase = normalizedActionName(stringValue(event.subtype) ?? "") === "completed"
    ? "completed"
    : "started";
  const detail = actionDetail(actionKindFromName(name), input);
  const error = actionError(body) ?? actionError(event);
  const id = stringValue(event.call_id) ?? stringValue(body.id) ?? actionFallbackId(name, detail);

  return [{
    id,
    phase,
    kind: actionKindFromName(name),
    name,
    ...(detail ? { detail } : {}),
    ...(phase === "completed" ? { success: !error && !isFailedStatus(body.status) } : {}),
    ...(error ? { error } : {})
  }];
}

function antigravityActionsFromEvent(
  event: JsonObject,
  state: Map<string, CodingTaskAction>
): CodingTaskAction[] {
  const conversationId = stringValue(event.conversationId) ?? stringValue(event.conversation_id) ?? "conversation";
  const stepIdx = typeof event.stepIdx === "number" ? event.stepIdx : event.step_idx;
  const step = typeof stepIdx === "number" ? String(stepIdx) : "unknown";
  const id = `${conversationId}:${step}`;

  if (isJsonObject(event.toolCall)) {
    const name = stringValue(event.toolCall.name) ?? "tool";
    const input = isJsonObject(event.toolCall.args) ? event.toolCall.args : {};
    const detail = actionDetail(actionKindFromName(name), input);
    return [{
      id,
      phase: "started",
      kind: actionKindFromName(name),
      name,
      ...(detail ? { detail } : {})
    }];
  }

  if (event.type !== "hook.post_tool_use" && event.hook_phase !== "completed") {
    return [];
  }
  const previous = state.get(id);
  const error = stringValue(event.error);
  return [{
    id,
    phase: "completed",
    kind: previous?.kind ?? "tool",
    name: previous?.name ?? "tool",
    ...(previous?.detail ? { detail: previous.detail } : {}),
    success: !error,
    ...(error ? { error } : {})
  }];
}

function rememberNormalizedActions(
  actions: CodingTaskAction[],
  state: Map<string, CodingTaskAction>
): CodingTaskAction[] {
  const normalized: CodingTaskAction[] = [];
  for (const action of actions) {
    const previous = state.get(action.id);
    const merged: CodingTaskAction = {
      ...(action.kind === "subagent" ? {} : previous),
      ...action,
      kind: action.kind ?? previous?.kind ?? "tool",
      name: action.name || previous?.name || "tool",
      ...(action.detail || previous?.detail ? { detail: action.detail || previous?.detail } : {}),
      ...(action.error || previous?.error ? { error: action.error || previous?.error } : {})
    };
    if (
      previous &&
      previous.phase === merged.phase &&
      previous.kind === merged.kind &&
      previous.name === merged.name &&
      previous.detail === merged.detail &&
      previous.success === merged.success &&
      previous.error === merged.error
    ) {
      continue;
    }
    state.set(merged.id, merged);
    normalized.push(merged);
  }
  return normalized;
}

function actionPhaseFromEvent(event: JsonObject, item: JsonObject): CodingTaskActionPhase | undefined {
  const eventType = normalizedActionName(stringValue(event.type) ?? "");
  if (eventType.endsWith("started")) return "started";
  if (eventType.endsWith("completed")) return "completed";

  const status = normalizedActionName(stringValue(item.status) ?? "");
  if (["in_progress", "running", "pending"].includes(status)) return "started";
  if (["completed", "failed", "error", "cancelled", "canceled"].includes(status)) return "completed";
  return undefined;
}

function codexActionName(itemType: string, item: JsonObject): string {
  if (itemType.includes("mcp_tool")) {
    const server = stringValue(item.server);
    const tool = stringValue(item.tool) ?? stringValue(item.name);
    return [server, tool].filter(Boolean).join(".") || itemType;
  }
  return stringValue(item.name) ?? stringValue(item.tool) ?? itemType;
}

function isActionItemType(type: string): boolean {
  return ["command", "file_change", "file_edit", "mcp_tool", "dynamic_tool", "web_search", "search", "plan", "read"]
    .some((candidate) => type.includes(candidate));
}

function actionKindFromName(value: string): CodingTaskActionKind {
  const name = normalizedActionName(value);
  if (/(command|shell|terminal|bash|execute|run_command)/.test(name)) return "command";
  if (/(plan|todo|task_update)/.test(name)) return "plan";
  if (/(file_change|file_edit|edit|write|replace|apply_patch|create_file|delete_file|move_file)/.test(name)) return "file_change";
  if (/(search|grep|glob|find_by_name|web|url|fetch)/.test(name)) return "search";
  if (/(read|view_file|list_dir|directory|codebase)/.test(name)) return "read";
  return "tool";
}

function actionDetail(kind: CodingTaskActionKind, input: JsonObject): string | undefined {
  if (kind === "command") {
    return trimmedActionDetail(findStringField(input, ["CommandLine", "command", "cmd", "shell_command"]));
  }
  if (kind === "file_change") {
    const direct = findStringField(input, ["TargetFile", "path", "file_path", "filePath", "filename"]);
    if (direct) return trimmedActionDetail(direct);
    const changes = Array.isArray(input.changes) ? input.changes : [];
    const paths = changes
      .map((change) => isJsonObject(change)
        ? findStringField(change, ["path", "file_path", "filePath", "filename"])
        : undefined)
      .filter((value): value is string => Boolean(value));
    return trimmedActionDetail(paths.join(", "));
  }
  if (kind === "search") {
    const query = findStringField(input, ["query", "Query", "pattern", "Pattern"]);
    const scope = findStringField(input, ["SearchPath", "SearchDirectory", "domain", "Url", "url"]);
    return trimmedActionDetail([query, scope].filter(Boolean).join(" · "));
  }
  if (kind === "read") {
    return trimmedActionDetail(findStringField(input, [
      "AbsolutePath",
      "DirectoryPath",
      "path",
      "file_path",
      "filePath",
      "SearchDirectory"
    ]));
  }
  if (kind === "plan") {
    return trimmedActionDetail(findStringField(input, ["text", "plan", "explanation"]));
  }
  return trimmedActionDetail(findStringField(input, ["description", "query", "name"]));
}

function actionError(value: JsonObject): string | undefined {
  if (value.is_error === true || value.success === false || isFailedStatus(value.status)) {
    return trimmedActionDetail(findStringField(value, ["error", "error_message", "message", "reason"])) ?? "Action failed";
  }
  return undefined;
}

function isFailedStatus(value: JsonValue | undefined): boolean {
  const status = normalizedActionName(stringValue(value) ?? "");
  return ["failed", "error", "errored", "cancelled", "canceled"].includes(status);
}

function actionFallbackId(name: string, detail?: string): string {
  return `${normalizedActionName(name) || "tool"}:${detail ?? "action"}`;
}

function normalizedActionName(value: string): string {
  return value.trim().replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase().replace(/[.\s-]+/g, "_");
}

function trimmedActionDetail(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  return trimmed.length > 2_000 ? `${trimmed.slice(0, 1_999).trimEnd()}…` : trimmed;
}

function isErrorResult(event: JsonObject): boolean {
  return event.is_error === true || event.success === false || isFailedStatus(event.status) ||
    isFailedStatus(event.subtype) || stringValue(event.subtype)?.startsWith("error_") === true;
}

function failureMessage(event: JsonObject): string | undefined {
  const error = event.error ?? (Array.isArray(event.errors) ? event.errors.at(-1) : undefined);
  return (isJsonObject(error) ? stringValue(error.message) : stringValue(error))?.trim() ||
    stringValue(event.result)?.trim() || stringValue(event.message)?.trim() || stringValue(event.text)?.trim();
}

function terminalErrorFromEvent(event: JsonObject): string | undefined {
  if (event.parent_tool_use_id) return;
  if (event.type !== "turn.failed" && !(event.type === "result" && isErrorResult(event))) return;
  return failureMessage(event) || "The harness reported a failed turn.";
}

function lastProcessDiagnostic(task: StoredCodingTask): string | undefined {
  const last = task.events.findLast(isParentTimelineEvent);
  if (last?.type === "error" && last.data) return failureMessage(last.data);
  if (last?.source === "stderr") return task.stderr.trimEnd().split(/\r?\n/).at(-1)?.trim();
  if (last?.source === "stdout") return last.text?.trim();
  return undefined;
}

// A headless run soft-denies a call that needs approval and prints a stderr notice naming
// the tool and the allow-rule that would permit it ("... headless mode cannot prompt for,
// so ... auto-denied ..."). The backend shows only a blocked reason's first line, so the
// notice goes on it, on one line. Agents read that line: it says what was refused, and
// leaves out the notice's advice on which allow-rule to add (a person's decision).
function antigravityRefusalFromStderr(stderr: string): string | undefined {
  const notice = stderr.split(/\r?\n/).findLast(line => /headless mode cannot prompt/i.test(line));
  const line = notice?.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\s+/g, " ")
    .replace(/\.?\s*Add an allow-rule\b.*$/i, ".").trim();
  if (!line) return;
  // "requires approval" keeps the reason classified as blocked.
  return `Antigravity refused a call that requires approval: ${line.length > 400 ? `${line.slice(0, 399).trimEnd()}…` : line}`;
}

// A live harness can recover from a denied tool call. Classify only the final
// failure, never the transcript of earlier attempts or accumulated stderr.
function statusFromExit(task: StoredCodingTask, code: number | null, label: string): CodingTaskStatus {
  if (task.liveInput) {
    if (!task.terminalError && code === 0) return "completed";
    const diagnostic = task.terminalError ?? lastProcessDiagnostic(task);
    if (diagnostic) {
      task.final_message = diagnostic;
      task.blocked_reason = blockedReasonFromText(diagnostic);
    }
    return task.blocked_reason ? "blocked" : "failed";
  }
  if (task.blocked_reason || looksApprovalOrSandboxBlocked(task.output) || looksApprovalOrSandboxBlocked(task.stderr)) {
    task.blocked_reason ??= `${label} task stopped because approval, sandbox, or permission policy blocked progress.`;
    return "blocked";
  }
  return code === 0 ? "completed" : "failed";
}

function blockedReasonFromEvent(event: JsonObject): string | undefined {
  if (typeof event.type === "string" && event.type !== "error" && event.type !== "turn.failed") {
    return undefined;
  }

  const message = findStringField(event, ["message", "error", "reason"]);
  if (!message || !looksApprovalOrSandboxBlocked(message)) {
    return undefined;
  }

  return message;
}

function blockedReasonFromText(text: string): string | undefined {
  const trimmed = text.trim();
  if (!trimmed || !looksApprovalOrSandboxBlocked(trimmed)) {
    return undefined;
  }
  const normalized = trimmed.toLowerCase();
  if (normalized.includes("bwrap: loopback") && normalized.includes("failed rtm_newaddr")) {
    return "Codex Linux sandbox could not start because this host does not allow the required bubblewrap network namespace setup. Run the connector on a normal Linux host with sandbox support, or use a trusted non-sandboxed mode only after explicitly enabling it in local settings.";
  }

  return trimmed.slice(0, 2_000);
}

function findStringField(value: JsonValue, keys: string[]): string | undefined {
  if (typeof value === "string") {
    return value;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findStringField(item, keys);
      if (found) {
        return found;
      }
    }
    return undefined;
  }
  if (!isJsonObject(value)) {
    return undefined;
  }

  for (const key of keys) {
    const field = value[key];
    if (typeof field === "string") {
      return field;
    }
  }

  for (const field of Object.values(value)) {
    const found = findStringField(field, keys);
    if (found) {
      return found;
    }
  }

  return undefined;
}

function looksApprovalOrSandboxBlocked(text: string): boolean {
  const normalized = text.toLowerCase();
  return (
    normalized.includes("approval denied") ||
    normalized.includes("approval is required") ||
    normalized.includes("approval required") ||
    normalized.includes("requires approval") ||
    normalized.includes("blocked by policy") ||
    normalized.includes("blocked by local policy") ||
    normalized.includes("blocked by sandbox policy") ||
    normalized.includes("sandbox policy") ||
    normalized.includes("sandbox prevented") ||
    normalized.includes("sandbox blocked") ||
    normalized.includes("sandbox wrapper failed") ||
    normalized.includes("rejected(\"") ||
    normalized.includes("rejected(") ||
    normalized.includes("rejected: blocked") ||
    normalized.includes("permission denied") ||
    normalized.includes("operation not permitted") ||
    normalized.includes("read-only file system") ||
    normalized.includes("cannot write to read-only")
  );
}

function appendBounded(current: string, addition: string, maxBytes: number): string {
  const next = current + addition;
  if (Buffer.byteLength(next, "utf8") <= maxBytes) {
    return next;
  }

  let trimmed = next;
  while (Buffer.byteLength(trimmed, "utf8") > maxBytes) {
    trimmed = trimmed.slice(Math.max(1, Math.floor(trimmed.length * 0.1)));
  }
  return trimmed;
}

export * from "./detection.ts";
export * from "./harness-path.ts";
export * from "./turn-images.ts";
export { UnconfirmedSteerError } from "./codex-live-turn.ts";
export * from "./open-in-app.ts";
export * from "./start-in-app.ts";


async function ensureAntigravitySidebarHook(): Promise<void> {
  if (!existsSync(sidebarHook)) return;
  const directory = path.join(os.homedir(), ".gemini", "config", "plugins", "clero-sidebar-input");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const quote = (value: string) => "'" + value.replace(/'/g, `'"'"'`) + "'";
  const hook = { type: "command", command: quote(process.execPath) + " " + quote(sidebarHook), timeout: 3 };
  await writeFile(path.join(directory, "plugin.json"), JSON.stringify({ name: "clero-sidebar-input" }));
  await writeFile(path.join(directory, "hooks.json"), JSON.stringify({ "clero-sidebar-input": { PreInvocation: [hook] } }));
}

// Keep patches out of get_output, progress events and tool results.
function notifyWithChanges(task: StoredCodingTask, callback?: (task: CodingTask) => void): void {
  const tracker = task.tracker;
  delete task.tracker;
  if (!tracker) return callback?.(task);
  void tracker.finish().catch(() => undefined).then(report => {
    callback?.(report ? { ...task, turnChanges: report } : task);
  });
}
