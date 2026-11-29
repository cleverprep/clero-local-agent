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
  /** A completion sent but never confirmed is dropped after this long. */
  completionRetentionMs: number;
  /** A completion handed to the socket this many times without a confirmation is dropped. */
  completionMaxSends: number;
};

export const DEFAULT_CODING_OUTBOX_LIMITS: CodingOutboxLimits = {
  eventsPerTurn: 200,
  bytesPerTurn: 2 * 1024 * 1024,
  totalBytes: 20 * 1024 * 1024,
  completionRetentionMs: 7 * 24 * 60 * 60 * 1_000,
  completionMaxSends: 5
};

type OutboxItem = {
  message: CodingTurnMessage;
  bufferedAt: number;
  /** Set once a completion was handed to the socket; events are removed instead. */
  sentAt: number | null;
  /** How many times a completion was handed to the socket (sends that threw do not count). */
  sends: number;
  line: string;
  bytes: number;
};

type OutboxTurn = {
  taskId: string;
  file: string | null;
  items: OutboxItem[];
  bytes: number;
};

/**
 * Coding turn messages not yet delivered, one JSON line per message and one
 * file per turn under `<stateDirectory>/coding-outbox/`: events that could
 * not be sent, and every completion until the server confirms it (marked
 * sent, with a send count, once handed to the socket). Memory holds the same content and is what
 * replay reads; the files carry it across a restart. Without a state
 * directory nothing is written.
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

  /** True while the turn has a message that was never handed to the socket. */
  hasUnsent(taskId: string): boolean {
    return this.turns.get(taskId)?.items.some(item => item.sentAt === null) ?? false;
  }

  hasCompletion(taskId: string): boolean {
    return this.completion(taskId) !== null;
  }

  completion(taskId: string): LocalTaskCompletedMessage | null {
    const item = this.turns.get(taskId)?.items.find(candidate => isCompletion(candidate.message));
    return item ? item.message as LocalTaskCompletedMessage : null;
  }

  /** Task ids, the turn buffered first coming first. */
  taskIds(): string[] {
    return [...this.turns.keys()];
  }

  /** A turn's messages in replay order: by seq, a message without seq last. */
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
    const item = outboxItem(message, Date.now(), null, 0);
    turn.items.push(item);
    turn.bytes += item.bytes;
    this.totalBytes += item.bytes;

    const trimmed = this.enforceLimits(turn);
    // A trimmed turn is rewritten whole, the new line included.
    if (!trimmed.has(turn)) {
      this.appendLine(turn, item.line);
    }
    for (const changed of trimmed) {
      this.rewrite(changed);
    }
  }

  /** After sends that returned: events leave the outbox, completions stay marked sent. */
  settleSent(taskId: string, sent: CodingTurnMessage[]): void {
    const turn = this.turns.get(taskId);
    if (!turn || sent.length === 0) {
      return;
    }
    const done = new Set(sent);
    const now = Date.now();
    const kept: OutboxItem[] = [];
    for (const item of turn.items) {
      if (!done.has(item.message)) {
        kept.push(item);
      } else if (isCompletion(item.message)) {
        kept.push(outboxItem(item.message, item.bufferedAt, item.sentAt ?? now, item.sends + 1));
      }
    }
    this.replaceItems(turn, kept);
  }

  /** Forgets a turn's completion: confirmed by the server, refused by it, or expired. */
  removeCompletion(taskId: string): boolean {
    const turn = this.turns.get(taskId);
    if (!turn || !turn.items.some(item => isCompletion(item.message))) {
      return false;
    }
    this.replaceItems(turn, turn.items.filter(item => !isCompletion(item.message)));
    return true;
  }

  /** Drops completions never confirmed: sent the maximum number of times, or sent and older than the retention. */
  dropExpiredCompletions(now = Date.now()): { taskId: string; reason: "max_sends" | "retention" }[] {
    const expired: { taskId: string; reason: "max_sends" | "retention" }[] = [];
    for (const turn of [...this.turns.values()]) {
      const item = turn.items.find(candidate => isCompletion(candidate.message));
      if (!item) continue;
      const reason = item.sends >= this.limits.completionMaxSends
        ? "max_sends"
        : item.sentAt !== null && now - item.bufferedAt > this.limits.completionRetentionMs ? "retention" : null;
      if (reason) {
        expired.push({ taskId: turn.taskId, reason });
        this.removeCompletion(turn.taskId);
      }
    }
    return expired;
  }

  private replaceItems(turn: OutboxTurn, items: OutboxItem[]): void {
    const bytes = items.reduce((total, item) => total + item.bytes, 0);
    this.totalBytes += bytes - turn.bytes;
    turn.items = items;
    turn.bytes = bytes;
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
        const stored = parseStoredLine(raw);
        if (!stored) continue;
        const message = stored.message;
        let turn = this.turns.get(message.task_id);
        if (!turn) {
          turn = { taskId: message.task_id, file, items: [], bytes: 0 };
          this.turns.set(message.task_id, turn);
        }
        if (turn.file === file) owned = true;
        else merged.add(turn);
        if (isDuplicate(turn, message)) continue;
        const item = outboxItem(message, stored.bufferedAt, stored.sentAt, stored.sends);
        turn.items.push(item);
        turn.bytes += item.bytes;
        this.totalBytes += item.bytes;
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

function outboxItem(message: CodingTurnMessage, bufferedAt: number, sentAt: number | null, sends: number): OutboxItem {
  const line = `${JSON.stringify({ buffered_at: bufferedAt, sent_at: sentAt, sends, message })}\n`;
  return { message, bufferedAt, sentAt, sends, line, bytes: Buffer.byteLength(line) };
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

/** Strictly by seq, whatever the type (an event may follow its completion); no seq goes last. */
function orderedItems(items: OutboxItem[]): OutboxItem[] {
  return [...items].sort((left, right) => (left.message.seq ?? Number.MAX_SAFE_INTEGER) - (right.message.seq ?? Number.MAX_SAFE_INTEGER));
}

function parseStoredLine(raw: string): { message: CodingTurnMessage; bufferedAt: number; sentAt: number | null; sends: number } | null {
  if (!raw.trim()) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== "object" || value === null) return null;
    const stored = value as { buffered_at?: unknown; sent_at?: unknown; sends?: unknown; message?: unknown };
    const message = stored.message as { type?: unknown; task_id?: unknown } | undefined;
    if (
      typeof message === "object" && message !== null &&
      (message.type === "local_task_event" || message.type === "local_task_completed") &&
      typeof message.task_id === "string"
    ) {
      return {
        message: message as CodingTurnMessage,
        bufferedAt: typeof stored.buffered_at === "number" ? stored.buffered_at : Date.now(),
        sentAt: typeof stored.sent_at === "number" ? stored.sent_at : null,
        sends: typeof stored.sends === "number" && Number.isSafeInteger(stored.sends) && stored.sends >= 0
          ? stored.sends
          : typeof stored.sent_at === "number" ? 1 : 0
      };
    }
  } catch {
    // A line cut short by a crash.
  }
  return null;
}
