import { lstat, opendir, readlink, stat } from "node:fs/promises";
import path from "node:path";
import type { HarnessSkillApp, HarnessSkillsCode, HarnessSkillSeen } from "@clero-local-agent/protocol";
import { checkSignal, codeIn, problemCode, SkillProblem, type SkillWork } from "./disk.ts";
import { lookAt, MAX_FOLDER_ENTRIES, placeId } from "./discover.ts";
import { isMissing, readSkillFiles, type SkillContents } from "./files.ts";
import { folderParts, skillFolders, type SkillFolder, type SkillHomes } from "./folders.ts";
import { asADiskCompares } from "./names.ts";
import { placeOf, readPlace, type PlaceFile } from "./places.ts";
import { shownText, type SkillHeader } from "./text.ts";

/*
 * What is on the disk before something is changed, looked at anew under the
 * lock. The list the person saw may be minutes old.
 */

/** An entry of a personal folder, whatever it is. `key`: `device:inode` of it, or of the link in its place. */
type Entry = { folder: SkillFolder; name: string; location: string; key: string; link: boolean };
/** The same with everything that is known of it, whatever number of ways lead to it. */
export type Spot = Entry & {
  /** All ids the list has for it: a linked folder shows the same skills once more. */
  ids: string[];
  apps: HarnessSkillApp[];
  /** Not in the list: it has no SKILL.md, or is no folder at all, or a link that leads elsewhere than to a skill. */
  listed: boolean;
  /** And an app can use it: its SKILL.md is a plain file that can be read. */
  usable: boolean;
  /** Where its files are; null when that is not known. */
  root: string | null;
  contents: SkillContents | { state: "broken_link" };
  header: SkillHeader;
  /** What Clero wrote down for exactly this place. Clero makes no links, so a link is somebody else's. */
  record: PlaceFile | null;
};
type LinkOnDisk = Entry & { id: string; passes: Set<string> };

const SURVEY_TIME_MS = 60_000;

export class Survey {
  private readonly work: SkillWork;
  private readonly entries: Entry[] = [];
  /** Folders that could not be looked through: nothing is written there. */
  readonly bad = new Map<string, HarnessSkillsCode>();
  private readonly end = Date.now() + SURVEY_TIME_MS;
  private linksOnDisk?: Promise<LinkOnDisk[]>;

  private constructor(work: SkillWork) {
    this.work = work;
  }

  static async make(work: SkillWork): Promise<Survey> {
    const survey = new Survey(work);
    for (const folder of skillFolders(work.homes)) if (folder.kind === "personal") await survey.lookThrough(folder);
    return survey;
  }

  private async lookThrough(folder: SkillFolder): Promise<void> {
    let count = 0;
    try {
      for await (const { name } of await opendir(folder.path)) {
        checkSignal(this.work);
        if ((count += 1) > MAX_FOLDER_ENTRIES) throw new SkillProblem("write_failed");
        const location = path.join(folder.path, name);
        const stats = await lstat(location, { bigint: true }).catch(() => null);
        if (stats) this.entries.push({ folder, name, location, key: `${stats.dev}:${stats.ino}`, link: stats.isSymbolicLink() });
      }
    } catch (error: unknown) {
      if (error instanceof SkillProblem && error.code === "stopped") throw error;
      if (!isMissing(error)) this.bad.set(folder.id, problemCode(error));
    }
  }

  /** Everything whose name some system takes for this one. The list has it in one row. */
  async spotsOf(name: string): Promise<Spot[]> {
    const spots = new Map<string, Spot>();
    for (const entry of this.entries.filter(item => asADiskCompares(item.name) === asADiskCompares(name))) {
      const spot = await this.spotOf(entry);
      const known = spots.get(spot.key);
      if (!known) {
        spots.set(spot.key, spot);
        continue;
      }
      // A linked folder shows it once more. The way without a link is the one to write by.
      const [first, second] = (await checkParts(known.folder, this.work.homes)).state === "ok" ? [known, spot] : [spot, known];
      spots.set(spot.key, { ...first, ids: [...known.ids, ...spot.ids], apps: [...new Set([...first.apps, ...second.apps])] });
    }
    return [...spots.values()];
  }

  /** A place by its id, whatever is there. */
  async spotById(id: string): Promise<Spot | null> {
    const entry = this.entries.find(item => placeId(item.location) === id);
    return entry ? this.spotOf(entry) : null;
  }

