/*
 * The messages about the skills of the coding apps on this computer:
 * `harness_skills.list`, `.kept` and `.compare`, which only read, `.apply`,
 * which writes, and `.status`, which says how that ended. Examples and rules
 * are in docs/harness-skills.md.
 *
 * They are control actions for the computer's owner, never tools. A reader
 * ignores fields it does not know; `version` changes only when a field
 * changes its meaning.
 */

export const HARNESS_SKILLS_VERSION = 1;

export type HarnessSkillApp = "claude-code" | "codex" | "cursor" | "antigravity";
export type HarnessSkillKind = "personal" | "plugin" | "builtin";

/** What became of reading one copy. Only an `ok` copy has a fingerprint. */
export type HarnessSkillCopyState =
  | "ok"
  /** More than 5 MB or 300 files: too large to compare. */
  | "too_large"
  /** The time or the number of skills ran out first. */
  | "not_read"
  /** Two of its files have one name in different forms of Unicode: some systems keep only one of them. */
  | "clashing_names"
  /** Files inside it are links. They are not followed: they may lead anywhere. */
  | "has_links"
  /** The folder of the skill is a link that leads nowhere, or in a circle. */
  | "broken_link"
  /** No rights, or something in it is no plain file. */
  | "unreadable";

export type HarnessSkillPlace = {
  /** Names this place in a comparison. The same as long as the folder stays where it is. */
  id: string;
  /** `folders[].id`. */
  folder: string;
  /** The apps that read this place. Empty: a folder no current app reads. */
  apps: HarnessSkillApp[];
  /** To show in the details of a skill: with `~` for the home folder. */
  path: string;
  /** The folder of the skill is a link; the files are elsewhere. */
  link: boolean;
};

/** The entry of the "skills" command line tool: where it took the skill from. */
export type HarnessSkillLock = {
  source: string | null;
  source_type: string | null;
  source_url: string | null;
  /** The path of SKILL.md in the source. */
  skill_path: string | null;
  /** Git's hash of the skill's folder at the source. */
  folder_hash: string | null;
  installed_at: string | null;
  updated_at: string | null;
};

/** What Clero wrote down when it put this copy here. */
export type HarnessSkillCleroRecord = {
  organization_id: number | null;
  skill_id: string;
  version_id: string;
  installed_at: string | null;
  /**
   * The files, or their right to run, differ from what Clero wrote: then the
   * copy is the person's. Null: they could not be compared. Of a kept copy:
   * whether it is not exactly what Clero wrote.
   */
  changed: boolean | null;
};

export type HarnessSkillCopy = {
  places: HarnessSkillPlace[];
  state: HarnessSkillCopyState;
  /** The name in the header of SKILL.md, when it has one. */
  title: string | null;
  /** The beginning of the description, at most 300 characters. */
  description: string | null;
  /** SHA-256 over all files, see harnessSkillFingerprint. */
  fingerprint: string | null;
  /** Git's hash of SKILL.md. Also for a copy that is too large: two that differ here are different. */
  skill_md_hash: string | null;
  files: number | null;
  bytes: number | null;
  lock: HarnessSkillLock | null;
  /** Null: Clero did not put it here. */
  clero: HarnessSkillCleroRecord | null;
};

export type HarnessSkillPlugin = {
  name: string;
  version: string | null;
  /** Null: the app keeps no list on this computer that says so. */
  active: boolean | null;
};

/** All copies under one folder name. More than one fingerprint: the apps have different versions. */
export type HarnessSkillRow = {
  name: string;
  kind: HarnessSkillKind;
  /** Only when `kind` is `plugin`. */
  plugin: HarnessSkillPlugin | null;
  copies: HarnessSkillCopy[];
  /** The apps the person chose for it. Only when Clero installed one of the copies. */
  chosen_apps?: HarnessSkillApp[];
  /** Something was begun and did not come to its end. Then `copies` can be empty. Gone with the next operation that ends well. */
  unfinished?: HarnessSkillUnfinished;
  /** What Clero wrote down of this skill cannot be read. Nothing of it is changed until it can be. */
  record_unreadable?: true;
  /** A folder has two entries under names that differ only in capitals or accents: nothing of them can be changed. */
  ambiguous?: true;
};

