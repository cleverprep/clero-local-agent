import { appendFileSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { LocalTaskCompletedMessage, LocalTaskEventMessage } from "@clero-local-agent/protocol";
import type { Logger } from "./logger.ts";

export const CODING_OUTBOX_DIRECTORY = "coding-outbox";

export type CodingTurnMessage = LocalTaskEventMessage | LocalTaskCompletedMessage;

export type CodingOutboxLimits = {
  /** Newest event messages kept per turn. */
  eventsPerTurn: number;
  /** Bytes kept per turn (its completion included). */
  bytesPerTurn: number;
  /** Bytes kept across all turns; the oldest turns' events go first. */
  totalBytes: number;
};

export const DEFAULT_CODING_OUTBOX_LIMITS: CodingOutboxLimits = {
  eventsPerTurn: 200,
  bytesPerTurn: 2 * 1024 * 1024,
  totalBytes: 20 * 1024 * 1024
};

type OutboxItem = { message: CodingTurnMessage; line: string; bytes: number };

type OutboxTurn = {
  taskId: string;
  file: string | null;
  items: OutboxItem[];
  bytes: number;
};

/**
 * Coding turn messages that could not be sent, one JSON line per message and
 * one file per turn under `<stateDirectory>/coding-outbox/`. Memory holds the
 * same content and is what replay reads; the files carry it across a
 * restart. Without a state directory nothing is written.
 */
export class CodingTurnOutbox {
  private readonly turns = new Map<string, OutboxTurn>();
  private readonly directory: string | null;
  private readonly limits: CodingOutboxLimits;
  private readonly logger: Logger;
  private totalBytes = 0;

  constructor(stateDirectory: string | undefined, limits: CodingOutboxLimits, logger: Logger) {
    this.directory = stateDirectory ? path.join(stateDirectory, CODING_OUTBOX_DIRECTORY) : null;
    this.limits = limits;
    this.logger = logger;
    this.load();
  }

  has(taskId: string): boolean {
    return this.turns.has(taskId);
  }

  hasCompletion(taskId: string): boolean {
    return this.turns.get(taskId)?.items.some(item => isCompletion(item.message)) ?? false;
  }

  /** Task ids, the turn buffered first coming first. */
  taskIds(): string[] {
    return [...this.turns.keys()];
  }

  /** A turn's messages in replay order: events by seq, then the completion. */
  messages(taskId: string): CodingTurnMessage[] {
    return orderedItems(this.turns.get(taskId)?.items ?? []).map(item => item.message);
  }

  append(message: CodingTurnMessage): void {
    let turn = this.turns.get(message.task_id);
    if (turn && isDuplicate(turn, message)) {
      return;
    }
    if (!turn) {
      turn = { taskId: message.task_id, file: this.newTurnFile(message.task_id), items: [], bytes: 0 };
      this.turns.set(message.task_id, turn);
    }
    const line = `${JSON.stringify(message)}\n`;
    const item = { message, line, bytes: Buffer.byteLength(line) };
    turn.items.push(item);
    turn.bytes += item.bytes;
    this.totalBytes += item.bytes;

    const trimmed = this.enforceLimits(turn);
    // A trimmed turn is rewritten whole, the new line included.
    if (!trimmed.has(turn)) {
      this.appendLine(turn, line);
    }
    for (const changed of trimmed) {
      this.rewrite(changed);
    }
  }

  /** Drops messages whose send returned; the rest stays for the next connection. */
  removeSent(taskId: string, sent: CodingTurnMessage[]): void {
    const turn = this.turns.get(taskId);
    if (!turn || sent.length === 0) {
      return;
    }
    const done = new Set(sent);
    const kept = turn.items.filter(item => !done.has(item.message));
    const removedBytes = turn.items.reduce((total, item) => total + (done.has(item.message) ? item.bytes : 0), 0);
    turn.items = kept;
    turn.bytes -= removedBytes;
    this.totalBytes -= removedBytes;
    this.rewrite(turn);
  }

  /**
   * Per turn: the newest events up to the count and byte bounds; across turns:
   * the total bound, dropping the oldest turns' events first. Completions stay.
   * Trimming goes a tenth below the bound, so a long offline period does not
   * rewrite a full file for every new event.
   */
  private enforceLimits(turn: OutboxTurn): Set<OutboxTurn> {
    const changed = new Set<OutboxTurn>();
    if (eventCount(turn) > this.limits.eventsPerTurn || turn.bytes > this.limits.bytesPerTurn) {
      const events = belowBound(this.limits.eventsPerTurn);
      const bytes = belowBound(this.limits.bytesPerTurn);
      while ((eventCount(turn) > events || turn.bytes > bytes) && this.dropOldestEvent(turn)) {
        changed.add(turn);
      }
    }
    if (this.totalBytes > this.limits.totalBytes) {
      const bytes = belowBound(this.limits.totalBytes);
      for (const oldest of this.turns.values()) {
        while (this.totalBytes > bytes && this.dropOldestEvent(oldest)) {
          changed.add(oldest);
        }
        if (this.totalBytes <= bytes) break;
      }
    }
    return changed;
  }

  private dropOldestEvent(turn: OutboxTurn): boolean {
    const oldest = orderedItems(turn.items).find(item => !isCompletion(item.message));
    if (!oldest) {
      return false;
    }
    turn.items.splice(turn.items.indexOf(oldest), 1);
    turn.bytes -= oldest.bytes;
    this.totalBytes -= oldest.bytes;
    return true;
  }

  private newTurnFile(taskId: string): string | null {
    if (!this.directory) {
      return null;
    }
    const safeId = taskId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 120);
    return path.join(this.directory, `${String(Date.now()).padStart(13, "0")}-${safeId}.jsonl`);
  }

  private appendLine(turn: OutboxTurn, line: string): void {
    if (!turn.file) return;
    try {
      this.ensureDirectory();
      appendFileSync(turn.file, line, { mode: 0o600 });
    } catch (error: unknown) {
      this.logger.warn("failed to write coding outbox", { path: turn.file, error: String(error) });
    }
  }

  private rewrite(turn: OutboxTurn): void {
    if (turn.items.length === 0) {
      this.turns.delete(turn.taskId);
    }
    if (!turn.file) return;
    try {
      if (turn.items.length === 0) {
        rmSync(turn.file, { force: true });
        return;
      }
      this.ensureDirectory();
      const temporary = `${turn.file}.tmp`;
      writeFileSync(temporary, orderedItems(turn.items).map(item => item.line).join(""), { mode: 0o600 });
      renameSync(temporary, turn.file);
    } catch (error: unknown) {
      this.logger.warn("failed to rewrite coding outbox", { path: turn.file, error: String(error) });
    }
  }

  private ensureDirectory(): void {
    if (this.directory) {
      mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    }
  }

  private load(): void {
    if (!this.directory) return;
    let names: string[];
    try {
      names = readdirSync(this.directory).sort();
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        this.logger.warn("failed to read coding outbox", { path: this.directory, error: String(error) });
      }
      return;
    }
    // Lines of one turn found in a later file are merged into its first file.
    const merged = new Set<OutboxTurn>();
    for (const name of names) {
      const file = path.join(this.directory, name);
      if (name.endsWith(".tmp")) {
        rmSync(file, { force: true });
        continue;
      }
      if (!name.endsWith(".jsonl")) continue;
      let content: string;
      try {
        content = readFileSync(file, "utf8");
      } catch {
        continue;
      }
      let owned = false;
      for (const raw of content.split("\n")) {
        const message = parseTurnMessage(raw);
        if (!message) continue;
        let turn = this.turns.get(message.task_id);
        if (!turn) {
          turn = { taskId: message.task_id, file, items: [], bytes: 0 };
          this.turns.set(message.task_id, turn);
        }
        if (turn.file === file) owned = true;
        else merged.add(turn);
        if (isDuplicate(turn, message)) continue;
        const line = `${JSON.stringify(message)}\n`;
        const bytes = Buffer.byteLength(line);
        turn.items.push({ message, line, bytes });
        turn.bytes += bytes;
        this.totalBytes += bytes;
      }
      if (!owned) {
        rmSync(file, { force: true });
      }
    }
    for (const turn of merged) {
      this.rewrite(turn);
    }
  }
}

