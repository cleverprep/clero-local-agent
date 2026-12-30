import path from "node:path";
import type { HarnessSkillAction, HarnessSkillApp, HarnessSkillConcerned, HarnessSkillsCode, HarnessSkillVersion } from "@clero-local-agent/protocol";
import type { Outcome, Step } from "./change.ts";
import { codeIn, flushFolder, NotFlushed, type SkillWork } from "./disk.ts";
import { isRecord, sha256Of } from "./files.ts";
import { isAppList, personalFolder, type SkillHomes } from "./folders.ts";
import { isPlainName } from "./names.ts";
import { isAction, isDigest, placeKey, type Change, type PlaceFile } from "./places.ts";
import { isId, Overwritten, readOwn, storeAt, writeJson, type Standing } from "./store.ts";

/*
 * What stands in `~/.clero/skills/operations/` of each operation: what it was
 * about to do, and how each step ended. It is the last word about both: a step
 * is over when it stands here, and what does not stand here nobody is told.
 */

export type NotedStep = Pick<Step, "kind" | "apps" | "name" | "path" | "isChange" | "fingerprint"> & {
  folder: string;
  /** The digests before and after. */
  from: string | null;
  to: string | null;
  kept: string | null;
  /** What was there was exactly what Clero wrote. */
  isOwn: boolean;
  /** What the record says afterwards. */
  version: HarnessSkillVersion | null;
  chosen: HarnessSkillApp[];
  /** Null: the program ended before this was written down. */
  end: Outcome | { outcome: "not_done"; code: null } | null;
};
/** A copy that was no step, and that an app has to be able to use for "done": its place, and the fingerprint of what is there or where it leads. */
export type Stay = { folder: string; name: string; fingerprint: string };
/** One kept copy that the person wanted cleared, as it was; or what interrupted operations had left. */
export type NotedClearing = { id: string | null; name: string; tree: string | null; end: Outcome | null };
export type NotedSkill = { name: string; code: HarnessSkillsCode | null; steps: NotedStep[]; stays: Stay[]; left: HarnessSkillConcerned[]; /** How it ended when there was no step. */ idle: "done" | "unfinished" | null; /** Each of several places says that it waits: from now on one of them can be changed. */ isAnnounced: boolean };
export type OperationNote = {
  version: 5;
  operation_id: string;
  owner_id: number;
  action: HarnessSkillAction;
  /** SHA-256 of the request. */
  request: string;
  skills: NotedSkill[];
  /** Once every step has its end. Then only the disk can still change the answer, and nobody has to be waited for. */
  finished_at: string | null;
  /** Only of `clear_kept`. */
  cleared: NotedClearing[] | null;
};

/** An id is no name of a file: on some disks two of them would be one. */
const noteFile = (homes: SkillHomes, id: string) => path.join(storeAt(homes).operations, `${sha256Of(id).slice(0, 32)}.json`);

