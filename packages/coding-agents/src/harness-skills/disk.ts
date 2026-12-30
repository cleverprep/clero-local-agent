import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";
import type { HarnessSkillDetails, HarnessSkillsCode } from "@clero-local-agent/protocol";
import type { SkillHomes } from "./folders.ts";

/*
 * Everything that changes the disk for a skill goes through these few calls,
 * and nothing else does. A small program of its own carries them out, for
 * Node.js cannot: see native.ts. Tests put another object here, which fails or
 * "dies" at any call.
 *
 * Whoever calls says what they looked at: the folder in which something is to
 * change, and the thing itself, each by its identity (see identityNow). When it
 * is another one by now nothing is changed, and the call fails with `CHANGED`.
 * No call follows a link, and none replaces anything.
 */
export type SkillDisk = {
  /** Fails when the calls below cannot be made on this computer. After `late` nothing is waited for long any more. */
  ready: (late?: AbortSignal) => Promise<void>;
  /** Null, or a call that never came back can still take effect: until this is over nobody else may write. */
  settled: () => Promise<void> | null;
  /** One folder, which must not exist. Gives what it is, like all that make something. */
  makeFolder: (location: string, mode: number, at: { parent: string }) => Promise<string>;
  /** A file that must not exist, on the disk when this returns. */
  createFile: (location: string, content: Buffer | string, mode: number, at: { parent: string }) => Promise<string>;
  /** `value`: the SHA-256 of what is copied. */
  copyFile: (from: string, to: string, mode: number, at: { fromParent: string; id: string; value: string; parent: string }) => Promise<string>;
  makeLink: (target: string, location: string, at: { parent: string }) => Promise<string>;
  /** A folder, a file or a link, to a name that is free: also when something comes there in the last instant it fails, and both stay. */
  move: (from: string, to: string, at: { fromParent: string; id: string; parent: string }) => Promise<void>;
  /** The two files change places, when `to` is `replaced`, with these rights and this SHA-256. Else both stay: nothing is lost. */
  exchange: (from: string, to: string, at: { fromParent: string; id: string; parent: string; replaced: string; mode: number; value: string }) => Promise<void>;
  /** `value`: of a file its SHA-256, of a link what is written in it. */
  removeFile: (location: string, at: { parent: string; id: string; mode: number; value: string }) => Promise<void>;
  /** An empty one. */
  removeFolder: (location: string, at: { parent: string; id: string }) => Promise<void>;
  setMode: (location: string, mode: number, at: { parent: string; id: string }) => Promise<void>;
  /** After it, names made or removed in the folder survive a power cut. */
  flushFolder: (location: string, at: { parent: string; id: string }) => Promise<void>;
};

/**
 * `code`: of the system, or `CHANGED`, `UNSUPPORTED`, `HELPER`, `TIMEOUT`, or
 * `STUCK`: nobody can say whether it will still take effect. `left`: what was
 * made or moved before it went wrong. After a move or an exchange with another
 * code than `CHANGED` that means: it took place, and only its flush failed.
 */
export class DiskError extends Error {
  readonly code: string;
  readonly left: string | null;

  constructor(code: string, left: string | null = null) {
    super(code);
    this.code = code;
    this.left = left;
  }
}

/** It is there, but a power cut could undo it. However well it can be read: that does not make it sure. */
export class NotFlushed extends DiskError {}

/** Something this very operation made, and what it is: only that it takes away again. */
export type Made = { location: string; parent: string; id: string; /** Null for a folder. */ file: { mode: number; value: string } | null };

/** What every step of an operation needs. */
export type SkillWork = {
  homes: SkillHomes;
  disk: SkillDisk;
  now: () => number;
  /** Ends reading and waiting. What is half done then is left as it is, and told. */
  signal?: AbortSignal;
  /** What each folder is in which something may change: what was looked at, or made. By its path. */
  known: Map<string, string>;
  /** The folder in which this one prepares things, once it needs one, and all that it made in there. See store.ts. */
  staging: { id: string | null; made: Made[] };
  /** Of one copy, and how many copies there may be. */
  limits: { copyBytes: number; copyEntries: number; keptCopies: number };
};

/** Why a skill is not, or not wholly, changed. Its text never has a path or a name: it may reach a log. */
export class SkillProblem extends Error {
  readonly code: HarnessSkillsCode;
  readonly details?: HarnessSkillDetails;

  constructor(code: HarnessSkillsCode, details?: HarnessSkillDetails) {
    super(code);
    this.code = code;
    this.details = details;
  }
}

