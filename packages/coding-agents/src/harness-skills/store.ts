import { randomBytes } from "node:crypto";
import { lstat, open, opendir, readlink } from "node:fs/promises";
import path from "node:path";
import { checkSignal, codeIn, DiskError, exchangeEntry, flushFolder, knowStart, makeFolder, moveEntry, parentOf, SkillProblem, unlessStopped, type SkillWork } from "./disk.ts";
import { isMissing, sha256Of } from "./files.ts";
import { cleroSkillsDirectory, skillFolders, type SkillHomes } from "./folders.ts";
import { asADiskCompares } from "./names.ts";
import { deleteTree, identityNow, identityOf, readTree, sizeOf, writeTree, type Contents, type Tree, type TreeEntry } from "./tree.ts";

/*
 * Clero's own folder about skills, `~/.clero/skills`: one for all
 * organizations and programs of Clero on this computer. Only the person can
 * read it. It is on the disk of the skills: all of them come and go by one move.
 */
export function storeAt(homes: SkillHomes) {
  const root = cleroSkillsDirectory(homes);
  const below = (name: string) => path.join(root, name);
  return {
    root,
    lock: below("lock.sqlite"),
    /** What Clero put where, a file for each place. See places.ts. */
    places: below("places"),
    /** What is being prepared. Nothing that was in an app's folder ever comes here. */
    fresh: below("new"),
    /** Whatever left an app's folder. See kept.ts. */
    kept: below("kept"),
    /** What each operation was about to do. See status.ts. */
    operations: below("operations")
  };
}

const foldersOf = (homes: SkillHomes) => {
  const { root, places, fresh, kept, operations } = storeAt(homes);
  return [path.dirname(root), root, places, fresh, kept, operations];
};

/** Before anything in it is read: a link among its folders could lead anywhere. */
export async function isStoreReal(homes: SkillHomes): Promise<boolean> {
  const states = await Promise.all(foldersOf(homes).map(location => lstat(location).then(stats => stats.isDirectory(), isMissing)));
  return states.every(Boolean);
}

/**
 * Whether a folder of the apps is in Clero's own one, is it, or is around it: a
 * setting or a link can lead there. Then what Clero tidies up could be a skill.
 * Compared by what the folders are, not by how they are written.
 */
async function overlapsAnApp(homes: SkillHomes): Promise<boolean> {
  const own = await wayTo(storeAt(homes).root);
  for (const folder of skillFolders(homes)) {
    const way = await wayTo(folder.path);
    if (way.every((part, index) => index >= own.length || part === own[index])) return true;
  }
  return false;
}

/**
 * Throws when a part cannot be looked at: only what surely is not there counts as missing.
 * Each part from the top, by what it is; of those that do not exist yet the
 * name, as the most careless disk compares it. A link leads where it says, also
 * when nothing is there yet: Clero itself could make it.
 */
async function wayTo(location: string): Promise<string[]> {
  const split = (value: string) => value.split(path.sep).filter(part => part !== "" && part !== ".");
  const { root } = path.parse(path.resolve(location));
  const idOf = async (at: string) => lstat(at, { bigint: true }).then(stats => ({ id: `${stats.dev}:${stats.ino}`, isLink: stats.isSymbolicLink() }), (error: unknown) => {
    if (isMissing(error)) return null;
    throw error;
  });
  let way = [{ at: root, id: (await idOf(root))?.id ?? root }];
  let left = split(path.resolve(location).slice(root.length));
  for (let steps = 0; left.length > 0; steps += 1) {
    // Links that lead in a circle.
    if (steps > 1_000) throw new SkillProblem("write_failed");
    const [name, ...rest] = left as [string, ...string[]];
    left = rest;
    if (name === "..") {
      if (way.length > 1) way.pop();
      continue;
    }
    const at = path.join(way.at(-1)!.at, name);
    const found = await idOf(at);
    if (!found?.isLink) {
      way.push({ at, id: found?.id ?? asADiskCompares(name) });
      continue;
    }
    const target = await readlink(at);
    if (path.isAbsolute(target)) way = way.slice(0, 1);
    left = [...split(target), ...left];
  }
  return way.map(({ id }) => id);
}