/** Null: there was none. `unreadable`: there was one, and nobody knows what it did. */
export async function readOperation(homes: SkillHomes, id: string): Promise<OperationNote | "unreadable" | null> {
  const own = await readOwn(noteFile(homes, id));
  if (own.state === "none") return null;
  const note = own.state === "ok" && isRecord(own.json) ? own.json : null;
  if (own.state !== "ok" || !note) return "unreadable";
  const isCode = (code: unknown) => code === null || (typeof code === "string" && /^[a-z_]{1,40}$/.test(code));
  const isEnd = (end: unknown) => end === null || (isRecord(end) && ["done", "failed", "unfinished", "not_done"].includes(end.outcome as string) && isCode(end.code));
  const isShown = (name: unknown) => name === "" || isPlainName(name);
  const isFolder = (folder: unknown) => typeof folder === "string" && personalFolder(folder, homes) !== undefined;
  const isStep = (step: unknown) => isRecord(step) && ["write", "take", "keep"].includes(step.kind as string) && isAppList(step.apps) && isPlainName(step.name) && isFolder(step.folder)
    && typeof step.path === "string" && [step.from, step.to].every(digest => digest === null || isDigest(digest)) && isAppList(step.chosen)
    && (step.kept === null || isId(step.kept)) && (step.fingerprint === null || isDigest(step.fingerprint)) && [step.isOwn, step.isChange].every(value => typeof value === "boolean") && isEnd(step.end)
    && (step.version === null || isRecord(step.version));
  const isStay = (stay: unknown) => isRecord(stay) && isPlainName(stay.name) && isFolder(stay.folder) && isDigest(stay.fingerprint);
  const isSkill = (skill: unknown) => isRecord(skill) && isShown(skill.name) && isCode(skill.code) && ["done", "unfinished", null].includes(skill.idle as null) && typeof skill.isAnnounced === "boolean"
    && Array.isArray(skill.steps) && skill.steps.every(isStep) && Array.isArray(skill.stays) && skill.stays.every(isStay) && Array.isArray(skill.left) && skill.left.every(isRecord);
  const isClearing = (copy: unknown) => isRecord(copy) && (copy.id === null || isId(copy.id)) && isShown(copy.name) && (copy.tree === null || isDigest(copy.tree)) && isEnd(copy.end);
  return note.version === 5 && note.operation_id === id && typeof note.owner_id === "number" && isAction(note.action) && typeof note.request === "string" && (note.finished_at === null || typeof note.finished_at === "string")
    && Array.isArray(note.skills) && note.skills.every(isSkill) && (note.cleared === null || (Array.isArray(note.cleared) && note.cleared.every(isClearing))) ? note as unknown as OperationNote : "unreadable";
}

/** Of the operations that run in this program: only the note it wrote last is replaced by the next one. */
const standings = new Map<string, Standing>();

/** An error can come after it was written: then it counts, but only when it also survives a power cut. */
export async function writeOperation(work: SkillWork, note: OperationNote): Promise<void> {
  const location = noteFile(work.homes, note.operation_id);
  const known = standings.get(note.operation_id) ?? null;
  try {
    standings.set(note.operation_id, await writeJson(work, location, note, known));
  } catch (error: unknown) {
    // Nobody can say what will stand there.
    if (codeIn(error) === "STUCK") throw error;
    let own = await readOwn(location);
    // Somebody took it away meanwhile: then it is written anew, which replaces nothing.
    if (known && own.state === "none") {
      standings.set(note.operation_id, await writeJson(work, location, note, null));
      own = await readOwn(location);
    }
    if (own.state !== "ok" || own.text !== `${JSON.stringify(note)}\n`) throw error;
    standings.set(note.operation_id, own);
    if (error instanceof Overwritten || error instanceof NotFlushed) throw error;
    await flushFolder(work, path.dirname(location));
  }
}
/** Once an operation is over nothing is written about it any more. */
export const closeOperation = (id: string) => { standings.delete(id); };

/**
 * What is open in this place. It is closed only when the note of the operation
 * says that this place is done: what cannot be read there now closes nothing.
 * One that waits is open from the moment in which all of them stood there, unless
 * it is known that nothing was changed: then all is as it was, also what was open.
 */
export async function openChange(homes: SkillHomes, { change, path: place }: PlaceFile): Promise<Change | null> {
  if (!change || change.state === "begun") return change;
  const note = await readOperation(homes, change.operation).catch(() => null);
  if (!note || note === "unreadable") return change;
  const isHere = (step: NotedStep) => placeKey(step.path) === placeKey(place);
  const skill = note.skills.find(({ steps }) => steps.some(isHere));
  if (change.state === "done") return skill?.steps.find(isHere)?.end?.outcome === "done" ? null : change;
  const hasBegun = skill?.isAnnounced && skill.steps.some(({ end, isChange }) => end === null || end.outcome === "unfinished" || (end.outcome === "done" && isChange));
  if (hasBegun) return { ...change, before: null };
  return change.before;
}

export function notedStep({ kind, apps, name, path: place, folder, old, expected, isChange, installed, fingerprint }: Step, chosen: HarnessSkillApp[]): NotedStep {
  return {
    kind, apps, name, path: place, isChange, fingerprint, folder: folder.id, from: kind === "keep" ? expected : old?.tree ?? null, to: expected, kept: old?.kept ?? null, isOwn: old !== null && old.copy.installed?.tree === old.tree,
    version: installed && { organization_id: installed.organization_id, skill_id: installed.skill_id, version_id: installed.version_id }, chosen, end: null
  };
}

