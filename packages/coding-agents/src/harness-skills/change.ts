import { lstatSync } from "node:fs";
import path from "node:path";
import type { HarnessSkillAction, HarnessSkillApp, HarnessSkillsCode } from "@clero-local-agent/protocol";
import { codeIn, knowStart, makeFolder, moveEntry, problemCode, SkillProblem, unlessStopped, type Made, type SkillWork } from "./disk.ts";
import { folderParts, type SkillFolder, type SkillHomes } from "./folders.ts";
import { isKeptGone, prepareKept, type KeptCopy } from "./kept.ts";
import { openChange } from "./notes.ts";
import { missedHere, placeKey, readPlace, writePlace, type Change as OpenChange, type Installed, type PlaceFile, type Source } from "./places.ts";
import { Overwritten, prepareFresh } from "./store.ts";
import { checkParts } from "./survey.ts";
import { compareTree, identityNow, mustBe, type Comparison, type Contents, type Tree } from "./tree.ts";

/*
 * Changes one place in an app's folder. Nothing there is ever written into or
 * deleted: whatever was there leaves by one move to the kept copies, and what
 * comes, prepared and read back outside, comes by one move. A move takes exactly
 * the thing that was looked at, to a name that is free, or it does nothing.
 *
 * What goes wrong before the first move leaves everything as it was. What goes
 * wrong after it is told, and left as it is: nothing is taken back and nothing
 * is finished, now or at a later start. The old copy is whole among the kept
 * ones, the record of the place says that something is open, and the person
 * decides.
 */

export type NewCopy = { tree: Tree; /** Null until the package was downloaded. */ contents: Contents | null };
export type Step = {
  /** `take` without `old`: nothing is there, and nothing may be there afterwards. `keep`: the files stay; only what is written down of them can change. */
  kind: "write" | "take" | "keep";
  folder: SkillFolder;
  apps: HarnessSkillApp[];
  name: string;
  /** See placeOf. */
  path: string;
  source: NewCopy | null;
  /** The kept copy this is, when it is put back. */
  keptSource: string | null;
  /** The digest of what is there afterwards; null when nothing is. */
  expected: string | null;
  /** Of `keep`: what was looked at. */
  identity: string | null;
  /** Of `keep`, when an app has to be able to use it afterwards, also through a link: see isUsable. */
  fingerprint: string | null;
  installed: Installed | null;
  /** Something is another way afterwards, on the disk or in what is written down. */
  isChange: boolean;
  old: { name: string; identity: string; kept: string; tree: string; copy: KeptCopy } | null;
};
export type Change = {
  operationId: string;
  action: HarnessSkillAction;
  versionId: string | null;
  source: Source;
  /** The apps the person chose. */
  apps: HarnessSkillApp[];
  /** Whether the computer is still theirs. Asked with nothing in between before the first change of each place. */
  mayBegin: () => boolean;
  /** Before something goes: throws unless every copy that was to stay is still there. */
  checkOthers: () => Promise<void>;
};
/** `failed`: everything is as it was. `unfinished`: it is not, and not as it was asked for either, or nobody can say. */
export type Outcome = { outcome: "done"; code: null } | { outcome: "failed" | "unfinished"; code: HarnessSkillsCode };

const DONE: Outcome = { outcome: "done", code: null };
const codeOf = (found: Comparison): HarnessSkillsCode => found === "different" ? "changed_meanwhile" : "write_failed";