/** Makes the folders that are missing. Before that nothing of Clero is touched, and after it nothing of the apps can be in there. */
export async function openStore(work: SkillWork): Promise<void> {
  checkSignal(work);
  if (!await isStoreReal(work.homes)) throw new SkillProblem("folder_is_link");
  if (await overlapsAnApp(work.homes)) throw new SkillProblem("folders_overlap");
  knowStart(work, work.homes.home);
  for (const [index, location] of foldersOf(work.homes).entries()) {
    checkSignal(work);
    if (identityNow(location) === null) {
      // Another program of Clero can be faster.
      await makeFolder(work, location).catch((error: unknown) => { if (codeIn(error) !== "EEXIST") throw error; });
    }
    const [stats, id] = [await lstat(location), identityNow(location)];
    if (!stats.isDirectory() || id === null) throw new SkillProblem("folder_is_link");
    work.known.set(location, id);
    // ~/.clero itself may be used for something else.
    if (index > 0 && (stats.mode & 0o077) !== 0) await work.disk.setMode(location, 0o700, { parent: parentOf(work, location), id });
  }
}

export const newId = () => randomBytes(12).toString("hex");
export const isId = (id: unknown): id is string => typeof id === "string" && /^[0-9a-f]{24}$/.test(id);

/*
 * What is being prepared: `new/<id>/`, one for each operation, with a file that
 * says that Clero made it, and whatever it needs:
 *
 *   <name>/ and <name>.<proof>.list   a new copy, and what is to be in it
 *   <name>.<proof>.json               a record on its way to its place
 *   <name>.<proof>.<proof>.json       the same, and the one it takes the place of
 *
 * `proof` is the beginning of the SHA-256 of what is in that very file: so what
 * Clero wrote there can be told from what somebody else put there, or changed.
 *
 * An operation takes away what it made itself, thing by thing, and only when it
 * came to an end. What an interrupted one left is only counted, until the person
 * asks for it to go; see `clear_kept`.
 */
const MARK = "made.json";
const markOf = (id: string) => `{"version":5,"made":"${id}"}\n`;
const proofOf = (text: string) => sha256Of(text).slice(0, 24);

/** The folder of this operation. It is made when something is prepared for the first time. */
async function stagingOf(work: SkillWork): Promise<string> {
  const { fresh } = storeAt(work.homes);
  if (work.staging.id === null) {
    const id = newId();
    const folder = path.join(fresh, id);
    await makeFolder(work, folder, 0o700, work.staging.made);
    await createOwn(work, path.join(folder, MARK), markOf(id));
    await flushFolder(work, folder);
    work.staging.id = id;
  }
  return path.join(fresh, work.staging.id);
}

/** One small file. What is there of it when that fails is this operation's own, and empty. */
export async function createOwn(work: SkillWork, location: string, text: string): Promise<Standing> {
  const parent = parentOf(work, location);
  const note = (id: string, content: string) => { work.staging.made.push({ location, parent, id, file: { mode: 0o600, value: sha256Of(content) } }); };
  const id = await work.disk.createFile(location, text, 0o600, { parent }).catch((error: unknown) => {
    if (error instanceof DiskError && error.left) note(error.left, "");
    throw error;
  });
  note(id, text);
  return { id, mode: 0o600, value: sha256Of(text) };
}

/** A whole new copy, read back. By its identity one knows it again where it is moved. */
export async function prepareFresh(work: SkillWork, tree: Tree, contents: Contents): Promise<{ location: string; identity: string }> {
  const name = newId();
  const folder = await stagingOf(work);
  const list = JSON.stringify(tree.entries.map(({ id: _, ...entry }) => entry));
  await createOwn(work, path.join(folder, `${name}.${proofOf(list)}.list`), list);
  const location = path.join(folder, name);
  return { location, identity: await writeTree(work, location, tree, contents) };
}

/** Takes away what this very operation made and did not use, each thing by what it is. Whatever else is there by now stays, and with it the mark. */
export async function dropPrepared(work: SkillWork): Promise<void> {
  const { fresh } = storeAt(work.homes);
  for (const { location, parent, id, file } of work.staging.made.splice(0).reverse()) {
    if (path.basename(location) === MARK && path.dirname(path.dirname(location)) === fresh && (await namesIn(path.dirname(location))).length > 1) continue;
    // The same for the list of a copy of which something is left.
    if (location.endsWith(".list") && identityNow(location.replace(/\.[0-9a-f]{24}\.list$/, "")) !== null) continue;
    const removing = file ? work.disk.removeFile(location, { parent, id, ...file }) : work.disk.removeFolder(location, { parent, id });
    await removing.catch(unlessStopped);
  }
  work.staging.id = null;
}