export type HarnessSkillUnfinished = {
  action: HarnessSkillAction;
  /** The version that was being written; null when it was none of Clero's. */
  version_id: string | null;
  /** The chosen apps that still wait for it. */
  apps: HarnessSkillApp[];
  /** The copies that were taken away for it, or for an operation before it, and that nobody brought back: for `put_back`. */
  kept?: string[];
  /** The operations that are open, for `keep_as_is`. */
  operations: string[];
  /** The same for each place, with all that is needed to ask for it again. */
  places: HarnessSkillOpenPlace[];
};

export type HarnessSkillOpenPlace = {
  /** `folders[].id`. */
  folder: string;
  operation_id: string;
  action: HarnessSkillAction;
  /** The chosen apps that wait for it here. */
  apps: HarnessSkillApp[];
  /** What was to come: this version of the catalog; for `fill_in` a copy of `from`, a place; for `put_back` the kept copy. */
  source: { skill: HarnessSkillVersion | null; from: string | null; kept: string | null };
  /** What left this very place and is missed here, the oldest first. */
  kept: string[];
};

/** A copy that left an app's folder. All of them are kept, also those that are exactly what Clero wrote. */
export type HarnessSkillKept = {
  id: string;
  /** The operation that put it aside. */
  group: string;
  name: string;
  title: string | null;
  description: string | null;
  kept_at: string;
  /** Always null: nothing is deleted by itself. See `clear_kept`. */
  until: string | null;
  fingerprint: string | null;
  /** SHA-256 of the whole folder as it is now, for `clear_kept`. Null when it cannot be read whole: then Clero cannot clear it. */
  tree: string | null;
  /** Of the whole folder as it is now, also of what a fingerprint leaves out. */
  files: number;
  bytes: number;
  /** Where it was: `folders[].id`, the place to show, and the apps that read it there. */
  folder: string;
  path: string;
  apps: HarnessSkillApp[];
  /** It was a link: only the link is kept. */
  link: boolean;
  /** It was taken away by an operation that did not come to its end: perhaps the person has no other one. */
  unfinished?: true;
  /** What Clero had put there. */
  clero: HarnessSkillCleroRecord | null;
};

export type HarnessSkillFolder = {
  id: string;
  kind: "personal";
  apps: HarnessSkillApp[];
  path: string;
  state: "ok" | "missing" | "unreadable";
  /** The folder or one above it is a link: Clero reads there but will not write. */
  link: boolean;
};

export type HarnessSkillsListArguments = { owner_id: number };

export type HarnessSkillsList = {
  version: typeof HARNESS_SKILLS_VERSION;
  checked_at: string;
  duration_ms: number;
  platform: string;
  /** False: the time or the number of rows ran out, there may be more skills, or more that is open. */
  complete: boolean;
  folders: HarnessSkillFolder[];
  skills: HarnessSkillRow[];
  /** How many copies were put aside; `harness_skills.kept` has them. */
  kept_count: number;
  /** All that takes up room for one there, also what no list shows. At `limit` nothing can be put aside any more: `kept_full`. */
  kept_slots: { used: number; limit: number };
  /** Always null: nothing interrupted holds up anything any more. */
  blocked: HarnessSkillsBlocked | null;
};

export type HarnessSkillsBlocked = {
  operation_id: string;
  /** Null when nobody can read what it was. */
  action: HarnessSkillAction | null;
  /** The skills it was about. Null when nobody can read it, or when it is another owner's. */
  names: string[] | null;
  code: HarnessSkillsCode;
};

export type HarnessSkillsKeptArguments = { owner_id: number; /** `next` of the page before. */ after?: string };

export type HarnessSkillsKeptList = {
  version: typeof HARNESS_SKILLS_VERSION;
  /** The newest first, 100 on a page. */
  kept: HarnessSkillKept[];
  /** Null on the last page. */
  next: string | null;
  /** As in the list. `unreadable`: there is something, and it cannot be looked at, or its note is none of Clero's. */
  slots: { used: number; limit: number; unreadable: number };
  /** What interrupted operations had prepared. It is nobody's, and goes with `leftovers` of `clear_kept`. Left out when there is nothing. */
  leftovers?: { count: number; bytes: number };
};

export type HarnessSkillPackageFile = {
  /** Relative, with `/`. */
  path: string;
  size: number;
  sha256: string;
  /** Only needed for files that differ; see `text_needed`. */
  text?: string;
};

