import { execFile, execFileSync, spawn } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { Logger } from "./logger.ts";

export const CODING_TURNS_FILE = "coding-turns.json";
export const CODING_STATE_OWNER_FILE = "owner.json";

/** One running coding turn, as kept in `<stateDirectory>/coding-turns.json`. */
export type CodingTurnEntry = {
  task_id: string;
  request_id: string;
  provider: string;
  pid: number | null;
  pid_started_at: string | null;
  provider_session_id: string | null;
  session_key: string | null;
  cwd: string;
  /** The Clero-managed git worktree the turn runs in, null when it runs in the person's own folder. */
  worktree_path: string | null;
  agent_id: string | null;
  event_run_id: string | null;
  local_task_id: string | null;
  started_at: string;
};

/** What became of a leftover turn's process: already gone, stopped by us, or alive and not provably ours. */
export type LeftoverProcessState = "gone" | "stopped" | "unverified";

/**
 * Running coding turns, written atomically on every change so the next
 * daemon start can report (and stop) what a crash left behind. Without a
 * state directory it only lives in memory.
 */
export class CodingTurnRegistry {
  private readonly entries = new Map<string, CodingTurnEntry>();
  private readonly filePath: string | null;
  private readonly logger: Logger;

  constructor(stateDirectory: string | undefined, logger: Logger) {
    this.filePath = stateDirectory ? path.join(stateDirectory, CODING_TURNS_FILE) : null;
    this.logger = logger;
  }

  /** Reads what a previous daemon instance left; replaces the in-memory entries. */
  load(): CodingTurnEntry[] {
    this.entries.clear();
    if (!this.filePath) {
      return [];
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.filePath, "utf8"));
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        this.logger.warn("ignored unreadable coding turn registry", { path: this.filePath, error: String(error) });
      }
      return [];
    }
    const turns = isRecord(parsed) && Array.isArray(parsed.turns) ? parsed.turns : [];
    for (const turn of turns) {
      if (isRecord(turn) && typeof turn.task_id === "string" && turn.task_id) {
        this.entries.set(turn.task_id, normalizeEntry(turn));
      }
    }
    return [...this.entries.values()];
  }

  get(taskId: string): CodingTurnEntry | undefined {
    return this.entries.get(taskId);
  }

  list(): CodingTurnEntry[] {
    return [...this.entries.values()];
  }

  add(entry: CodingTurnEntry): void {
    this.entries.set(entry.task_id, entry);
    this.save();
  }

  update(taskId: string, changes: Partial<CodingTurnEntry>): void {
    const entry = this.entries.get(taskId);
    if (!entry) {
      return;
    }
    this.entries.set(taskId, { ...entry, ...changes });
    this.save();
  }

  remove(taskId: string): void {
    if (this.entries.delete(taskId)) {
      this.save();
    }
  }

  private save(): void {
    if (!this.filePath) {
      return;
    }
    try {
      mkdirSync(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
      const temporary = `${this.filePath}.${process.pid}.tmp`;
      writeFileSync(temporary, `${JSON.stringify({ version: 1, turns: [...this.entries.values()] }, null, 2)}\n`, { mode: 0o600 });
      renameSync(temporary, this.filePath);
    } catch (error: unknown) {
      this.logger.warn("failed to save coding turn registry", { path: this.filePath, error: String(error) });
    }
  }
}

function normalizeEntry(turn: Record<string, unknown>): CodingTurnEntry {
  return {
    task_id: String(turn.task_id),
    request_id: stringOr(turn.request_id, ""),
    provider: stringOr(turn.provider, ""),
    pid: typeof turn.pid === "number" && Number.isSafeInteger(turn.pid) && turn.pid > 0 ? turn.pid : null,
    pid_started_at: stringOr(turn.pid_started_at, null),
    provider_session_id: stringOr(turn.provider_session_id, null),
    session_key: stringOr(turn.session_key, null),
    cwd: stringOr(turn.cwd, ""),
    worktree_path: stringOr(turn.worktree_path, null),
    agent_id: stringOr(turn.agent_id, null),
    event_run_id: stringOr(turn.event_run_id, null),
    local_task_id: stringOr(turn.local_task_id, null),
    started_at: stringOr(turn.started_at, "")
  };
}

