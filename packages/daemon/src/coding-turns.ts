import type { CodingTask } from "@clero-local-agent/coding-agents";
import { ToolExecutionError, type ToolDefinition, type ToolExecutionContext } from "@clero-local-agent/mcp-runtime";
import {
  isJsonObject,
  type JsonObject,
  type JsonValue,
  type LocalTaskCompletedMessage,
  type LocalTaskEventMessage,
  type RuntimeMessage
} from "@clero-local-agent/protocol";
import type { Logger } from "./logger.ts";
import {
  CodingTurnOutbox,
  DEFAULT_CODING_OUTBOX_LIMITS,
  type CodingOutboxLimits,
  type CodingTurnMessage
} from "./turn-outbox.ts";
import {
  CodingTurnRegistry,
  readProcessStartTime,
  stopLeftoverProcess,
  type CodingTurnEntry,
  type LeftoverProcessState
} from "./turn-registry.ts";

const CODING_TURN_TOOL = "coding_agent.start_task";
const MAX_RECONCILE_TASKS = 50;
const MAX_CANCEL_REQUESTS = 1_000;

export type CodingTurnLimits = CodingOutboxLimits & {
  /** Turn messages kept in memory per turn for reconcile. */
  ringSize: number;
  /** Ended turns whose messages stay in memory; older ones keep only their completion. */
  endedTurnRings: number;
  /** Ended turns whose completion stays in memory (the router forgets finished tasks past 1,000 too). */
  endedTurnCompletions: number;
  /** How long a leftover harness gets after SIGTERM before SIGKILL. */
  leftoverTerminateTimeoutMs: number;
};

export const DEFAULT_CODING_TURN_LIMITS: CodingTurnLimits = {
  ...DEFAULT_CODING_OUTBOX_LIMITS,
  ringSize: 200,
  endedTurnRings: 20,
  endedTurnCompletions: 1_000,
  leftoverTerminateTimeoutMs: 3_000
};

export type CodingTurnTrackerOptions = {
  /** Where the outbox and the registry of running turns live; memory only without it. */
  stateDirectory?: string;
  limits?: Partial<CodingTurnLimits>;
  logger: Logger;
  /** Hands a message to the socket; throws while disconnected. */
  send: (message: RuntimeMessage) => void;
  /** coding_agent.get_status of the router. */
  getStatus: (taskId: string) => Promise<JsonObject>;
};

type TurnState = {
  lastSeq: number;
  ring: CodingTurnMessage[];
  completion: LocalTaskCompletedMessage | null;
};

/**
 * Keeps coding turns deliverable across connection loss and daemon restarts:
 * numbers every turn message (`seq`), buffers what cannot be sent in the
 * outbox and replays it on the next connection, keeps a short ring for
 * `coding_agent.reconcile`, and records running turns so the next start can
 * report the ones a crash or a stop interrupted.
 */
export class CodingTurnTracker {
  readonly outbox: CodingTurnOutbox;
  readonly registry: CodingTurnRegistry;
  private readonly limits: CodingTurnLimits;
  private readonly options: CodingTurnTrackerOptions;
  private readonly logger: Logger;
  private readonly turns = new Map<string, TurnState>();
  private readonly ended: string[] = [];
  private readonly cancelRequested = new Set<string>();
  private readonly pendingResends = new Map<string, CodingTurnMessage[]>();
  private readonly leftovers: CodingTurnEntry[];
  private recovery: Promise<void> | null = null;

  constructor(options: CodingTurnTrackerOptions) {
    this.options = options;
    this.logger = options.logger;
    this.limits = { ...DEFAULT_CODING_TURN_LIMITS, ...options.limits };
    this.outbox = new CodingTurnOutbox(options.stateDirectory, this.limits, options.logger);
    this.registry = new CodingTurnRegistry(options.stateDirectory, options.logger);
    // Loaded now so saves by this instance keep them until they are reported.
    this.leftovers = this.registry.load();
  }

