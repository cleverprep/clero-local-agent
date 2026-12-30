import path from "node:path";
import { HARNESS_SKILLS_VERSION, type HarnessSkillFolderResult, type HarnessSkillResult, type HarnessSkillsCode, type HarnessSkillsOperation } from "@clero-local-agent/protocol";
import { lookAt } from "./discover.ts";
import { problemCode, SkillProblem, unlessStopped, type SkillWork } from "./disk.ts";
import { readSkillFiles } from "./files.ts";
import { personalFolder, type SkillFolder } from "./folders.ts";
import { isKeptGone } from "./kept.ts";
import { asADiskCompares } from "./names.ts";
import { openChange, type NotedClearing, type NotedSkill, type NotedStep, type OperationNote } from "./notes.ts";
import { missedHere, placeOf, readPlace, type Change, type PlaceFile } from "./places.ts";
import { digestNow } from "./tree.ts";

/*
 * Answers. There is one way to one, right after an operation and at any time
 * later: from its note (see notes.ts), and from the disk as it is now. Only what
 * stands there as done is told as done, and only while all of it is so. Reading
 * changes nothing. The note stays, so that no operation is done twice.
 */

/** Whether an app that looks here finds this skill, and can use it: through a link too, with all of its files. */
export async function isUsable(work: Pick<SkillWork, "homes" | "signal">, folder: SkillFolder, name: string, fingerprint: string): Promise<boolean> {
  const skill = await lookAt(folder, name, null, work.homes);
  if (!skill?.usable || skill.root === null) return false;
  const contents = await readSkillFiles(skill.root, { isOver: () => work.signal?.aborted === true });
  return contents.state === "ok" && contents.fingerprint === fingerprint;
}

export async function answerOf(work: SkillWork, note: OperationNote): Promise<HarnessSkillsOperation> {
  if (note.cleared) return operationOf(note, await Promise.all(note.cleared.map(copy => clearingOf(work, copy))), work);
  const skills: HarnessSkillResult[] = [];
  for (const skill of note.skills) {
    if (skill.code || (skill.steps.length === 0 && !skill.idle)) skills.push(refusalOf(skill.name, new SkillProblem(skill.code ?? "stopped")));
    else skills.push(await resultOf(work, note.operation_id, skill));
  }
  return operationOf(note, skills, work);
}

type End = { step: NotedStep; result: HarnessSkillFolderResult; kept: string | null; isOpen: boolean; /** Nothing was changed here, and nobody wrote down that it was over. */ isWaiting?: boolean };

async function resultOf(work: SkillWork, operation: string, { name, steps, stays, left, idle }: NotedSkill): Promise<HarnessSkillResult> {
  const ends: End[] = [];
  for (const step of steps) {
    const end = await endOf(work, operation, step);
    // A link of another name that led to this skill, and went with it: else its folder would be told twice, and nobody knew which is which.
    ends.push(asADiskCompares(step.name) === asADiskCompares(name) ? end : { ...end, result: { ...end.result, name: step.name } });
  }
  const isDone = ({ result }: End) => ["written", "removed", "unchanged"].includes(result.state);
  let state: HarnessSkillResult["state"] = idle === "unfinished" || ends.some(end => end.isOpen) || (ends.some(end => end.isWaiting) && !ends.some(end => isDone(end) && end.step.isChange)) ? "unfinished" : ends.every(isDone) ? "done" : ends.some(end => isDone(end) && end.step.isChange) ? "partial" : "failed";
  let code = state === "done" ? null : (ends.find(end => end.isOpen && end.result.code) ?? ends.find(end => end.result.code))?.result.code ?? "stopped";
  // What it counted on has to be there too, also when it had nothing to do.
  for (const stay of state === "done" ? stays : []) {
    if (!await isUsable(work, personalFolder(stay.folder, work.homes)!, stay.name, stay.fingerprint)) [state, code] = ["unfinished", "changed_meanwhile"];
  }
  return {
    // Clero's own unchanged copies are kept like all others, but told only where the person may need them.
    id: name, name, state, code, folders: ends.map(end => end.result), left, kept: ends.flatMap(({ kept, step, isOpen }) => kept !== null && (!step.isOwn || isOpen) ? kept : [])
  };
}

