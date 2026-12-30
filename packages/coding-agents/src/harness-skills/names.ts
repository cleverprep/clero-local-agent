/*
 * Names of skills and of their files that are safe on macOS, Windows and
 * Linux. For everything Clero writes, or takes from the server. The server
 * refuses the same ones when it makes a package (skill_package_rules.py).
 */

const WINDOWS_NAMES = /^(con|prn|aux|nul|conin\$|conout\$|clock\$|com[0-9¹²³]|lpt[0-9¹²³])$/i;
/** Folders the apps keep for themselves. */
const APP_NAMES = new Set(["synced", "anthropic-skills"]);

/** 1 to 64 of a-z, 0-9 and single hyphens, and no name an app or Windows keeps. */
export function isSkillFolderName(name: unknown): name is string {
  return typeof name === "string" && name.length <= 64 && /^[a-z0-9]+(-[a-z0-9]+)*$/.test(name)
    && !WINDOWS_NAMES.test(name) && !APP_NAMES.has(name);
}

/** Whether a folder in a personal folder is an app's own. Clero does not touch those, whoever asks. */
export function isAppFolderName(name: string): boolean {
  return name.startsWith(".") || APP_NAMES.has(name.toLowerCase());
}

/** A name that is one folder in a personal folder, and no app's own. Of copies that somebody made by hand. */
export function isPlainName(name: unknown): name is string {
  return typeof name === "string" && name !== "" && name.length <= 255 && !isAppFolderName(name)
    && !(process.platform === "win32" ? /[\\/:\0]/ : /[/\0]/).test(name);
}

/** A relative path with `/`: at most 8 deep and 200 characters, and nothing that leads elsewhere on any system. */
export function isSkillFilePath(file: unknown): file is string {
  if (typeof file !== "string" || file.length === 0 || [...file].length > 200) return false;
  // Also nothing that cannot be seen, or that turns the text around it: of the spaces only the plain one.
  if (/(?! )[\p{C}\p{Z}]/u.test(file)) return false;
  const parts = file.split("/");
  return parts.length <= 8 && parts.every(part =>
    part !== "" && !/[\\:*?"<>|]/.test(part) && !/[. ]$/.test(part) && Buffer.byteLength(part) <= 255
    && !WINDOWS_NAMES.test(part.split(".")[0]!.trimEnd()));
}

/**
 * Whether two of the paths are the same file, a file and a folder, or one
 * folder in two spellings, on a system that ignores case or forms of accents.
 */
export function hasClashingPaths(files: readonly string[]): boolean {
  /** How each folder is spelled; null for a file. */
  const taken = new Map<string, string | null>();
  return files.some(file => {
    const parts = file.split("/");
    let key = "";
    return parts.some((part, index) => {
      key += `/${asADiskCompares(part)}`;
      const folder = index < parts.length - 1 ? parts.slice(0, index + 1).join("/") : null;
      if (taken.has(key) && (folder === null || taken.get(key) !== folder)) return true;
      taken.set(key, folder);
      return false;
    });
  });
}

/** The same for two names that some system takes for one. */
export function asADiskCompares(part: string): string {
  // Letter by letter: in a whole word the last sigma would become another letter.
  return [...part.normalize("NFD").toUpperCase()].map(letter => letter.toLowerCase()).join("").normalize("NFD");
}