  /** Registers a running turn on its first event and follows its provider session id. */
  observe(task: CodingTask): void {
    if (!this.registry.get(task.task_id)) {
      if (task.status !== "running" || this.turns.get(task.task_id)?.completion) {
        return;
      }
      this.registry.add(entryFromTask(task));
      this.recordStartTime(task);
    }
    this.syncSession(task);
    if (!task.provider_session_id) {
      // Adapters set the session id right after appending the event that carries it.
      queueMicrotask(() => this.syncSession(task));
    }
  }

  stampEvent(message: LocalTaskEventMessage): LocalTaskEventMessage {
    const turn = this.turn(message.task_id);
    message.seq = ++turn.lastSeq;
    this.remember(turn, message);
    return message;
  }

  /** Numbers a completion; a turn cancelled only because the daemon is stopping becomes interrupted. */
  stampCompletion(message: LocalTaskCompletedMessage, stopping: boolean): LocalTaskCompletedMessage {
    let completion = message;
    if (stopping && message.status === "cancelled" && !this.cancelRequested.has(message.task_id)) {
      completion = {
        ...message,
        status: "interrupted",
        result: { ...message.result, final_message: null, exit_code: null, interrupted_reason: "daemon_stopped", process: "stopped" }
      };
    }
    this.cancelRequested.delete(message.task_id);
    const turn = this.turn(completion.task_id);
    completion.seq = ++turn.lastSeq;
    turn.completion = completion;
    this.remember(turn, completion);
    this.markEnded(completion.task_id);
    return completion;
  }

  /**
   * Sends a coding turn message, or buffers it when the send throws or the
   * turn still has buffered messages (they go first). False for any other
   * message, which the caller handles as before.
   */
  deliver(message: RuntimeMessage): boolean {
    if (!isCodingTurnMessage(message)) {
      return false;
    }
    if (this.outbox.has(message.task_id)) {
      this.outbox.append(message);
    } else {
      try {
        this.options.send(message);
      } catch (error: unknown) {
        this.outbox.append(message);
        this.logger.debug("buffered coding turn message while websocket is unavailable", {
          taskId: message.task_id,
          type: message.type,
          seq: message.seq ?? null,
          error: error instanceof Error ? error.message : String(error)
        });
      }
    }
    if (message.type === "local_task_completed") {
      this.registry.remove(message.task_id);
    }
    return true;
  }

  /** Sends the outbox in order, oldest turn first; stops at the first send that throws. */
  replay(): void {
    let replayed = 0;
    for (const taskId of this.outbox.taskIds()) {
      const sent: CodingTurnMessage[] = [];
      let failed = false;
      for (const message of this.outbox.messages(taskId)) {
        try {
          this.options.send(message);
        } catch (error: unknown) {
          failed = true;
          this.logger.warn("coding outbox replay stopped; the rest waits for the next connection", {
            taskId,
            error: error instanceof Error ? error.message : String(error)
          });
          break;
        }
        sent.push(message);
      }
      this.outbox.removeSent(taskId, sent);
      replayed += sent.length;
      if (failed) break;
    }
    if (replayed > 0) {
      this.logger.info("replayed buffered coding turn messages", { count: replayed });
    }
  }

  /**
   * On start, before connecting: stops a leftover harness that is verifiably
   * the same process, then reports each turn a previous instance left running
   * as interrupted (through the outbox) and forgets it.
   */
  recoverAfterRestart(): Promise<void> {
    this.recovery ??= this.recoverLeftovers();
    return this.recovery;
  }

  /** The coding_agent.* definitions plus coding_agent.reconcile; cancel calls are remembered. */
  toolDefinitions(definitions: ToolDefinition[]): ToolDefinition[] {
    if (!definitions.some(definition => definition.name === "coding_agent.get_status")) {
      return definitions;
    }
    return [
      ...definitions.map(definition => definition.name !== "coding_agent.cancel" ? definition : {
        ...definition,
        handler: (args: JsonObject, context: Parameters<ToolDefinition["handler"]>[1]) => {
          if (typeof args.task_id === "string") this.noteCancelRequested(args.task_id);
          return definition.handler(args, context);
        }
      }),
      {
        name: "coding_agent.reconcile",
        description: "After a reconnect, report which local coding tasks this computer still knows: status, the last message number (seq) it sent, the provider session id and, for a finished task, its completion. Messages after the given last_seq are sent again. For the Clero server's own reconcile after a reconnect only; refused for agent runs.",
        requiresLease: false,
        inputSchema: {
          type: "object",
          additionalProperties: false,
          properties: {
            tasks: {
              type: "array",
              description: `Up to ${MAX_RECONCILE_TASKS} coding tasks, each with the highest seq the caller has recorded.`,
              items: {
                type: "object",
                additionalProperties: false,
                properties: {
                  task_id: { type: "string", description: "Local coding task id returned by coding_agent.start_task." },
                  last_seq: { type: "number", description: "Highest seq recorded for the task; 0 when none." }
                },
                required: ["task_id"]
              }
            }
          },
          required: ["tasks"]
        },
        handler: (args, context) => this.reconcile(args, context)
      }
    ];
  }

