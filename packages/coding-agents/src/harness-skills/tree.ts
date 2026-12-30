import { createHash } from "node:crypto";
import { constants, lstatSync, type BigIntStats } from "node:fs";
import { lstat, open, opendir, readlink } from "node:fs/promises";
import path from "node:path";
import { checkSignal, codeIn, DiskError, flushFolder, parentOf, SkillProblem, unlessStopped, type SkillWork } from "./disk.ts";
import { isMissing, sha256Of } from "./files.ts";

/*
 * A whole folder with everything in it, as it is moved, kept and copied.
 * Unlike files.ts, which reads what a skill says, nothing is left out here and
 * no two names are taken for one. Links are listed, not followed.
 */

export type TreeEntry = {
  /** Relative, with `/`. Empty for the folder itself. */
  path: string;
  type: "folder" | "file" | "link";
  size: number;
  /** The rights; zero for a link. */
  mode: number;
  /** Of a file its SHA-256, of a link what is written in it. */
  value: string | null;
  /** What it is, see identityNow; only of what was read from the disk. No part of the digest. */
  id?: string;
};
export type Tree = { entries: TreeEntry[]; bytes: number; /** Without folders. */ files: number; digest: string };

type Reading = Pick<SkillWork, "signal" | "limits">;

/** The digest is equal only for the same names, kinds, contents, links and rights. */
function treeOf(entries: TreeEntry[]): Tree {
  const lines = entries.map(entry => JSON.stringify([entry.path, entry.type, entry.mode, entry.value]));
  return {
    entries, bytes: entries.reduce((sum, entry) => sum + entry.size, 0), files: entries.filter(entry => entry.type !== "folder").length,
    digest: sha256Of(lines.sort().join("\n"))
  };
}

/**
 * Reads everything, also when `root` is itself a link or a file. More than the
 * limits is `too_large_to_keep`. What could not be made again just as it is, is
 * `not_keepable`: a pipe, a device, special rights, something the person may
 * not read, a name or the target of a link that is no text.
 */
export async function readTree(work: Reading, root: string): Promise<Tree> {
  return readAll(work, root).catch((error: unknown) => { throw ["EACCES", "EPERM"].includes(codeIn(error)) ? new SkillProblem("not_keepable") : error; });
}

async function readAll(work: Reading, root: string): Promise<Tree> {
  const { copyBytes, copyEntries } = work.limits;
  const entries = [await entryAt(root, "")];
  let bytes = entries[0]!.size;
  // Sizes first, so that a huge folder is refused before it is read. Folders come before what is in them.
  for (const folder of entries) {
    if (folder.type !== "folder") continue;
    // As bytes: a name that is no text would be read as another one.
    for await (const { name } of await opendir(inTree(root, folder.path), { encoding: "buffer" as BufferEncoding })) {
      checkSignal(work);
      const relative = `${folder.path && `${folder.path}/`}${textOf(name)}`;
      const entry = await entryAt(inTree(root, relative), relative);
      bytes += entry.size;
      if (entries.push(entry) > copyEntries || bytes > copyBytes) throw new SkillProblem("too_large_to_keep");
    }
  }
  bytes = 0;
  for (const entry of entries) {
    if (entry.type !== "file") continue;
    ({ value: entry.value, size: entry.size } = await hashOf(work, inTree(root, entry.path), copyBytes - bytes));
    bytes += entry.size;
  }
  return treeOf(entries);
}

function textOf(bytes: unknown): string {
  const text = String(bytes);
  if (!Buffer.from(text).equals(bytes as Buffer)) throw new SkillProblem("not_keepable");
  return text;
}

async function entryAt(location: string, relative: string): Promise<TreeEntry> {
  const stats = await lstat(location, { bigint: true });
  const [mode, id] = [Number(stats.mode), identityOf(stats)];
  if (stats.isSymbolicLink()) return { path: relative, type: "link", size: 0, mode: 0, value: textOf(await readlink(location, { encoding: "buffer" })), id };
  if ((!stats.isDirectory() && !stats.isFile()) || (mode & 0o7000) !== 0) throw new SkillProblem("not_keepable");
  return { path: relative, type: stats.isFile() ? "file" : "folder", size: stats.isFile() ? Number(stats.size) : 0, mode: mode & 0o777, value: null, id };
}

