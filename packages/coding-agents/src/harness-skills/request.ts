import type { HarnessSkillAction, HarnessSkillAgreed, HarnessSkillApp, HarnessSkillPackage, HarnessSkillSeen, HarnessSkillVersion, JsonObject } from "@clero-local-agent/protocol";
import { arePackageFiles, harnessSkillFingerprint, isIgnoredSkillEntry, isRecord, sha256Of } from "./files.ts";
import { isAppList } from "./folders.ts";

/** The control request is wrong as such; about a skill nothing was looked at yet. */
export class HarnessSkillsRequestError extends Error {}

export type PackageFile = { path: string; size: number; sha256: string; may_run: boolean };
export type SkillPackage = {
  version: HarnessSkillVersion;
  /** In the order of the download. */
  files: PackageFile[];
  /** Without what systems leave: only these are written. */
  written: PackageFile[];
  fingerprint: string;
  /** Without files named metadata.json, which the "skills" tool does not copy. */
  plainFingerprint: string;
  token: string | null;
};

export type SkillsRequest =
  | ({ action: "add"; name: string; package: SkillPackage; apps: HarnessSkillApp[] } & Confirmed)
  | ({ action: "update"; name: string; package: SkillPackage } & Confirmed)
  | ({ action: "set_apps"; name: string; package: SkillPackage | null; apps: HarnessSkillApp[] } & Confirmed)
  | ({ action: "fill_in"; name: string; from: string; apps: HarnessSkillApp[] } & Confirmed)
  | ({ action: "adopt"; name: string; package: SkillPackage } & Confirmed)
  | { action: "remove"; skills: ({ name: string } & Confirmed)[] }
  | ({ action: "put_back"; kept: { id: string; tree: string }[]; apps: HarnessSkillApp[] | null } & Confirmed)
  | ({ action: "keep_as_is"; name: string } & Confirmed)
  | { action: "clear_kept"; kept: { id: string; tree: string }[]; leftovers: boolean }
  | { action: "set_aside" };
/** `operations`: those that the list showed as open for this skill. Null when the request says nothing about them. */
export type Confirmed = { seen: HarnessSkillSeen[]; agreed: HarnessSkillAgreed[]; operations: string[] | null };

const MAX_REMOVED = 200;
/** More than there are folders: some may be linked to others, and links of other names can lead to a skill. */
const MAX_PLACES = 200;

export function operationOf(args: JsonObject): { operationId: string; hash: string } {
  const { operation_id: operationId, owner_id: _owner, download, ...rest } = args;
  if (typeof operationId !== "string" || !/^[A-Za-z0-9-]{8,64}$/.test(operationId)) throw new HarnessSkillsRequestError("invalid");
  // A new token for the same operation is no other request, and the token must be written nowhere, not even as a hash.
  return { operationId, hash: sha256Of(canonical({ ...rest, download: download !== undefined })) };
}

export function readSkillsRequest(args: JsonObject): SkillsRequest {
  const action = args.action as HarnessSkillAction;
  if (action === "remove") {
    if (!Array.isArray(args.skills) || args.skills.length === 0 || args.skills.length > MAX_REMOVED) throw invalid();
    const skills = args.skills.map(skill => {
      if (!isRecord(skill)) throw invalid();
      return { name: nameOf(skill.name), ...confirmed(skill) };
    });
    if (new Set(skills.map(skill => skill.name.toLowerCase())).size !== skills.length) throw invalid();
    return { action, skills };
  }
  if (action === "set_aside") {
    // Of older servers. Nothing can block any more, so there is never anything to set aside.
    return { action };
  }
  if (action === "clear_kept") {
    const { kept = [], leftovers = false } = args;
    if (typeof leftovers !== "boolean") throw invalid();
    return { action, kept: keptOf(kept, leftovers ? 0 : 1), leftovers };
  }
  const chosen = () => {
    if (!isAppList(args.apps) || args.apps.length === 0) throw invalid();
    return args.apps;
  };
  const answers = confirmed(args);
  if (action === "put_back") return { action, kept: keptOf(args.kept, 1), apps: args.apps === undefined ? null : chosen(), ...answers };
  const name = nameOf(args.name);
  switch (action) {
    case "add":
      return { action, name, package: packageOf(args, true), apps: chosen(), ...answers };
    case "update":
      return { action, name, package: packageOf(args, true), ...answers };
    case "set_apps": {
      const given = [args.skill, args.package, args.download].filter(value => value !== undefined).length;
      return { action, name, package: given > 0 ? packageOf(args, true) : null, apps: chosen(), ...answers };
    }
    case "fill_in": {
      const [from] = isRecord(args.from) ? ids([args.from.place], 1, 1) : [];
      if (!from) throw invalid();
      return { action, name, from, apps: chosen(), ...answers };
    }
    case "keep_as_is":
      // Which interruption it is about: another one can have come since.
      if (!answers.operations?.length) throw invalid();
      return { action, name, ...answers };
    case "adopt":
      return { action, name, package: packageOf(args, false), ...answers };
    default:
      throw invalid();
  }
}