const isAsGoodAsEmpty = async (at: string) => (await namesIn(at)).every(name => name === MARK) && (identityNow(path.join(at, MARK)) === null || await emptyFile(path.join(at, MARK)) !== null);

/** What interrupted operations prepared: only folders with Clero's whole mark. Under the lock no other one runs. */
export async function prepared(work: Pick<SkillWork, "homes" | "limits" | "signal">): Promise<{ ids: string[]; bytes: number }> {
  const { fresh } = storeAt(work.homes);
  const ids: string[] = [];
  let bytes = 0;
  for (const id of (await namesIn(fresh)).filter(isId)) {
    const at = path.join(fresh, id);
    if (!identityNow(at)?.startsWith("folder:")) continue;
    const mark = await readOwn(path.join(at, MARK));
    // An empty one is nobody's loss.
    if ((mark.state !== "ok" || mark.text !== markOf(id)) && !await isAsGoodAsEmpty(at)) continue;
    ids.push(id);
    bytes += (await sizeOf(work, at)).bytes;
  }
  return { ids, bytes };
}

/**
 * On request only: of what an interrupted operation left, whatever is proven to
 * be Clero's. A copy goes by its list, each file while it is what stands there;
 * a record when its name is the proof of it.
 * False: something stays, for it is somebody else's, or not whole.
 */
export async function clearPrepared(work: SkillWork, id: string, begin: () => void): Promise<boolean> {
  const at = path.join(storeAt(work.homes).fresh, id);
  const folder = identityNow(at);
  const mark = await readOwn(path.join(at, MARK));
  if (!folder?.startsWith("folder:")) return false;
  const removeFolder = async () => {
    begin();
    await work.disk.removeFolder(at, { parent: parentOf(work, at), id: folder });
    await flushFolder(work, path.dirname(at));
    return true;
  };
  work.known.set(at, folder);
  const remove = async (name: string, { id: file, mode, value }: Standing) => {
    begin();
    await work.disk.removeFile(path.join(at, name), { parent: folder, id: file, mode, value });
  };
  if (await isAsGoodAsEmpty(at)) {
    const empty = await emptyFile(path.join(at, MARK));
    if (empty) await remove(MARK, empty);
    return removeFolder();
  }
  if (mark.state !== "ok" || mark.text !== markOf(id)) return false;
  const names = (await namesIn(at)).filter(name => name !== MARK);
  for (const name of names.filter(item => /^[0-9a-f]{24}(\.[0-9a-f]{24}){1,2}\.(json|list)$/.test(item))) {
    const empty = await emptyFile(path.join(at, name));
    if (empty && identityNow(path.join(at, name.split(".")[0]!)) === null) await remove(name, empty);
  }
  for (const name of names.filter(item => /^[0-9a-f]{24}\.[0-9a-f]{24}\.list$/.test(item))) {
    const list = await readOwn(path.join(at, name));
    const [copy, proof] = name.split(".") as [string, string];
    if (list.state !== "ok" || proofOf(list.text) !== proof || !Array.isArray(list.json)) continue;
    const location = path.join(at, copy);
    if (identityNow(location) !== null) {
      const wanted = new Map((list.json as TreeEntry[]).map(entry => [entry.path, entry]));
      const { entries } = await readTree(work, location);
      // Not all of it has to be there yet, but nothing else. Before its end each folder has other rights.
      const isProven = (entry: TreeEntry) => {
        const item = wanted.get(entry.path);
        // One that could not be written whole was emptied: with it nothing is lost.
        return item?.type === entry.type && (entry.type === "folder" || ((item.value === entry.value || (entry.type === "file" && entry.size === 0)) && item.mode === entry.mode));
      };
      if (!entries.every(isProven) || !await deleteTree(work, location, entries, begin)) continue;
    }
    await remove(name, list);
  }
  for (const name of names.filter(item => /^[0-9a-f]{24}(\.[0-9a-f]{24}){1,2}\.json$/.test(item))) {
    const file = await readOwn(path.join(at, name));
    // One that says anything else was changed by somebody on its way out: nobody read that yet.
    if (file.state === "ok" && file.mode === 0o600 && name.split(".").slice(1, -1).includes(proofOf(file.text))) await remove(name, file);
  }
  if ((await namesIn(at)).some(name => name !== MARK)) return false;
  await remove(MARK, mark);
  return removeFolder();
}

