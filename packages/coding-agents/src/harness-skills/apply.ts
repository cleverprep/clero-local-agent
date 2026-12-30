import os from "node:os";
import path from "node:path";
import { HARNESS_SKILLS_VERSION, type HarnessSkillAction, type HarnessSkillDetails, type HarnessSkillsOperation, type JsonObject } from "@clero-local-agent/protocol";
import { announce, changePlace, closePlace } from "./change.ts";
import { currentSkillHomes } from "./discover.ts";
import { checkSignal, codeIn, problemCode, problemOf, SkillProblem, type SkillWork } from "./disk.ts";
import { downloadPackage } from "./download.ts";
import type { SkillHomes } from "./folders.ts";
import { clearKept, dropNote, isKeptGone, keptEntry, KEPT_LIMITS, leftovers } from "./kept.ts";
import { takeLock } from "./lock.ts";
import { isPlainName } from "./names.ts";
import { nativeDisk } from "./native.ts";
import { closeOperation, notedStep, openChange, readOperation, writeOperation, type NotedClearing, type NotedSkill, type OperationNote } from "./notes.ts";
import { Planner, type OperationPlan, type SkillPlan } from "./plan.ts";
import { missedHere, recordsOf, writePlace, type Source } from "./places.ts";
import { HarnessSkillsRequestError, operationOf as operationIdOf, readSkillsRequest, type SkillsRequest } from "./request.ts";
import { answerOf, isUsable, operationOf, refusalOf, refusedClearing } from "./status.ts";
import { clearPrepared, dropPrepared, isStoreReal, openStore, storeAt } from "./store.ts";
import { isThere, mustBe } from "./tree.ts";

/*
 * `harness_skills.apply` and `harness_skills.status`: one operation on the
 * skills of the coding apps, for the owner of the computer. Everything about
 * a skill that does not work out is part of the answer; only a request that is
 * wrong as such, or somebody else's, is thrown.
 *
 * Nothing happens without such a request: what an interrupted operation left is
 * read and told, and stays as it is, until the person says what to do with it.
 */

/**
 * Nobody has tried on a real Windows computer yet what this does there, and a
 * rename has other rules there. Until then nothing is written.
 */
export const WRITES_ON_WINDOWS = false;

export type ApplySkillsOptions = {
  /** The address this program is connected to: packages come from there. */
  serverUrl: string;
  /** Whether the computer still is the owner's, on the connection that asked. Asked right before the first change of each place. */
  mayBegin?: () => boolean;
  /** Nothing new is begun after it. The place that was begun is brought to its end, for at most `graceMs`. */
  stop?: AbortSignal;
  graceMs?: number;
  /** For tests. */
  platform?: NodeJS.Platform;
} & Partial<Omit<SkillWork, "signal" | "staging" | "known">> & { lockWaitMs?: number; downloadTimeLimitMs?: number };
type Options = Omit<ApplySkillsOptions, "serverUrl">;

const LOCK_WAIT_MS = 10_000;
const GRACE_MS = 5_000;
const MAX_REMEMBERED = 500;

/**
 * The operations of this process, by home and id: so that none is begun twice
 * while it runs. Of those that are over only what is written down nowhere stays
 * here: what had to be asked. How they ended is looked up each time.
 */
type Known = { ownerId: number; hash: string; action: HarnessSkillAction; end: Promise<HarnessSkillsOperation>; over: { note: OperationNote; details: (HarnessSkillDetails | undefined)[] } | null };
const known = new Map<string, Known>();
/** For tests: as after a new start. */
export const forgetOperations = () => known.clear();
const keyOf = (options: { homes?: SkillHomes }, operationId: string) => JSON.stringify([options.homes?.home ?? os.homedir(), operationId]);

export async function applyHarnessSkills(ownerId: number, args: JsonObject, options: ApplySkillsOptions): Promise<HarnessSkillsOperation> {
  const { operationId, hash } = operationIdOf(args);
  const request = readSkillsRequest(args);
  const key = keyOf(options, operationId);
  const same = known.get(key);
  if (same) {
    if (same.ownerId !== ownerId || same.hash !== hash) throw new HarnessSkillsRequestError("invalid");
    return same.over ? answerAgain(same, options) : same.end;
  }
  const id = { operation_id: operationId, owner_id: ownerId, action: request.action, request: hash };
  const run = apply(request, id, options);
  const entry: Known = { ownerId, hash, action: request.action, end: run.then(({ answer }) => answer), over: null };
  known.set(key, entry);
  // What was not begun can be sent again.
  await run.then(({ answer, note }) => { if (note) entry.over = { note, details: answer.skills.map(skill => skill.details) }; }, () => undefined);
  closeOperation(operationId);
  if (!entry.over) known.delete(key);
  if (known.size > MAX_REMEMBERED) known.delete([...known].find(([, { over }]) => over)?.[0] ?? "");
  return entry.end;
}

