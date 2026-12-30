import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, opendir } from "node:fs/promises";
import path from "node:path";
import type { HarnessSkillCopyState } from "@clero-local-agent/protocol";
import { hasClashingPaths, isSkillFilePath } from "./names.ts";

/*
 * Reading the files of a skill. The files are strangers' files: nothing is
 * run, links inside a skill are not followed (one could lead to a key, and a
 * comparison would show its text), and everything has a limit.
 */

export const SKILL_LIMITS = Object.freeze({
  bytes: 5 * 1024 * 1024,
  files: 300,
  /** Files and folders looked at in one skill, so that empty folders end too. The largest package has 300 files, each in seven folders of its own. */
  entries: 3_000,
  depth: 20,
  /** Of SKILL.md, for its header. */
  headerBytes: 64 * 1024,
  /** Of a settings or lock file of another program. */
  settingsBytes: 4 * 1024 * 1024
});

/** Left by systems and tools, never part of a skill. The server leaves them out of a package's fingerprint too. */
const IGNORED_FILES = new Set([".ds_store", "thumbs.db", "desktop.ini"]);
const IGNORED_FOLDERS = new Set([".git", "__pycache__"]);

export function isIgnoredSkillEntry(name: string, folder: boolean): boolean {
  return (folder ? IGNORED_FOLDERS : IGNORED_FILES).has(name.toLowerCase());
}

/** Says when to stop reading: the time ran out, or nobody waits any more. */
export type Budget = { isOver: () => boolean };

export type SkillFile = { path: string; size: number; sha256: string; executable: boolean; content?: Buffer };
export type SkillContents =
  | { state: "ok"; files: SkillFile[]; bytes: number; fingerprint: string; skillMdHash: string | null }
  | { state: Exclude<HarnessSkillCopyState, "ok" | "broken_link">; skillMdHash?: string | null };

/**
 * The fingerprint of a skill: SHA-256 over a line for each file, sorted by the
 * bytes of its path: the path (relative, with `/`, in Unicode form NFC), a NUL,
 * the SHA-256 of the file as lower case hex, and a line feed. The rights of
 * files are left out, because Windows has none.
 */
export function harnessSkillFingerprint(files: readonly { path: string; sha256: string }[]): string {
  const hash = createHash("sha256");
  const lines = files.map(file => ({ path: Buffer.from(file.path.normalize("NFC")), sha256: file.sha256.toLowerCase() }));
  for (const line of lines.sort((one, two) => Buffer.compare(one.path, two.path))) {
    hash.update(line.path).update(`\0${line.sha256}\n`);
  }
  return hash.digest("hex");
}

export function sha256Of(content: Buffer | string): string {
  return createHash("sha256").update(content).digest("hex");
}

/** Whether this is the file of the list: as long as it says, and with its hash. */
export function isContentOf({ size, sha256 }: { size: number; sha256: string }, content: Buffer): boolean {
  return content.length === size && sha256Of(content) === sha256;
}

type ListedFile = { path: string; size: number; sha256: string; may_run?: unknown; text?: unknown };

/** The list of a package as the server sends it: safe paths, no two for one file, and not too much. */
export function arePackageFiles(value: unknown): value is ListedFile[] {
  return Array.isArray(value) && value.length > 0 && value.length <= SKILL_LIMITS.files
    && value.every(file => isRecord(file) && isSkillFilePath(file.path) && Number.isSafeInteger(file.size) && (file.size as number) >= 0
      && typeof file.sha256 === "string" && /^[0-9a-f]{64}$/.test(file.sha256))
    && value.reduce((sum, file) => sum + file.size, 0) <= SKILL_LIMITS.bytes && !hasClashingPaths(value.map(file => file.path));
}

/** Git's hash of a file. */
export function gitBlobHash(content: Buffer): string {
  return createHash("sha1").update(`blob ${content.length}\0`).update(content).digest("hex");
}