const JSON_BYTES = 4 * 1024 * 1024;
/** What a file of Clero's is on the disk: enough to say later that it is still that one. */
export type Standing = { id: string; mode: number; value: string };
/**
 * `none` only when nothing is there. `invalid`: it is something else than Clero
 * writes. `unavailable`: it cannot be looked at now, and nobody knows.
 */
export type Own = { state: "none" | "invalid" | "unavailable" } | ({ state: "ok"; json: unknown; text: string } & Standing);
export async function readOwn(location: string): Promise<Own> {
  let file: Awaited<ReturnType<typeof open>> | undefined;
  try {
    const looked = await lstat(location, { bigint: true });
    if (!looked.isFile() || looked.size > JSON_BYTES) return { state: "invalid" };
    file = await open(location, "r");
    const stats = await file.stat({ bigint: true });
    if (identityOf(stats) !== identityOf(looked)) return { state: "unavailable" };
    const content = await file.readFile();
    const text = content.toString("utf8");
    try {
      return { state: "ok", json: JSON.parse(text) as unknown, text, id: identityOf(stats), mode: Number(stats.mode) & 0o7777, value: sha256Of(content) };
    } catch {
      return { state: "invalid" };
    }
  } catch (error: unknown) {
    return { state: isMissing(error) ? "none" : "unavailable" };
  } finally {
    await file?.close().catch(() => undefined);
  }
}

/** Clero's own file that could not be written whole, as it is then: with nothing in it nobody loses anything. */
export async function emptyFile(location: string): Promise<Standing | null> {
  const stats = await lstat(location, { bigint: true }).catch((error: unknown) => { if (isMissing(error)) return null; throw error; });
  return stats?.isFile() && stats.size === 0n ? { id: identityOf(stats), mode: Number(stats.mode) & 0o7777, value: sha256Of("") } : null;
}

/** The new record stands there, but what somebody wrote into the old one is only in the folder of this operation. */
export class Overwritten extends SkillProblem {}

/**
 * Whole or not at all: a reader finds the old record or the new one. `before`:
 * the one that was read, null for none. When another one stands there by now, or
 * it says something else, it stays, and this fails. `begin` is asked with nothing in between before it takes effect.
 */
export async function writeJson(work: SkillWork, location: string, value: unknown, before: Standing | null, begin = () => {}): Promise<Standing> {
  checkSignal(work);
  const text = `${JSON.stringify(value)}\n`;
  const next = path.join(await stagingOf(work), [newId(), proofOf(text), ...(before ? [before.value.slice(0, 24)] : []), "json"].join("."));
  const standing = await createOwn(work, next, text);
  begin();
  if (!before) await moveEntry(work, next, location, standing.id);
  else {
    await exchangeEntry(work, next, location, standing.id, before);
    // What stood there is a record this operation read, and is in its own folder now: gone while it is still just that.
    const { id, mode, value } = before;
    const replaced = { location: next, parent: parentOf(work, next), id, file: { mode, value } };
    await work.disk.removeFile(next, { parent: replaced.parent, id, mode, value }).catch((error: unknown) => {
      // Somebody had it open and wrote on: that stays, and is told.
      if (codeIn(error) === "CHANGED") throw new Overwritten("changed_meanwhile");
      work.staging.made.push(replaced);
    });
  }
  return standing;
}

export async function removeJson(work: SkillWork, location: string, before: Standing, begin = () => {}): Promise<void> {
  checkSignal(work);
  begin();
  await work.disk.removeFile(location, { parent: parentOf(work, location), ...before });
  await flushFolder(work, path.dirname(location));
}

/** At most `limit` names and one more, by which one sees that there are more. */
export async function namesIn(location: string, limit = 10_000): Promise<string[]> {
  const names: string[] = [];
  try {
    for await (const { name } of await opendir(location)) if (names.push(name) > limit) break;
  } catch (error: unknown) {
    if (!isMissing(error)) throw error;
  }
  return names.sort();
}
