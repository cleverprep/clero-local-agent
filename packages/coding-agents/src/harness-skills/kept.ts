import os from "node:os";
import path from "node:path";
import { HARNESS_SKILLS_VERSION, type HarnessSkillApp, type HarnessSkillKept, type HarnessSkillsKeptList } from "@clero-local-agent/protocol";
import { flushFolder, makeFolder, parentOf, SkillProblem, type Made, type SkillWork } from "./disk.ts";
import { isRecord } from "./files.ts";
import { isAppList, personalFolder, shownPath, skillHomes, type SkillHomes } from "./folders.ts";
import { isPlainName } from "./names.ts";
import { openChange } from "./notes.ts";
import { allPlaces, isInstalled, isKey, missedHere, readRecord, type Installed } from "./places.ts";
import { createOwn, emptyFile, isId, isStoreReal, namesIn, prepared, readOwn, storeAt, type Standing } from "./store.ts";
import { shownText } from "./text.ts";
import { deleteTree, identityNow, readTree, sizeOf, type Tree } from "./tree.ts";

/*
 * Whatever left an app's folder: ~/.clero/skills/kept/<id>/ with
 *
 *   note.json    what it is and where it was, written before it is moved
 *   files        the folder itself, or the link that was in its place
 *
 * It stays until the person asks for exactly this copy to be cleared, with what
 * is in it by then. Nothing else deletes here, nothing looks at how old one is,
 * and nothing takes a copy back out. What has no note of Clero's is not Clero's.
 */
export type KeptCopy = {
  name: string;
  title: string | null;
  description: string | null;
  folder: string;
  /** Its exact place, to put it back there. */
  path: string;
  apps: HarnessSkillApp[];
  link: boolean;
  fingerprint: string | null;
  /** What Clero had put there, and the apps that were chosen. */
  installed: Installed | null;
  chosen: HarnessSkillApp[];
};
type Note = KeptCopy & {
  version: 4;
  id: string;
  group: string;
  kept_at: string;
  /** The key of the record that says whether somebody still misses it: that of the place the operation changed, which can have another spelling. */
  record: string;
};

export const KEPT_LIMITS = Object.freeze({ copyBytes: 200 * 1024 * 1024, copyEntries: 10_000, keptCopies: 5_000 });
export const KEPT_ON_PAGE = 100;
/** Of reading them for one page. What is left is on the next one. */
const PAGE_MS = 10_000;

function keptAt(homes: SkillHomes, id: string) {
  const root = path.join(storeAt(homes).kept, id);
  return { root, note: path.join(root, "note.json"), files: path.join(root, "files") };
}

/** Makes everything but the files, which are moved to the place that is given back. `made`: to be taken away again when nothing comes. What fails here is, at the end of the operation. */
export async function prepareKept(work: SkillWork, id: string, group: string, record: string, copy: KeptCopy): Promise<{ files: string; made: Made[] }> {
  const at = keptAt(work.homes, id);
  const before = work.staging.made.length;
  await makeFolder(work, at.root, 0o700, work.staging.made);
  await createOwn(work, at.note, `${JSON.stringify({ version: 4, id, group, record, kept_at: new Date(work.now()).toISOString(), ...copy } satisfies Note)}\n`);
  await flushFolder(work, at.root);
  return { files: at.files, made: work.staging.made.splice(before) };
}

/**
 * `hasFiles` is only about the files: it counts whatever becomes of the note.
 * `note` is null when it is none of Clero's: then nobody touches it.
 */
export type KeptEntry = { id: string; files: string; hasFiles: boolean; note: Note | null; standing: Standing | null };

/** Null when nothing is there. Throws when it cannot be looked at now: that says nothing about it. */
export async function keptEntry(homes: SkillHomes, id: string): Promise<KeptEntry | null> {
  if (!isId(id) || !await isStoreReal(homes)) return null;
  const at = keptAt(homes, id);
  const root = identityNow(at.root);
  if (!root?.startsWith("folder:")) return null;
  const hasFiles = identityNow(at.files) !== null;
  const own = await readOwn(at.note);
  if (own.state === "unavailable") throw new SkillProblem("record_unreadable");
  const note = own.state === "ok" && isRecord(own.json) && isNote(own.json, id, homes) ? own.json : null;
  return { id, files: at.files, hasFiles, note, standing: note && own.state === "ok" ? own : null };
}

/** Whether these files are surely not there any more. Nothing else ends that somebody misses them. */
export async function isKeptGone(homes: SkillHomes, id: string): Promise<boolean> {
  try {
    return await isStoreReal(homes) && identityNow(keptAt(homes, id).files) === null;
  } catch {
    return false;
  }
}