/** How a step ended, by the note and by the disk. It is open when it is not as it was, and not as it was asked for either, or nobody can say. */
async function endOf(work: SkillWork, operation: string, step: NotedStep): Promise<End> {
  const { homes } = work;
  const { folder: id, apps, end } = step;
  const of = (state: HarnessSkillFolderResult["state"], code: HarnessSkillsCode | null, kept: string | null, now?: HarnessSkillFolderResult["now"]): End =>
    ({ step, kept, isOpen: now !== undefined, result: { folder: id, apps, state, code, ...(now ? { now } : {}) } });
  if (end?.outcome === "failed") return of("failed", end.code, null);
  if (end?.outcome === "not_done") return of("not_done", null, null);
  // Also when nobody can look at it just now: only what is surely gone is not named.
  const kept = step.kept && !await isKeptGone(homes, step.kept) ? step.kept : null;
  try {
    const folder = personalFolder(id, homes);
    if (!folder || await placeOf(folder, step.name, homes) !== step.path) return of("failed", end?.code ?? "changed_meanwhile", kept, "unknown");
    const location = path.join(folder.path, step.name);
    const digest = await digestNow(work, location);
    const now = digest === null ? "nothing" : digest === "unavailable" ? "unknown" : digest === step.to ? "new" : digest === step.from ? "old" : "other";
    const open = (code: HarnessSkillsCode) => of("failed", end?.code ?? code, kept, now);
    const record = await readPlace(homes, step.path);
    const openNow = record && await openChange(homes, record);
    const isNoted = isAsNoted(step, record, openNow, operation);
    if (end === null) {
      // Nobody wrote down how it ended. Only when nothing at all shows that it was begun, it was not.
      const isBegun = kept !== null || (record?.change?.operation === operation && record.change.state !== "waiting") || missedHere(openNow).some(item => item.operation === operation) || digest !== step.from || (step.isChange && step.kind === "keep" && isNoted);
      return isBegun ? open("stopped") : { ...of("not_done", null, null), isWaiting: openNow?.operation === operation };
    }
    if (end.outcome === "unfinished") return open("changed_meanwhile");
    // Of what only stayed, "done" also means that an app can use it, wherever a link leads.
    if (digest === step.to && step.fingerprint && !await isUsable(work, folder, step.name, step.fingerprint)) return open("changed_meanwhile");
    if (digest !== step.to || !isNoted) return open(digest === "unavailable" ? "write_failed" : "changed_meanwhile");
    return of(({ write: "written", take: "removed", keep: "unchanged" } as const)[step.kind], null, kept);
  } catch (error: unknown) {
    unlessStopped(error);
    return of("failed", end?.code ?? problemCode(error), kept, "unknown");
  }
}

/** Whether what is written down of the place is still what this step left there: whose the copy is, which version, and for which apps. */
function isAsNoted({ kind, version, to, chosen }: NotedStep, record: PlaceFile | null, open: Change | null, operation: string): boolean {
  const now = record?.installed ?? null;
  const isVersion = version === null ? now === null
    : now?.skill_id === version.skill_id && now.version_id === version.version_id && now.organization_id === version.organization_id;
  // Of a copy that stayed the record can say another tree: it was edited before.
  const isTree = now === null || kind !== "write" || now.tree === to;
  const isChosen = kind === "take" || now === null || (record!.apps.length === chosen.length && chosen.every(app => record!.apps.includes(app)));
  const isOpen = open !== null && !(open.state === "done" && open.operation === operation);
  return !isOpen && isVersion && isTree && isChosen;
}

/** Of `clear_kept`, when nothing of it was begun. */
export const refusedClearing = ({ id, name }: NotedClearing, problem: SkillProblem): HarnessSkillResult => ({ ...refusalOf(name, problem), id: id ?? "leftovers" });

async function clearingOf(work: SkillWork, copy: NotedClearing): Promise<HarnessSkillResult> {
  const { id, name, end } = copy;
  const result = id ?? "leftovers";
  if (end?.outcome === "failed") return refusedClearing(copy, new SkillProblem(end.code));
  // Only what is surely gone is gone.
  const isLeft = id === null ? end?.outcome !== "done" : !await isKeptGone(work.homes, id);
  return { id: result, name, state: isLeft ? "unfinished" : "done", code: isLeft ? end?.code ?? "stopped" : null, folders: [], kept: isLeft && id !== null ? [id] : [], left: [] };
}

/** These are no rule and no question: something did not work. */
const FAILURES: ReadonlySet<HarnessSkillsCode> = new Set<HarnessSkillsCode>([
  "download_failed", "download_refused", "package_wrong", "disk_full", "no_rights", "in_use", "write_failed", "stopped", "disk_not_supported", "helper_missing"
]);

/** Of a skill nothing of which was changed. */
export function refusalOf(name: string, { code, details }: SkillProblem): HarnessSkillResult {
  return { id: name, name, state: FAILURES.has(code) ? "failed" : "refused", code, folders: [], kept: [], left: [], ...(details ? { details } : {}) };
}

export function operationOf(note: Pick<OperationNote, "operation_id" | "action"> & { finished_at?: string | null }, skills: HarnessSkillResult[], work: Pick<SkillWork, "now">): HarnessSkillsOperation {
  const states = new Set(skills.map(skill => skill.state));
  const state = states.has("unfinished") ? "unfinished" : states.size === 1 ? [...states][0]! : states.has("done") || states.has("partial") ? "partial" : "failed";
  return {
    version: HARNESS_SKILLS_VERSION, operation_id: note.operation_id, action: note.action, state,
    finished_at: state === "unfinished" ? null : note.finished_at ?? new Date(work.now()).toISOString(), skills
  };
}
