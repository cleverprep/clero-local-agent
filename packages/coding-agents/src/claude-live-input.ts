import type { Writable } from "node:stream";
import { isJsonObject, type JsonObject } from "@clero-local-agent/protocol";
import type { CodingTaskAction } from "./index.ts";

// A result (including an API error) and the next turn's init can arrive
// in separate reads. Give the CLI time to start that turn before sending EOF.
const IDLE_SETTLE_MS = 500;

/** One stream-json writer for the lifetime of a Claude sidebar run. */
export class ClaudeLiveInput {
  private readonly pending = new Set<string>();
  private tracksCommands = false;
  private readonly started = new Map<string, string | undefined>();
  private readonly retiredRuns = new Map<string, Set<string>>();
  private readonly pendingMessages = new Map<string, { sawStart: boolean }>();
  private readonly roster = new Set<string>();
  private unnamedWork = false;
  private wakeupAt?: number;
  private idle?: ReturnType<typeof setTimeout>;
  private readonly input: Writable;

  constructor(input: Writable, firstCommand: string) {
    this.input = input;
    this.pending.add(firstCommand);
  }

  async send(uuid: string, message: string): Promise<void> {
    this.cancelIdle();
    this.pending.add(uuid);
    try {
      await new Promise<void>((resolve, reject) => this.input.write(message, error => error ? reject(error) : resolve()));
    } catch (error) {
      this.pending.delete(uuid);
      throw error;
    }
  }

  cancelIdle(): void {
    clearTimeout(this.idle);
    this.idle = undefined;
  }

  /** Only top-level frames belong to this writer. A child has its own results and task list. */
  observe(event: JsonObject, actions: CodingTaskAction[], failed: boolean): void {
    if (!this.input.writable || this.input.writableEnded) return;
    if (event.type === "command_lifecycle") {
      if (event.state === "started") {
        this.cancelIdle();
        if (event.wakeup_source === "loop_wakeup" && event.scheduled_for === this.wakeupAt) {
          this.wakeupAt = undefined;
        }
      }
      if (typeof event.command_uuid === "string" && (event.state === "started" || event.state === "completed") &&
          this.pending.delete(event.command_uuid)) {
        this.tracksCommands = true;
      }
    }
    if (event.type === "system") this.observeSystem(event);
    if (event.type === "assistant" || event.type === "user") this.cancelIdle();
    if (event.type === "assistant" || event.type === "tool_use") this.observeMessages(event);

    const result = event.tool_use_result;
    if (isJsonObject(result)) {
      // Bash can be backgrounded during execution. Its tool result still
      // identifies the job even when no task_started frame was delivered.
      if (typeof result.backgroundTaskId === "string") this.start(result.backgroundTaskId);
      if (result.status === "async_launched" && typeof result.agentId === "string") this.start(result.agentId);
      if (result.success === true && typeof result.resumedAgentId === "string") {
        this.resume(result.resumedAgentId);
      }
      if (typeof result.task_id === "string" && actions.some(a => a.name === "TaskStop" && a.success)) {
        this.finish(result.task_id);
      }
      if (actions.some(a => a.name === "ScheduleWakeup" && a.success)) {
        if (result.stopped === true) this.wakeupAt = undefined;
        else if (typeof result.scheduledFor === "number" && result.scheduledFor > 0) this.wakeupAt = result.scheduledFor;
      }
    }

    if (event.type !== "result") return;
    this.pendingMessages.clear();
    this.cancelIdle();
    // Claude can discard queued prompts and leave stale task snapshots on failure.
    // Don't wait indefinitely for those, but let renewed activity cancel idle
    // shutdown just as it would after a successful result.
    if (!failed && this.tracksCommands && this.pending.size) return;
    this.pending.clear();
    if (!failed && (this.wakeupAt || this.started.size || this.roster.size || this.unnamedWork)) return;
    this.idle = setTimeout(() => {
      this.idle = undefined;
      if (this.input.writable && !this.input.writableEnded) this.input.end();
    }, IDLE_SETTLE_MS);
    this.idle.unref();
  }

  private observeMessages(event: JsonObject): void {
    const content = isJsonObject(event.message) ? event.message.content : event.content;
    for (const block of Array.isArray(content) ? content : [event]) {
      if (!isJsonObject(block) || block.type !== "tool_use" || block.name !== "SendMessage" || !isJsonObject(block.input)) continue;
      const id = block.input.to ?? block.input.recipient;
      if (typeof id === "string") this.pendingMessages.set(id, { sawStart: false });
    }
  }

  private resume(id: string): void {
    const message = this.pendingMessages.get(id);
    this.pendingMessages.delete(id);
    // The new run may have started (and even finished) before SendMessage returned.
    if (message?.sawStart) return;
    const previous = this.started.get(id);
    if (previous) this.retire(id, previous);
    // Keep the worker live even if Claude never reports its new run ID.
    this.started.set(id, undefined);
    this.cancelIdle();
  }

  private observeSystem(event: JsonObject): void {
    if (event.subtype === "init" || (event.subtype === "session_state_changed" && event.state !== "idle")) {
      this.cancelIdle();
    }
    // Snapshots can be incomplete while a worker finishes or resumes. They
    // replace only previous snapshots, never an independently observed start.
    if (event.subtype === "background_tasks_changed" && Array.isArray(event.tasks)) {
      this.roster.clear();
      this.unnamedWork = false;
      for (const task of event.tasks) {
        if (!isJsonObject(task) || typeof task.task_id !== "string") this.unnamedWork = true;
        else if (!this.isRetired(task.task_id, task.run_id)) this.roster.add(task.task_id);
      }
      if (this.roster.size || this.unnamedWork) this.cancelIdle();
    }
    const id = event.task_id;
    if (typeof id !== "string") return;
    const run = typeof event.run_id === "string" ? event.run_id : undefined;
    if (this.isRetired(id, run)) return;
    if (event.subtype === "task_started" && (event.is_backgrounded === true ||
        (event.is_backgrounded !== false && event.task_type === "local_bash"))) {
      this.start(id, run);
    } else if (event.subtype === "task_notification") {
      this.finish(id, run);
    } else if (event.subtype === "task_updated" && isJsonObject(event.patch)) {
      const { status, is_backgrounded } = event.patch;
      if (status === "completed" || status === "failed" || status === "stopped" || status === "killed") this.finish(id, run);
      else if (is_backgrounded === true) this.start(id, run);
    }
  }

  private start(id: string, run?: string): void {
    this.cancelIdle();
    const current = this.started.get(id);
    const message = this.pendingMessages.get(id);
    if (message && run && run !== current) message.sawStart = true;
    if (current && run && current !== run) this.retire(id, current);
    this.started.set(id, run ?? current);
  }

  private isRetired(id: string, run: unknown): boolean {
    return typeof run === "string" && this.retiredRuns.get(id)?.has(run) === true;
  }

  private retire(id: string, run: string): void {
    const retired = this.retiredRuns.get(id) ?? new Set<string>();
    retired.add(run);
    this.retiredRuns.set(id, retired);
  }

  private finish(id: string, run?: string): void {
    // A resumed agent can reuse a task ID before the old run's notification.
    const current = this.started.get(id);
    if (run && current && current !== run) return;
    const finished = current ?? run;
    if (finished) this.retire(id, finished);
    this.started.delete(id);
    this.roster.delete(id);
  }
}