function isNote(note: Record<string, unknown>, id: string, homes: SkillHomes): note is Note {
  const isText = (value: unknown) => value === null || typeof value === "string";
  return note.version === 4 && isKey(note.record) && note.id === id && typeof note.group === "string"
    && typeof note.kept_at === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(note.kept_at) && !Number.isNaN(Date.parse(note.kept_at))
    && isPlainName(note.name) && typeof note.folder === "string" && personalFolder(note.folder, homes) !== undefined
    && typeof note.path === "string" && path.isAbsolute(note.path) && path.basename(note.path) === note.name && isAppList(note.apps) && isAppList(note.chosen) && typeof note.link === "boolean"
    && [note.title, note.description, note.fingerprint].every(isText) && (note.installed === null || isInstalled(note.installed));
}

/** To put it back, or to clear it, as it is now. Null when it is gone. */
export async function readKept(work: SkillWork, id: string): Promise<{ note: Note; tree: Tree; files: string } | null> {
  const entry = await keptEntry(work.homes, id);
  return entry?.hasFiles && entry.note ? { note: entry.note, tree: await readTree(work, entry.files), files: entry.files } : null;
}

/**
 * One that cannot be looked at is in no list, and holds up no other. `used`: how
 * many names there are, whatever they are: each is a copy, or one of `empty`,
 * places of copies that never came, or `unreadable`.
 */
async function allKept(homes: SkillHomes): Promise<{ entries: (KeptEntry & { note: Note })[]; empty: string[]; used: number; unreadable: number }> {
  const names = await namesIn(storeAt(homes).kept);
  const entries: (KeptEntry & { note: Note })[] = [];
  const empty: string[] = [];
  let unreadable = 0;
  for (const id of names) {
    const entry = await keptEntry(homes, id).catch(() => null);
    if (entry?.hasFiles && entry.note) entries.push(entry as KeptEntry & { note: Note });
    else if (entry && !entry.hasFiles && await isEmpty(homes, entry).catch(() => false)) empty.push(id);
    else unreadable += 1;
  }
  return { entries, empty, used: names.length, unreadable };
}

/** Nothing is in it but Clero's note, or what is left of one that could not be written. */
async function isEmpty(homes: SkillHomes, { id, note }: KeptEntry): Promise<boolean> {
  const at = keptAt(homes, id);
  const names = await namesIn(at.root);
  return names.length === 0 || (names.join() === path.basename(at.note) && (note !== null || await emptyFile(at.note) !== null));
}

export async function countKept(homes: SkillHomes): Promise<{ copies: number; used: number }> {
  const { entries, used } = await allKept(homes);
  return { copies: entries.length, used };
}

/** How many more copies there may be. */
export async function copiesLeft(work: SkillWork): Promise<number> {
  return work.limits.keptCopies - (await namesIn(storeAt(work.homes).kept, work.limits.keptCopies)).length;
}

/** Every copy that something open still misses. */
async function allMissed(homes: SkillHomes): Promise<Set<string>> {
  const missed = new Set<string>();
  for (const file of (await allPlaces(homes)).files) for (const { kept } of missedHere(await openChange(homes, file))) missed.add(kept);
  return missed;
}

/** `harness_skills.kept`, one page. `after` names the last copy of the page before, also when it is gone by now. Null when it is no such mark. */
export async function harnessSkillsKept(after: unknown, options: { homes?: SkillHomes } = {}): Promise<HarnessSkillsKeptList | null> {
  const homes = options.homes ?? skillHomes(os.homedir());
  if (after !== undefined && !(typeof after === "string" && /^\d{4}-\d\d-\d\dT[\d:.]+Z_[0-9a-f]{24}$/.test(after))) return null;
  const work = { homes, limits: KEPT_LIMITS };
  const isReal = await isStoreReal(homes);
  const [at, before] = (after ?? "").split("_") as [string, string];
  const { entries, used, unreadable } = isReal ? await allKept(homes) : { entries: [], used: 0, unreadable: 0 };
  const rest = entries.filter(({ id, note }) => (after === undefined || note.kept_at < at || (note.kept_at === at && id > before)))
    .sort((one, two) => two.note.kept_at.localeCompare(one.note.kept_at) || one.id.localeCompare(two.id));
  const missed = isReal ? await allMissed(homes) : new Set<string>();
  const kept: HarnessSkillKept[] = [];
  const end = Date.now() + PAGE_MS;
  for (const { note, files, id } of rest) {
    if (kept.length === KEPT_ON_PAGE || (kept.length > 0 && Date.now() > end)) break;
    // Somebody can have written into it since: a program that had a file of it open, for one.
    const tree = await readTree(work, files).catch(() => null);
    kept.push(shownKept(note, tree?.digest ?? null, tree ?? await sizeOf(work, files), missed.has(id), homes));
  }
  const last = kept.at(-1);
  const leftover = isReal ? await leftovers(work) : null;
  return {
    version: HARNESS_SKILLS_VERSION, kept, slots: { used, limit: KEPT_LIMITS.keptCopies, unreadable }, next: last && rest.length > kept.length ? `${last.kept_at}_${last.id}` : null,
    ...(leftover && leftover.count > 0 ? { leftovers: { count: leftover.count, bytes: leftover.bytes } } : {})
  };
}

