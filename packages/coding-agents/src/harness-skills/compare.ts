import {
  HARNESS_SKILLS_VERSION,
  type HarnessSkillCopyState,
  type HarnessSkillFileDifference,
  type HarnessSkillLine,
  type HarnessSkillPackageFile,
  type HarnessSkillsComparison,
  type HarnessSkillSide
} from "@clero-local-agent/protocol";
import { differentParts, linesOf } from "./difference.ts";
import { currentSkillHomes, discoverSkills, type Discovery } from "./discover.ts";
import { arePackageFiles, harnessSkillFingerprint, isContentOf, isIgnoredSkillEntry, isRecord, readSkillFiles } from "./files.ts";
import type { SkillHomes } from "./folders.ts";
import { SKILLS_TIME_LIMIT_MS, withinTime } from "./list.ts";

/** What one comparison may show, over all files. */
export const COMPARE_LIMITS = Object.freeze({ textFileBytes: 1024 * 1024, lines: 2_000, characters: 200_000, lineCharacters: 1_000 });

/** Why there is no comparison. `state` says what is wrong with the copy. */
export class HarnessSkillsCompareError extends Error {
  readonly reason: "invalid" | "not_found" | "not_comparable" | "timeout";
  readonly side?: "before" | "after";
  readonly state?: HarnessSkillCopyState;

  constructor(reason: HarnessSkillsCompareError["reason"], side?: "before" | "after", state?: HarnessSkillCopyState) {
    super(reason);
    this.reason = reason;
    this.side = side;
    this.state = state;
  }
}

type ComparedFile = { path: string; size: number; sha256: string; executable: boolean; content?: Buffer };

/**
 * The difference between two copies of the list, or between a copy and a
 * package of the server. Reads only. The server names places of the list by
 * their ids: the search for skills is done again, and only what it finds is read.
 */
export async function compareHarnessSkills(
  sides: { before: unknown; after: unknown },
  options: { homes?: SkillHomes; timeLimitMs?: number } = {}
): Promise<HarnessSkillsComparison> {
  const before = sideOf(sides.before, "before");
  const after = sideOf(sides.after, "after");
  if ("package" in before && "package" in after) throw new HarnessSkillsCompareError("invalid");
  const compared = await withinTime(async budget => {
    const found: Discovery = { folders: [], skills: [], complete: true };
    await discoverSkills(options.homes ?? await currentSkillHomes({ reuse: true }), budget, found);
    const filesOf = async (side: HarnessSkillSide, name: "before" | "after"): Promise<ComparedFile[]> => {
      if ("package" in side) return packageFiles(side.package.files);
      const skill = found.skills.find(item => item.place.id === side.place);
      if (!skill) throw new HarnessSkillsCompareError(budget.isOver() ? "timeout" : "not_found", name);
      if (skill.root === null) throw new HarnessSkillsCompareError("not_comparable", name, skill.problem ?? "unreadable");
      const contents = await readSkillFiles(skill.root, budget, { keepContent: true });
      if (contents.state === "ok") return contents.files;
      throw contents.state === "not_read"
        ? new HarnessSkillsCompareError("timeout", name)
        : new HarnessSkillsCompareError("not_comparable", name, contents.state);
    };
    return [await filesOf(before, "before"), await filesOf(after, "after")] as const;
  }, options.timeLimitMs ?? SKILLS_TIME_LIMIT_MS);
  if (!compared) throw new HarnessSkillsCompareError("timeout");
  const [oldFiles, newFiles] = compared;
  const fingerprints = compared.map(harnessSkillFingerprint) as [string, string];
  return {
    version: HARNESS_SKILLS_VERSION,
    same: fingerprints[0] === fingerprints[1],
    before: { fingerprint: fingerprints[0] },
    after: { fingerprint: fingerprints[1] },
    files: differencesOf(oldFiles, newFiles)
  };
}

function sideOf(value: unknown, name: "before" | "after"): HarnessSkillSide {
  const invalid = new HarnessSkillsCompareError("invalid", name);
  if (!isRecord(value) || ("place" in value) === ("package" in value)) throw invalid;
  if ("place" in value) {
    if (typeof value.place !== "string" || !/^[0-9a-f]{24}$/.test(value.place)) throw invalid;
    return { place: value.place };
  }
  const files: unknown = isRecord(value.package) ? value.package.files : null;
  // The lines shown must be those of the version the person will get.
  if (!arePackageFiles(files) || !files.every(file => file.text === undefined || (typeof file.text === "string" && isContentOf(file, Buffer.from(file.text))))) throw invalid;
  return { package: { files: files as HarnessSkillPackageFile[] } };
}