/** As the disk is now: what was done can have been undone since. */
async function answerAgain({ over }: Known, options: Options): Promise<HarnessSkillsOperation> {
  const work = await workOf(options);
  const { note, details } = over!;
  const answer = await answerOf(work, note);
  return { ...answer, skills: answer.skills.map((skill, index) => skill.state === "refused" && details[index] ? { ...skill, details: details[index] } : skill) };
}

type Answered = { answer: HarnessSkillsOperation; /** Null when it was not begun, or nobody can read what it was. */ note: OperationNote | null };

async function apply(request: SkillsRequest, id: Omit<OperationNote, "version" | "skills" | "cleared" | "finished_at">, options: ApplySkillsOptions): Promise<Answered> {
  const work = await workOf(options);
  const cleared = request.action === "clear_kept" ? await clearingsOf(request, work) : null;
  const names = cleared ? [] : request.action === "remove" ? request.skills.map(skill => skill.name) : ["name" in request ? request.name : ""];
  /** One for each thing that was asked for, in the same order, however early it ends. */
  const all = (problem: SkillProblem) => cleared ? cleared.map(copy => refusedClearing(copy, problem)) : names.map(name => refusalOf(name, problem));
  const refuse = (error: unknown): Answered => ({ answer: operationOf(id, all(problemOf(error)), work), note: null });
  if (!mayWrite(options)) return refuse(new SkillProblem("not_on_windows_yet"));
  const late = lateSignal(options);
  let release: Awaited<ReturnType<typeof takeLock>> = null;
  const untilStop = { ...work, signal: options.stop };
  let note: OperationNote | null = null;
  try {
    // Without the program that changes the disk nothing is written: Node.js alone could replace or delete what is somebody else's.
    await work.disk.ready(late);
    await openStore(untilStop);
    release = await takeLock(storeAt(work.homes).lock, options.lockWaitMs ?? LOCK_WAIT_MS, options.stop);
    const old = await readOperation(work.homes, id.operation_id);
    if (old === "unreadable") return { answer: operationOf(id, all(new SkillProblem("record_unreadable")).map(skill => ({ ...skill, state: "unfinished" as const })), work), note: null };
    if (old && (old.owner_id !== id.owner_id || old.request !== id.request)) throw new HarnessSkillsRequestError("invalid");
    if (!release) return old ? { answer: old.finished_at ? await answerOf(work, old) : runningOf(id), note: null } : refuse(new SkillProblem("busy"));
    // It was begun once: whatever became of it, it is not done again.
    if (old) return { answer: await answerOf(work, old), note: null };
    // Until everything is worked out nothing is changed: when the program ends before that, this is the answer.
    const begun: OperationNote = { version: 5, ...id, skills: names.map(name => refusedSkill(name, new SkillProblem("stopped"))), cleared, finished_at: null };
    await writeOperation(work, begun);
    note = begun;
  } catch (error: unknown) {
    if (error instanceof HarnessSkillsRequestError) throw error;
    return refuse(error);
  } finally {
    if (!note) letGo(work, release);
  }
  try {
    const run = request.action === "clear_kept" ? await clear(note, { ...work, signal: late }, work, options) : await carryOut(request, note, names, work, late, options);
    // Once something is open, what was prepared for it stays too. Else it is this operation's own, and nobody else's.
    if (request.action === "clear_kept" || run.answer.state !== "unfinished") await dropPrepared(work).catch(() => undefined);
    return run;
  } finally {
    letGo(work, release);
  }
}

/** Nobody else writes as long as something that this operation asked for can still take effect. Whoever comes then looks at everything anew. */
function letGo({ disk }: SkillWork, release: (() => void) | null): void {
  const settled = disk.settled();
  if (settled) void settled.then(() => release?.());
  else release?.();
}

