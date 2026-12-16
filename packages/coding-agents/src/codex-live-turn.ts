import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { isJsonObject, type JsonObject, type JsonValue, type RunTokenUsage } from "@clero-local-agent/protocol";
import { createInterface } from "node:readline";
import { codexLiveTokenUsage } from "./token-usage.ts";

/** A written steer may have reached Codex. Retrying its input ID must not send it again. */
export class UnconfirmedSteerError extends Error {}

/** One stdio app-server process per sidebar run. The same thread and turn ids
 * are used for every steer, including when the thread itself was resumed. */
export class CodexLiveTurn {
  private sequence = 0;
  private readonly pending = new Map<number, { resolve: (value: JsonObject) => void; reject: (error: Error) => void }>();
  private threadId = "";
  private turnId = "";
  private ended = false;
  private startup?: Promise<void>;
  failed = false;

  private readonly child: ChildProcessWithoutNullStreams;
  private readonly event: (event: JsonObject) => void;
  private readonly reportTokens?: (usage: RunTokenUsage) => void;
  /** The thread's latest running total, reported once when the turn ends. */
  private tokens?: RunTokenUsage;

  constructor(child: ChildProcessWithoutNullStreams, event: (event: JsonObject) => void, reportTokens?: (usage: RunTokenUsage) => void) {
    this.child = child;
    this.event = event;
    this.reportTokens = reportTokens;
    createInterface({ input: child.stdout }).on("line", line => this.receive(line));
    child.once("error", error => this.finish(error));
    child.once("close", () => this.finish(new Error("Codex closed its input channel.")));
    child.stdin.on("error", error => this.finish(error));
  }

  start(params: JsonObject, previousThread: string | undefined, input: JsonValue[], effort?: string) {
    this.startup = this.initialize(params, previousThread, input, effort);
  }

  private async initialize(params: JsonObject, previousThread: string | undefined, input: JsonValue[], effort?: string) {
    try {
      await this.request("initialize", { clientInfo: { name: "clero", title: "Clero", version: "1" }, capabilities: null });
      this.write({ method: "initialized" });
      const thread = previousThread
        ? await this.request("thread/resume", { ...params, threadId: previousThread, excludeTurns: true })
        : await this.request("thread/start", params);
      if (!isJsonObject(thread.thread) || typeof thread.thread.id !== "string") throw new Error("Missing Codex thread id.");
      this.threadId = thread.thread.id;
      this.event({ type: "thread.started", thread_id: this.threadId });
      const started = await this.request("turn/start", { threadId: this.threadId, input, ...(effort ? { effort } : {}) });
      if (!isJsonObject(started.turn) || typeof started.turn.id !== "string") throw new Error("Missing Codex turn id.");
      this.turnId = started.turn.id;
    } catch (error) {
      if (!this.ended) this.finish(error instanceof Error ? error : new Error(String(error)));
    }
  }

  async send(input: JsonValue[]) {
    await this.startup;
    if (this.ended || !this.turnId) throw new Error("This Codex turn is no longer accepting input.");
    const result = await this.request("turn/steer", { threadId: this.threadId, expectedTurnId: this.turnId, input });
    if (result.turnId !== this.turnId) throw new UnconfirmedSteerError("Codex did not confirm this message for the current turn.");
  }

  private request(method: string, params: JsonObject): Promise<JsonObject> {
    if (this.ended) return Promise.reject(new Error("This Codex turn has ended."));
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        const message = "Codex did not confirm " + method + " in time.";
        reject(method === "turn/steer" ? new UnconfirmedSteerError(message) : new Error(message));
      }, 30000);
      this.pending.set(id, {
        resolve: result => { clearTimeout(timer); resolve(result); },
        reject: error => { clearTimeout(timer); reject(error); }
      });
      this.write({ id, method, params });
    });
  }

  private write(message: JsonObject) {
    if (!this.child.stdin.writableEnded) this.child.stdin.write(JSON.stringify(message) + "\n");
  }

  private receive(line: string) {
    let value: unknown;
    try { value = JSON.parse(line); } catch { return; }
    if (this.ended || !isJsonObject(value)) return;
    if (typeof value.method === "string" && value.id != null) {
      // The thread runs with the approved local sandbox and approvalPolicy
      // never. Unsupported server requests must receive a response.
      this.write({ id: value.id, error: { code: -32601, message: "Unsupported client request" } });
      return;
    }
    if (typeof value.id === "number") {
      const reply = this.pending.get(value.id);
      if (!reply) return;
      this.pending.delete(value.id);
      if (isJsonObject(value.error)) reply.reject(new Error(String(value.error.message || "Codex refused the request.")));
      else reply.resolve(isJsonObject(value.result) ? value.result : {});
      return;
    }
    const params = value.params;
    if (!isJsonObject(params) || params.threadId !== this.threadId) return;
    if (value.method === "thread/tokenUsage/updated" && (!this.turnId || params.turnId === this.turnId)) {
      this.tokens = codexLiveTokenUsage(params) ?? this.tokens;
      return;
    }
    if (value.method === "turn/started" && isJsonObject(params.turn) && typeof params.turn.id === "string") {
      this.turnId = params.turn.id;
      this.event({ type: "turn.started" });
    }
    if ((value.method === "item/started" || value.method === "item/completed") && isJsonObject(params.item)) {
      const item = params.item;
      if (item.type === "userMessage") return;
      const type = item.type === "collabAgentToolCall" ? "collab_tool_call" : snakeCase(String(item.type));
      const normalized: JsonObject = { ...item, type };
      if (item.aggregatedOutput != null) normalized.output = item.aggregatedOutput;
      if (type === "collab_tool_call") {
        normalized.tool = snakeCase(String(item.tool));
        normalized.receiver_thread_ids = item.receiverThreadIds ?? [];
        normalized.agents_states = item.agentsStates ?? {};
      }
      this.event({ type: value.method === "item/started" ? "item.started" : "item.completed", item: normalized });
    }
    if (value.method === "turn/completed" && isJsonObject(params.turn) && (!this.turnId || this.turnId === params.turn.id)) {
      const error = params.turn.error;
      if (params.turn.status === "completed") this.finish();
      else this.finish(new Error(isJsonObject(error) ? String(error.message) : "Codex ended the turn before it finished."));
    }
  }

  private finish(error?: Error) {
    if (this.ended) return;
    this.ended = true;
    this.failed = Boolean(error);
    if (this.tokens) this.reportTokens?.(this.tokens);
    this.event(error ? { type: "turn.failed", error: { message: error.message } } : { type: "turn.completed" });
    for (const reply of this.pending.values()) reply.reject(error ?? new Error("This Codex turn has ended."));
    this.pending.clear();
    this.child.stdin.end();
  }
}

function snakeCase(value: string) {
  return value.replace(/[A-Z]/g, letter => "_" + letter.toLowerCase());
}
