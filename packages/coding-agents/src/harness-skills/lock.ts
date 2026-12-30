import { lstat } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as wait } from "node:timers/promises";
import { SkillProblem } from "./disk.ts";
import { isMissing } from "./files.ts";

const RETRY_MS = 50;
/** SQLite's codes for "locked by somebody else". */
const IS_BUSY = new Set([5, 6]);

/** In this process SQLite would let the same program in twice only by mistake; this makes sure of it. */
const held = new Set<string>();

/**
 * Lets one program of Clero write at a time: the desktop app can run several
 * local agents, and the Connector is another program. SQLite locks its file
 * for us on every system, and the system lets go of it when the program ends,
 * however it ends. Nothing is ever written into the file. Null: somebody else
 * still had it after `waitMs`. Waiting ends at `stop`.
 */
export async function takeLock(file: string, waitMs: number, stop?: AbortSignal): Promise<(() => void) | null> {
  try {
    if (!(await lstat(file)).isFile()) throw new SkillProblem("folder_is_link");
  } catch (error: unknown) {
    if (!isMissing(error)) throw error;
  }
  const end = Date.now() + waitMs;
  for (;;) {
    const release = held.has(file) ? null : lockNow(file);
    if (release) return release;
    if (stop?.aborted) throw new SkillProblem("stopped");
    if (Date.now() >= end) return null;
    await wait(Math.min(RETRY_MS, Math.max(1, end - Date.now())));
  }
}

function lockNow(file: string): (() => void) | null {
  let database: DatabaseSync | undefined;
  try {
    database = new DatabaseSync(file);
    database.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE");
  } catch (error: unknown) {
    database?.close();
    if (IS_BUSY.has(Number((error as { errcode?: unknown }).errcode) & 0xff)) return null;
    throw new SkillProblem("write_failed");
  }
  held.add(file);
  const locked = database;
  return () => {
    held.delete(file);
    // Closing ends the transaction.
    locked.close();
  };
}
