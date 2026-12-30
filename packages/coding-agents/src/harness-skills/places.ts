import { realpath } from "node:fs/promises";
import path from "node:path";
import type { HarnessSkillAction, HarnessSkillApp, HarnessSkillCleroRecord, HarnessSkillVersion } from "@clero-local-agent/protocol";
import { codeIn, flushFolder, NotFlushed, SkillProblem, type SkillWork } from "./disk.ts";
import { isMissing, isRecord, sha256Of, type SkillContents } from "./files.ts";
import { folderParts, isAppList, skillFolders, type SkillFolder, type SkillHomes } from "./folders.ts";
import { asADiskCompares, isPlainName } from "./names.ts";
import { isId, namesIn, Overwritten, readOwn, removeJson, storeAt, writeJson, type Standing } from "./store.ts";

/*
 * `~/.clero/skills/places/<key>.json`: what Clero put into one exact place, the
 * real path of one skill folder. The disk is the truth: a copy is Clero's only
 * when the whole tree in the place still equals `installed.tree`. Otherwise it
 * is the person's, whatever stands here.
 *
 * On most disks names that differ only in capitals or accents are one place, and
 * nowhere does Clero change one of two such entries. So they have one record,
 * under one key, whichever of them stands in it.
 *
 * `change` is there from before the first move until the note of the operation
 * says for good that this place is as it was asked for. When it is still there
 * afterwards, that did not happen, and nobody but the person decides what now.
 * What an earlier operation took away from here and nobody brought back goes
 * along in `missed`, through as many interruptions as there are, until something
 * in exactly this place came to its end.
 *
 * A record that is there and cannot be read is not the same as none: nothing is
 * changed in its place. Its path is only compared with the places of the fixed
 * table; nothing is ever opened by it.
 */
export type Installed = {
  organization_id: number | null;
  skill_id: string;
  version_id: string;
  installed_at: string;
  /** Of the whole folder, see tree.ts. */
  tree: string;
  /** Of what the list reads, see shownDigest. */
  shown: string;
};
/** With what the same can be asked for again. `from`: the place that was copied. */
export type Source = { skill: HarnessSkillVersion | null; from: string | null; kept: string | null };
export type Change = {
  operation: string;
  action: HarnessSkillAction;
  version_id: string | null;
  source: Source;
  /** That still wait for it. */
  apps: HarnessSkillApp[];
  /** The copy that was here when it began. */
  kept: string | null;
  missed: { operation: string; kept: string }[];
  /**
   * `waiting`: nothing was changed here yet, but the same operation begins in
   * another place first; it counts once all of them wait, see openChange.
   * `begun`; `done`: all of it was done and looked at here, and it is over once
   * the note of the operation says so too.
   */
  state: "waiting" | "begun" | "done";
  /** Of `waiting`: what was open here before, and is still when nothing was begun. It counted, so it is `begun`. */
  before: Change | null;
};
export type PlaceFile = {
  version: 6;
  path: string;
  /** The apps the person chose for the skill, and when. Empty as long as nothing was brought to its end here. */
  apps: HarnessSkillApp[];
  at: string;
  installed: Installed | null;
  change: Change | null;
};

const ACTIONS: readonly HarnessSkillAction[] = ["add", "update", "set_apps", "fill_in", "adopt", "remove", "put_back", "keep_as_is", "clear_kept", "set_aside"];
export const isAction = (value: unknown): value is HarnessSkillAction => (ACTIONS as readonly unknown[]).includes(value);
/** Of an id of the server, or a time: what `request.ts` takes. */
const isShort = (value: unknown) => typeof value === "string" && /^[\x21-\x7e]{1,200}$/.test(value);
const MAX_PLACES = 5_000;
export const placeKey = (place: string) => sha256Of(`place\0${path.join(path.dirname(place), asADiskCompares(path.basename(place)))}`).slice(0, 24);
export const isKey = (key: unknown): key is string => isId(key);
const fileOf = (homes: SkillHomes, key: string) => path.join(storeAt(homes).places, `${key}.json`);

/** The real path, also of a folder that does not exist yet: below the first part nothing is a link. */
export async function placeOf(folder: SkillFolder, name: string, homes: SkillHomes): Promise<string> {
  // Another error is no answer: the record would be looked for under a name it does not have.
  const realOf = (location: string) => realpath(location).catch((error: unknown) => { if (isMissing(error)) return null; throw error; });
  const real = await realOf(folder.path);
  if (real) return path.join(real, name);
  const start = path.dirname(folderParts(folder.path, homes)[0]!);
  return path.join(await realOf(start) ?? start, path.relative(start, folder.path), name);
}

/** The folder of today's table in which this place is. */
export async function folderOfPlace(place: string, homes: SkillHomes): Promise<SkillFolder | null> {
  for (const folder of skillFolders(homes)) {
    if (folder.kind === "personal" && await placeOf(folder, path.basename(place), homes) === place) return folder;
  }
  return null;
}

/** What each record was on the disk when it was read or written here: only that one is replaced. */
const standings = new WeakMap<PlaceFile, Standing>();

/** Throws when there is one that cannot be read. Its path can be another way to write the same place. */
export const readPlace = (homes: SkillHomes, place: string): Promise<PlaceFile | null> => readRecord(homes, placeKey(place));
export async function readRecord(homes: SkillHomes, key: string): Promise<PlaceFile | null> {
  const own = await readOwn(fileOf(homes, key));
  if (own.state === "none") return null;
  const file = own.state === "ok" ? placeFile(own.json) : null;
  if (own.state !== "ok" || !file || placeKey(file.path) !== key) throw new SkillProblem("record_unreadable");
  standings.set(file, own);
  return file;
}