function packageFiles(files: readonly HarnessSkillPackageFile[]): ComparedFile[] {
  return files
    .filter(file => !file.path.split("/").some((part, index, parts) => isIgnoredSkillEntry(part, index < parts.length - 1)))
    .map(({ path, size, sha256, text }) => ({ path, size, sha256, executable: false, ...(text === undefined ? {} : { content: Buffer.from(text) }) }));
}

function differencesOf(before: readonly ComparedFile[], after: readonly ComparedFile[]): HarnessSkillFileDifference[] {
  const [old, now] = [before, after].map(files => new Map(files.map(file => [file.path.normalize("NFC"), file]))) as [Map<string, ComparedFile>, Map<string, ComparedFile>];
  const files = [...new Set([...old.keys(), ...now.keys()])]
    .map(path => ({ path, before: old.get(path), after: now.get(path) }))
    .filter(file => file.before?.sha256 !== file.after?.sha256)
    .map(file => ({ ...file, script: [file.before, file.after].some(side => side && isScript(side)) }))
    .sort((one, two) => Number(two.script) - Number(one.script) || (one.path < two.path ? -1 : 1));
  const left = { lines: COMPARE_LIMITS.lines, characters: COMPARE_LIMITS.characters };
  return files.map(({ path, before: one, after: two, script }) => ({
    path,
    change: !one ? "added" : !two ? "removed" : "changed",
    script,
    before_size: one?.size ?? null,
    after_size: two?.size ?? null,
    ...linesBetween(one, two, left)
  }));
}

function linesBetween(
  before: ComparedFile | undefined,
  after: ComparedFile | undefined,
  left: { lines: number; characters: number }
): Pick<HarnessSkillFileDifference, "parts" | "lines"> {
  const none = (lines: HarnessSkillFileDifference["lines"]) => ({ parts: [], lines });
  const sides = [before, after].filter(side => side !== undefined);
  if (sides.some(side => side.size > COMPARE_LIMITS.textFileBytes)) return none("too_large");
  const texts = sides.map(side => side.content && textOf(side.content));
  if (texts.includes(null)) return none("not_text");
  if (texts.includes(undefined)) return none("text_needed");
  if (left.lines <= 0 || left.characters <= 0) return none("limit");
  const [old, now] = [before, after].map(side => linesOf(side?.content ? textOf(side.content) ?? "" : "")) as [string[], string[]];
  const parts = differentParts(old, now);
  if (parts.length === 0) return none(before && after ? "line_ends" : "all");
  let isCut = false;
  const shown: HarnessSkillLine[][] = [];
  for (const part of parts) {
    const lines: HarnessSkillLine[] = [];
    for (const line of part) {
      if (left.lines <= 0 || left.characters <= 0) {
        isCut = true;
        break;
      }
      const isLong = line.text.length > COMPARE_LIMITS.lineCharacters;
      const text = isLong ? `${line.text.slice(0, COMPARE_LIMITS.lineCharacters).replace(/[\ud800-\udbff]$/, "")}…` : line.text;
      isCut ||= isLong;
      left.lines -= 1;
      left.characters -= text.length;
      lines.push({ ...line, text });
    }
    if (lines.length > 0) shown.push(lines);
    if (lines.length < part.length) break;
  }
  return { parts: shown, lines: isCut ? "part" : "all" };
}

/** Null when it is no text. */
function textOf(content: Buffer): string | null {
  if (content.includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(content);
  } catch {
    return null;
  }
}

const SCRIPT_NAMES = /\.(sh|bash|zsh|fish|command|py|rb|pl|php|lua|js|mjs|cjs|ts|mts|cts|jsx|tsx|ps1|psm1|bat|cmd|vbs|applescript|scpt|swift|go|rs|r|jl)$/i;

function isScript(file: ComparedFile): boolean {
  return file.executable || SCRIPT_NAMES.test(file.path) || file.content?.subarray(0, 2).toString("latin1") === "#!";
}
