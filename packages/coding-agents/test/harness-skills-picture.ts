import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import path from "node:path";

/*
 * What is on the disk, read for the tests by nothing of what they test: only
 * node:fs and node:crypto are imported here, and nothing from src/. A picture
 * is written in a way a person can write down and read:
 *
 *   { "": "755 folder", "SKILL.md": "644 the text", "docs": "755 folder", "link": "-> SKILL.md" }
 *
 * Every name is there, also hidden ones and empty folders. What is neither
 * file, folder nor link is `special`.
 */
export type TreePicture = Record<string, string>;

export type Picture = {
  /** Everything in the folders of the apps, by its place below the home folder. */
  places: Record<string, TreePicture>;
  /** The person's copies among the kept ones, by the place they were in. Sorted, for their ids are chance. */
  kept: [place: string, tree: TreePicture][];
  /** Clero's record: the version in each place. */
  record: Record<string, string>;
};

const isWindows = path.sep === "\\";
const names = (folder: string): string[] => {
  try {
    return readdirSync(folder).sort();
  } catch {
    return [];
  }
};

/** Null when nothing is there. */
export function treePicture(root: string): TreePicture | null {
  const picture: TreePicture = {};
  const look = (location: string, name: string): boolean => {
    let stats;
    try {
      stats = lstatSync(location);
    } catch {
      return false;
    }
    const rights = isWindows ? "" : `${(stats.mode & 0o7777).toString(8)} `;
    if (stats.isSymbolicLink()) picture[name] = `-> ${readlinkSync(location)}`;
    else if (stats.isDirectory()) {
      picture[name] = `${rights}folder`;
      for (const inner of names(location)) look(path.join(location, inner), name ? `${name}/${inner}` : inner);
    } else if (stats.isFile()) {
      let content: Buffer;
      try {
        content = readFileSync(location);
      } catch {
        picture[name] = `${rights}unreadable`;
        return true;
      }
      // A long or binary one by its hash.
      picture[name] = rights + (content.length < 200 && !content.includes(0) ? content.toString("utf8") : createHash("sha256").update(content).digest("hex"));
    } else picture[name] = `${rights}special`;
    return true;
  };
  return look(root, "") ? picture : null;
}

const FOLDERS = [".agents/skills", ".claude/skills", ".cursor/skills", ".gemini/config/skills", ".codex/skills", ".gemini/skills", ".grok/skills"];

const json = (file: string) => JSON.parse(readFileSync(file, "utf8"));
const below = (home: string, place: string) => path.relative(realpathSync(home), place).split(path.sep).join("/");

const sha = (content: Buffer | string) => createHash("sha256").update(content).digest("hex");
/** The digest of a whole tree as the documentation has it, worked out once more. */
function digestOf(root: string): string {
  const lines: string[] = [];
  const look = (location: string, name: string) => {
    const stats = lstatSync(location);
    if (stats.isSymbolicLink()) lines.push(JSON.stringify([name, "link", 0, readlinkSync(location)]));
    else if (stats.isFile()) lines.push(JSON.stringify([name, "file", stats.mode & 0o777, sha(readFileSync(location))]));
    else {
      lines.push(JSON.stringify([name, "folder", stats.mode & 0o777, null]));
      for (const inner of names(location)) look(path.join(location, inner), name ? `${name}/${inner}` : inner);
    }
  };
  try {
    look(root, "");
  } catch {
    return "unreadable";
  }
  return sha(lines.sort().join("\n"));
}

/** Those that are exactly what Clero wrote, or the others. */
export function keptOf(home: string, own: boolean): Picture["kept"] {
  const store = path.join(home, ".clero/skills/kept");
  const kept: Picture["kept"] = [];
  for (const id of names(store)) {
    const tree = treePicture(path.join(store, id, "files"));
    if (!tree) continue;
    const note = json(path.join(store, id, "note.json"));
    if ((note.installed?.tree === digestOf(path.join(store, id, "files"))) === own) kept.push([below(home, note.path), tree]);
  }
  return sorted(kept);
}

export const sorted = (kept: Picture["kept"]) => kept.toSorted((one, two) => JSON.stringify(one) < JSON.stringify(two) ? -1 : 1);

export function pictureOf(home: string, folders: readonly string[] = FOLDERS): Picture {
  const places: Picture["places"] = {};
  for (const folder of folders) {
    for (const name of names(path.join(home, folder))) places[`${folder}/${name}`] = treePicture(path.join(home, folder, name))!;
  }
  const record: Picture["record"] = {};
  const store = path.join(home, ".clero/skills/places");
  for (const file of names(store)) {
    const { path: place, installed } = json(path.join(store, file));
    if (installed) record[below(home, place)] = installed.version_id;
  }
  return { places, kept: keptOf(home, false), record };
}

/** What an operation must not leave behind: names below `~/.clero/skills`. */
export function leftovers(home: string): string[] {
  const store = path.join(home, ".clero/skills");
  const left = names(path.join(store, "new")).map(name => `new/${name}`);
  for (const id of names(path.join(store, "kept"))) if (names(path.join(store, "kept", id)).join() !== "files,note.json") left.push(`kept/${id}: ${names(path.join(store, "kept", id)).join()}`);
  for (const file of names(path.join(store, "places"))) {
    const { change } = json(path.join(store, "places", file));
    // Something may be missed here. That something only waits, after a part was done, is no trace of an interruption; and done is closed, whatever stands here.
    if (change && change.state === "begun" && (change.kept || change.missed.length > 0)) left.push(`places/${file} is open`);
  }
  return left;
}