export function problemOf(error: unknown): SkillProblem {
  return error instanceof SkillProblem ? error : new SkillProblem(problemCode(error));
}

/** The code of whatever went wrong. Texts of the system have paths, so only its codes are looked at. */
export function problemCode(error: unknown): HarnessSkillsCode {
  if (error instanceof SkillProblem) return error.code;
  return ({
    ENOSPC: "disk_full", EDQUOT: "disk_full",
    EACCES: "no_rights", EPERM: "no_rights", EROFS: "no_rights",
    EBUSY: "in_use", ETXTBSY: "in_use",
    EXDEV: "other_disk",
    CHANGED: "changed_meanwhile",
    UNSUPPORTED: "disk_not_supported",
    HELPER: "helper_missing",
    ABORT_ERR: "stopped"
  } as const)[codeIn(error)] ?? "write_failed";
}

export function codeIn(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return typeof code === "string" ? code : "";
}

/** What the folder is in which this is. Only where it was looked at before something may be changed. */
export function parentOf(work: Pick<SkillWork, "known">, location: string): string {
  const parent = work.known.get(path.dirname(location));
  if (parent === undefined) throw new SkillProblem("write_failed");
  return parent;
}

/** How often a folder is flushed anew before it counts as not to be flushed. */
const FLUSHES = 3;

/** The very thing, to a name that is free. */
export async function moveEntry(work: SkillWork, from: string, to: string, id: string): Promise<void> {
  try {
    await work.disk.move(from, to, { fromParent: parentOf(work, from), id, parent: parentOf(work, to) });
  } catch (error: unknown) {
    if (tookPlace(error)) return flushBoth(work, from, to);
    throw ["EEXIST", "ENOTEMPTY", "ENOTDIR", "EISDIR", "ENOENT"].includes(codeIn(error)) ? new SkillProblem("changed_meanwhile") : error;
  }
}

const tookPlace = (error: unknown) => error instanceof DiskError && error.left !== null && error.code !== "CHANGED";
const flushBoth = async (work: SkillWork, from: string, to: string) => {
  await flushFolder(work, path.dirname(to));
  await flushFolder(work, path.dirname(from));
};

/** Puts one record in the place of the one that was read. That one is under `from` then. */
export async function exchangeEntry(work: SkillWork, from: string, to: string, id: string, { id: replaced, mode, value }: { id: string; mode: number; value: string }): Promise<void> {
  try {
    await work.disk.exchange(from, to, { fromParent: parentOf(work, from), id, parent: parentOf(work, to), replaced, mode, value });
  } catch (error: unknown) {
    if (!tookPlace(error)) throw error;
    await flushBoth(work, from, to);
  }
}

/** One new folder. It survives a power cut, or whatever is put into it would not. `made`: who keeps count of what they made. */
export async function makeFolder(work: SkillWork, location: string, mode = 0o700, made?: Made[]): Promise<string> {
  // Whatever was looked at before took time.
  checkSignal(work);
  const parent = parentOf(work, location);
  const id = await work.disk.makeFolder(location, mode, { parent });
  work.known.set(location, id);
  made?.push({ location, parent, id, file: null });
  await flushFolder(work, path.dirname(location));
  return id;
}

/** Whatever is said to be done after this is done for good. Tried anew when it fails, and else nobody may say so. */
export async function flushFolder(work: SkillWork, location: string): Promise<void> {
  const at = { parent: parentOf(work, location), id: work.known.get(location) ?? "" };
  for (let tries = 1; ; tries += 1) {
    try {
      return await work.disk.flushFolder(location, at);
    } catch (error: unknown) {
      if (tries === FLUSHES || ["CHANGED", "HELPER", "TIMEOUT", "STUCK"].includes(codeIn(error))) throw new NotFlushed(codeIn(error), at.id);
    }
  }
}

/** The home folder, or one a setting names, in which the first folder of a way is. It may itself be reached through a link: that is the person's affair. */
export function knowStart(work: SkillWork, location: string): void {
  const real = realpathSync(location);
  const idOf = (folder: string) => { const { dev, ino } = lstatSync(folder, { bigint: true }); return `folder:${dev}:${ino}`; };
  work.known.set(location, idOf(real));
  work.known.set(path.dirname(location), idOf(path.dirname(real)));
}

export function checkSignal(work: Pick<SkillWork, "signal">): void {
  if (work.signal?.aborted) throw new SkillProblem("stopped");
}

/** For what must not hold up the rest. Only the end of the program goes through. */
export function unlessStopped(error: unknown): null {
  if (problemCode(error) === "stopped") throw error;
  return null;
}
