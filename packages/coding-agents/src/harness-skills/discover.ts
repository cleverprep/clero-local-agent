import { createHash } from "node:crypto";
import { lstat, opendir, realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { HarnessSkillFolder, HarnessSkillKind, HarnessSkillPlace, HarnessSkillPlugin } from "@clero-local-agent/protocol";
import { readLoginShellVariables } from "../harness-path.ts";
import { isMissing, readPlainFile, SKILL_LIMITS, type Budget } from "./files.ts";
import { APP_FOLDER_NAMES, folderParts, shownPath, SKILL_FOLDER_VARIABLES, skillFolders, skillHomes, type SkillFolder, type SkillHomes } from "./folders.ts";
import { pluginFolders } from "./plugins.ts";
import { readSkillHeader, type SkillHeader } from "./text.ts";

/** A skill in one place, before its files are read. */
export type FoundSkill = {
  /** The name of its folder. */
  name: string;
  kind: HarnessSkillKind;
  plugin: HarnessSkillPlugin | null;
  place: HarnessSkillPlace;
  /** Where its files really are; null when that cannot be found out. */
  root: string | null;
  problem: "broken_link" | "unreadable" | null;
  /** Its SKILL.md is a plain file that can be read: an app can use it. */
  usable: boolean;
  header: SkillHeader;
};

export type Discovery = {
  folders: HarnessSkillFolder[];
  skills: FoundSkill[];
  /** False once something was left out. */
  complete: boolean;
};

export const MAX_FOUND_SKILLS = 2_000;
export const MAX_FOLDER_ENTRIES = 5_000;
const VARIABLES_TIMEOUT_MS = 3_000;

let lastVariables: Record<string, string> | undefined;

/**
 * The folders of the person of this computer. The variables that move them are
 * those of the login shell, as for a harness started in a terminal; when it
 * cannot be read, what it said last, else this process's own.
 */
export async function currentSkillHomes(options: { reuse?: boolean } = {}): Promise<SkillHomes> {
  if (!options.reuse || !lastVariables) {
    lastVariables = await readLoginShellVariables(SKILL_FOLDER_VARIABLES, { timeoutMs: VARIABLES_TIMEOUT_MS }) ?? lastVariables;
  }
  return skillHomes(os.homedir(), lastVariables ?? process.env);
}

/**
 * Finds the skills in the known folders, one level deep. `into` is filled as
 * the search goes on, so that what was found is there when the time runs out.
 */
export async function discoverSkills(
  homes: SkillHomes,
  budget: Budget,
  into: Discovery
): Promise<void> {
  for (const folder of skillFolders(homes)) {
    if (folder.kind === "personal") {
      const shown: HarnessSkillFolder = {
        id: folder.id, kind: "personal", apps: folder.apps, path: shownPath(folder.path, homes), state: "ok", link: await isLinked(folder.path, homes)
      };
      into.folders.push(shown);
      shown.state = await searchFolder(folder, null, homes, budget, into);
    } else if (folder.accounts) {
      for (const account of await names(folder.path)) {
        await searchFolder({ ...folder, path: path.join(folder.path, account) }, null, homes, budget, into);
      }
    } else {
      await searchFolder(folder, null, homes, budget, into);
    }
  }
  for (const { path: location, app, plugin } of await pluginFolders(homes, budget)) {
    const folder: SkillFolder = { id: `${app}-plugins`, kind: "plugin", apps: [app], path: location, accounts: false };
    await searchFolder(folder, plugin, homes, budget, into);
  }
}

async function searchFolder(
  folder: SkillFolder,
  plugin: HarnessSkillPlugin | null,
  homes: SkillHomes,
  budget: Budget,
  into: Discovery
): Promise<HarnessSkillFolder["state"]> {
  let entries = 0;
  try {
    for await (const entry of await opendir(folder.path)) {
      entries += 1;
      if (budget.isOver() || entries > MAX_FOLDER_ENTRIES || into.skills.length >= MAX_FOUND_SKILLS) {
        into.complete = false;
        break;
      }
      if (entry.name.startsWith(".") || entry.isFile() || (folder.kind === "personal" && APP_FOLDER_NAMES.has(entry.name.toLowerCase()))) continue;
      const skill = await lookAt(folder, entry.name, plugin, homes);
      if (skill) into.skills.push(skill);
    }
    return "ok";
  } catch (error: unknown) {
    return isMissing(error) ? "missing" : "unreadable";
  }
}

/** Null when it is no skill: a file, or a folder without a SKILL.md. */
export async function lookAt(folder: SkillFolder, name: string, plugin: HarnessSkillPlugin | null, homes: SkillHomes): Promise<FoundSkill | null> {
  const location = path.join(folder.path, name);
  const found = (link: boolean, rest: Pick<FoundSkill, "root" | "problem"> & { header?: SkillHeader; usable?: boolean }): FoundSkill => ({
    name,
    kind: folder.kind,
    plugin,
    place: { id: placeId(location), folder: folder.id, apps: [...folder.apps], path: shownPath(location, homes), link },
    header: { name: null, description: null },
    usable: false,
    ...rest
  });
  let link = false;
  try {
    link = (await lstat(location)).isSymbolicLink();
    const root = await realpath(location);
    if (!(await stat(root)).isDirectory()) return null;
    const file = path.join(root, "SKILL.md");
    try {
      await lstat(file);
    } catch (error: unknown) {
      if (isMissing(error)) return null;
      throw error;
    }
    const beginning = await readPlainFile(file, SKILL_LIMITS.headerBytes, { beginning: true });
    const text = beginning && beginning !== "too_large" ? beginning.content.toString("utf8") : "";
    return found(link, { root, problem: null, header: readSkillHeader(text), usable: beginning !== null });
  } catch (error: unknown) {
    const leadsNowhere = link && (isMissing(error) || (error as NodeJS.ErrnoException).code === "ELOOP");
    return found(link, { root: null, problem: leadsNowhere ? "broken_link" : "unreadable" });
  }
}

/** The same for the same folder at every call. It says nothing about the path to those who cannot guess it. */
export function placeId(location: string): string {
  return createHash("sha256").update(`harness-skill-place\0${location}`).digest("hex").slice(0, 24);
}

/** Whether the folder, or one between it and the home folder, is a link. */
async function isLinked(location: string, homes: SkillHomes): Promise<boolean> {
  for (const part of folderParts(location, homes)) {
    try {
      if ((await lstat(part)).isSymbolicLink()) return true;
    } catch {
      return false;
    }
  }
  return false;
}

async function names(location: string): Promise<string[]> {
  const found: string[] = [];
  try {
    for await (const entry of await opendir(location)) {
      if (found.length >= 50) break;
      if (entry.isDirectory() && !entry.name.startsWith(".")) found.push(entry.name);
    }
  } catch {
    // Not there: nobody has an account in this app.
  }
  return found.sort();
}