/** One side of a comparison: a place of the list, or a package of the server. */
export type HarnessSkillSide = { place: string } | { package: { files: HarnessSkillPackageFile[] } };

export type HarnessSkillsCompareArguments = {
  owner_id: number;
  before: HarnessSkillSide;
  after: HarnessSkillSide;
};

export type HarnessSkillLine = {
  type: "same" | "removed" | "added";
  text: string;
  /** The line number before and after, from 1. */
  before?: number;
  after?: number;
};

export type HarnessSkillFileDifference = {
  path: string;
  change: "added" | "removed" | "changed";
  /** A script, by its name, its first line or its right to run. */
  script: boolean;
  before_size: number | null;
  after_size: number | null;
  /** The lines around each change, one list for each part of the file. Empty unless `lines` is `all` or `part`. */
  parts: HarnessSkillLine[][];
  /**
   * `all`; `part`: cut at the limit; `line_ends`: only line ends differ;
   * `text_needed`: send the text of this package file to see its lines;
   * `not_text`; `too_large`: over 1 MB; `limit`: earlier files used up the answer.
   */
  lines: "all" | "part" | "line_ends" | "text_needed" | "not_text" | "too_large" | "limit";
};

export type HarnessSkillsComparison = {
  version: typeof HARNESS_SKILLS_VERSION;
  same: boolean;
  before: { fingerprint: string };
  after: { fingerprint: string };
  /** Only files that differ; scripts first, then by path. */
  files: HarnessSkillFileDifference[];
};

export type HarnessSkillAction = "add" | "update" | "set_apps" | "fill_in" | "adopt" | "remove" | "put_back" | "keep_as_is" | "clear_kept" | "set_aside";

/** One place as the person saw it in the list. */
export type HarnessSkillSeen = { place: string; fingerprint: string | null; skill_md_hash: string | null };

/** The person agreed that this copy goes, exactly as it is: both from `details.copies` of the answer that asked. */
export type HarnessSkillAgreed = { place: string; tree: string };

/** What Clero writes down for a version of its catalog. */
export type HarnessSkillVersion = { organization_id: number | null; skill_id: string; version_id: string };

export type HarnessSkillPackage = { files: { path: string; size: number; sha256: string; may_run: boolean }[] };

type Written = { name: string; skill: HarnessSkillVersion; package: HarnessSkillPackage; download: { token: string } };
/** `operations`: those the list showed as open. When others are by now, nothing is done: `changed_meanwhile`. */
type Confirmed = { seen: HarnessSkillSeen[]; agreed?: HarnessSkillAgreed[]; operations?: string[] };
/** A kept copy, just as the list of them showed it. */
type KeptAsSeen = { id: string; tree: string };

export type HarnessSkillsApplyArguments = { owner_id: number; operation_id: string } & (
  | ({ action: "add"; apps: HarnessSkillApp[] } & Written & Confirmed)
  | ({ action: "update" } & Written & Confirmed)
  | ({ action: "set_apps"; name: string; apps: HarnessSkillApp[] } & Partial<Omit<Written, "name">> & Confirmed)
  | ({ action: "fill_in"; name: string; from: { place: string }; apps: HarnessSkillApp[] } & Confirmed)
  | ({ action: "adopt" } & Omit<Written, "download"> & Partial<Pick<Written, "download">> & Confirmed)
  | { action: "remove"; skills: ({ name: string } & Confirmed)[] }
  | ({ action: "put_back"; kept: KeptAsSeen[]; apps?: HarnessSkillApp[] } & Confirmed)
  /** Leaves everything where it is, and ends that the skill is `unfinished`. */
  | ({ action: "keep_as_is"; name: string; operations: string[] } & Confirmed)
  /** Deletes for good: each copy only while it is what the list showed. */
  | { action: "clear_kept"; kept?: KeptAsSeen[]; leftovers?: boolean }
  /** Of older servers. There is never anything to set aside: `not_on_computer`. */
  | { action: "set_aside"; blocked?: string; record?: string }
);

export type HarnessSkillsStatusArguments = { owner_id: number; operation_id: string };