const mayBeginOf = (options: ApplySkillsOptions) => () => !options.stop?.aborted && (options.mayBegin?.() ?? true);

async function carryOut(request: Exclude<SkillsRequest, { action: "clear_kept" }>, note: OperationNote, names: readonly string[], work: SkillWork, signal: AbortSignal, options: ApplySkillsOptions): Promise<Answered> {
  const planner = new Planner({ ...work, signal: options.stop });
  const noted: NotedSkill[] = [];
  const now: OperationNote = { ...note, skills: noted };
  const progress = () => writeOperation(work, now);
  /** With what has to be asked, which is not written down. */
  const refused = new Map<number, SkillProblem>();
  const nameAt = (index: number) => request.action === "remove" ? request.skills[index]!.name : planner.name;
  const refuse = (index: number, problem: SkillProblem, name = nameAt(index)) => {
    refused.set(index, problem);
    noted[index] = refusedSkill(name, problem);
  };
  let plan: OperationPlan;
  try {
    plan = await planner.plan(request);
    if (plan.download && "package" in request && request.package) {
      plan.download.contents = await downloadPackage(request.package.files, request.package.token!, { serverUrl: options.serverUrl, stop: options.stop, timeLimitMs: options.downloadTimeLimitMs });
    }
    for (const [index, problem] of plan.refused) refuse(index, problem);
    for (const [position, { name, steps, stays, apps, left }] of plan.skills.entries()) {
      noted[plan.order[position]!] = { name, code: null, steps: steps.map(step => notedStep(step, apps)), stays: stays.map(({ folder, ...stay }) => ({ folder: folder.id, ...stay })), left, idle: null, isAnnounced: false };
    }
    await progress();
  } catch (error: unknown) {
    // Nothing was begun. Written down too, so that whoever asks later hears the same.
    const all = request.action === "put_back" ? [planner.name] : names;
    for (const [index, name] of all.entries()) refuse(index, problemOf(error), name);
    now.finished_at = new Date(work.now()).toISOString();
    await progress().catch(() => undefined);
    return { answer: operationOf(now, all.map(name => refusalOf(name, problemOf(error))), work), note: now };
  }

  // From here on nothing is thrown: what one skill comes to takes nothing from the others.
  const mayBegin = mayBeginOf(options);
  const late = { ...work, signal };
  const source = { skill: "package" in request ? request.package?.version ?? null : null, from: request.action === "fill_in" ? request.from : null };
  for (const [position, skill] of plan.skills.entries()) {
    const index = plan.order[position]!;
    try {
      if (!mayBegin()) throw new SkillProblem("stopped");
      // A link that could not go after all: then what it leads to stays too.
      for (const link of skill.after) if (await isThere(link)) throw new SkillProblem("links_point_here");
      await changeSkill(late, skill, noted[index]!, { ...note, source }, mayBegin, progress);
    } catch (error: unknown) {
      refuse(index, problemOf(error));
    }
  }
  now.finished_at = new Date(work.now()).toISOString();
  await progress().catch(() => undefined);
  // By the same way as at any time later.
  const answer = await answerOf(work, now);
  const skills = answer.skills.map((result, index) => refused.has(index) ? refusalOf(nameAt(index), refused.get(index)!) : result);
  // After "done" nothing of the skill waits any more. What still does was written down before anything was changed.
  for (const [position, skill] of plan.skills.entries()) {
    if (skills[plan.order[position]!]!.state === "done") await closeAll(work, skill.name, isAboutAll(request.action)).catch(() => undefined);
  }
  return { answer: { ...answer, skills }, note: now };
}

/** A name that is no name of a folder is not written down. */
const refusedSkill = (name: string, { code }: SkillProblem): NotedSkill => ({ name: isPlainName(name) ? name : "", code, steps: [], stays: [], left: [], idle: null, isAnnounced: false });
const isAboutAll = (action: HarnessSkillAction) => action === "keep_as_is" || action === "remove";

type Running = OperationNote & { source: Pick<Source, "skill" | "from"> };

