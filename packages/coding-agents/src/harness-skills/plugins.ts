import { opendir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import type { HarnessSkillApp, HarnessSkillPlugin } from "@clero-local-agent/protocol";
import { isRecord, readJsonFile, readPlainFile, SKILL_LIMITS, type Budget } from "./files.ts";
import { pathsOf, pluginLocations, type SkillHomes } from "./folders.ts";
import { shownText } from "./text.ts";

/*
 * The plugins of the coding apps. Their caches keep old versions and switched
 * off plugins, so each app's own list decides where it has one. Cursor keeps
 * no such list on the computer: the newest folder of a plugin is taken, and
 * `active` says that nobody knows.
 */

/** A folder with the skills of one plugin. */
export type PluginFolder = { path: string; app: HarnessSkillApp; plugin: HarnessSkillPlugin };

const MAX_PLUGINS = 500;

export async function pluginFolders(homes: SkillHomes, budget: Budget): Promise<PluginFolder[]> {
  const found = await Promise.all([claude(homes, budget), codex(homes, budget), cursor(homes, budget), antigravity(homes, budget)]
    .map(folders => folders.catch((): PluginFolder[] => [])));
  return found.flat();
}

function pluginFolder(app: HarnessSkillApp, root: string, name: string, version: string | null, active: boolean | null): PluginFolder {
  return { path: path.join(root, "skills"), app, plugin: { name: shownText(name, 100) ?? "?", version: shownText(version, 60), active } };
}

async function claude(homes: SkillHomes, budget: Budget): Promise<PluginFolder[]> {
  const { root, installed, settings, synced } = pluginLocations(homes).claude;
  const [list, chosen] = await Promise.all([readJsonFile(installed), readJsonFile(settings)]);
  const enabled = isRecord(chosen) && isRecord(chosen.enabledPlugins) ? chosen.enabledPlugins : {};
  const folders: PluginFolder[] = [];
  for (const [id, copies] of Object.entries(isRecord(list) && isRecord(list.plugins) ? list.plugins : {})) {
    if (enabled[id] !== true || !Array.isArray(copies)) continue;
    const copy: unknown = copies.find(item => isRecord(item) && item.scope === "user");
    // The list names a path. Only one below the plugin folder is believed.
    if (!isRecord(copy) || typeof copy.installPath !== "string" || !await isInside(copy.installPath, root)) continue;
    folders.push(pluginFolder("claude-code", copy.installPath, id.split("@")[0]!, typeof copy.version === "string" ? copy.version : null, true));
  }
  // Plugins of the person's account: account / plugin.
  for (const account of await subfolders(synced, budget)) {
    for (const plugin of await subfolders(path.join(synced, account), budget)) {
      const location = path.join(synced, account, plugin);
      const manifest = await readJsonFile(path.join(location, ".claude-plugin", "plugin.json"));
      const named = isRecord(manifest) ? manifest : {};
      folders.push(pluginFolder("claude-code", location, typeof named.name === "string" ? named.name : plugin, typeof named.version === "string" ? named.version : null, null));
    }
  }
  return folders;
}

async function codex(homes: SkillHomes, budget: Budget): Promise<PluginFolder[]> {
  const { cache, settings } = pluginLocations(homes).codex;
  const file = await readPlainFile(settings, SKILL_LIMITS.settingsBytes);
  const enabled = file && file !== "too_large" ? codexPluginSettings(file.content.toString("utf8")) : new Map<string, boolean>();
  const folders = await newestVersions(cache, "codex", budget);
  return folders.flatMap(({ market, folder }) => {
    const active = enabled.get(`${folder.plugin.name}@${market}`) ?? null;
    return active === false ? [] : [{ ...folder, plugin: { ...folder.plugin, active } }];
  });
}

/** `enabled` of each `[plugins."name@marketplace"]` in config.toml. */
export function codexPluginSettings(text: string): Map<string, boolean> {
  const settings = new Map<string, boolean>();
  let plugin: string | undefined;
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) plugin = /^\s*\[\s*plugins\s*\.\s*(?:"([^"\\]+)"|'([^']+)')\s*\]/.exec(line)?.slice(1).find(Boolean);
    const enabled = /^\s*enabled\s*=\s*(true|false)\b/.exec(line)?.[1];
    if (plugin && enabled) settings.set(plugin, enabled === "true");
  }
  return settings;
}

async function cursor(homes: SkillHomes, budget: Budget): Promise<PluginFolder[]> {
  const { cache, local } = pluginLocations(homes).cursor;
  const cached = (await newestVersions(cache, "cursor", budget)).map(({ folder }) => folder);
  const own = (await subfolders(local, budget)).map(name => pluginFolder("cursor", path.join(local, name), name, null, null));
  return [...cached, ...own];
}

async function antigravity(homes: SkillHomes, budget: Budget): Promise<PluginFolder[]> {
  const { plugins, settings } = pluginLocations(homes).antigravity;
  const file = await readJsonFile(settings);
  const chosen = isRecord(file) && isRecord(file.plugins) ? file.plugins : {};
  return (await subfolders(plugins, budget)).flatMap(name => {
    const entry = Object.hasOwn(chosen, name) ? chosen[name] : undefined;
    const active = isRecord(entry) && typeof entry.enabled === "boolean" ? entry.enabled : null;
    const from = isRecord(entry) && isRecord(entry.installedFrom) ? entry.installedFrom.version : null;
    return active === false ? [] : [pluginFolder("antigravity", path.join(plugins, name), name, typeof from === "string" ? from : null, active)];
  });
}

/** Of a cache with marketplace / plugin / version: the version that was written last. */
async function newestVersions(cache: string, app: HarnessSkillApp, budget: Budget): Promise<{ market: string; folder: PluginFolder }[]> {
  const found: { market: string; folder: PluginFolder }[] = [];
  for (const market of await subfolders(cache, budget)) {
    for (const plugin of await subfolders(path.join(cache, market), budget)) {
      if (found.length >= MAX_PLUGINS) return found;
      let newest: { version: string; time: number } | undefined;
      for (const version of await subfolders(path.join(cache, market, plugin), budget)) {
        const time = await stat(path.join(cache, market, plugin, version)).then(stats => stats.mtimeMs, () => -1);
        if (!newest || time > newest.time) newest = { version, time };
      }
      if (newest) found.push({ market, folder: pluginFolder(app, path.join(cache, market, plugin, newest.version), plugin, newest.version, null) });
    }
  }
  return found;
}

/** The folders in `location`, links and hidden ones left out. Empty when it cannot be read. */
async function subfolders(location: string, budget: Budget): Promise<string[]> {
  const names: string[] = [];
  try {
    for await (const entry of await opendir(location)) {
      if (names.length >= MAX_PLUGINS || budget.isOver()) break;
      if (entry.isDirectory() && !entry.name.startsWith(".")) names.push(entry.name);
    }
  } catch {
    // Not there, or no rights: no plugins to show.
  }
  return names.sort();
}

async function isInside(location: string, root: string): Promise<boolean> {
  try {
    const relative = pathsOf(process.platform).relative(await realpath(root), await realpath(location));
    return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  } catch {
    return false;
  }
}