function belowBound(limit: number): number {
  return limit - Math.floor(limit / 10);
}

function eventCount(turn: OutboxTurn): number {
  return turn.items.reduce((count, item) => count + (isCompletion(item.message) ? 0 : 1), 0);
}

function isCompletion(message: CodingTurnMessage): message is LocalTaskCompletedMessage {
  return message.type === "local_task_completed";
}

function isDuplicate(turn: OutboxTurn, message: CodingTurnMessage): boolean {
  if (isCompletion(message)) {
    return turn.items.some(item => isCompletion(item.message));
  }
  return message.seq !== undefined && turn.items.some(item => !isCompletion(item.message) && item.message.seq === message.seq);
}

function orderedItems(items: OutboxItem[]): OutboxItem[] {
  const events = items.filter(item => !isCompletion(item.message));
  const completions = items.filter(item => isCompletion(item.message));
  events.sort((left, right) => (left.message.seq ?? Number.MAX_SAFE_INTEGER) - (right.message.seq ?? Number.MAX_SAFE_INTEGER));
  return [...events, ...completions];
}

function parseTurnMessage(raw: string): CodingTurnMessage | null {
  if (!raw.trim()) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (
      typeof value === "object" && value !== null &&
      ((value as { type?: unknown }).type === "local_task_event" || (value as { type?: unknown }).type === "local_task_completed") &&
      typeof (value as { task_id?: unknown }).task_id === "string"
    ) {
      return value as CodingTurnMessage;
    }
  } catch {
    // A line cut short by a crash.
  }
  return null;
}