/** Of the skill of this name, in the folders of today. */
export async function recordsOf(name: string, homes: SkillHomes): Promise<{ folder: SkillFolder; file: PlaceFile }[]> {
  const records = [];
  for (const folder of skillFolders(homes)) {
    const file = folder.kind === "personal" ? await readPlace(homes, await placeOf(folder, name, homes)) : null;
    if (file) records.push({ folder, file });
  }
  return records;
}

/** For the lists, which change nothing. `broken`: the keys of those that cannot be read. `isComplete`: there are no more than these. */
export async function allPlaces(homes: SkillHomes): Promise<{ files: PlaceFile[]; broken: Set<string>; isComplete: boolean }> {
  const names = await namesIn(storeAt(homes).places, MAX_PLACES);
  const places = { files: [] as PlaceFile[], broken: new Set<string>(), isComplete: names.length <= MAX_PLACES };
  for (const name of names) {
    const own = await readOwn(path.join(storeAt(homes).places, name));
    const file = own.state === "ok" ? placeFile(own.json) : null;
    if (file && name === `${placeKey(file.path)}.json`) places.files.push(file);
    else if (own.state !== "none") places.broken.add(name.replace(/\.json$/, ""));
  }
  return places;
}

/**
 * `before`: the record that was read, which is replaced only while it is still
 * that one. A record that says nothing is none. An error can come after it was
 * written: then it counts, but only when it also survives a power cut.
 */
export async function writePlace(work: SkillWork, file: PlaceFile, before: PlaceFile | null, begin?: () => void): Promise<void> {
  const location = fileOf(work.homes, placeKey(file.path));
  const next = file.installed || file.change ? file : null;
  const standing = before ? standings.get(before) ?? null : null;
  let isAsked = false;
  const ask = () => {
    begin?.();
    isAsked = true;
  };
  try {
    if (next) standings.set(file, await writeJson(work, location, next, standing, ask));
    else if (standing) await removeJson(work, location, standing, ask);
    else ask();
  } catch (error: unknown) {
    // Nobody can say what will stand there.
    const now = isAsked && codeIn(error) !== "STUCK" ? await readOwn(location) : null;
    const isWritten = next ? now?.state === "ok" && now.text === `${JSON.stringify(next)}\n` : now?.state === "none";
    if (!isWritten) throw error;
    if (now?.state === "ok") standings.set(file, now);
    if (error instanceof Overwritten || error instanceof NotFlushed) throw error;
    await flushFolder(work, path.dirname(location));
  }
}

function placeFile(value: unknown): PlaceFile | null {
  const isKept = (kept: unknown) => kept === null || isId(kept);
  const isSource = (source: unknown) => isRecord(source) && isKept(source.from) && isKept(source.kept) && (source.skill === null || isVersion(source.skill));
  const isChange = (change: unknown): boolean => isRecord(change) && isOperation(change.operation) && isAction(change.action) && isAppList(change.apps) && isSource(change.source)
    && (change.version_id === null || isShort(change.version_id)) && isKept(change.kept) && ["waiting", "begun", "done"].includes(change.state as string)
    && (change.before === null || (change.state === "waiting" && isChange(change.before) && (change.before as Change).state === "begun"))
    && Array.isArray(change.missed) && change.missed.every(item => isRecord(item) && isOperation(item.operation) && isId(item.kept));
  return isRecord(value) && value.version === 6 && typeof value.path === "string" && path.isAbsolute(value.path) && isPlainName(path.basename(value.path))
    && isAppList(value.apps) && isShort(value.at) && (value.installed === null || isInstalled(value.installed)) && (value.change === null || isChange(value.change)) ? value as PlaceFile : null;
}
const isOperation = (value: unknown) => typeof value === "string" && /^[A-Za-z0-9-]{8,64}$/.test(value);
const isVersion = (value: unknown) => isRecord(value) && (value.organization_id === null || Number.isSafeInteger(value.organization_id)) && isShort(value.skill_id) && isShort(value.version_id);

/** Whatever left this place and may be missed here: of the last operation and of those before it. */
export const missedHere = (change: Change | null): { operation: string; kept: string }[] =>
  change ? [...change.missed, ...(change.kept ? [{ operation: change.operation, kept: change.kept }] : [])] : [];

export const isDigest = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);

export function isInstalled(value: unknown): value is Installed {
  return isRecord(value) && (value.organization_id === null || Number.isSafeInteger(value.organization_id))
    && [value.skill_id, value.version_id, value.installed_at].every(isShort)
    && [value.tree, value.shown].every(isDigest);
}

/** Of what the list reads: names, contents and the right to run, without what systems leave. */
export function shownDigest(files: readonly { path: string; sha256: string; may_run: boolean }[]): string {
  return sha256Of(files.map(file => JSON.stringify([file.path.normalize("NFC"), file.sha256, file.may_run])).sort().join("\n"));
}

/** For the list, which reads less than a change does. */
export function shownInstallation({ organization_id, skill_id, version_id, installed_at, shown }: Installed, contents: SkillContents | undefined): HarnessSkillCleroRecord {
  const changed = contents?.state === "ok" ? shownDigest(contents.files.map(file => ({ ...file, may_run: file.executable }))) !== shown : null;
  return { organization_id, skill_id, version_id, installed_at, changed };
}