function shownKept(note: Note, tree: string | null, { files, bytes }: { files: number; bytes: number }, isMissed: boolean, homes: SkillHomes): HarnessSkillKept {
  const { id, group, kept_at, folder, apps, link, fingerprint, installed } = note;
  return {
    id, group, name: shownText(note.name, 100) ?? "?", title: shownText(note.title, 100), description: shownText(note.description, 300),
    kept_at, until: null, fingerprint, tree, files, bytes, folder, path: shownText(shownPath(note.path, homes), 1_000) ?? "?", apps, link, ...(isMissed ? { unfinished: true as const } : {}),
    clero: installed && { organization_id: installed.organization_id, skill_id: installed.skill_id, version_id: installed.version_id, installed_at: installed.installed_at, changed: tree !== installed.tree }
  };
}

/** What interrupted operations prepared: new copies, and the places of kept ones whose files never came, or that are empty. */
export async function leftovers(work: Pick<SkillWork, "homes" | "limits" | "signal">): Promise<{ count: number; bytes: number; staged: string[]; notes: string[] }> {
  const { ids, bytes } = await prepared(work);
  const notes = (await allKept(work.homes)).empty;
  return { count: ids.length + notes.length, bytes, staged: ids, notes };
}

/** Takes away the note of a copy whose files are not there, and the empty folder. Whatever else is in it is somebody's: then false. */
export async function dropNote(work: SkillWork, id: string, begin = () => {}): Promise<boolean> {
  const entry = await keptEntry(work.homes, id);
  if (!entry) return true;
  if (entry.hasFiles || !await isEmpty(work.homes, entry)) return false;
  const at = keptAt(work.homes, id);
  const root = identityNow(at.root)!;
  work.known.set(at.root, root);
  const note = entry.standing ?? await emptyFile(at.note);
  if (note) {
    begin();
    await work.disk.removeFile(at.note, { parent: root, id: note.id, mode: note.mode, value: note.value });
  }
  begin();
  await work.disk.removeFolder(at.root, { parent: parentOf(work, at.root), id: root });
  return true;
}

/**
 * Deletes one copy for good: the only thing that ever deletes a skill. Each file
 * goes only while it is what the person saw in the list, in the very folder in
 * which it was. `begin` is asked before each deletion. Throws a problem when
 * nothing was deleted; false: a part of it is left.
 */
export async function clearKept(work: SkillWork, id: string, tree: string, begin: () => void): Promise<boolean> {
  const copy = await readKept(work, id);
  if (!copy) throw new SkillProblem("kept_gone");
  // What the record of its place says has to be known: the person may still miss this one.
  const record = await readRecord(work.homes, copy.note.record);
  const isMissed = record && missedHere(await openChange(work.homes, record)).some(({ kept }) => kept === id);
  // By the same way as the list, too: whatever stands in the note, what is told as needed there is not deleted here.
  if (isMissed || (await allMissed(work.homes)).has(id)) throw new SkillProblem("kept_needed");
  if (copy.tree.digest !== tree) throw new SkillProblem("changed_meanwhile");
  const root = path.dirname(copy.files);
  work.known.set(root, identityNow(root)!);
  let isBegun = false;
  let problem: unknown = null;
  await deleteTree(work, copy.files, copy.tree.entries, begin, () => { isBegun = true; }).catch((error: unknown) => { problem = error; });
  if (!await isKeptGone(work.homes, id)) {
    // Not even the first one went.
    if (!isBegun) throw problem ?? new SkillProblem("changed_meanwhile");
    return false;
  }
  // What was asked for is done. A note that stays is told as a leftover.
  await dropNote(work, id, begin).catch(() => undefined);
  return true;
}