const invalid = () => new HarnessSkillsRequestError("invalid");

function nameOf(value: unknown): string {
  if (typeof value !== "string" || value === "" || value.length > 255) throw invalid();
  return value;
}

function ids(value: unknown, least: number, most: number): string[] {
  if (!Array.isArray(value) || value.length < least || value.length > most || new Set(value).size !== value.length
    || !value.every(id => typeof id === "string" && /^[0-9a-f]{24}$/.test(id))) throw invalid();
  return value as string[];
}

/** Kept copies, each just as the list showed it. */
function keptOf(value: unknown, least: number): { id: string; tree: string }[] {
  if (!Array.isArray(value)) throw invalid();
  const trees = value.map(copy => {
    if (!isRecord(copy) || typeof copy.tree !== "string" || !/^[0-9a-f]{64}$/.test(copy.tree)) throw invalid();
    return copy.tree;
  });
  return ids(value.map(copy => (copy as { id?: unknown }).id), least, MAX_PLACES).map((id, index) => ({ id, tree: trees[index]! }));
}

function confirmed(value: Record<string, unknown>): Confirmed {
  const { seen, agreed = [], operations } = value;
  if (operations !== undefined && !(Array.isArray(operations) && operations.length <= MAX_PLACES && new Set(operations).size === operations.length
    && operations.every(id => typeof id === "string" && /^[A-Za-z0-9-]{8,64}$/.test(id)))) throw invalid();
  if (!Array.isArray(agreed) || agreed.length > MAX_PLACES) throw invalid();
  const places = agreed.map(item => {
    if (!isRecord(item) || typeof item.tree !== "string" || !/^[0-9a-f]{64}$/.test(item.tree)) throw invalid();
    return { place: ids([item.place], 1, 1)[0]!, tree: item.tree };
  });
  ids(places.map(({ place }) => place), 0, MAX_PLACES);
  return { seen: seenOf(seen), agreed: places, operations: operations === undefined ? null : operations as string[] };
}

function seenOf(value: unknown): HarnessSkillSeen[] {
  if (!Array.isArray(value) || value.length > MAX_PLACES) throw invalid();
  const seen = value.map(place => {
    if (!isRecord(place)) throw invalid();
    const { fingerprint = null, skill_md_hash = null } = place;
    if (!(fingerprint === null || (typeof fingerprint === "string" && /^[0-9a-f]{64}$/.test(fingerprint)))) throw invalid();
    if (!(skill_md_hash === null || (typeof skill_md_hash === "string" && /^[0-9a-f]{40}$/.test(skill_md_hash)))) throw invalid();
    return { place: ids([place.place], 1, 1)[0]!, fingerprint, skill_md_hash };
  });
  ids(seen.map(place => place.place), 0, MAX_PLACES);
  return seen;
}

function packageOf(args: JsonObject, needsDownload: boolean): SkillPackage {
  const { skill, download } = args;
  if (!isRecord(skill) || !(skill.organization_id === null || Number.isSafeInteger(skill.organization_id))) throw invalid();
  for (const id of [skill.skill_id, skill.version_id]) {
    if (typeof id !== "string" || !/^[\x21-\x7e]{1,200}$/.test(id)) throw invalid();
  }
  let token: string | null = null;
  if (needsDownload || download !== undefined) {
    // It becomes part of a header.
    if (!isRecord(download) || typeof download.token !== "string" || !/^[\x21-\x7e]{1,4096}$/.test(download.token)) throw invalid();
    token = download.token;
  }
  const files = checkedFiles(isRecord(args.package) ? args.package.files : null);
  const written = files.filter(file => !file.path.split("/").some((part, index, parts) => isIgnoredSkillEntry(part, index < parts.length - 1)));
  return {
    version: { organization_id: skill.organization_id as number | null, skill_id: skill.skill_id as string, version_id: skill.version_id as string },
    files,
    written,
    fingerprint: harnessSkillFingerprint(written),
    plainFingerprint: harnessSkillFingerprint(written.filter(file => file.path.split("/").at(-1) !== "metadata.json")),
    token
  };
}

function checkedFiles(value: unknown): HarnessSkillPackage["files"] {
  if (!arePackageFiles(value) || !value.every(file => typeof file.may_run === "boolean") || !value.some(file => file.path === "SKILL.md")) throw invalid();
  return value.map(({ path, size, sha256, may_run }) => ({ path, size, sha256, may_run: may_run as boolean }));
}

/** The same text for the same value, in whatever order its fields came. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join()}]`;
  if (!isRecord(value)) return JSON.stringify(value) ?? "null";
  return `{${Object.keys(value).sort().filter(key => value[key] !== undefined).map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join()}}`;
}