  /** Re-sends the events a reconcile answer promised, once the answer itself has been sent. */
  afterToolResult(requestId: string): void {
    const messages = this.pendingResends.get(requestId);
    if (!messages) return;
    this.pendingResends.delete(requestId);
    for (const message of messages) {
      this.deliver(message);
    }
  }

  private async reconcile(args: JsonObject, context: ToolExecutionContext): Promise<JsonObject> {
    // An agent never receives a harness conversation. The server calls this
    // agentless (agent_id and event_run_id null, no task_id), so its context
    // has no agent id, no event run id and the task id falls back to the
    // request id; anything else is a call made for an agent run.
    if (
      context.agentId !== undefined ||
      context.eventRunId !== undefined ||
      (context.taskId !== undefined && context.taskId !== context.requestId)
    ) {
      throw new ToolExecutionError("approval_denied", "coding_agent.reconcile is only for the Clero server's reconnect reconcile and is refused for agent runs.");
    }
    const requestId = context.requestId;
    const requested = args.tasks;
    if (!Array.isArray(requested)) {
      throw new ToolExecutionError("invalid_arguments", "tasks must be an array");
    }
    if (requested.length > MAX_RECONCILE_TASKS) {
      throw new ToolExecutionError("invalid_arguments", `tasks may list at most ${MAX_RECONCILE_TASKS} coding tasks`);
    }
    const answers: JsonObject[] = [];
    const resends: CodingTurnMessage[] = [];
    for (const item of requested) {
      if (!isJsonObject(item) || typeof item.task_id !== "string" || !item.task_id) {
        throw new ToolExecutionError("invalid_arguments", "each task needs a task_id string");
      }
      const taskId = item.task_id;
      const lastSeq = typeof item.last_seq === "number" && Number.isFinite(item.last_seq) ? item.last_seq : 0;
      let status: JsonObject;
      try {
        status = await this.options.getStatus(taskId);
      } catch (error: unknown) {
        if (error instanceof Error && error.message.includes("Unknown coding task")) {
          answers.push({ task_id: taskId, known: false });
          continue;
        }
        throw error;
      }
      const turn = this.turns.get(taskId);
      answers.push({
        task_id: taskId,
        known: true,
        status: typeof status.status === "string" ? status.status : null,
        last_seq: turn?.lastSeq ?? 0,
        provider_session_id: typeof status.provider_session_id === "string" ? status.provider_session_id : null,
        completion: (turn?.completion ?? null) as unknown as JsonValue
      });
      for (const message of turn?.ring ?? []) {
        if (message.type === "local_task_event" && (message.seq ?? 0) > lastSeq) {
          resends.push(message);
        }
      }
    }
    if (resends.length > 0) {
      this.pendingResends.set(requestId, resends);
    }
    return { tasks: answers };
  }

  private async recoverLeftovers(): Promise<void> {
    for (const entry of this.leftovers) {
      if (!this.registry.get(entry.task_id)) continue;
      if (!this.outbox.hasCompletion(entry.task_id)) {
        let processState: LeftoverProcessState = "unverified";
        try {
          processState = await stopLeftoverProcess(entry, { terminateTimeoutMs: this.limits.leftoverTerminateTimeoutMs });
        } catch (error: unknown) {
          this.logger.warn("could not check a leftover coding harness process", { taskId: entry.task_id, error: String(error) });
        }
        this.outbox.append(interruptedCompletion(entry, "daemon_restarted", processState));
        this.logger.info("reporting coding turn interrupted by a daemon restart", {
          taskId: entry.task_id,
          pid: entry.pid,
          process: processState
        });
      }
      this.registry.remove(entry.task_id);
    }
  }