  /** The name on the disk of what the list shows at this place under this name. */
  nameAt(place: string | undefined, shown: string): string {
    const entry = this.entries.find(item => placeId(item.location) === place);
    if (!entry) return shown;
    if (asADiskCompares(shownText(entry.name, 100) ?? "?") !== asADiskCompares(shown)) throw new SkillProblem("changed_meanwhile");
    return entry.name;
  }

  private async spotOf(entry: Entry): Promise<Spot> {
    const { homes, signal } = this.work;
    const skill = await lookAt(entry.folder, entry.name, null, homes);
    const root = skill?.root ?? null;
    const place = entry.link ? null : await placeOf(entry.folder, entry.name, homes);
    const record = place === null ? null : await readPlace(homes, place);
    return {
      ...entry, ids: [placeId(entry.location)], apps: [...entry.folder.apps], listed: skill !== null, usable: skill?.usable === true, root,
      contents: root === null ? { state: skill?.problem ?? "unreadable" } : await readSkillFiles(root, { isOver: () => Date.now() >= this.end || signal?.aborted === true }),
      header: skill?.header ?? { name: null, description: null },
      // Under another spelling somebody gave it another name: then it is not what Clero put there.
      record: record?.path === place ? record : null
    };
  }

  /** Those that would lead nowhere, or elsewhere, without the places: they lead to one, through it or into it. */
  async linksThrough(places: ReadonlySet<string>): Promise<LinkOnDisk[]> {
    const links = await (this.linksOnDisk ??= Promise.all([...new Map(this.entries.filter(item => item.link).map(item => [item.key, item])).values()]
      .map(async item => ({ ...item, id: placeId(item.location), passes: await wayOf(item.location) }))));
    return links.filter(link => !places.has(link.key) && [...places].some(place => link.passes.has(place)));
  }
}

/** Whether the person saw exactly these places with exactly these contents. */
export function isSeen(spots: readonly Spot[], seen: readonly HarnessSkillSeen[]): boolean {
  const now = new Map(spots.filter(spot => spot.listed).flatMap(spot => spot.ids.map(id => [id, spot.contents] as const)));
  return now.size === seen.length && seen.every(({ place, fingerprint, skill_md_hash }) => {
    const contents = now.get(place);
    if (!contents) return false;
    const current = contents.state === "ok" ? contents.fingerprint : null;
    return current === fingerprint && (fingerprint !== null || (("skillMdHash" in contents && contents.skillMdHash) || null) === skill_md_hash);
  });
}

/** Everything the system goes through to open the link: each folder and each link, as `device:inode`. */
async function wayOf(location: string): Promise<Set<string>> {
  const passed = new Set<string>();
  const split = (value: string) => value.split("/").filter(part => part !== "" && part !== ".");
  let at = "/";
  let left = split(location);
  for (let steps = 0; left.length > 0 && steps < 1_000; steps += 1) {
    const [name, ...rest] = left as [string, ...string[]];
    left = rest;
    if (name === "..") {
      at = path.dirname(at);
      continue;
    }
    const next = path.join(at, name);
    try {
      const stats = await lstat(next, { bigint: true });
      passed.add(`${stats.dev}:${stats.ino}`);
      if (!stats.isSymbolicLink()) {
        at = next;
        continue;
      }
      const target = await readlink(next);
      if (path.isAbsolute(target)) at = "/";
      left = [...split(target), ...left];
    } catch {
      // It leads nowhere from here on.
      break;
    }
  }
  return passed;
}

/** Each part from the home folder down is a real folder, or is still to be made. `disk`: that it is on, or would be on. */
export async function checkParts(folder: SkillFolder, homes: SkillHomes): Promise<{ state: "ok" | "missing" | "link"; disk: number }> {
  const parts = folderParts(folder.path, homes);
  let disk = (await stat(path.dirname(parts[0]!))).dev;
  for (const part of parts) {
    try {
      const stats = await lstat(part);
      if (stats.isSymbolicLink()) return { state: "link", disk };
      if (!stats.isDirectory()) throw new SkillProblem("write_failed");
      disk = stats.dev;
    } catch (error: unknown) {
      if (codeIn(error) !== "ENOENT") throw error;
      return { state: "missing", disk };
    }
  }
  return { state: "ok", disk };
}

/** The real folder, to see that two of the table are the same one. Null when it is not there. */
export async function folderKey(location: string): Promise<string | null> {
  return stat(location, { bigint: true }).then(stats => `${stats.dev}:${stats.ino}`, () => null);
}
