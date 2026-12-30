import { codingTurnImagesSchema, type CodingTurnImageLimits } from "./turn-images.ts";

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonObject | JsonValue[];
export type JsonObject = { [key: string]: JsonValue };
export type BrokerId = string | number | null;
export type ToolArgumentsPayload = JsonObject | string;
export type JsonSchema = JsonObject;

export type ToolName =
  | "browser.list_tabs"
  | "browser.open_url"
  | "browser.switch_tab"
  | "browser.get_page_content"
  | "browser.get_interactive_elements"
  | "browser.get_snapshot"
  | "browser.click"
  | "browser.move_mouse"
  | "browser.mouse_down"
  | "browser.mouse_up"
  | "browser.drag"
  | "browser.type"
  | "browser.fill"
  | "browser.upload_file"
  | "browser.press_key"
  | "browser.screenshot"
  | "browser.get_console_logs"
  | "browser.get_network_events"
  | "browser.go_back"
  | "browser.go_forward"
  | "browser.close_tab"
  | "browser.close_page"
  | "browser_debug.list_tools"
  | "browser_debug.call_tool"
  | "workspace.list_roots"
  | "workspace.list_projects"
  | "workspace.describe_project"
  | "filesystem.list_entries"
  | "filesystem.read_binary_file"
  | "filesystem.read_mounted_text"
  | "filesystem.write_text_file"
  | "filesystem.open_file"
  | "filesystem.search_mounted"
  | "filesystem.read_text_file"
  | "filesystem.read_multiple_files"
  | "filesystem.list_directory"
  | "filesystem.directory_tree"
  | "filesystem.search_files"
  | "filesystem.create_directory"
  | "filesystem.write_file"
  | "filesystem.edit_file"
  | "shell.run"
  | "coding_agent.start_task"
  | "coding_agent.get_status"
  | "coding_agent.get_output"
  | "coding_agent.send_message"
  | "coding_agent.cancel"
  | "git.status"
  | "git.diff"
  | "git.list_branches"
  | "git.checkout"
  | "git.commit"
  | "git.push"
  | "git.pull"
  | "git.abort_pull"
  | "git.fetch"
  | "git.worktree_list"
  | "git.worktree_add"
  | "git.worktree_remove"
  | `${string}.${string}`;

export type ErrorCode =
  | "approval_denied"
  | "busy"
  | "invalid_arguments"
  | "lease_expired"
  | "lease_required"
  | "not_found"
  | "slot_limit"
  | "tool_failed"
  | "unknown_message"
  | "unknown_tool"
  /** The request is for the computer's owner, and names another one. */
  | "wrong_owner";

export type CapabilityAccess = "passive" | "lease_required" | "approval_required";

export type Capability = {
  name: ToolName;
  access: CapabilityAccess;
  description: string;
  inputSchema?: JsonSchema;
  groups?: string[];
};

export type RuntimeCapabilitySettings = {
  browser?: {
    provider?: "managed" | "mcp-chrome" | string;
    channel?: "chromium" | "chrome" | "chrome-beta" | "msedge" | string;
    remember_session?: boolean;
    headless?: boolean;
  };
  coding_agent?: {
    enabled?: boolean;
    /** Default harness, used when coding_agent.start_task omits provider. */
    provider?: "codex" | "claude-code" | "antigravity" | "cursor" | string;
    /** Enabled harnesses; always contains provider. */
    providers?: Array<"codex" | "claude-code" | "antigravity" | "cursor" | string>;
    sandbox?: "read-only" | "workspace-write" | "danger-full-access" | string;
    /** Limits of coding_agent.start_task `images`, and the enabled harnesses that accept them. */
    turn_images?: CodingTurnImageLimits;
  };
  shell?: {
    default_access?: "read-only" | "workspace-write" | "danger-full-access" | string;
    write_enabled?: boolean;
    guardrail_mode?: "ask_approval" | "auto_review" | "full_access" | string;
  };
};

export type ActiveLease = {
  lease_id: string;
  agent_id: string;
  task_id: string;
  requested_tools: string[];
  expires_at: string;
  workspace_key?: string;
};

export type DaemonStatus = {
  status: "online" | "offline";
  max_agent_slots: number;
  connected_agents: number;
  active_lease: ActiveLease | null;
  active_leases?: ActiveLease[];
};

export type ToolCallMessage = {
  type: "tool_call";
  request_id: string;
  lease_id?: string;
  agent_id?: BrokerId;
  event_run_id?: BrokerId;
  task_id?: BrokerId;
  requested_action_key?: string;
  tool: ToolName;
  arguments?: ToolArgumentsPayload;
  input?: ToolArgumentsPayload;
  tool_input?: ToolArgumentsPayload;
  parameters?: ToolArgumentsPayload;
  params?: ToolArgumentsPayload;
  metadata?: ToolArgumentsPayload;
  authorized_directories?: string[];
  stagehand_token?: string;
  /** The run's generation; a browser viewer grant is bound to it. */
  runtime_generation?: number;
};

export type ToolResultMessage =
  | {
      type: "tool_result";
      request_id: string;
      status: "ok";
      result: JsonValue;
    }
  | {
      type: "tool_result";
      request_id: string;
      status: "error";
      error_code: ErrorCode;
      message: string;
      details?: JsonObject;
    };