/** One place after the other. What is done stays done; after one that does not work out the rest is not begun. */
async function changeSkill(work: SkillWork, skill: SkillPlan, noted: NotedSkill, { operation_id: operationId, action, source }: Running, mayBegin: () => boolean, progress: () => Promise<void>): Promise<void> {
  const { steps, apps, versionId, stays } = skill;
  const changing = steps.filter(step => step.isChange);
  const takeBack = changing.length > 1 ? await announce(work, changing, { operationId, action, versionId, source, apps, mayBegin }) : null;
  if (takeBack) {
    noted.isAnnounced = true;
    // Whatever becomes of the records of the others later: this is what says that something is open.
    await progress().catch((error: unknown) => {
      for (const step of noted.steps) step.end = step.isChange ? { outcome: "failed", code: problemCode(error) } : { outcome: "not_done", code: null };
    });
  }
  for (const [index, step] of steps.entries()) {
    const at = noted.steps[index]!;
    if (at.end) break;
    // Whatever has the skill by now, or was to keep it, before anything leaves: also when another copy comes in its place.
    const checkOthers = async () => {
      for (const { folder, name, fingerprint } of stays) if (!await isUsable(work, folder, name, fingerprint)) throw new SkillProblem("changed_meanwhile");
      for (const { folder, name, expected, fingerprint } of steps.slice(0, index)) {
        if (expected) await mustBe(work, path.join(folder.path, name), expected);
        if (fingerprint && !await isUsable(work, folder, name, fingerprint)) throw new SkillProblem("changed_meanwhile");
      }
    };
    at.end = noted.steps.slice(0, index).every(({ end }) => end?.outcome === "done")
      ? await changePlace(work, step, { operationId, action, versionId, source: { ...source, kept: step.keptSource }, apps, mayBegin, checkOthers })
      : { outcome: "not_done", code: null };
    // It is told as done only when that surely stands there for whoever asks later.
    await progress().catch((error: unknown) => { if (at.end!.outcome === "done") at.end = { outcome: "unfinished", code: problemCode(error) }; });
    if (at.end.outcome === "done") await closePlace(work, step.path, operationId).catch((error: unknown) => {
      // The place is as it should be, but somebody changed its record. That a power cut could bring it back does no harm: the note says that it is over.
      if (problemCode(error) === "changed_meanwhile") at.end = { outcome: "unfinished", code: "changed_meanwhile" };
    });
  }
  // Nothing was changed: then what was open before is open, and nothing else.
  if (takeBack && !noted.steps.some(({ end, isChange }) => isChange && end && ["done", "unfinished"].includes(end.outcome)) && !await takeBack()) {
    // What stays there counts for nothing once it stands in the note that nothing was changed. Else the list goes on to say that something is open.
    await progress().catch((error: unknown) => {
      for (const step of noted.steps) if (step.isChange) step.end = { outcome: "unfinished", code: problemCode(error) };
    });
  }
  if (steps.length > 0) return;
  // Nothing is moved. What was open is closed, which has to be as sure as everything else that is told as done.
  if (action === "keep_as_is" || (await recordsOf(skill.name, work.homes)).some(({ file }) => file.change)) {
    noted.idle = "unfinished";
    await progress();
    if (!mayBegin()) throw new SkillProblem("stopped");
    const isClosed = await closeAll(work, skill.name, isAboutAll(action)).then(() => true, () => false);
    if (!isClosed) return;
  }
  noted.idle = "done";
  await progress().catch(() => { noted.idle = "unfinished"; });
}

/** The person decided about this skill: nothing of it waits any more, but for a place that still misses a copy it had, when they said nothing of it. */
async function closeAll(work: SkillWork, name: string, isAll: boolean): Promise<void> {
  for (const { file } of await recordsOf(name, work.homes)) {
    if (!file.change) continue;
    const isMissed = async () => {
      const open = await openChange(work.homes, file);
      if (!open || open.apps.length === 0 || await isThere(file.path)) return false;
      for (const { kept } of missedHere(open)) if (!await isKeptGone(work.homes, kept)) return true;
      return false;
    };
    if (isAll || !await isMissed()) await writePlace(work, { ...file, change: null }, file);
  }
}

/** What is to be cleared, one by one: also what an answer is about. */
async function clearingsOf({ kept, leftovers: isAll }: Extract<SkillsRequest, { action: "clear_kept" }>, { homes }: SkillWork): Promise<NotedClearing[]> {
  const cleared: NotedClearing[] = [];
  for (const { id, tree } of kept) cleared.push({ id, tree, name: (await keptEntry(homes, id).catch(() => null))?.note?.name ?? "", end: null });
  return isAll ? [...cleared, { id: null, tree: null, name: "", end: null }] : cleared;
}