function stringOr<T extends string | null>(value: unknown, fallback: T): string | T {
  return typeof value === "string" ? value : fallback;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The process start time as the OS reports it, used to recognise a process
 * again after a restart (pids are reused). Null when it cannot be read.
 */
export async function readProcessStartTime(pid: number): Promise<string | null> {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return null;
  }
  if (process.platform === "linux") {
    try {
      const ticks = procStartTicks(await readFile(`/proc/${pid}/stat`, "utf8"));
      if (ticks) return ticks;
    } catch {
      return null;
    }
  }
  const query = startTimeQuery(pid);
  const output = await runQuietly(query.command, query.args, query.env);
  return output ? query.format(output) : null;
}

/** readProcessStartTime, blocking: for the one check a daemon makes before it uses its state. */
export function readProcessStartTimeSync(pid: number): string | null {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return null;
  }
  if (process.platform === "linux") {
    try {
      const ticks = procStartTicks(readFileSync(`/proc/${pid}/stat`, "utf8"));
      if (ticks) return ticks;
    } catch {
      return null;
    }
  }
  const query = startTimeQuery(pid);
  try {
    const output = String(execFileSync(query.command, query.args, {
      env: { ...process.env, ...query.env },
      timeout: 5_000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"]
    })).trim();
    return output ? query.format(output) : null;
  } catch {
    return null;
  }
}

function procStartTicks(stat: string): string | null {
  // Field 22 (starttime, clock ticks since boot); the name in field 2 may hold spaces.
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  const ticks = fields[19];
  return ticks && /^\d+$/.test(ticks) ? `proc:${ticks}` : null;
}

function startTimeQuery(pid: number): { command: string; args: string[]; env: NodeJS.ProcessEnv; format: (output: string) => string } {
  if (process.platform === "win32") {
    return {
      command: "powershell.exe",
      args: ["-NoProfile", "-NonInteractive", "-Command", `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o')`],
      env: {},
      format: output => `win:${output}`
    };
  }
  // Fixed locale and zone so the text compares equal across runs.
  return {
    command: "ps",
    args: ["-o", "lstart=", "-p", String(pid)],
    env: { LC_ALL: "C", TZ: "UTC" },
    format: output => `ps:${output.replace(/\s+/g, " ")}`
  };
}

/**
 * The daemon process that uses a state directory, kept in its `owner.json`.
 * pid_started_at is null for the moment between writing the record and
 * reading the daemon's own start time.
 */
export type CodingStateOwner = { pid: number; pid_started_at: string | null; taken_at: string };

export function readCodingStateOwner(directory: string): CodingStateOwner | null {
  try {
    const value: unknown = JSON.parse(readFileSync(path.join(directory, CODING_STATE_OWNER_FILE), "utf8"));
    if (!isRecord(value) || typeof value.pid !== "number" || !Number.isSafeInteger(value.pid) || value.pid <= 0) return null;
    return {
      pid: value.pid,
      pid_started_at: typeof value.pid_started_at === "string" ? value.pid_started_at : null,
      taken_at: typeof value.taken_at === "string" ? value.taken_at : ""
    };
  } catch {
    return null;
  }
}

export function writeCodingStateOwner(directory: string, owner: CodingStateOwner): void {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const filePath = path.join(directory, CODING_STATE_OWNER_FILE);
  const temporary = `${filePath}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(owner)}\n`, { mode: 0o600 });
  renameSync(temporary, filePath);
}

/**
 * Whether the recorded owner may still be running: its pid is alive and is
 * not this process, and its start time matches or cannot be read (when in
 * doubt, the state is left alone).
 */