export async function changePlace(work: SkillWork, step: Step, change: Change): Promise<Outcome> {
  const { folder, old, source, expected } = step;
  const { homes } = work;
  const place = path.join(folder.path, step.name);
  const failed = (error: unknown): Outcome => ({ outcome: "failed", code: problemCode(error) });
  const unfinished = (code: HarnessSkillsCode): Outcome => ({ outcome: "unfinished", code });
  const ask = () => { if (!change.mayBegin()) throw new SkillProblem("stopped"); };
  let before: PlaceFile | null;
  let missed: OpenChange["missed"] = [];
  try {
    before = await readPlace(homes, step.path);
    // What earlier operations took away from here is still missed, whatever becomes of this one.
    for (const item of await missedIn(homes, before, change.operationId)) if (!await isKeptGone(homes, item.kept)) missed.push(item);
  } catch (error: unknown) {
    return failed(error);
  }
  const now = new Date(work.now()).toISOString();
  const none: PlaceFile = { version: 6, path: step.path, apps: [], at: now, installed: null, change: null };
  const open: OpenChange = {
    operation: change.operationId, action: change.action, version_id: change.versionId, source: change.source,
    apps: step.kind === "write" ? change.apps.filter(app => step.apps.includes(app)) : [], kept: old?.kept ?? null, missed, state: "begun", before: null
  };
  /** Until it is done, what stood here before stays true: what is only wanted is no choice yet. */
  const pending: PlaceFile = { ...before ?? none, change: open };
  /** What Clero had put here is not here any more. */
  const gone: PlaceFile = { ...pending, path: step.path, installed: null };
  // It stays open until the note of the operation says the same; see `closePlace`.
  const done: PlaceFile = { ...none, apps: change.apps, installed: step.installed, change: { ...open, state: "done" } };
  /** The record as it stands now. Only that one is replaced: another one is somebody else's word. */
  let record = before;
  const put = async (file: PlaceFile, begin?: () => void) => {
    try {
      await writePlace(work, file, record, begin);
      record = file.installed || file.change ? file : null;
    } catch (error: unknown) {
      // It can stand there all the same, and only not be sure.
      const now = await readPlace(homes, step.path).catch(() => record);
      if (JSON.stringify(now) === JSON.stringify(file.installed || file.change ? file : null)) record = now;
      throw error;
    }
  };

  /** The only thing that writes down whose a copy is. Looked at before, and once more after: when somebody was faster, nothing of it is Clero's. */
  const finish = async (identity: string | null, begin?: () => void): Promise<Outcome> => {
    const look = () => lookAt(work, place, identity, expected);
    let found = await look();
    if (found !== "equal" && begin) {
      // Edited, gone, or not to be looked at now: nothing was changed, and nothing is. Another one with the same files would be taken for Clero's.
      if (found !== "different" || [null, identity].includes(identityNow(place))) return failed(new SkillProblem(codeOf(found)));
      begin();
    }
    if (found === "equal") {
      await put(done, begin);
      found = await look();
      if (found === "equal") return DONE;
      // Whose it is was right a moment ago, and nobody can say now: then only that it is over is not true.
      if (found === "unavailable") await put({ ...done, change: open });
    }
    if (found === "different") await put(gone);
    return unfinished(codeOf(found));
  };

  if (step.kind === "keep" || (step.kind === "take" && !old)) {
    try {
      if (!step.isChange && !before?.change) {
        const found = await lookAt(work, place, step.identity, expected);
        return found === "equal" ? DONE : failed(new SkillProblem(codeOf(found)));
      }
      return await finish(step.identity, ask);
    } catch (error: unknown) {
      // One that never came back can still take effect.
      const isAsBefore = codeIn(error) !== "STUCK" && await readPlace(homes, step.path).then(file => JSON.stringify(file) === JSON.stringify(before), () => false);
      return isAsBefore ? failed(error) : unfinished(problemCode(error));
    }
  }

  let fresh: Awaited<ReturnType<typeof prepareFresh>> | null = null;
  let kept: { files: string; made: Made[] } | null = null;
  try {
    // Nothing is prepared for nobody. The question that counts comes right before the change.
    ask();
    if (source) fresh = await prepareFresh(work, source.tree, source.contents!);
    if (old) kept = await prepareKept(work, old.kept, change.operationId, placeKey(step.path), old.copy);
    await put(pending);
    const isSameWay = await openWay(work, folder, ask);
    /** Without anything of this process between it and the move. */
    const first = () => {
      isSameWay();
      ask();
    };
    if (old) {
      const from = path.join(folder.path, old.name);
      await change.checkOthers();
      await mustBe(work, from, old.tree);
      first();
      await moveEntry(work, from, kept!.files, old.identity);
      await mustBe(work, kept!.files, old.tree);
      // What Clero had put here is not here any more, whatever comes now.
      if (pending.installed) await put(gone);
    }
    if (fresh) {
      (old ? isSameWay : first)();
      await moveEntry(work, fresh.location, place, fresh.identity);
    }
    return await finish(fresh?.identity ?? null);
  } catch (error: unknown) {
    const code = problemCode(error);
    // What was asked for can still happen, or somebody's words are where only this operation looks.
    if (codeIn(error) === "STUCK" || error instanceof Overwritten) return unfinished(code);
    try {
      const isUntouched = old ? identityNow(path.join(folder.path, old.name)) === old.identity : !fresh || identityNow(fresh.location) === fresh.identity;
      if (!isUntouched) {
        // What is there is not what Clero had put there, also when it has the same files.
        await put(gone).catch(() => undefined);
        return unfinished(code);
      }
      // Only what this operation has written itself goes again.
      if (record !== before) await put(before ?? none);
      if (kept && identityNow(kept.files) === null) work.staging.made.push(...kept.made);
      return failed(error);
    } catch {
      return unfinished(code);
    }
  }
}