  private turn(taskId: string): TurnState {
    let turn = this.turns.get(taskId);
    if (!turn) {
      turn = { lastSeq: 0, ring: [], completion: null };
      this.turns.set(taskId, turn);
    }
    return turn;
  }

  private remember(turn: TurnState, message: CodingTurnMessage): void {
    turn.ring.push(message);
    if (turn.ring.length > this.limits.ringSize) {
      turn.ring.splice(0, turn.ring.length - this.limits.ringSize);
    }
  }

  private markEnded(taskId: string): void {
    const previous = this.ended.indexOf(taskId);
    if (previous >= 0) this.ended.splice(previous, 1);
    this.ended.push(taskId);
    const ringsFrom = this.ended.length - this.limits.endedTurnRings;
    for (let index = 0; index < ringsFrom; index += 1) {
      const turn = this.turns.get(this.ended[index]!);
      if (turn) turn.ring = [];
    }
    while (this.ended.length > this.limits.endedTurnCompletions) {
      this.turns.delete(this.ended.shift()!);
    }
  }

  private noteCancelRequested(taskId: string): void {
    this.cancelRequested.add(taskId);
    for (const stale of this.cancelRequested) {
      if (this.cancelRequested.size <= MAX_CANCEL_REQUESTS) break;
      this.cancelRequested.delete(stale);
    }
  }

  private syncSession(task: CodingTask): void {
    const entry = this.registry.get(task.task_id);
    if (entry && task.provider_session_id && entry.provider_session_id !== task.provider_session_id) {
      this.registry.update(task.task_id, { provider_session_id: task.provider_session_id });
    }
  }

  private recordStartTime(task: CodingTask): void {
    const pid = task.pid;
    if (!pid) return;
    readProcessStartTime(pid)
      .then(startedAt => {
        const entry = this.registry.get(task.task_id);
        if (startedAt && entry && entry.pid === pid) {
          this.registry.update(task.task_id, { pid_started_at: startedAt });
        }
      })
      .catch(() => undefined);
  }
}

export function isCodingTurnMessage(message: RuntimeMessage): message is CodingTurnMessage {
  return (message.type === "local_task_event" || message.type === "local_task_completed") && message.tool === CODING_TURN_TOOL;
}

function entryFromTask(task: CodingTask): CodingTurnEntry {
  return {
    task_id: task.task_id,
    request_id: task.request_id,
    provider: task.provider,
    pid: task.pid ?? null,
    pid_started_at: null,
    provider_session_id: task.provider_session_id ?? null,
    session_key: task.session_key ?? null,
    cwd: task.cwd,
    worktree_path: null,
    agent_id: task.agent_id ?? null,
    event_run_id: task.event_run_id ?? null,
    local_task_id: task.local_task_id ?? null,
    started_at: task.started_at
  };
}

/** The report for a turn a previous daemon instance left running; no seq (the counter is not persisted). */
export function interruptedCompletion(
  entry: CodingTurnEntry,
  reason: "daemon_restarted" | "daemon_stopped",
  processState: LeftoverProcessState
): LocalTaskCompletedMessage {
  const sessionId = entry.provider_session_id;
  return {
    type: "local_task_completed",
    request_id: entry.request_id,
    tool: CODING_TURN_TOOL,
    agent_id: entry.agent_id,
    event_run_id: entry.event_run_id ?? entry.local_task_id,
    task_id: entry.task_id,
    local_task_id: entry.task_id,
    status: "interrupted",
    result: {
      provider: entry.provider,
      request_id: entry.request_id,
      cwd: entry.cwd,
      provider_session_id: sessionId,
      codex_thread_id: entry.provider === "codex" ? sessionId : null,
      claude_session_id: entry.provider === "claude-code" ? sessionId : null,
      antigravity_conversation_id: entry.provider === "antigravity" ? sessionId : null,
      cursor_chat_id: entry.provider === "cursor" ? sessionId : null,
      final_message: null,
      exit_code: null,
      interrupted_reason: reason,
      process: processState
    }
  };
}