export type ControlAction =
  | "acquire_lease"
  | "heartbeat_lease"
  | "release_lease"
  | "get_daemon_status"
  | "list_capabilities"
  | "detect_coding_agents"
  | "harness_login"
  | "harness_skills.list"
  | "harness_skills.compare"
  | "harness_skills.apply"
  | "harness_skills.status"
  | "harness_skills.kept"
  | "read_harness_quota"
  | "get_coding_agent_config"
  | "set_coding_agent_config"
  | "desktop_browser.authorize"
  | "desktop_browser.take_control"
  | "desktop_browser.heartbeat"
  | "desktop_browser.resume";

export type ControlRequestMessage = {
  type: "control_request";
  request_id: string;
  action: ControlAction;
  arguments?: JsonObject;
};

export type ControlResultMessage =
  | {
      type: "control_result";
      request_id: string;
      status: "ok";
      result: JsonValue;
    }
  | {
      type: "control_result";
      request_id: string;
      status: "error";
      error_code: ErrorCode;
      message: string;
      details?: JsonObject;
    };

export type HelloMessage = {
  type: "hello";
  platform: string;
  daemon_version: string;
  capabilities: {
    tools: Capability[];
    settings?: RuntimeCapabilitySettings;
  };
};

export type HeartbeatMessage = {
  type: "heartbeat";
  capabilities?: {
    tools: Capability[];
    settings?: RuntimeCapabilitySettings;
  };
};

/** Token counts a harness printed for its conversation. Never cost, balance or billing data. */
export type RunTokenUsage = {
  /** "session": running total of the provider conversation `session_id`. "turn": this local task only. */
  scope: "session" | "turn";
  /** Provider conversation id (Codex thread, Claude session, Antigravity conversation); at most 200 chars. */
  session_id?: string;
  /** Input tokens not read from cache (cache writes count here). */
  input_tokens: number;
  cached_input_tokens: number;
  /** Reasoning/thinking included. */
  output_tokens: number;
};

export type LocalTaskCompletedMessage = {
  turn_changes?: JsonObject;
  type: "local_task_completed";
  request_id?: string;
  tool: ToolName;
  agent_id?: BrokerId;
  event_run_id?: BrokerId;
  task_id: string;
  local_task_id?: string;
  status: string;
  result: JsonObject;
  token_usage?: RunTokenUsage;
  /** Coding turns: per-turn message number, contiguous from 1; none on an interrupted report after a restart. */
  seq?: number;
  /** Coding turns: the daemon keeps the completion until `local_task_completed_ack` confirms it. */
  ack?: boolean;
};

export type LocalTaskEventMessage = {
  type: "local_task_event";
  request_id?: string;
  tool: ToolName;
  agent_id?: BrokerId;
  event_run_id?: BrokerId;
  task_id: string;
  local_task_id?: string;
  task: JsonObject;
  event: JsonObject;
  token_usage?: RunTokenUsage;
  /** Coding turns: per-turn message number, contiguous from 1. */
  seq?: number;
};

export type ApprovalRequestMessage = {
  type: "approval_request";
  request_id: string;
  tool: string;
  summary: string;
  metadata?: JsonObject;
};

export type ApprovalResponseMessage = {
  type: "approval_response";
  request_id: string;
  approved: boolean;
  reason?: string;
};

export type SyncedAgent = {
  agent_id: BrokerId;
  name?: string;
  icon?: string;
  avatar_url?: string | null;
  browser_enabled?: boolean;
  coding_enabled?: boolean;
  shell_enabled?: boolean;
  shell_write_enabled?: boolean;
  git_read_enabled?: boolean;
  git_write_enabled?: boolean;
  browser_profile_key?: string;
};

export type AgentsSyncMessage = {
  type: "agents_sync";
  connection_id?: BrokerId;
  agents: SyncedAgent[];
};

export type RuntimeMessage =
  | ToolCallMessage
  | ToolResultMessage
  | ControlRequestMessage
  | ControlResultMessage
  | HelloMessage
  | HeartbeatMessage
  | LocalTaskEventMessage
  | LocalTaskCompletedMessage
  | ApprovalRequestMessage
  | ApprovalResponseMessage
  | AgentsSyncMessage;

export function okToolResult(requestId: string, result: JsonValue): ToolResultMessage {
  return {
    type: "tool_result",
    request_id: requestId,
    status: "ok",
    result
  };
}

export function errorToolResult(
  requestId: string,
  errorCode: ErrorCode,
  message: string,
  details?: JsonObject
): ToolResultMessage {
  return {
    type: "tool_result",
    request_id: requestId,
    status: "error",
    error_code: errorCode,
    message,
    details
  };
}

export function okControlResult(requestId: string, result: JsonValue): ControlResultMessage {
  return {
    type: "control_result",
    request_id: requestId,
    status: "ok",
    result
  };
}

export function errorControlResult(
  requestId: string,
  errorCode: ErrorCode,
  message: string,
  details?: JsonObject
): ControlResultMessage {
  return {
    type: "control_result",
    request_id: requestId,
    status: "error",
    error_code: errorCode,
    message,
    details
  };
}