export async function codingStateOwnerAlive(
  owner: CodingStateOwner | null,
  readStartTime: (pid: number) => Promise<string | null> = readProcessStartTime
): Promise<boolean> {
  if (!owner || owner.pid === process.pid || !isProcessAlive(owner.pid)) return false;
  if (!owner.pid_started_at) return true;
  const startedAt = await readStartTime(owner.pid);
  return startedAt === null ? isProcessAlive(owner.pid) : startedAt === owner.pid_started_at;
}

/** codingStateOwnerAlive, blocking. The start time is read only when the pid is alive. */
export function codingStateOwnerAliveSync(owner: CodingStateOwner | null): boolean {
  if (!owner || owner.pid === process.pid || !isProcessAlive(owner.pid)) return false;
  if (!owner.pid_started_at) return true;
  const startedAt = readProcessStartTimeSync(owner.pid);
  return startedAt === null ? isProcessAlive(owner.pid) : startedAt === owner.pid_started_at;
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Stops a leftover harness from a previous daemon instance, but only when it
 * is verifiably the same process (pid and start time match). The start time
 * is read again before each kill, as the pid can be reused meanwhile.
 */
export async function stopLeftoverProcess(
  entry: Pick<CodingTurnEntry, "pid" | "pid_started_at">,
  options: { terminateTimeoutMs?: number; readStartTime?: (pid: number) => Promise<string | null> } = {}
): Promise<LeftoverProcessState> {
  const readStartTime = options.readStartTime ?? readProcessStartTime;
  const pid = entry.pid;
  const expected = entry.pid_started_at;
  if (pid === null || !isProcessAlive(pid)) {
    return "gone";
  }
  if (!expected) {
    return "unverified";
  }
  const startedAt = await readStartTime(pid);
  if (!startedAt) {
    return isProcessAlive(pid) ? "unverified" : "gone";
  }
  if (startedAt !== expected) {
    // The pid now belongs to another process; ours is gone.
    return "gone";
  }
  return terminateProcessById(pid, options.terminateTimeoutMs ?? 3_000, async () => (await readStartTime(pid)) === expected);
}

/** Stops a process this instance did not spawn: its whole tree on Windows, SIGTERM then SIGKILL elsewhere. */
async function terminateProcessById(
  pid: number,
  timeoutMs: number,
  stillSame: () => Promise<boolean>
): Promise<LeftoverProcessState> {
  // A pid that now belongs to another process is left alone.
  const notOurs = (): LeftoverProcessState => (isProcessAlive(pid) ? "gone" : "stopped");
  if (process.platform === "win32") {
    const systemRoot = process.env.SystemRoot?.trim();
    const executable = systemRoot ? path.win32.join(systemRoot, "System32", "taskkill.exe") : undefined;
    if (executable) {
      if (!(await stillSame())) return notOurs();
      await new Promise<void>(resolve => {
        try {
          const taskkill = spawn(executable, ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
          taskkill.once("error", () => resolve());
          taskkill.once("close", () => resolve());
        } catch {
          resolve();
        }
      });
      if (!isProcessAlive(pid)) {
        return "stopped";
      }
    }
  }
  signal(pid, "SIGTERM");
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 50));
    if (!isProcessAlive(pid)) {
      return "stopped";
    }
  }
  if (!(await stillSame())) return notOurs();
  signal(pid, "SIGKILL");
  return "stopped";
}

function signal(pid: number, name: NodeJS.Signals): void {
  try {
    process.kill(pid, name);
  } catch {
    // Already gone.
  }
}

function runQuietly(command: string, args: string[], env: NodeJS.ProcessEnv = {}): Promise<string | null> {
  return new Promise(resolve => {
    try {
      execFile(command, args, { env: { ...process.env, ...env }, timeout: 5_000, windowsHide: true }, (error, stdout) => {
        const output = String(stdout ?? "").trim();
        resolve(error || !output ? null : output);
      });
    } catch {
      resolve(null);
    }
  });
}