/** Deletes the kept copies the person chose from the list, one after the other. */
async function clear(note: OperationNote, late: SkillWork, work: SkillWork, options: ApplySkillsOptions): Promise<Answered> {
  // What was asked for stands in the note already: nothing is deleted before that.
  const cleared = note.cleared!.map(copy => ({ ...copy }));
  const now: OperationNote = { ...note, cleared };
  const progress = () => writeOperation(work, now);
  const mayBegin = mayBeginOf(options);
  const begin = () => { if (!mayBegin()) throw new SkillProblem("stopped"); };
  for (const copy of cleared) {
    try {
      const isGone = copy.id === null ? await clearLeftovers(late, begin) : await clearKept(late, copy.id, copy.tree!, begin);
      copy.end = isGone ? { outcome: "done", code: null } : { outcome: "unfinished", code: mayBegin() ? "changed_meanwhile" : "stopped" };
    } catch (error: unknown) {
      // A deletion that never came back can still take effect.
      copy.end = { outcome: codeIn(error) === "STUCK" ? "unfinished" : "failed", code: problemCode(error) };
    }
    // When this does not work out, whoever asks later still sees whether the copy is there.
    await progress().catch(() => undefined);
  }
  now.finished_at = new Date(work.now()).toISOString();
  await progress().catch(() => undefined);
  return { answer: await answerOf(work, now), note: now };
}

/** What interrupted operations prepared. Under the lock none of them runs any more. One that does not go holds up no other. */
async function clearLeftovers(work: SkillWork, begin: () => void): Promise<boolean> {
  const { staged, notes } = await leftovers(work);
  let isGone = true;
  begin();
  for (const id of staged) if (id !== work.staging.id) isGone = await clearPrepared(work, id, begin).catch(() => false) && isGone;
  for (const id of notes) isGone = await dropNote(work, id, begin).catch(() => false) && isGone;
  return isGone;
}

/** What is under way is brought to its end after `stop`, but not for ever. */
function lateSignal({ stop, graceMs = GRACE_MS }: Options): AbortSignal {
  const late = new AbortController();
  stop?.addEventListener("abort", () => { setTimeout(() => late.abort(), graceMs).unref(); }, { once: true });
  return late.signal;
}

type Id = Pick<OperationNote, "operation_id" | "action">;
const runningOf = ({ operation_id, action }: Id): HarnessSkillsOperation => ({ version: HARNESS_SKILLS_VERSION, operation_id, action, state: "running", finished_at: null, skills: [] });

/** How an operation ended, or that it runs. Reads only. Null: there is none of this id and this owner. */
export async function harnessSkillsStatus(ownerId: number, args: JsonObject, options: Options): Promise<HarnessSkillsOperation | null> {
  const { operationId } = operationIdOf(args);
  const here = known.get(keyOf(options, operationId));
  if (here) return here.ownerId !== ownerId ? null : here.over ? answerAgain(here, options) : runningOf({ operation_id: operationId, action: here.action });
  const work = { ...await workOf(options), signal: options.stop };
  checkSignal(work);
  const read = async () => {
    const note = await isStoreReal(work.homes) ? await readOperation(work.homes, operationId) : null;
    if (note === "unreadable") throw new SkillProblem("record_unreadable");
    return note?.owner_id === ownerId ? note : null;
  };
  const first = await read();
  if (!first) return null;
  // Whoever has the lock now has it for something else.
  if (first.finished_at) return answerOf(work, first);
  const { lock } = storeAt(work.homes);
  // Another program does it, or it was interrupted. Only who gets the lock can tell. Without its file nobody has it.
  const release = await isThere(lock) ? await takeLock(lock, 0) : () => undefined;
  if (!release) return runningOf(first);
  try {
    // Read anew: who had the lock before can have written its last word in between.
    const now = await read();
    return now && await answerOf(work, now);
  } finally {
    release();
  }
}

const mayWrite = (options: Options) => (options.platform ?? process.platform) !== "win32" || WRITES_ON_WINDOWS;

async function workOf(options: Options): Promise<SkillWork> {
  const homes = options.homes ?? await currentSkillHomes();
  return { homes, disk: options.disk ?? nativeDisk(homes), now: options.now ?? Date.now, limits: options.limits ?? KEPT_LIMITS, known: new Map(), staging: { id: null, made: [] } };
}
