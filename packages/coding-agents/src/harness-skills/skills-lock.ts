import type { HarnessSkillLock } from "@clero-local-agent/protocol";
import { isRecord, readJsonFile } from "./files.ts";
import type { SkillHomes } from "./folders.ts";
import { shownText } from "./text.ts";

/* The lock file of the "skills" command line tool: where it took a skill from. It belongs to that tool and is only read. */

/** The entries of the "skills" tool's lock file by folder name. Empty when there is none, or none we understand. */
export async function readSkillsLock(homes: SkillHomes): Promise<Map<string, HarnessSkillLock>> {
  const entries = new Map<string, HarnessSkillLock>();
  const file = await readJsonFile(homes.lockFile);
  if (file === null || file === "unreadable" || !isRecord(file.skills)) return entries;
  for (const [name, entry] of Object.entries(file.skills)) {
    if (!isRecord(entry)) continue;
    const sourceType = shownText(entry.sourceType, 40);
    const hosted = sourceType !== null && sourceType !== "local";
    entries.set(lockFolderName(name), {
      // The source of a local skill is a path of this computer.
      source: hosted ? withoutSecrets(entry.source) : null,
      source_type: sourceType,
      source_url: hosted ? withoutSecrets(entry.sourceUrl) : null,
      skill_path: hosted ? shownText(entry.skillPath, 300) : null,
      folder_hash: typeof entry.skillFolderHash === "string" && /^[0-9a-f]{40,64}$/.test(entry.skillFolderHash) ? entry.skillFolderHash : null,
      installed_at: shownText(entry.installedAt, 40),
      updated_at: shownText(entry.updatedAt, 40)
    });
  }
  return entries;
}

/** The tool keeps the name of the header; the folder has it in lower case with hyphens. */
function lockFolderName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9._]+/g, "-").replace(/^[.-]+|[.-]+$/g, "");
}

/** An address without what may stand in it to sign in. */
function withoutSecrets(value: unknown): string | null {
  const text = shownText(value, 300);
  if (!text) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) return text;
  try {
    const address = new URL(text);
    address.username = "";
    address.password = "";
    address.search = "";
    address.hash = "";
    return address.toString();
  } catch {
    return null;
  }
}
