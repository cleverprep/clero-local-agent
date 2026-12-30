import path from "node:path";
import {
  HARNESS_SKILLS_VERSION,
  type HarnessSkillCopy,
  type HarnessSkillLock,
  type HarnessSkillRow,
  type HarnessSkillsList
} from "@clero-local-agent/protocol";
import { currentSkillHomes, discoverSkills, type Discovery, type FoundSkill } from "./discover.ts";
import { readSkillFiles, type Budget, type SkillContents } from "./files.ts";
import { skillFolders, type SkillHomes } from "./folders.ts";
import { countKept, isKeptGone, KEPT_LIMITS } from "./kept.ts";
import { asADiskCompares } from "./names.ts";
import { openChange } from "./notes.ts";
import { allPlaces, missedHere, placeKey, placeOf, shownInstallation, type Change, type PlaceFile } from "./places.ts";
import { readSkillsLock } from "./skills-lock.ts";
import { isStoreReal } from "./store.ts";
import { shownText } from "./text.ts";

export const SKILLS_TIME_LIMIT_MS = 10_000;
/** Skills whose files are read. Those after them are shown without a fingerprint. */
const MAX_READ_SKILLS = 500;
const READ_AT_ONCE = 8;

export type ListSkillsOptions = { homes?: SkillHomes; timeLimitMs?: number; maxReadSkills?: number };

/**
 * All skills of the coding apps on this computer, see
 * docs/harness-skills.md. Reads only. A skill or a folder that
 * cannot be read is a row that says so, or is left out; it never fails the list.
 */
export async function listHarnessSkills(options: ListSkillsOptions = {}): Promise<HarnessSkillsList> {
  const startedAt = Date.now();
  const timeLimitMs = options.timeLimitMs ?? SKILLS_TIME_LIMIT_MS;
  const found: Discovery = { folders: [], skills: [], complete: true };
  const contents = new Map<string, SkillContents>();
  const clero: Clero = { records: new Map(), copies: new Map(), broken: new Set() };
  let lock = new Map<string, HarnessSkillLock>();
  let kept = { copies: 0, used: 0 };
  let isSearched = false;

  const work = async (budget: Budget) => {
    const homes = options.homes ?? await currentSkillHomes();
    const isOurs = await isStoreReal(homes);
    [lock, kept] = await Promise.all([readSkillsLock(homes), isOurs ? countKept(homes).catch(() => kept) : kept]);
    await discoverSkills(homes, budget, found);
    // Also what Clero wrote down is a part of it: else a skill that is open, or missing, would not be told.
    isSearched = !isOurs || await readClero(homes, found.skills, clero);
    // The person's own come first: they matter most when the limits are reached.
    const roots = [...new Set(found.skills.flatMap(skill => skill.root ?? []))].slice(0, options.maxReadSkills ?? MAX_READ_SKILLS);
    await Promise.all(Array.from({ length: READ_AT_ONCE }, async () => {
      for (let root = roots.shift(); root !== undefined && !budget.isOver(); root = roots.shift()) {
        contents.set(root, await readSkillFiles(root, budget));
      }
    }));
  };
  await withinTime(work, timeLimitMs);

  return {
    version: HARNESS_SKILLS_VERSION,
    checked_at: new Date().toISOString(),
    duration_ms: Date.now() - startedAt,
    platform: process.platform,
    // Reading that stopped is told by each copy; searching that stopped only here.
    complete: found.complete && isSearched,
    folders: found.folders,
    skills: rowsOf(found.skills, contents, clero, lock),
    kept_count: kept.copies,
    kept_slots: { used: kept.used, limit: KEPT_LIMITS.keptCopies },
    // Nothing blocks any more: what was interrupted concerns its own place.
    blocked: null
  };
}

/**
 * Runs `work` for at most `limitMs`. It is told to stop at the limit; when it
 * hangs in a file system that does not answer, nobody waits for it any more.
 */
export async function withinTime<T>(work: (budget: Budget) => Promise<T>, limitMs: number): Promise<T | undefined> {
  const end = Date.now() + limitMs;
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work({ isOver: () => Date.now() >= end }),
      new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), limitMs + 250); })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** What Clero wrote down: of a skill by its name, of each place by its id, and the names of which something cannot be read. */
type Open = { file: PlaceFile; folder: string; /** Null when nothing is open there. */ change: Change | null; /** What left it and is still among the kept ones, as far as anybody can say. */ kept: string[] };
type Clero = { records: Map<string, Open[]>; copies: Map<string, PlaceFile>; broken: Set<string> };

async function readClero(homes: SkillHomes, skills: readonly FoundSkill[], into: Clero): Promise<boolean> {
  const { files, broken, isComplete } = await allPlaces(homes);
  if (files.length + broken.size === 0) return isComplete;
  // By the real folders of today. One that cannot be looked at has no records to show.
  const roots = new Map<string, string>();
  for (const folder of skillFolders(homes)) {
    const place = folder.kind === "personal" ? await placeOf(folder, "-", homes).catch(() => null) : null;
    if (place) roots.set(folder.id, path.dirname(place));
  }
  const folders = new Set(roots.values());
  for (const file of files) {
    const folder = [...roots].find(([, root]) => root === path.dirname(file.path))?.[0];
    if (folder === undefined) continue;
    const name = path.basename(file.path);
    const change = await openChange(homes, file);
    const kept: string[] = [];
    for (const item of missedHere(change)) if (!await isKeptGone(homes, item.kept)) kept.push(item.kept);
    into.records.set(name, [...into.records.get(name) ?? [], { file, folder, change, kept }]);
  }
  for (const { kind, name, place } of skills) {
    if (kind !== "personal") continue;
    if ([...folders].some(folder => broken.has(placeKey(path.join(folder, name))))) into.broken.add(name);
    // Clero writes real folders, so a link is somebody else's.
    const record = place.link ? undefined : into.records.get(name)?.find(({ file }) => file.path === path.join(roots.get(place.folder) ?? "", name));
    if (record) into.copies.set(place.id, record.file);
  }
  return isComplete;
}