/** Why something was not done. Stable; the documentation says what a page can offer for each. */
export type HarnessSkillsCode =
  | "changed_meanwhile"
  | "name_in_use"
  | "edited"
  | "not_from_clero"
  | "links_point_here"
  | "ambiguous_name"
  | "folder_is_link"
  | "other_apps_use_it"
  | "too_large_to_keep"
  /** 5,000 copies are kept already. The person can clear some. */
  | "kept_full"
  /** A setting or a link leads an app's folder into Clero's own one, or around it. */
  | "folders_overlap"
  | "not_keepable"
  | "not_on_computer"
  | "bad_name"
  | "not_copyable"
  | "kept_gone"
  /** Something that is open misses this copy: it can be cleared once that is decided. */
  | "kept_needed"
  | "place_gone"
  /** Not sent any more: a link comes back as it was. */
  | "link_target_gone"
  | "download_failed"
  | "download_refused"
  | "package_wrong"
  | "disk_full"
  | "no_rights"
  | "in_use"
  | "write_failed"
  | "other_disk"
  /** The disk cannot move something without the danger to replace something else. */
  | "disk_not_supported"
  /** The program that changes the disk for Clero is not there: nothing is written without it. */
  | "helper_missing"
  /** What was written down of this operation, or of a place it is about, cannot be read. */
  | "record_unreadable"
  /** Not sent any more. */
  | "repair_failed"
  | "busy"
  | "stopped"
  | "not_on_windows_yet";

export type HarnessSkillFolderResult = {
  folder: string;
  /** Only of an entry of another name in that folder: a link that led to this skill and went with it. */
  name?: string;
  apps: HarnessSkillApp[];
  state: "written" | "unchanged" | "removed" | "failed" | "not_done";
  code: HarnessSkillsCode | null;
  /** Only where it did not come to its end: what is in the place now. `old` and `new`: exactly what was there, or was to come. */
  now?: "old" | "new" | "nothing" | "other" | "unknown";
};

/** A copy, or a link of any name, that is in the way of what was asked, or that stayed. */
export type HarnessSkillConcerned = {
  place: string;
  name: string;
  folder: string;
  apps: HarnessSkillApp[];
  path: string;
  link: boolean;
  /** Clero put it there. */
  clero: boolean;
  /** Clero put it there, and it is not exactly that any more. */
  edited: boolean;
  /** It has the files that would be written. */
  same: boolean;
  fingerprint: string | null;
  /** SHA-256 of the whole folder with everything in it. Null when it cannot be read whole: then nobody can agree to it. */
  tree: string | null;
  files: number;
  bytes: number;
};

export type HarnessSkillDetails = {
  /** What must be agreed to, or is in the way. */
  copies?: HarnessSkillConcerned[];
  /** With `other_apps_use_it`: the apps to choose too. */
  apps?: HarnessSkillApp[];
  /** With `not_copyable`: the state of the copy, or `bad_file_name`. */
  state?: HarnessSkillCopyState | "bad_file_name";
  /** Not sent any more. */
  blocked?: HarnessSkillsBlocked;
};

export type HarnessSkillResult = {
  /** What of the request this is about: the name of the skill as it was asked for; of `clear_kept` the id of the copy, or `leftovers`. */
  id: string;
  /** Empty for a `put_back` of copies that are gone. */
  name: string;
  /**
   * `done`; `partial`: a part of it was done; `refused`: nothing was done,
   * because of a rule or for want of a choice; `failed`: it went wrong and
   * everything is as before; `unfinished`: it was begun and did not come to
   * its end. Clero does nothing about it by itself: the folders say what is
   * there now, and the person decides.
   */
  state: "done" | "partial" | "refused" | "failed" | "unfinished";
  code: HarnessSkillsCode | null;
  folders: HarnessSkillFolderResult[];
  /** Ids of the copies that were put aside, for `put_back`; after `clear_kept` the one that is still there. */
  kept: string[];
  /** Copies of others that stayed. */
  left: HarnessSkillConcerned[];
  details?: HarnessSkillDetails;
};

/** The answer of `apply` and `status`. */
export type HarnessSkillsOperation = {
  version: typeof HARNESS_SKILLS_VERSION;
  operation_id: string;
  action: HarnessSkillAction;
  /**
   * `running` is not final: ask `status`. `unfinished` stays until the person
   * does something about it. The answer is worked out from the disk as it is then.
   * `set_aside` is not sent any more.
   */
  state: "running" | "set_aside" | HarnessSkillResult["state"];
  /** Null while it runs, and when it did not come to its end. */
  finished_at: string | null;
  /** Empty while it runs. */
  skills: HarnessSkillResult[];
};