/** What is missed in this place, whatever comes now. An operation that has written there that it waits knows it already. */
async function missedIn(homes: SkillHomes, file: PlaceFile | null, operation: string): Promise<OpenChange["missed"]> {
  return file ? missedHere(file.change?.operation === operation ? file.change : await openChange(homes, file)) : [];
}

/**
 * Before the first of several places is changed: that each of them waits, and
 * for what. So whenever this ends, what is left can be asked for again. Gives
 * what takes that back, when nothing was changed after all; false: not all of it.
 */
export async function announce(work: SkillWork, steps: readonly Step[], change: Pick<Change, "operationId" | "action" | "versionId" | "apps" | "mayBegin"> & { source: Omit<Source, "kept"> }): Promise<() => Promise<boolean>> {
  const written: { file: PlaceFile; before: PlaceFile | null }[] = [];
  const takeBack = async () => {
    let isBack = true;
    for (const { file, before } of written) {
      try {
        const now = await readPlace(work.homes, file.path);
        if (now && JSON.stringify(now) === JSON.stringify(file)) await writePlace(work, before ?? { ...file, change: null }, now);
      } catch {
        isBack = false;
      }
    }
    return isBack;
  };
  try {
    for (const step of steps) {
      const before = await readPlace(work.homes, step.path);
      const open = before && await openChange(work.homes, before);
      const file: PlaceFile = {
        ...before ?? { version: 6, path: step.path, apps: [], at: new Date(work.now()).toISOString(), installed: null },
        change: {
          operation: change.operationId, action: change.action, version_id: change.versionId, source: { ...change.source, kept: step.keptSource },
          apps: step.kind === "take" ? [] : change.apps.filter(app => step.apps.includes(app)), kept: null, missed: missedHere(open), state: "waiting", before: open && { ...open, state: "begun", before: null }
        }
      };
      // First: it can stand there although this fails.
      written.push({ file, before });
      await writePlace(work, file, before, () => { if (!change.mayBegin()) throw new SkillProblem("stopped"); });
    }
  } catch (error: unknown) {
    await takeBack();
    throw error;
  }
  return takeBack;
}

/** Once the note of the operation says that the place is done. When this does not work out, whoever reads both knows it all the same. */
export async function closePlace(work: SkillWork, place: string, operation: string): Promise<void> {
  const file = await readPlace(work.homes, place);
  if (file?.change?.state === "done" && file.change.operation === operation) await writePlace(work, { ...file, change: null }, file);
}

/** Whether the very thing is there, with exactly this in it, before and after it was read. `identity` null: nothing may be there. */
async function lookAt(work: SkillWork, place: string, identity: string | null, tree: string | null): Promise<Comparison> {
  try {
    if (identityNow(place) !== identity) return "different";
    const found = await compareTree(work, place, tree);
    return found === "equal" && identityNow(place) !== identity ? "different" : found;
  } catch (error: unknown) {
    unlessStopped(error);
    return "unavailable";
  }
}

/**
 * Makes what is missing of the way to the folder, one part after the other, and
 * remembers what each part is: only in these something is moved. Gives a look at
 * all of them for right before a move.
 */
async function openWay(work: SkillWork, folder: SkillFolder, ask: () => void): Promise<() => void> {
  const parts = folderParts(folder.path, work.homes);
  knowStart(work, path.dirname(parts[0]!));
  for (const part of parts) {
    if ((await checkParts(folder, work.homes)).state === "link") throw new SkillProblem("folder_is_link");
    if (identityNow(part) === null) {
      ask();
      await makeFolder(work, part, 0o755);
    }
    work.known.set(part, identityNow(part)!);
  }
  const isSameWay = () => {
    if (parts.some(part => identityNow(part) !== work.known.get(part) || !lstatSync(part).isDirectory())) throw new SkillProblem("folder_is_link");
  };
  isSameWay();
  return isSameWay;
}