/** Reads all files of the skill in `root`, a folder and no link. Of a skill that is too large only SKILL.md. Never throws. */
export async function readSkillFiles(root: string, budget: Budget, options: { keepContent?: boolean } = {}): Promise<SkillContents> {
  const contents = await readAllFiles(root, budget, options);
  if (contents.state !== "too_large") return contents;
  const text = await readPlainFile(path.join(root, "SKILL.md"), SKILL_LIMITS.bytes);
  return { ...contents, skillMdHash: text && text !== "too_large" ? gitBlobHash(text.content) : null };
}

async function readAllFiles(root: string, budget: Budget, options: { keepContent?: boolean }): Promise<SkillContents> {
  const files: SkillFile[] = [];
  let bytes = 0;
  let entries = 0;
  let skillMdHash: string | null = null;
  const folders: { location: string; relative: string; depth: number }[] = [{ location: root, relative: "", depth: 0 }];
  try {
    for (let folder = folders.pop(); folder; folder = folders.pop()) {
      for await (const entry of await opendir(folder.location)) {
        if (budget.isOver()) return { state: "not_read" };
        entries += 1;
        if (entries > SKILL_LIMITS.entries) return { state: "too_large" };
        if (isIgnoredSkillEntry(entry.name, entry.isDirectory())) continue;
        const location = path.join(folder.location, entry.name);
        const relative = folder.relative + entry.name;
        // Some file systems do not say what an entry is.
        const kind = entry.isDirectory() || entry.isFile() || entry.isSymbolicLink() ? entry : await lstat(location);
        if (kind.isSymbolicLink()) return { state: "has_links" };
        if (kind.isDirectory()) {
          if (folder.depth >= SKILL_LIMITS.depth) return { state: "too_large" };
          folders.push({ location, relative: `${relative}/`, depth: folder.depth + 1 });
          continue;
        }
        if (files.length >= SKILL_LIMITS.files) return { state: "too_large" };
        const file = await readPlainFile(location, SKILL_LIMITS.bytes - bytes);
        if (file === "too_large") return { state: "too_large" };
        if (!file) return { state: "unreadable" };
        bytes += file.content.length;
        if (relative.toLowerCase() === "skill.md") skillMdHash = gitBlobHash(file.content);
        files.push({
          path: relative,
          size: file.content.length,
          sha256: sha256Of(file.content),
          executable: file.executable,
          ...(options.keepContent ? { content: file.content } : {})
        });
      }
    }
  } catch {
    return { state: "unreadable" };
  }
  // The fingerprint takes them for one, and so would a comparison.
  if (new Set(files.map(file => file.path.normalize("NFC"))).size < files.length) return { state: "clashing_names", skillMdHash };
  return { state: "ok", files, bytes, fingerprint: harnessSkillFingerprint(files), skillMdHash };
}

/**
 * The content of a plain file. Null when it is none (a link, a pipe, a device)
 * or cannot be read; it is asked again after opening, and opening never waits.
 */
export async function readPlainFile(
  location: string,
  limit: number,
  options: { beginning?: boolean } = {}
): Promise<{ content: Buffer; executable: boolean } | "too_large" | null> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    if (!(await lstat(location)).isFile()) return null;
    // Windows has neither of the two flags.
    handle = await open(location, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const stats = await handle.stat();
    if (!stats.isFile()) return null;
    if (stats.size > limit && !options.beginning) return "too_large";
    // The size of now: a file that grows meanwhile has no end.
    const content = Buffer.alloc(Math.min(stats.size, limit));
    let length = 0;
    while (length < content.length) {
      const { bytesRead } = await handle.read(content, length, content.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    return { content: content.subarray(0, length), executable: process.platform !== "win32" && (stats.mode & 0o111) !== 0 };
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/** A JSON object from a settings file; null when there is none, `unreadable` when it is something else. */
export async function readJsonFile(location: string, limit: number = SKILL_LIMITS.settingsBytes): Promise<Record<string, unknown> | "unreadable" | null> {
  try {
    await lstat(location);
  } catch (error: unknown) {
    return isMissing(error) ? null : "unreadable";
  }
  const file = await readPlainFile(location, limit);
  if (!file || file === "too_large") return "unreadable";
  try {
    const value: unknown = JSON.parse(file.content.toString("utf8"));
    return isRecord(value) ? value : "unreadable";
  } catch {
    return "unreadable";
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}