async function hashOf(work: Reading, location: string, limit: number): Promise<{ value: string; size: number }> {
  const file = await open(location, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    if (!(await file.stat()).isFile()) throw new SkillProblem("changed_meanwhile");
    const hash = createHash("sha256");
    const part = Buffer.allocUnsafe(256 * 1024);
    for (let size = 0; ;) {
      checkSignal(work);
      const { bytesRead } = await file.read(part, 0, part.length, size);
      if (bytesRead === 0) return { value: hash.digest("hex"), size };
      size += bytesRead;
      if (size > limit) throw new SkillProblem("too_large_to_keep");
      hash.update(part.subarray(0, bytesRead));
    }
  } finally {
    await file.close();
  }
}

/**
 * Whether exactly this tree is there; `null`: nothing at all. `unavailable`: it
 * could not be looked at now, or changed while it was. Nobody may decide
 * anything by that: it is neither the same nor another one.
 */
export type Comparison = "equal" | "different" | "unavailable";
export async function compareTree(work: Reading, location: string, digest: string | null): Promise<Comparison> {
  const now = await digestNow(work, location);
  return now === "unavailable" ? now : now === digest ? "equal" : "different";
}

/** Null: nothing is there. `other`: something Clero never writes or keeps. */
export async function digestNow(work: Reading, location: string): Promise<string | null | "other" | "unavailable"> {
  try {
    return identityNow(location) === null ? null : (await readAll(work, location)).digest;
  } catch (error: unknown) {
    unlessStopped(error);
    return error instanceof SkillProblem && error.code !== "changed_meanwhile" ? "other" : "unavailable";
  }
}

/** Only as a problem: something that is another one, or that nobody can look at now, stops whatever counts on it. */
export async function mustBe(work: Reading, location: string, digest: string | null): Promise<void> {
  const found = await compareTree(work, location, digest);
  if (found !== "equal") throw new SkillProblem(found === "different" ? "changed_meanwhile" : "write_failed");
}

/** As Clero writes files: with the folders they need, and rights that are the same everywhere. */
export function treeOfFiles(files: readonly { path: string; size: number; sha256: string; may_run: boolean }[]): Tree {
  const folders = new Set([""]);
  for (const file of files) {
    const parts = file.path.split("/");
    for (let depth = 1; depth < parts.length; depth += 1) folders.add(parts.slice(0, depth).join("/"));
  }
  return treeOf([
    ...[...folders].sort((one, two) => one.length - two.length).map((folder): TreeEntry => ({ path: folder, type: "folder", size: 0, mode: 0o755, value: null })),
    ...files.map((file): TreeEntry => ({ path: file.path, type: "file", size: file.size, mode: file.may_run ? 0o755 : 0o644, value: file.sha256 }))
  ]);
}

/** Where the files of a tree come from: by path, or the same tree in another place. */
export type Contents = ReadonlyMap<string, Buffer> | string;

/** Writes the tree to `to`, a new name below ~/.clero, and reads it back. Gives what it is. */
export async function writeTree(work: SkillWork, to: string, tree: Tree, contents: Contents): Promise<string> {
  const known = new Map(tree.entries.map(entry => [entry.path, entry]));
  const made = new Map<string, string>();
  const note = (location: string, id: string, file: { mode: number; value: string } | null) => {
    work.staging.made.push({ location, parent: parentOf(work, location), id, file });
  };
  for (const entry of tree.entries) {
    checkSignal(work);
    const location = inTree(to, entry.path);
    const parent = parentOf(work, location);
    if (entry.type === "folder") {
      // With the right to write at first: into one without it nothing more could be put.
      const id = await work.disk.makeFolder(location, 0o700, { parent });
      made.set(entry.path, id);
      work.known.set(location, id);
      note(location, id, null);
      continue;
    }
    const file = { mode: entry.mode, value: entry.value! };
    const making = entry.type === "link" ? work.disk.makeLink(entry.value!, location, { parent })
      : typeof contents !== "string" ? work.disk.createFile(location, contents.get(entry.path)!, entry.mode, { parent })
      : work.disk.copyFile(inTree(contents, entry.path), location, entry.mode, { fromParent: known.get(path.posix.dirname(entry.path).replace(/^\.$/, ""))!.id!, id: entry.id!, value: entry.value!, parent });
    const id = await making.catch((error: unknown) => {
      // What is there of it is empty by now, and this operation's own.
      if (error instanceof DiskError && error.left) note(location, error.left, { mode: entry.mode, value: sha256Of("") });
      throw error;
    });
    made.set(entry.path, id);
    note(location, id, file);
  }
  // From the inside out.
  for (const entry of tree.entries.toReversed()) {
    if (entry.type !== "folder") continue;
    const location = inTree(to, entry.path);
    if (entry.mode !== 0o700) await work.disk.setMode(location, entry.mode, { parent: parentOf(work, location), id: made.get(entry.path)! });
    await flushFolder(work, location);
  }
  await flushFolder(work, path.dirname(to));
  if (await compareTree(work, to, tree.digest) !== "equal") throw new SkillProblem("write_failed");
  return made.get("")!;
}