export function isJsonObject(value: unknown): value is JsonObject {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function isToolCallMessage(value: unknown): value is ToolCallMessage {
  return (
    isJsonObject(value) &&
    value.type === "tool_call" &&
    typeof value.request_id === "string" &&
    typeof value.tool === "string" &&
    isToolArgumentsPayload(value.arguments) &&
    isToolArgumentsPayload(value.input) &&
    isToolArgumentsPayload(value.tool_input) &&
    isToolArgumentsPayload(value.parameters) &&
    isToolArgumentsPayload(value.params) &&
    isToolArgumentsPayload(value.metadata) &&
    (
      value.authorized_directories === undefined ||
      (
        Array.isArray(value.authorized_directories) &&
        value.authorized_directories.every((item) => typeof item === "string")
      )
    )
  );
}

function isToolArgumentsPayload(value: unknown): value is ToolArgumentsPayload | undefined {
  return value === undefined || typeof value === "string" || isJsonObject(value);
}

export function isControlRequestMessage(value: unknown): value is ControlRequestMessage {
  return (
    isJsonObject(value) &&
    value.type === "control_request" &&
    typeof value.request_id === "string" &&
    typeof value.action === "string" &&
    (value.arguments === undefined || isJsonObject(value.arguments))
  );
}

/** A request about the skills on this computer: for its owner, and with content that is not logged. */
export function isHarnessSkillsRequest(value: unknown): value is ControlRequestMessage {
  return isControlRequestMessage(value) && value.action.startsWith("harness_skills.");
}

export function isAgentsSyncMessage(value: unknown): value is AgentsSyncMessage {
  return (
    isJsonObject(value) &&
    value.type === "agents_sync" &&
    Array.isArray(value.agents) &&
    value.agents.every((agent) => isJsonObject(agent))
  );
}

export function isApprovalResponseMessage(value: unknown): value is ApprovalResponseMessage {
  return (
    isJsonObject(value) &&
    value.type === "approval_response" &&
    typeof value.request_id === "string" &&
    typeof value.approved === "boolean" &&
    (value.reason === undefined || typeof value.reason === "string")
  );
}

export function toolRequiresLease(tool: string): boolean {
  if (
    tool === "shell.run" ||
    tool === "filesystem.create_directory" ||
    tool === "filesystem.write_file" ||
    tool === "filesystem.write_text_file" ||
    tool === "filesystem.open_file" ||
    tool === "filesystem.edit_file"
  ) {
    return true;
  }

  return (
    tool === "git.checkout" ||
    tool === "git.commit" ||
    tool === "git.push" ||
    tool === "git.pull" ||
    tool === "git.abort_pull" ||
    tool === "git.fetch" ||
    tool === "git.worktree_add" ||
    tool === "git.worktree_remove"
  );
}

export function toolCapabilityAccess(tool: string): CapabilityAccess {
  if (
    tool === "git.checkout" ||
    tool === "git.commit" ||
    tool === "git.push" ||
    tool === "git.pull" ||
    tool === "git.abort_pull" ||
    tool === "git.worktree_remove"
  ) {
    return "approval_required";
  }

  return toolRequiresLease(tool) ? "lease_required" : "passive";
}

export function inputSchemaForTool(tool: string): JsonSchema {
  switch (tool) {
    case "browser.open_url":
      return objectSchema(
        {
          url: stringSchema("HTTP or HTTPS URL to open."),
          page_id: stringSchema("Optional page id to reuse."),
          new_tab: booleanSchema("Open the URL in a new tab."),
          new_window: booleanSchema("Open the URL in a new window."),
          wait_until: stringEnumSchema(
            ["commit", "domcontentloaded", "load", "networkidle"],
            "Navigation load state to wait for. Defaults to load."
          ),
          timeout_ms: numberSchema("Maximum navigation wait in milliseconds. Defaults to 30000."),
          settle_ms: numberSchema("Best-effort network idle wait after load in milliseconds. Defaults to 5000.")
        },
        ["url"]
      );
    case "browser.switch_tab":
      return objectSchema({
        page_id: stringSchema("Page id to switch to."),
        tab_id: numberSchema("Numeric tab id to switch to.")
      });
    case "browser.get_page_content":
      return objectSchema({
        page_id: stringSchema("Optional page id. Defaults to the active page."),
        selector: stringSchema("Optional CSS selector to extract."),
        format: stringEnumSchema(["text", "html"], "Content format to return.")
      });
    case "browser.get_interactive_elements":
      return objectSchema({
        page_id: stringSchema("Optional page id. Defaults to the active page.")
      });
    case "browser.observe":
    case "browser.act":
    case "browser.extract":
      return objectSchema({
        instruction: stringSchema("Focused natural-language instruction for Stagehand."),
        page_id: stringSchema("Optional existing local page ID.")
      }, tool === "browser.extract" ? [] : ["instruction"]);
    case "browser.get_snapshot":
      return objectSchema({
        page_id: stringSchema("Optional page id. Defaults to the active page."),
        filter: stringEnumSchema(["all", "interactive"], "Snapshot filter.")
      });
    case "browser.click":
      return objectSchema({
        page_id: stringSchema("Optional page id. Defaults to the active page."),
        ref: stringSchema("Element ref from browser.get_snapshot or browser.get_interactive_elements."),
        selector: stringSchema("CSS selector to click."),
        x: numberSchema("Viewport x coordinate to click."),
        y: numberSchema("Viewport y coordinate to click.")
      });
    case "browser.move_mouse":
      return objectSchema(
        {
          page_id: stringSchema("Optional page id. Defaults to the active page."),
          x: numberSchema("Viewport x coordinate to move to."),
          y: numberSchema("Viewport y coordinate to move to."),
          steps: numberSchema("Number of intermediate mouse move steps. Defaults to 1.")
        },
        ["x", "y"]
      );
    case "browser.mouse_down":
      return objectSchema({
        page_id: stringSchema("Optional page id. Defaults to the active page."),
        button: stringEnumSchema(["left", "right", "middle"], "Mouse button to press. Defaults to left.")
      });
    case "browser.mouse_up":
      return objectSchema({
        page_id: stringSchema("Optional page id. Defaults to the active page."),
        button: stringEnumSchema(["left", "right", "middle"], "Mouse button to release. Defaults to left.")
      });
    case "browser.drag":
      return objectSchema(
        {
          page_id: stringSchema("Optional page id. Defaults to the active page."),
          from_x: numberSchema("Starting viewport x coordinate."),
          from_y: numberSchema("Starting viewport y coordinate."),
          to_x: numberSchema("Ending viewport x coordinate."),
          to_y: numberSchema("Ending viewport y coordinate."),
          steps: numberSchema("Number of intermediate mouse move steps. Defaults to 10."),
          button: stringEnumSchema(["left", "right", "middle"], "Mouse button to hold while dragging. Defaults to left.")
        },
        ["from_x", "from_y", "to_x", "to_y"]
      );
    case "browser.type":
      return objectSchema(
        {
          page_id: stringSchema("Optional page id. Defaults to the active page."),
          ref: stringSchema("Optional element ref from browser.get_snapshot or browser.get_interactive_elements. The field is clicked before typing."),
          selector: stringSchema("Optional CSS selector of the field to click before typing."),
          text: stringSchema("Text to type using keyboard input. Existing field text is not cleared.")
        },
        ["text"]
      );
    case "browser.fill":
      return objectSchema(
        {
          page_id: stringSchema("Optional page id. Defaults to the active page."),
          ref: stringSchema("Element ref from browser.get_snapshot or browser.get_interactive_elements."),
          selector: stringSchema("CSS selector of the field to fill."),
          text: stringSchema("Text to set as the field value, replacing existing text.")
        },
        ["text"]
      );
    case "browser.upload_file":
      return objectSchema({
        page_id: stringSchema("Optional page id. Defaults to the active page."),
        ref: stringSchema("File-input ref from browser.get_snapshot or browser.get_interactive_elements."),
        selector: stringSchema("CSS selector for an input element with type=file."),
        file_path: stringSchema("One accessible local file to upload."),
        file_paths: stringArraySchema("One or more accessible local files to upload."),
        expected_url: stringSchema("Optional exact page URL from the latest snapshot. The upload is rejected if the active page has changed."),
        timeout_ms: numberSchema("Maximum upload-field wait in milliseconds. Defaults to 30000.")
      });
    case "browser.press_key":
      return objectSchema(
        {
          page_id: stringSchema("Optional page id. Defaults to the active page."),
          key: stringSchema("Keyboard key or shortcut, for example Enter, Escape, Meta+L, or Control+A.")
        },
        ["key"]
      );
    case "browser.screenshot":
      return objectSchema({
        page_id: stringSchema("Optional page id. Defaults to the active page."),
        full_page: booleanSchema("Capture the full scrollable page instead of the viewport.")
      });
    case "browser.get_console_logs":
    case "browser.get_network_events":
    case "browser.go_back":
    case "browser.go_forward":
    case "browser.close_tab":
    case "browser.close_page":
      return objectSchema({
        page_id: stringSchema("Optional page id. Defaults to the active page.")
      });
    case "browser_debug.list_tools":
      return emptyObjectSchema();
    case "browser_debug.call_tool":
      return objectSchema(
        {
          name: stringSchema("Chrome DevTools MCP tool name from browser_debug.list_tools."),
          arguments: jsonObjectSchema("Arguments to pass through to the selected Chrome DevTools MCP tool.")
        },
        ["name"]
      );
    case "workspace.list_roots":
      return emptyObjectSchema();
    case "workspace.list_projects":
      return objectSchema({
        root: stringSchema("Optional local directory to scan. Defaults to the user's home directory."),
        max_depth: numberSchema("Maximum directory depth to scan. Defaults to 3, maximum 8."),
        max_results: numberSchema("Maximum projects to return. Defaults to 50, maximum 200.")
      });
    case "workspace.describe_project":
      return objectSchema({
        project: stringSchema("Preferred project key/name from workspace.list_projects. Use this instead of inventing absolute paths."),
        path: stringSchema("Optional local project directory to describe.")
      });
    case "filesystem.list_entries":
    case "filesystem.read_binary_file":
    case "filesystem.read_mounted_text":
    case "filesystem.write_text_file":
    case "filesystem.open_file":
    case "filesystem.search_mounted":
      return objectSchema({
        root: stringSchema("Absolute mounted folder root authorized by Clero."),
        path: stringSchema("POSIX path relative to that root."),
        content: stringSchema("Replacement UTF-8 text."),
        expected_sha256: stringSchema("SHA-256 from the last read, required for writes."),
        pattern: stringSchema("Search glob pattern."),
        offset: numberSchema("Directory pagination offset.")
      }, ["root", "path"]);
    case "filesystem.read_text_file":
      return objectSchema(
        {
          project: stringSchema("Preferred project key/name from workspace.list_projects. Relative paths are resolved inside this project."),
          path: stringSchema("File path relative to project, or an absolute local path."),
          head: numberSchema("Return only the first N lines. Cannot be combined with tail."),
          tail: numberSchema("Return only the last N lines. Cannot be combined with head.")
        },
        ["path"]
      );
    case "filesystem.read_multiple_files":
      return objectSchema(
        {
          project: stringSchema("Preferred project key/name from workspace.list_projects. Relative paths are resolved inside this project."),
          paths: stringArraySchema("One or more file paths relative to project, or absolute local paths.")
        },
        ["paths"]
      );
    case "filesystem.list_directory":
      return filesystemPathSchema("Directory path relative to project, or an absolute local path.");
    case "filesystem.directory_tree":
      return objectSchema(
        {
          project: stringSchema("Preferred project key/name from workspace.list_projects. Relative paths are resolved inside this project."),
          path: stringSchema("Directory path relative to project, or an absolute local path."),
          excludePatterns: stringArraySchema("Optional glob patterns to exclude, for example node_modules, .git, or **/dist/**.")
        },
        ["path"]
      );
    case "filesystem.search_files":
      return objectSchema(
        {
          project: stringSchema("Preferred project key/name from workspace.list_projects. Relative paths are resolved inside this project."),
          path: stringSchema("Directory path relative to project, or an absolute local path. Filesystem roots and the home directory are rejected as too broad."),
          pattern: stringSchema("Glob pattern relative to path, for example *.ts or **/*.vue."),
          excludePatterns: stringArraySchema("Optional glob patterns to exclude from the search.")
        },
        ["path", "pattern"]
      );
    case "filesystem.create_directory":
      return filesystemPathSchema("Directory path to create relative to project, or an absolute local path.");
    case "filesystem.write_file":
      return objectSchema(
        {
          project: stringSchema("Preferred project key/name from workspace.list_projects. Relative paths are resolved inside this project."),
          path: stringSchema("File path to create or overwrite relative to project, or an absolute local path."),
          content: stringSchema("Complete UTF-8 text content for the file.")
        },
        ["path", "content"]
      );
    case "filesystem.edit_file":
      return objectSchema(
        {
          project: stringSchema("Preferred project key/name from workspace.list_projects. Relative paths are resolved inside this project."),
          path: stringSchema("Existing file path relative to project, or an absolute local path."),
          edits: {
            type: "array",
            description: "Exact text replacements to apply in order.",
            items: {
              type: "object",
              additionalProperties: false,
              properties: {
                oldText: stringSchema("Exact text to find."),
                newText: stringSchema("Replacement text.")
              },
              required: ["oldText", "newText"]
            }
          },
          dryRun: booleanSchema("Preview changes and return a diff without writing the file.")
        },
        ["path", "edits"]
      );
    case "shell.run":
      return objectSchema(
        {
          command: stringSchema("Shell command to run. Output is bounded. Permission and approval are controlled by Clero before the command is forwarded."),
          project: stringSchema("Preferred project key/name from workspace.list_projects. Use this instead of inventing absolute paths."),
          cwd: stringSchema("Optional allowed working directory. Prefer project unless the user provided an exact path."),
          timeout_ms: numberSchema("Maximum runtime in milliseconds. Defaults to 30000 and is capped by local settings."),
          max_output_bytes: numberSchema("Maximum stdout/stderr bytes to retain per stream. Defaults to 200000 and is capped by local settings."),
          shell: stringSchema("Optional shell executable configured locally. Most agents should omit this.")
        },
        ["command"]
      );
    case "coding_agent.start_task":
      return objectSchema(
        {
          prompt: stringSchema("Task prompt to send to the local coding agent."),
          provider: stringEnumSchema(
            ["codex", "claude-code", "antigravity", "cursor"],
            "Which enabled coding harness runs this task. Omit to use the default."
          ),
          project: stringSchema("Preferred project key/name from workspace.list_projects. Use this instead of inventing absolute paths."),
          cwd: stringSchema("Optional allowed working directory for the task. Prefer project unless the user provided an exact path."),
          expected_branch: stringSchema("Refuse to launch unless this exact local branch is checked out in the task directory. Never switch branches."),
          continue_session: booleanSchema("Continue the previous local coding-agent session for this agent/project when available. Defaults to false."),
          session_key: stringSchema("Optional stable session key. Use the same key with continue_session=true to resume a specific coding-agent session."),
          provider_session_id: stringSchema("Optional provider conversation id previously returned by this coding agent. When continue_session=true, use it to resume after the connector or desktop app restarts."),
          sandbox: stringEnumSchema(
            ["read-only", "workspace-write", "danger-full-access"],
            "Requested coding-agent sandbox policy. Local connector settings may force danger-full-access when the user explicitly enabled full local access."
          ),
          model: stringSchema("Optional coding-agent model override."),
          reasoning_effort: stringEnumSchema(
            ["low", "medium", "high", "xhigh", "max"],
            "Optional coding-agent reasoning effort override."
          ),
          permission_mode: stringEnumSchema(
            ["default", "acceptEdits", "plan", "auto", "dontAsk", "bypassPermissions"],
            "Optional Claude Code permission mode override. Risky modes require local approval."
          ),
          ephemeral: booleanSchema("Codex only: run without persisting session rollout files."),
          skip_git_repo_check: booleanSchema("Allow running outside a git repository."),
          images: codingTurnImagesSchema()
        },
        ["prompt"]
      );
    case "coding_agent.send_message":
      return objectSchema({
        task_id: stringSchema("The active sidebar run on this computer."),
        session_key: stringSchema("The sidebar conversation that owns this run."),
        message: stringSchema("User message for the running harness."),
        input_id: stringSchema("Stable id for a retried sidebar message."),
        images: codingTurnImagesSchema()
      }, ["task_id", "session_key", "message"]);
    case "coding_agent.get_status":
    case "coding_agent.cancel":
      return objectSchema(
        {
          task_id: stringSchema("Local coding task id returned by coding_agent.start_task.")
        },
        ["task_id"]
      );
    case "coding_agent.get_output":
      return objectSchema(
        {
          task_id: stringSchema("Local coding task id returned by coding_agent.start_task.")
        },
        ["task_id"]
      );
    case "git.status":
      return objectSchema({
        project: stringSchema("Preferred project key/name from workspace.list_projects. Use this instead of inventing absolute paths."),
        cwd: stringSchema("Optional allowed git working directory. Prefer project unless the user provided an exact path.")
      });
    case "git.diff":
      return objectSchema({
        project: stringSchema("Preferred project key/name from workspace.list_projects. Use this instead of inventing absolute paths."),
        cwd: stringSchema("Optional allowed git working directory. Prefer project unless the user provided an exact path."),
        staged: booleanSchema("Return staged diff instead of unstaged diff.")
      });
    case "git.list_branches":
      return objectSchema({
        project: stringSchema("Preferred project key/name from workspace.list_projects. Use this instead of inventing absolute paths."),
        cwd: stringSchema("Optional allowed git working directory. Prefer project unless the user provided an exact path.")
      });
    case "git.checkout":
      return objectSchema(
        {
          project: stringSchema("Preferred project key/name from workspace.list_projects. Use this instead of inventing absolute paths."),
          cwd: stringSchema("Optional allowed git working directory. Prefer project unless the user provided an exact path."),
          branch: stringSchema("Existing branch to switch to, or the name of the new branch."),
          create: booleanSchema("Create the branch before switching to it."),
          approval_token: stringSchema("Internal one-time approval token supplied by Clero after explicit user confirmation.")
        },
        ["branch"]
      );
    case "git.commit":
      return objectSchema(
        {
          project: stringSchema("Preferred project key/name from workspace.list_projects. Use this instead of inventing absolute paths."),
          cwd: stringSchema("Optional allowed git working directory. Prefer project unless the user provided an exact path."),
          message: stringSchema("Commit message."),
          paths: stringArraySchema("Optional paths to stage before committing."),
          approval_token: stringSchema("Internal one-time approval token supplied by Clero after explicit user confirmation.")
        },
        ["message"]
      );
    case "git.push":
      return objectSchema({
        project: stringSchema("Preferred project key/name from workspace.list_projects. Use this instead of inventing absolute paths."),
        cwd: stringSchema("Optional allowed git working directory. Prefer project unless the user provided an exact path."),
        remote: stringSchema("Git remote name. Defaults to origin."),
        branch: stringSchema("Branch to push. Defaults to the current branch."),
        set_upstream: booleanSchema("Set the selected remote branch as upstream."),
        approval_token: stringSchema("Internal one-time approval token supplied by Clero after explicit user confirmation.")
      });
    case "git.pull":
      return objectSchema(
        {
          project: stringSchema("Preferred project key/name from workspace.list_projects. Use this instead of inventing absolute paths."),
          cwd: stringSchema("Optional allowed git working directory. Prefer project unless the user provided an exact path."),
          strategy: stringEnumSchema(["rebase", "merge"], "How to integrate upstream changes."),
          approval_token: stringSchema("Internal one-time approval token supplied by Clero after explicit user confirmation.")
        },
        ["strategy"]
      );
    case "git.abort_pull":
      return objectSchema({
        project: stringSchema("Preferred project key/name from workspace.list_projects. Use this instead of inventing absolute paths."),
        cwd: stringSchema("Optional allowed git working directory. Prefer project unless the user provided an exact path."),
        approval_token: stringSchema("Internal one-time approval token supplied by Clero after explicit user confirmation.")
      });
    case "git.fetch":
      return objectSchema({
        project: stringSchema("Preferred project key/name from workspace.list_projects. Use this instead of inventing absolute paths."),
        cwd: stringSchema("Optional allowed git working directory. Prefer project unless the user provided an exact path."),
        remote: stringSchema("Git remote name. Defaults to origin.")
      });
    case "git.worktree_list":
      return objectSchema({
        project: stringSchema("Preferred project key/name from workspace.list_projects. Use this instead of inventing absolute paths."),
        cwd: stringSchema("Optional allowed git working directory. Prefer project unless the user provided an exact path.")
      });
    case "git.worktree_add":
      return objectSchema(
        {
          project: stringSchema("Preferred project key/name from workspace.list_projects. Use this instead of inventing absolute paths."),
          cwd: stringSchema("The person's folder in the repository (it may be a subdirectory). The result's cwd is the same subdirectory inside the new worktree."),
          branch: stringSchema("Task branch to create or reuse. Must match ^clero/[A-Za-z0-9._-]{1,120}$."),
          path: stringSchema("Absolute worktree path inside <parent of the repository>/.clero-worktrees/<repository folder name>/."),
          start_point: stringSchema("Optional ref to start the branch from. Defaults to the default branch (origin/HEAD, origin/main, origin/master, else the current HEAD)."),
          fetch: booleanSchema("Fetch origin first (bounded; a failure is tolerated). Defaults to true.")
        },
        ["branch", "path"]
      );
    case "git.worktree_remove":
      return objectSchema(
        {
          project: stringSchema("Preferred project key/name from workspace.list_projects. Use this instead of inventing absolute paths."),
          cwd: stringSchema("The person's folder in the repository the worktree belongs to."),
          path: stringSchema("Absolute path of a worktree inside the repository's managed .clero-worktrees directory."),
          force: booleanSchema("Remove even with uncommitted or unpushed work or initialized submodules, after local approval. Defaults to false. The branch is always kept; commits no branch holds (a detached HEAD) are kept under refs/clero/removed/, named by the result's saved_ref."),
          approval_token: stringSchema("Internal one-time approval token supplied by Clero after explicit user confirmation.")
        },
        ["path"]
      );
    default:
      return emptyObjectSchema();
  }
}

export function defaultCapabilities(): Capability[] {
  return [
    capability("browser.observe", "Find controls with official Stagehand."),
    capability("browser.act", "Perform one natural-language browser action with official Stagehand."),
    capability("browser.extract", "Extract page information with official Stagehand."),
    capability("browser.list_tabs", "List pages in the local managed browser session."),
    capability("browser.open_url", "Open a URL in the local managed browser session."),
    capability("browser.switch_tab", "Switch to an existing browser page."),
    capability("browser.get_page_content", "Extract visible page text or HTML from the active tab."),
    capability("browser.get_interactive_elements", "Read interactive elements from the active page."),
    capability("browser.get_snapshot", "Return an accessibility-like page snapshot."),
    capability("browser.click", "Click by element ref, selector, or page coordinates."),
    capability("browser.move_mouse", "Move the mouse pointer to page coordinates."),
    capability("browser.mouse_down", "Press and hold a mouse button."),
    capability("browser.mouse_up", "Release a mouse button."),
    capability("browser.drag", "Drag from one page coordinate to another."),
    capability("browser.type", "Type text using keyboard input. With a target field, click first and append without clearing existing text."),
    capability("browser.fill", "Replace the value of a targeted input field by ref or selector."),
    capability("browser.upload_file", "Select accessible local files on a browser file input and dispatch its input/change events. Inspect the page afterward for application-level acceptance."),
    capability("browser.press_key", "Press a keyboard key or shortcut in the browser."),
    capability("browser.screenshot", "Capture a screenshot from the active tab."),
    capability("browser.get_console_logs", "Return captured console output."),
    capability("browser.get_network_events", "Return captured network events."),
    capability("browser.go_back", "Navigate the active tab back."),
    capability("browser.go_forward", "Navigate the active tab forward."),
    capability("browser.close_tab", "Close the active or selected browser tab."),
    capability("browser.close_page", "Compatibility alias for browser.close_tab."),
    capability("browser_debug.list_tools", "List Chrome DevTools MCP debugging tools available for the local browser."),
    capability("browser_debug.call_tool", "Call a Chrome DevTools MCP debugging tool by name. Use browser_debug.list_tools first."),
    capability("workspace.list_roots", "List the local filesystem roots available to the desktop runtime and its default working directory."),
    capability("workspace.list_projects", "Discover local projects under a requested directory, or the user's home directory by default."),
    capability("workspace.describe_project", "Inspect a discovered local project key/name or path and summarize markers, stack, package metadata, and git state."),
    ...["list_entries", "read_binary_file", "read_mounted_text", "write_text_file", "open_file", "search_mounted"].map(name => capability(`filesystem.${name}` as ToolName, "Access a mounted desktop folder.")),
    capability("filesystem.read_text_file", "Read a text file from a local project through the MCP Filesystem server."),
    capability("filesystem.read_multiple_files", "Read several text files from a local project through the MCP Filesystem server."),
    capability("filesystem.list_directory", "List a directory in a local project through the MCP Filesystem server."),
    capability("filesystem.directory_tree", "Return a recursive directory tree through the MCP Filesystem server."),
    capability("filesystem.search_files", "Find files and directories by glob pattern inside a selected project or narrow directory through the MCP Filesystem server."),
    capability("filesystem.create_directory", "Create a directory in a local project through the MCP Filesystem server."),
    capability("filesystem.write_file", "Create or overwrite a text file in a local project through the MCP Filesystem server."),
    capability("filesystem.edit_file", "Apply exact text edits to a file and return a diff through the MCP Filesystem server."),
    capability("shell.run", "Run a bounded local shell command in a discovered project. Shell permission and approval are controlled by Clero backend guardrails."),
    capability("coding_agent.start_task", "Start a local Codex, Claude Code, Antigravity, or Cursor task in a discovered project. Prefer project over absolute cwd. Pass provider to pick one of the enabled coding harnesses, or omit it for the default. Set continue_session=true to resume prior context for the same agent/project when available; without provider it continues on the harness that owns that session. Returns immediately with task_id; poll coding_agent.get_status/get_output. Pass images to attach pictures to the turn (Codex and Claude Code only)."),
    capability("coding_agent.get_status", "Get local coding-agent task status by task_id."),
    capability("coding_agent.get_output", "Read the latest concise progress update or final result plus recent coding activity for a local coding-agent task."),
    capability("coding_agent.send_message", "Pass a sidebar message to the running coding harness."),
    capability("coding_agent.cancel", "Cancel a running local coding-agent task."),
    capability("git.status", "Read git status for a discovered project. Prefer project over absolute cwd."),
    capability("git.diff", "Read git diff for a discovered project. Prefer project over absolute cwd."),
    capability("git.list_branches", "List local and remote git branches for a discovered project."),
    capability("git.checkout", "Switch to or create a git branch after local approval."),
    capability("git.commit", "Create a git commit in a discovered project after local approval. Prefer project over absolute cwd."),
    capability("git.push", "Push git commits from a discovered project after local approval. Prefer project over absolute cwd."),
    capability("git.pull", "Pull the configured upstream branch with rebase or merge after local approval."),
    capability("git.abort_pull", "Abort an in-progress pull rebase or merge after local approval."),
    capability("git.fetch", "Fetch a remote (origin by default) with a bounded network time."),
    capability("git.worktree_list", "List the git worktrees of a repository, marking those in Clero's managed directory."),
    capability("git.worktree_add", "Create or reuse a worktree of a clero/ task branch in Clero's managed directory beside the repository."),
    capability("git.worktree_remove", "Remove a worktree in Clero's managed directory; forcing past uncommitted or unpushed work needs local approval.")
  ];
}

function capability(name: ToolName, description: string): Capability {
  return {
    name,
    access: toolCapabilityAccess(name),
    description,
    inputSchema: inputSchemaForTool(name),
    groups: capabilityGroups(name)
  };
}

export function capabilityGroups(tool: string): string[] {
  if (tool.startsWith("browser.")) {
    return ["browser"];
  }
  if (tool.startsWith("browser_debug.")) {
    return ["browser_debug"];
  }
  if (tool.startsWith("workspace.")) {
    return ["codex", "git_read", "git_write", "shell"];
  }
  if (tool.startsWith("filesystem.")) {
    return ["shell"];
  }
  if (tool.startsWith("shell.")) {
    return ["shell"];
  }
  if (tool.startsWith("coding_agent.")) {
    return ["codex"];
  }
  if (tool.startsWith("git.")) {
    const verb = tool.split(".", 2)[1];
    return ["commit", "push", "pull", "abort_pull", "tag", "checkout", "reset", "merge", "rebase", "fetch", "worktree_add", "worktree_remove"].includes(verb)
      ? ["git_write"]
      : ["git_read"];
  }
  return [];
}

function emptyObjectSchema(): JsonSchema {
  return objectSchema({});
}

function filesystemPathSchema(pathDescription: string): JsonSchema {
  return objectSchema(
    {
      project: stringSchema("Preferred project key/name from workspace.list_projects. Relative paths are resolved inside this project."),
      path: stringSchema(pathDescription)
    },
    ["path"]
  );
}

function objectSchema(properties: JsonObject, required: string[] = []): JsonSchema {
  const schema: JsonSchema = {
    type: "object",
    additionalProperties: false,
    properties
  };
  if (required.length > 0) {
    schema.required = required;
  }
  return schema;
}

function stringSchema(description: string): JsonSchema {
  return { type: "string", description };
}

function numberSchema(description: string): JsonSchema {
  return { type: "number", description };
}

function booleanSchema(description: string): JsonSchema {
  return { type: "boolean", description };
}

function jsonObjectSchema(description: string): JsonSchema {
  return { type: "object", description, additionalProperties: true };
}

function stringArraySchema(description: string): JsonSchema {
  return {
    type: "array",
    description,
    items: { type: "string" }
  };
}

function stringEnumSchema(values: string[], description: string): JsonSchema {
  return {
    type: "string",
    description,
    enum: values
  };
}

export * from "./turn-images.ts";
export * from "./harness-skills.ts";