/** What Clero wrote down of the skill: the choice of the person, and what was not brought to its end. */
function writtenDown(records: readonly Open[]): Pick<HarnessSkillRow, "chosen_apps" | "unfinished"> {
  const newest = records.toSorted((one, two) => two.file.at.localeCompare(one.file.at));
  const chosen = newest.find(({ file }) => file.apps.length > 0)?.file.apps;
  const open = newest.flatMap(({ change, folder, kept }) => change ? [{ change, folder, kept }] : []);
  if (!open[0]) return chosen ? { chosen_apps: chosen } : {};
  const { action, version_id } = open[0].change;
  const kept = open.flatMap(item => item.kept);
  return {
    ...(chosen ? { chosen_apps: chosen } : {}),
    unfinished: {
      action, version_id, apps: [...new Set(open.flatMap(({ change }) => change.apps))], ...(kept.length > 0 ? { kept } : {}),
      operations: [...new Set(open.map(({ change }) => change.operation))],
      places: open.map(({ change, folder, kept: missed }) => ({ folder, operation_id: change.operation, action: change.action, apps: change.apps, source: change.source, kept: missed }))
    }
  };
}

function rowsOf(
  skills: readonly FoundSkill[],
  contents: ReadonlyMap<string, SkillContents>,
  clero: Clero,
  lock: ReadonlyMap<string, HarnessSkillLock>
): HarnessSkillRow[] {
  const rows = new Map<string, { row: HarnessSkillRow; copies: Map<string, HarnessSkillCopy> }>();
  for (const skill of skills) {
    const key = rowKey(skill);
    let entry = rows.get(key);
    if (!entry) {
      const row: HarnessSkillRow = { name: shownText(skill.name, 100) ?? "?", kind: skill.kind, plugin: skill.plugin, copies: [] };
      rows.set(key, entry = { row, copies: new Map() });
    }
    const root = skill.root ?? skill.place.id;
    const known = entry.copies.get(root);
    if (known) {
      known.places.push(skill.place);
      continue;
    }
    const copy = copyOf(skill, contents.get(root));
    entry.copies.set(root, copy);
    entry.row.copies.push(copy);
  }
  for (const skill of skills) {
    if (skill.kind !== "personal") continue;
    const { row, copies } = rows.get(rowKey(skill))!;
    const copy = copies.get(skill.root ?? skill.place.id)!;
    const mine = clero.copies.get(skill.place.id)?.installed;
    if (mine) copy.clero = shownInstallation(mine, skill.root === null ? undefined : contents.get(skill.root));
    Object.assign(row, writtenDown(clero.records.get(skill.name) ?? []));
    if (clero.broken.has(skill.name)) row.record_unreadable = true;
  }
  // What was interrupted can have left no copy at all: the person has to see it all the same.
  for (const [name, records] of clero.records) {
    const key = JSON.stringify(["personal", null, asADiskCompares(name)]);
    if (records.some(({ change }) => change) && !rows.has(key)) rows.set(key, { row: { name: shownText(name, 100) ?? "?", kind: "personal", plugin: null, copies: [], ...writtenDown(records) }, copies: new Map() });
  }
  for (const { row } of rows.values()) {
    if (row.kind !== "personal") continue;
    addLock(row, lock);
    const folders = row.copies.flatMap(copy => copy.places.map(place => place.folder));
    if (new Set(folders).size < folders.length) row.ambiguous = true;
  }
  return [...rows.values()].map(({ row }) => row);
}

/** Some systems take `Report` and `report` for one folder, and two forms of an accent. */
function rowKey({ kind, plugin, place, name }: FoundSkill): string {
  return JSON.stringify([kind, plugin && [plugin.name, plugin.version, place.apps], asADiskCompares(name)]);
}

function copyOf(skill: FoundSkill, contents: SkillContents | undefined): HarnessSkillCopy {
  const read = contents?.state === "ok" ? contents : null;
  return {
    places: [skill.place],
    state: skill.problem ?? contents?.state ?? "not_read",
    title: skill.header.name,
    description: skill.header.description,
    fingerprint: read?.fingerprint ?? null,
    skill_md_hash: contents?.skillMdHash ?? null,
    files: read?.files.length ?? null,
    bytes: read?.bytes ?? null,
    lock: null,
    clero: null
  };
}

function addLock(row: HarnessSkillRow, lock: ReadonlyMap<string, HarnessSkillLock>): void {
  // The "skills" tool keeps its files in ~/.agents/skills. A copy elsewhere is its own only with the same files.
  const entry = lock.get(row.name.toLowerCase());
  const original = entry && row.copies.find(copy => copy.places.some(place => place.folder === "agents" && !place.link));
  for (const copy of row.copies) {
    if (original && (copy === original || (copy.fingerprint !== null && copy.fingerprint === original.fingerprint))) copy.lock = entry;
  }
}