/**
 * Deletes a folder, or a link, with exactly what the list says is in it, each
 * thing by what it is and what is in it, in a folder that is still the one it
 * was. Goes on past nothing that is another one, or new: false, and that stays,
 * with the folders it is in. `begin` is asked right before each change, and `onChanged` told after it.
 */
export async function deleteTree(work: SkillWork, root: string, entries: readonly TreeEntry[], begin = () => {}, onChanged = () => {}): Promise<boolean> {
  const known = new Map(entries.map(entry => [entry.path, entry]));
  const parentIn = (relative: string) => relative === "" ? parentOf(work, root) : known.get(path.posix.dirname(relative).replace(/^\.$/, ""))!.id!;
  const isOther = (error: unknown) => {
    if (["CHANGED", "ENOTEMPTY", "EEXIST"].includes(codeIn(error))) return false as const;
    throw error;
  };
  for (const entry of entries) {
    if (entry.type !== "folder") continue;
    // Nothing can be taken out of a folder without the right to write.
    if ((entry.mode & 0o700) === 0o700) continue;
    begin();
    if (await work.disk.setMode(inTree(root, entry.path), 0o700, { parent: parentIn(entry.path), id: entry.id! }).catch(isOther) === false) return false;
    onChanged();
  }
  const files = entries.filter(entry => entry.type !== "folder");
  const folders = entries.filter(entry => entry.type === "folder").toSorted((one, two) => two.path.split("/").length - one.path.split("/").length || two.path.length - one.path.length);
  for (const entry of [...files, ...folders]) {
    checkSignal(work);
    const at = { parent: parentIn(entry.path), id: entry.id! };
    begin();
    const removing = entry.type === "folder" ? work.disk.removeFolder(inTree(root, entry.path), at) : work.disk.removeFile(inTree(root, entry.path), { ...at, mode: entry.mode, value: entry.value! });
    if (await removing.catch(isOther) === false) return false;
    onChanged();
  }
  return true;
}

/** How much it is now, as far as it can be looked at, without reading it. To show. */
export async function sizeOf(work: Reading, root: string): Promise<{ files: number; bytes: number }> {
  const size = { files: 0, bytes: 0 };
  let entries = 0;
  const left = [root];
  for (let location = left.pop(); location !== undefined; location = left.pop()) {
    checkSignal(work);
    try {
      const stats = await lstat(location);
      if (!stats.isDirectory()) {
        size.files += 1;
        size.bytes += stats.isFile() ? stats.size : 0;
        continue;
      }
      for await (const { name } of await opendir(location)) {
        if ((entries += 1) > work.limits.copyEntries * 2) return size;
        left.push(path.join(location, name));
      }
    } catch (error: unknown) {
      unlessStopped(error);
    }
  }
  return size;
}

/**
 * What this very thing is, wherever it is moved on its disk. Good only within
 * one operation: numbers are given out again, so it is never written down.
 * Asked in one go with whatever follows, with nothing of this process in between.
 * Null only when nothing is there.
 */
export function identityNow(location: string): string | null {
  try {
    return identityOf(lstatSync(location, { bigint: true }));
  } catch (error: unknown) {
    if (isMissing(error)) return null;
    throw error;
  }
}

/** The same text as in native/skills-disk. */
export function identityOf(stats: BigIntStats): string {
  return `${stats.isDirectory() ? "folder" : stats.isSymbolicLink() ? "link" : stats.isFile() ? "file" : "other"}:${stats.dev}:${stats.ino}`;
}

export async function isThere(location: string): Promise<boolean> {
  return lstat(location).then(() => true, (error: unknown) => {
    if (isMissing(error)) return false;
    throw error;
  });
}

export function inTree(root: string, relative: string): string {
  return relative ? path.join(root, ...relative.split("/")) : root;
}
