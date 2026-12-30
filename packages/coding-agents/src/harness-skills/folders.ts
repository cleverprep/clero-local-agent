import path from "node:path";
import type { HarnessSkillApp, HarnessSkillKind } from "@clero-local-agent/protocol";

/*
 * Where the coding apps keep skills. When an app moves a folder, change the
 * tables here and nothing else.
 *
 * Checked on 29 Dec 2026 with invented skills in an empty home folder: Cursor
 * 3.34.23, Antigravity 2.43.1 and its command line 1.6.5. Claude Code and
 * Codex are from their documentation.
 *
 * Two entries that lead to the same folder become one, with the apps of both.
 * That is how CLAUDE_CONFIG_DIR and CODEX_HOME work: they move the folder for
 * their own app, while Cursor goes on reading the one below the home folder.
 */

type Base = "home" | "claude" | "codex";
type Entry = { id: string; base: Base; parts: readonly string[]; apps: readonly HarnessSkillApp[] };

const PERSONAL: readonly Entry[] = [
  { id: "agents", base: "home", parts: [".agents", "skills"], apps: ["codex", "cursor", "antigravity"] },
  { id: "claude", base: "claude", parts: ["skills"], apps: ["claude-code"] },
  { id: "claude-home", base: "home", parts: [".claude", "skills"], apps: ["cursor"] },
  { id: "cursor", base: "home", parts: [".cursor", "skills"], apps: ["cursor"] },
  { id: "antigravity", base: "home", parts: [".gemini", "config", "skills"], apps: ["antigravity"] },
  // Codex calls this one deprecated.
  { id: "codex", base: "codex", parts: ["skills"], apps: ["codex"] },
  { id: "codex-home", base: "home", parts: [".codex", "skills"], apps: ["cursor"] },
  // Of the terminal tool `grok`, which Clero does not support. Cursor's code reads it too.
  { id: "grok", base: "home", parts: [".grok", "skills"], apps: ["cursor"] },
  // Older versions of Antigravity read these; the current ones do not.
  { id: "antigravity-old-app", base: "home", parts: [".gemini", "antigravity", "skills"], apps: [] },
  { id: "antigravity-old-cli", base: "home", parts: [".gemini", "antigravity-cli", "skills"], apps: [] },
  { id: "antigravity-old-gemini", base: "home", parts: [".gemini", "skills"], apps: [] },
  { id: "antigravity-old-global", base: "home", parts: [".gemini", "antigravity", "global_skills"], apps: [] }
];

/** Made by the app itself. `accounts`: one more level, a folder for each account. */
const BUILTIN: readonly (Entry & { accounts?: boolean })[] = [
  { id: "claude-synced", base: "claude", parts: ["skills", "synced"], apps: ["claude-code"], accounts: true },
  { id: "claude-home-synced", base: "home", parts: [".claude", "skills", "synced"], apps: ["cursor"], accounts: true },
  { id: "codex-system", base: "codex", parts: ["skills", ".system"], apps: ["codex"] },
  { id: "cursor-builtin", base: "home", parts: [".cursor", "skills-cursor"], apps: ["cursor"] },
  { id: "antigravity-builtin", base: "home", parts: [".gemini", "antigravity", "builtin", "skills"], apps: ["antigravity"] },
  { id: "antigravity-cli-builtin", base: "home", parts: [".gemini", "antigravity-cli", "builtin", "skills"], apps: ["antigravity"] }
];

/** Names in a personal folder that belong to the app. Hidden folders are always left out. */
export const APP_FOLDER_NAMES: ReadonlySet<string> = new Set(["synced"]);

export type SkillFolder = {
  id: string;
  kind: HarnessSkillKind;
  apps: HarnessSkillApp[];
  path: string;
  accounts: boolean;
};

export type SkillHomes = {
  /** The person's home folder. */
  home: string;
  /** Claude Code's folder: CLAUDE_CONFIG_DIR, else ~/.claude. */
  claude: string;
  /** Codex's folder: CODEX_HOME, else ~/.codex. */
  codex: string;
  /** The lock file of the "skills" command line tool. */
  lockFile: string;
  platform: NodeJS.Platform;
};

/** The variables of the login shell that move folders. */
export const SKILL_FOLDER_VARIABLES = ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "XDG_STATE_HOME"] as const;

/** A variable that is no absolute path is ignored. */
export function skillHomes(
  home: string,
  variables: Readonly<Record<string, string | undefined>> = {},
  platform: NodeJS.Platform = process.platform
): SkillHomes {
  const paths = pathsOf(platform);
  const moved = (name: (typeof SKILL_FOLDER_VARIABLES)[number]) => {
    const value = variables[name]?.trim();
    return value && paths.isAbsolute(value) ? trimmed(value, platform) : null;
  };
  const state = moved("XDG_STATE_HOME");
  const root = trimmed(home, platform);
  return {
    home: root,
    claude: moved("CLAUDE_CONFIG_DIR") ?? paths.join(root, ".claude"),
    codex: moved("CODEX_HOME") ?? paths.join(root, ".codex"),
    lockFile: state ? paths.join(state, "skills", ".skill-lock.json") : paths.join(root, ".agents", ".skill-lock.json"),
    platform
  };
}

/** The personal folders, then those the apps fill themselves. */
export function skillFolders(homes: SkillHomes): SkillFolder[] {
  const paths = pathsOf(homes.platform);
  const folders = new Map<string, SkillFolder>();
  const add = (entry: Entry & { accounts?: boolean }, kind: HarnessSkillKind) => {
    const location = paths.join(homes[entry.base], ...entry.parts);
    const key = samePathKey(location, homes.platform);
    const known = folders.get(key);
    if (known) known.apps.push(...entry.apps.filter(app => !known.apps.includes(app)));
    else folders.set(key, { id: entry.id, kind, apps: [...entry.apps], path: location, accounts: entry.accounts ?? false });
  };
  for (const entry of PERSONAL) add(entry, "personal");
  for (const entry of BUILTIN) add(entry, "builtin");
  return [...folders.values()];
}

/** The one folder Clero writes for an app. It never writes to another one. In this order: the first reaches most apps. */
const WRITTEN: readonly (readonly [HarnessSkillApp, string])[] = [
  ["codex", "agents"], ["claude-code", "claude"], ["cursor", "cursor"], ["antigravity", "antigravity"]
];

export const HARNESS_SKILL_APPS: readonly HarnessSkillApp[] = WRITTEN.map(([app]) => app);

export function isAppList(value: unknown): value is HarnessSkillApp[] {
  return Array.isArray(value) && new Set(value).size === value.length && value.every(app => (HARNESS_SKILL_APPS as readonly unknown[]).includes(app));
}

/** A personal folder by its id, also by that of an entry that became one with another. */
export function personalFolder(id: string, homes: SkillHomes): SkillFolder | undefined {
  const entry = PERSONAL.find(item => item.id === id);
  if (!entry) return undefined;
  const location = pathsOf(homes.platform).join(homes[entry.base], ...entry.parts);
  return skillFolders(homes).find(folder => folder.kind === "personal" && isSamePath(folder.path, location, homes.platform));
}

/** The folders to write for these apps. An app that reads the folder of another one gets none of its own. */
export function foldersForApps(apps: readonly HarnessSkillApp[], homes: SkillHomes): SkillFolder[] {
  const folders: SkillFolder[] = [];
  for (const [app, id] of WRITTEN) {
    if (!apps.includes(app) || folders.some(folder => folder.apps.includes(app))) continue;
    folders.push(personalFolder(id, homes)!);
  }
  return folders;
}

/** The ids of all folders Clero may write new copies to. */
export function writtenFolders(homes: SkillHomes): Set<string> {
  return new Set(WRITTEN.map(([, id]) => personalFolder(id, homes)!.id));
}

/**
 * The folder and those above it, from the outermost: from the home folder
 * down. Of a folder elsewhere (CLAUDE_CONFIG_DIR) only the app's own one and
 * the one for skills: what is above them is the person's affair.
 */
export function folderParts(location: string, homes: SkillHomes): string[] {
  const paths = pathsOf(homes.platform);
  const relative = paths.relative(homes.home, location);
  const isBelowHome = relative !== ".." && !relative.startsWith(`..${paths.sep}`) && !paths.isAbsolute(relative);
  if (!isBelowHome) return [paths.dirname(location), location];
  const parts: string[] = [];
  for (const name of relative.split(paths.sep)) parts.push(paths.join(parts.at(-1) ?? homes.home, name));
  return parts;
}

/** Where each app keeps its plugins, and the file that says which are active. See plugins.ts. */
export function pluginLocations(homes: SkillHomes) {
  const paths = pathsOf(homes.platform);
  return {
    claude: {
      root: paths.join(homes.claude, "plugins"),
      installed: paths.join(homes.claude, "plugins", "installed_plugins.json"),
      settings: paths.join(homes.claude, "settings.json"),
      synced: paths.join(homes.claude, "plugins", "synced")
    },
    codex: { cache: paths.join(homes.codex, "plugins", "cache"), settings: paths.join(homes.codex, "config.toml") },
    cursor: {
      cache: paths.join(homes.home, ".cursor", "plugins", "cache"),
      local: paths.join(homes.home, ".cursor", "plugins", "local")
    },
    antigravity: {
      plugins: paths.join(homes.home, ".gemini", "config", "plugins"),
      settings: paths.join(homes.home, ".gemini", "config", "config.json")
    }
  };
}

/** Clero's own files about skills, one folder for all organizations. */
export function cleroSkillsDirectory(homes: SkillHomes): string {
  return pathsOf(homes.platform).join(homes.home, ".clero", "skills");
}

/** A path to show: `~` for the home folder, so that it does not carry the name of the person. */
export function shownPath(location: string, homes: SkillHomes): string {
  const paths = pathsOf(homes.platform);
  const relative = paths.relative(homes.home, location);
  if (relative === "") return "~";
  const outside = relative === ".." || relative.startsWith(`..${paths.sep}`) || paths.isAbsolute(relative);
  return outside ? location : `~${paths.sep}${relative}`;
}

export function pathsOf(platform: NodeJS.Platform): typeof path.posix {
  return platform === "win32" ? path.win32 : path.posix;
}

function samePathKey(location: string, platform: NodeJS.Platform): string {
  return platform === "win32" ? location.toLowerCase() : location;
}

function isSamePath(one: string, two: string, platform: NodeJS.Platform): boolean {
  return samePathKey(one, platform) === samePathKey(two, platform);
}

function trimmed(location: string, platform: NodeJS.Platform): string {
  const paths = pathsOf(platform);
  const normal = paths.normalize(location);
  return normal.length > paths.parse(normal).root.length ? normal.replace(/[\\/]+$/, "") : normal;
}
