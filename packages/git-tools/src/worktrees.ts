import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmdirSync, rmSync, unlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ApprovalProvider } from "@clero-local-agent/approvals";
import { ToolExecutionError } from "@clero-local-agent/mcp-runtime";
import type { JsonObject } from "@clero-local-agent/protocol";
import {
  GIT_KILL_GRACE_MS,
  GIT_NETWORK_TIMEOUT_MS,
  GIT_READ_TIMEOUT_MS,
  GIT_WORKTREE_ADD_TIMEOUT_MS,
  runGit,
  type GitCommandResult
} from "./run-git.ts";

/** The tools that make up worktree support; git.status reports worktrees_supported only when all are registered. */
export const GIT_WORKTREE_TOOL_NAMES = [
  "git.fetch",
  "git.worktree_list",
  "git.worktree_add",
  "git.worktree_remove"
] as const;

/** Branches Clero may create without asking: its own namespace only. */
export const CLERO_WORKTREE_BRANCH_PATTERN = /^clero\/[A-Za-z0-9._-]{1,120}$/;
const REMOTE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const MANAGED_DIRECTORY_NAME = ".clero-worktrees";
/** Bound for git worktree remove, which deletes a whole checkout. */
const GIT_WORKTREE_REMOVE_TIMEOUT_MS = 120_000;
/** Part of the worktree_add budget kept for cleaning up after a failed or stopped checkout. */
const CLEANUP_RESERVE_MS = 15_000;
const WINDOWS_RESERVED_NAMES = new Set([
  "CON", "PRN", "AUX", "NUL",
  ..."0123456789¹²³".split("").flatMap((digit) => [`COM${digit}`, `LPT${digit}`]),
  "CONIN$", "CONOUT$"
]);

export type WorktreeLogger = {
  warn(message: string, metadata?: Record<string, unknown>): void;
};

export type WorktreeOperationOptions = {
  /** Bound for a fetch; defaults to 60 s (and never more than what is left of the worktree_add budget). */
  fetchTimeoutMs?: number;
  /** Bound for one whole git.worktree_add call; defaults to 180 s. */
  addTimeoutMs?: number;
  /** Bound for each read-only local git command; defaults to 30 s. */
  readTimeoutMs?: number;
  /** Time a stopped git command gets between SIGTERM and SIGKILL. */
  killGraceMs?: number;
  /** Where raw git output of a failure goes; it never goes to the server. */
  logger?: WorktreeLogger;
};

export type RepositoryContext = {
  /** Top level of the repository's MAIN worktree (the parent of its `.git` directory), symlinks resolved. */
  root: string;
  /** Top level of the checkout cwd belongs to: root itself, or one of its linked worktrees. */
  checkoutTop: string;
  /** The repository's common git directory: `<root>/.git`. */
  commonDir: string;
  /** `<dirname(root)>/.clero-worktrees/<basename(root)>`: where Clero's worktrees of this repository live. */
  managedDirectory: string;
};

type WorktreeEntry = {
  path: string;
  head: string | null;
  branchRef: string | null;
  detached: boolean;
  bare: boolean;
  locked: boolean;
  prunable: boolean;
};

type StartPoint = { base: string; commit: string; fullRef: string };

/**
 * Every git command of this module runs with these settings, so nothing from
 * the checked-out content or the person's hook setup runs without approval:
 * no fsmonitor (a relative core.fsmonitor would run a program from the new
 * checkout), no hooks (post-checkout, reference-transaction, post-merge: an
 * empty hooks directory outside every worktree), no submodule recursion
 * (.gitmodules comes from the checked-out content) and no automatic gc or
 * maintenance (which would outlive the bound).
 */
function protectiveConfig(): string[] {
  return [
    "-c", "core.fsmonitor=false",
    "-c", `core.hooksPath=${emptyHooksDirectory()}`,
    "-c", "submodule.recurse=false",
    "-c", "gc.auto=0",
    "-c", "maintenance.auto=false"
  ];
}

let hooksDirectory: string | null = null;

function emptyHooksDirectory(): string {
  if (hooksDirectory && isEmptyRealDirectory(hooksDirectory)) return hooksDirectory;
  try {
    hooksDirectory = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "clero-no-hooks-")));
    return hooksDirectory;
  } catch {
    // A hooks path that is not a directory has no hooks either.
    return os.devNull;
  }
}

class Deadline {
  readonly endsAt: number;

  constructor(totalMs: number) {
    this.endsAt = Date.now() + totalMs;
  }

  remaining(): number {
    return this.endsAt - Date.now();
  }
}

/** Runs this module's git commands: protective settings, prompts off, and every command bounded. */
class WorktreeGit {
  readonly options: WorktreeOperationOptions;
  readonly deadline: Deadline | null;

  constructor(options: WorktreeOperationOptions, deadline: Deadline | null = null) {
    this.options = options;
    this.deadline = deadline;
  }

  get readTimeoutMs(): number {
    return this.options.readTimeoutMs ?? GIT_READ_TIMEOUT_MS;
  }

  /** A bound no later than the call's deadline (keeping `reserveMs` of it), and at least 1 ms. */
  bound(maxMs: number, reserveMs = 0): number {
    if (!this.deadline) return maxMs;
    return Math.max(1, Math.min(maxMs, this.deadline.remaining() - reserveMs));
  }

  read(cwd: string, args: string[]): Promise<GitCommandResult> {
    return this.run(cwd, args, this.bound(this.readTimeoutMs), { GIT_OPTIONAL_LOCKS: "0" });
  }

  run(cwd: string, args: string[], timeoutMs: number, env?: Record<string, string>): Promise<GitCommandResult> {
    return runGit(cwd, [...protectiveConfig(), ...args], {
      timeoutMs,
      killGraceMs: this.options.killGraceMs ?? GIT_KILL_GRACE_MS,
      env
    });
  }

  log(message: string, result: GitCommandResult | null, metadata: Record<string, unknown> = {}): void {
    try {
      this.options.logger?.warn(message, {
        ...metadata,
        ...(result ? { exit_code: result.exit_code, timed_out: result.timed_out === true, stderr: result.stderr.slice(0, 4000) } : {})
      });
    } catch {
      // Logging never changes the outcome.
    }
  }
}

/** A failure the server may show: a reason code and a fixed sentence, never git's raw output. */
function failure(reason: string, message: string, details: JsonObject = {}): ToolExecutionError {
  return new ToolExecutionError("tool_failed", message, { reason, ...details });
}

function invalid(reason: string, message: string, details: JsonObject = {}): ToolExecutionError {
  return new ToolExecutionError("invalid_arguments", message, { reason, ...details });
}

/** Facts git.status adds for a repository: its top level, its default branch, whether it is a linked worktree, and the managed directory. */
export async function repositoryStatusFacts(cwd: string, options: WorktreeOperationOptions = {}): Promise<JsonObject> {
  const git = new WorktreeGit(options);
  const [top, dirs, originHead] = await Promise.all([
    git.read(cwd, ["rev-parse", "--show-toplevel"]),
    git.read(cwd, ["rev-parse", "--git-dir", "--git-common-dir"]),
    git.read(cwd, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"])
  ]);
  const root = top.exit_code === 0 ? canonicalExistingPath(path.resolve(cwd, outputPath(top.stdout))) : null;
  let worktree = false;
  if (dirs.exit_code === 0) {
    const [gitDir = "", commonDir = ""] = dirs.stdout.split(/\r?\n/);
    if (gitDir && commonDir) {
      worktree = !samePath(
        canonicalExistingPath(path.resolve(cwd, gitDir)),
        canonicalExistingPath(path.resolve(cwd, commonDir))
      );
    }
  }
  let managedDirectory: string | null = null;
  if (root) {
    try {
      managedDirectory = (await repositoryContext(cwd, options)).managedDirectory;
    } catch {
      managedDirectory = null;
    }
  }
  return {
    root,
    worktree,
    managed_directory: managedDirectory,
    default_branch: originHead.exit_code === 0 ? remoteBranchName(originHead.stdout.trim(), "origin") : null
  };
}

export async function fetchRemote(
  cwd: string,
  remoteArgument: string | undefined,
  options: WorktreeOperationOptions = {}
): Promise<JsonObject> {
  const remote = remoteArgument ?? "origin";
  if (!REMOTE_NAME_PATTERN.test(remote)) {
    throw new ToolExecutionError("invalid_arguments", `Invalid Git remote name: ${remote}`);
  }
  const git = new WorktreeGit(options);
  const repository = await git.read(cwd, ["rev-parse", "--git-dir"]);
  if (repository.exit_code !== 0) {
    return fetchResult(remote, repository);
  }
  const url = await git.read(cwd, ["remote", "get-url", remote]);
  if (url.exit_code !== 0) {
    return fetchResult(remote, {
      ...url,
      stderr: url.stderr.trim() ? url.stderr : `No Git remote named ${remote} is configured.\n`
    });
  }
  return fetchResult(remote, await git.run(cwd, ["fetch", "--no-recurse-submodules", remote], options.fetchTimeoutMs ?? GIT_NETWORK_TIMEOUT_MS));
}

export async function listWorktrees(cwd: string, options: WorktreeOperationOptions = {}): Promise<JsonObject> {
  const git = new WorktreeGit(options);
  const context = await repositoryContext(cwd, options);
  const entries = await worktreeEntries(context.root, git);
  return {
    root: context.root,
    managed_directory: context.managedDirectory,
    worktrees: entries
      .filter((entry) => !entry.bare)
      .map((entry) => ({
        path: entry.path,
        branch: entry.branchRef ? shortBranchName(entry.branchRef) : null,
        head_sha: entry.head,
        detached: entry.detached,
        managed: isStrictlyInside(canonicalPathOrSelf(entry.path), context.managedDirectory),
        prunable: entry.prunable,
        locked: entry.locked
      }))
  };
}

export async function addWorktree(
  cwd: string,
  args: JsonObject,
  options: WorktreeOperationOptions = {}
): Promise<JsonObject> {
  const branch = stringArgument(args, "branch");
  if (!CLERO_WORKTREE_BRANCH_PATTERN.test(branch)) {
    throw new ToolExecutionError(
      "invalid_arguments",
      "branch must be a Clero task branch: clero/ followed by 1 to 120 letters, digits, dots, underscores or hyphens."
    );
  }
  const requestedPath = absolutePathArgument(args, "path");
  const startPoint = optionalStringArgument(args, "start_point");
  if (startPoint !== undefined && (!startPoint || startPoint.startsWith("-") || hasControlCharacters(startPoint))) {
    throw new ToolExecutionError("invalid_arguments", `Invalid start_point: ${startPoint}`);
  }
  if (args.fetch !== undefined && typeof args.fetch !== "boolean") {
    throw new ToolExecutionError("invalid_arguments", "fetch must be a boolean");
  }
  const shouldFetch = args.fetch !== false;
  const totalMs = options.addTimeoutMs ?? GIT_WORKTREE_ADD_TIMEOUT_MS;
  const deadline = new Deadline(totalMs);
  const reserveMs = Math.min(CLEANUP_RESERVE_MS, Math.floor(totalMs / 4));
  const git = new WorktreeGit(options, deadline);
  const expired = () => deadline.remaining() <= reserveMs;
  const timedOut = () => failure("timed_out", `Creating the worktree of ${branch} took too long and was stopped.`);

  const context = await repositoryContext(cwd, options, git);
  const branchFormat = await git.read(context.root, ["check-ref-format", "--branch", branch]);
  if (branchFormat.exit_code !== 0) {
    throw new ToolExecutionError("invalid_arguments", `Invalid Git branch name: ${branch}`);
  }
  const target = managedTargetPath(requestedPath, context);
  const subdirectory = checkoutSubdirectory(context, cwd);

  // A first, read-only look: an existing worktree is returned as it is when no start point is asked for.
  const firstLook = await planAdd(context, branch, target, git);
  if (firstLook.kind === "existing" && startPoint === undefined) {
    assertPlacedInside(target, context);
    const start = await resolveStartPoint(context.checkoutTop, undefined, git).catch(() => null);
    return worktreeAddResult({
      target, subdirectory, branch,
      base: start?.base ?? null, baseCommit: start?.commit ?? null,
      created: false, updated: false, fetched: false, root: context.root
    });
  }
  if (expired()) throw timedOut();

  let fetched = false;
  if (shouldFetch && (await git.read(context.root, ["remote", "get-url", "origin"])).exit_code === 0) {
    const fetch = await git.run(
      context.root,
      ["fetch", "--no-recurse-submodules", "origin"],
      git.bound(options.fetchTimeoutMs ?? GIT_NETWORK_TIMEOUT_MS, reserveMs)
    );
    fetched = fetch.exit_code === 0;
    if (!fetched) git.log("git.worktree_add: fetching origin failed; continuing without it", fetch);
  }
  if (expired()) throw timedOut();

  // The fetch may have taken a minute: everything is checked again, now authoritatively.
  if (managedTargetPath(requestedPath, context) !== target) {
    throw invalid("outside_managed_directory", `The worktree path changed while fetching: ${requestedPath}`);
  }
  const plan = await planAdd(context, branch, target, git);

  if (plan.kind === "existing") {
    assertPlacedInside(target, context);
    // startPoint is set here (otherwise the first look returned).
    const start = await resolveStartPoint(context.checkoutTop, startPoint, git);
    let updated = false;
    if (plan.entry.head !== start.commit) {
      if ((await worktreeChanges(target, git)).uncommitted) {
        throw failure("uncommitted", `The worktree of ${branch} has uncommitted changes, so it was not moved to ${startPoint}.`);
      }
      if (!plan.entry.head || !(await isAncestor(context.root, plan.entry.head, start.commit, git))) {
        throw failure("diverged", `The worktree of ${branch} has commits that ${startPoint} does not contain.`);
      }
      if (expired()) throw timedOut();
      // --no-overwrite-ignore: an ignored file (a local .env) that the newer
      // commit starts tracking is not replaced; the merge stops before it
      // changes anything. LC_ALL=C keeps the message recognisable.
      const forward = await git.run(
        target,
        ["merge", "--ff-only", "--no-overwrite-ignore", "--no-stat", "--quiet", start.commit],
        git.bound(deadline.remaining() - reserveMs),
        { LC_ALL: "C" }
      );
      if (forward.exit_code !== 0) {
        git.log("git.worktree_add: fast-forwarding the worktree failed", forward, { target });
        if (!forward.timed_out && /would be overwritten by merge/.test(forward.stderr)) {
          // The worktree was checked clean (untracked files count), so the files in the way are ignored ones.
          throw failure(
            "ignored_would_be_overwritten",
            `The worktree of ${branch} has files that Git ignores (such as a local .env) where ${startPoint} has files of its own, so it was not moved to ${startPoint}.`,
            { path: target }
          );
        }
        throw failure(forward.timed_out ? "timed_out" : "update_failed", `The worktree of ${branch} could not be moved to ${startPoint}.`);
      }
      updated = true;
    }
    return worktreeAddResult({
      target, subdirectory, branch, base: start.base, baseCommit: start.commit,
      created: false, updated, fetched, root: context.root
    });
  }

  const branchRef = `refs/heads/${branch}`;
  const localBranch = await git.read(context.root, ["rev-parse", "--verify", "--quiet", `${branchRef}^{commit}`]);
  const branchExisted = localBranch.exit_code === 0 && localBranch.stdout.trim().length > 0;
  let base: string;
  let baseCommit: string;
  let addArgs: string[];
  let movedFrom: string | null = null;
  let tracking = false;
  if (branchExisted) {
    const branchCommit = localBranch.stdout.trim();
    if (startPoint !== undefined) {
      const start = await resolveStartPoint(context.checkoutTop, startPoint, git);
      if (start.commit !== branchCommit) {
        if (!(await isAncestor(context.root, branchCommit, start.commit, git))) {
          throw failure("diverged", `The local branch ${branch} has commits that ${startPoint} does not contain.`);
        }
        movedFrom = branchCommit;
      }
      base = start.base;
      baseCommit = start.commit;
    } else {
      base = branch;
      baseCommit = branchCommit;
    }
    addArgs = ["worktree", "add", "--", target, branch];
  } else {
    const start = await resolveStartPoint(context.checkoutTop, startPoint, git);
    base = start.base;
    baseCommit = start.commit;
    tracking = start.fullRef === `refs/remotes/origin/${branch}`;
    addArgs = tracking
      ? ["worktree", "add", "--track", "-b", branch, "--", target, start.fullRef]
      : ["worktree", "add", "--no-track", "-b", branch, "--", target, start.commit];
  }
  if (expired()) throw timedOut();

  // Immediately before git creates anything: the managed directory is made
  // here (real directories, no symlink followed) and the target checked again.
  prepareManagedDirectory(context);
  if (managedTargetPath(requestedPath, context) !== target) {
    throw invalid("outside_managed_directory", `The worktree path is not inside the managed directory: ${requestedPath}`);
  }
  const targetExisted = pathExists(target);
  if (targetExisted && !isEmptyRealDirectory(target)) {
    throw failure("path_occupied", `The worktree path is already occupied: ${target}`, { path: target });
  }
  let savedRef: string | null = null;
  if (plan.staleEntry) {
    // The target's own entry, whose folder is gone: only that entry is dropped,
    // never anyone else's, and its detached commits are kept first.
    savedRef = await keepStaleEntryCommits(context.root, plan.staleEntry, target, git);
    const dropped = await git.run(context.root, ["worktree", "remove", "--", target], git.bound(git.readTimeoutMs));
    if (dropped.exit_code !== 0) {
      git.log("git.worktree_add: dropping the stale worktree entry failed", dropped, { target });
      throw failure("broken_worktree", `A stale worktree entry for ${target} could not be cleared.`, { path: target });
    }
  }
  if (movedFrom) {
    const moved = await git.run(
      context.root,
      ["update-ref", "-m", "clero: fast-forward to the start point", branchRef, baseCommit, movedFrom],
      git.bound(git.readTimeoutMs)
    );
    if (moved.exit_code !== 0) {
      git.log("git.worktree_add: fast-forwarding the branch failed", moved);
      throw failure("update_failed", `The local branch ${branch} could not be moved to ${startPoint}.`);
    }
  }

  const adminBefore = adminDirectoryNames(context.commonDir);
  const refLock = path.join(context.commonDir, ...branchRef.split("/")) + ".lock";
  const refLockExisted = pathExists(refLock);
  const added = await git.run(context.root, addArgs, git.bound(deadline.remaining() - reserveMs));
  if (added.exit_code !== 0) {
    git.log("git.worktree_add: git worktree add failed", added, { target });
    const cleaned = await cleanUpFailedAdd({
      context, git, target, targetExisted, branchRef, branch, branchExisted, tracking,
      startCommit: baseCommit, movedFrom, adminBefore, refLock, refLockExisted, killed: added.timed_out === true
    });
    if (cleaned.targetLeft) {
      throw failure(
        "path_occupied",
        `The worktree path is already occupied: ${target} (something other than this checkout is in it; it was left as it is).`,
        { path: target }
      );
    }
    throw added.timed_out
      ? timedOut()
      : failure("add_failed", `Git could not create the worktree of ${branch}.`);
  }

  // Where did it land? A directory swapped for a symlink between the check and git's mkdir would show here.
  if (!placedInside(target, context)) {
    git.log("git.worktree_add: the new worktree is not where it was meant to be; removing it", null, { target });
    await cleanUpFailedAdd({
      context, git, target, targetExisted, branchRef, branch, branchExisted, tracking,
      startCommit: baseCommit, movedFrom, adminBefore, refLock, refLockExisted, killed: false
    });
    throw failure("outside_managed_directory", `The new worktree was not inside the managed directory and was removed.`);
  }
  const result = worktreeAddResult({
    target, subdirectory, branch, base, baseCommit,
    created: true, updated: movedFrom !== null, fetched, root: context.root
  });
  return savedRef ? { ...result, saved_ref: savedRef } : result;
}

export async function removeWorktree(
  cwd: string,
  args: JsonObject,
  approvalProvider: ApprovalProvider,
  options: WorktreeOperationOptions = {}
): Promise<JsonObject> {
  const requestedPath = absolutePathArgument(args, "path");
  if (args.force !== undefined && typeof args.force !== "boolean") {
    throw new ToolExecutionError("invalid_arguments", "force must be a boolean");
  }
  const force = args.force === true;
  const approvalToken = optionalStringArgument(args, "approval_token");
  const git = new WorktreeGit(options);
  const context = await repositoryContext(cwd, options, git);
  const target = managedTargetPath(requestedPath, context);

  const entries = await worktreeEntries(context.root, git);
  const entry = entries.find((candidate) => samePath(canonicalPathOrSelf(candidate.path), target));
  if (!pathExists(target)) {
    let savedRef: string | null = null;
    if (entry && !entry.locked) {
      // Only the target's own stale entry is dropped; other worktrees whose
      // folders are absent right now (an unplugged drive) are left alone.
      // Its detached commits are kept first; when they cannot be, the entry stays.
      let kept = true;
      try {
        savedRef = await keepStaleEntryCommits(context.root, entry, target, git);
      } catch {
        kept = false;
      }
      if (kept) {
        const dropped = await git.run(context.root, ["worktree", "remove", "--", target], git.readTimeoutMs);
        if (dropped.exit_code !== 0) git.log("git.worktree_remove: dropping the stale worktree entry failed", dropped, { target });
      }
    }
    const missing: JsonObject = { removed: false, reason: "missing", uncommitted: false, unpushed: false };
    return savedRef ? { ...missing, saved_ref: savedRef } : missing;
  }
  if (!entry) {
    throw invalid("not_a_worktree", `Not a worktree of this repository: ${target}`);
  }
  if (entry.prunable) {
    throw failure("broken_worktree", `Git no longer recognises the folder ${target} as a worktree.`, { path: target });
  }

  const { uncommitted } = await worktreeChanges(target, git);
  // Unpushed: HEAD has commits that no remote-tracking branch contains (also true without any remote).
  const notOnRemotes = await git.read(target, ["rev-list", "--count", "HEAD", "--not", "--remotes"]);
  const unpushed = notOnRemotes.exit_code !== 0 || Number(notOnRemotes.stdout.trim()) > 0;
  const submodules = await hasInitializedSubmodules(target, git);

  if (!force && entry.locked) {
    return { removed: false, reason: "locked", uncommitted, unpushed };
  }
  if (!force && (uncommitted || unpushed)) {
    return { removed: false, reason: uncommitted ? "uncommitted" : "unpushed", uncommitted, unpushed };
  }
  if (!force && submodules) {
    // Git removes such a worktree only with --force, which also deletes the
    // submodules' own repositories (they live in this worktree's entry) with
    // any commits or branches only they hold. Removing it is left to force.
    return { removed: false, reason: "submodules", uncommitted, unpushed };
  }

  let savedRef: string | null = null;
  if (force) {
    const head = await headCommit(target, git);
    // Commits that no branch and no remote-tracking branch contains (a
    // detached HEAD's own work) are held only by this worktree's HEAD and its
    // reflog, which go with it: they are kept under a ref in the repository.
    if (unpushed && (await hasUnreferencedCommits(target, git))) {
      savedRef = await removedWorktreeRef(context.root, target, head, git);
    }
    const branch = entry.branchRef && !entry.detached ? shortBranchName(entry.branchRef) : null;
    const metadata: JsonObject = { cwd, path: target, force: true, uncommitted, unpushed, submodules, saved_ref: savedRef };
    if (approvalToken) metadata.approval_token = approvalToken;
    // What the approval covers: the facts it shows (uncommitted, unpushed,
    // submodules, HEAD) and the work it would discard, fingerprinted.
    const shownState = await dirtyFingerprint(target, git);
    const approval = await approvalProvider.requestApproval({
      tool: "git.worktree_remove",
      summary: removalSummary({ target, uncommitted, unpushed, branch, savedRef, submodules }),
      metadata
    });
    if (!approval.approved) {
      throw new ToolExecutionError("approval_denied", `Approval denied: ${approval.reason ?? "No reason provided"}`);
    }
    // What was approved is what is removed: everything the approval covered
    // is read again, and any difference (a new commit, a file written, edited
    // or removed, a submodule initialized, work pushed) stops the removal.
    const nowUnpushed = await git.read(target, ["rev-list", "--count", "HEAD", "--not", "--remotes"]);
    if (
      (await headCommit(target, git)) !== head ||
      (await worktreeChanges(target, git)).uncommitted !== uncommitted ||
      (nowUnpushed.exit_code !== 0 || Number(nowUnpushed.stdout.trim()) > 0) !== unpushed ||
      (await hasInitializedSubmodules(target, git)) !== submodules ||
      (await dirtyFingerprint(target, git)) !== shownState
    ) {
      throw failure("changed", `The worktree ${target} changed while the removal waited for approval, so it was not removed.`, { path: target });
    }
    if (savedRef) await saveRef(context.root, savedRef, head, target, git);
  }

  const forceArgs = force ? (entry.locked ? ["--force", "--force"] : ["--force"]) : [];
  const removed = await git.run(context.root, ["worktree", "remove", ...forceArgs, "--", target], GIT_WORKTREE_REMOVE_TIMEOUT_MS, { LC_ALL: "C" });
  if (removed.exit_code !== 0) {
    git.log("git.worktree_remove: git worktree remove failed", removed, { target });
    if (!force && /containing submodules/.test(removed.stderr)) {
      // Submodules initialized after the check above.
      return { removed: false, reason: "submodules", uncommitted, unpushed };
    }
    throw failure(
      removed.timed_out ? "timed_out" : "remove_failed",
      `Git could not remove the worktree ${target}.`,
      savedRef ? { saved_ref: savedRef } : {}
    );
  }
  return savedRef ? { removed: true, uncommitted, unpushed, saved_ref: savedRef } : { removed: true, uncommitted, unpushed };
}

/** The approval text of a forced removal: what is lost, and where commits are kept. */
function removalSummary(input: {
  target: string;
  uncommitted: boolean;
  unpushed: boolean;
  branch: string | null;
  savedRef: string | null;
  submodules: boolean;
}): string {
  const parts = [`Remove the worktree ${input.target}`];
  if (input.uncommitted) parts.push(" and discard its uncommitted changes");
  if (input.unpushed) {
    parts.push(
      input.savedRef
        ? ` (its unpushed commits are kept under ${input.savedRef})`
        : input.branch
          ? ` (the branch ${input.branch} keeps its unpushed commits)`
          : " (its unpushed commits stay on the local branches that contain them)"
    );
  }
  if (input.submodules) {
    parts.push("; its initialized submodules are deleted with it, including any of their commits that are not pushed");
  }
  return parts.join("");
}

async function headCommit(target: string, git: WorktreeGit): Promise<string> {
  const head = await git.read(target, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  const commit = head.exit_code === 0 ? head.stdout.trim() : "";
  if (!/^[0-9a-f]{40,64}$/.test(commit)) {
    git.log("git.worktree_remove: reading the worktree's HEAD failed", head, { target });
    throw failure(head.timed_out ? "timed_out" : "status_failed", `Could not read the status of the worktree ${target}.`);
  }
  return commit;
}

/** Whether HEAD has commits that no local branch and no remote-tracking branch contains (true when git cannot tell). */
async function hasUnreferencedCommits(target: string, git: WorktreeGit): Promise<boolean> {
  const counted = await git.read(target, ["rev-list", "--count", "HEAD", "--not", "--branches", "--remotes"]);
  return counted.exit_code !== 0 || Number(counted.stdout.trim()) > 0;
}

/**
 * A missing worktree's entry holds its HEAD in `<common dir>/worktrees/<name>/HEAD`:
 * a branch ref, or, when detached, the commit itself. Dropping the entry
 * drops that commit's last reference when no branch or remote-tracking branch
 * contains it, so it is kept under refs/clero/removed/ first, as a forced
 * removal does. Throws (save_failed) when it cannot be kept.
 */
async function keepStaleEntryCommits(root: string, entry: WorktreeEntry, target: string, git: WorktreeGit): Promise<string | null> {
  if (!entry.detached || !entry.head || !/^[0-9a-f]{40,64}$/.test(entry.head)) return null;
  const counted = await git.read(root, ["rev-list", "--count", entry.head, "--not", "--branches", "--remotes"]);
  if (counted.exit_code === 0 && Number(counted.stdout.trim()) === 0) return null;
  const ref = await removedWorktreeRef(root, target, entry.head, git);
  await saveRef(root, ref, entry.head, target, git);
  return ref;
}

/**
 * `refs/clero/removed/<worktree folder>-<12 hex>`: outside refs/heads, so it
 * is no branch in the person's lists, is not pushed by a plain push, cannot
 * clash with a clero/ task branch, and keeps the commits from gc.
 */
async function removedWorktreeRef(root: string, target: string, head: string, git: WorktreeGit): Promise<string> {
  const name = path.basename(target).replace(/[^A-Za-z0-9._-]+/g, "-").replace(/\.{2,}/g, ".").replace(/^[.-]+/, "").slice(0, 100);
  const candidate = `refs/clero/removed/${name || "worktree"}-${head.slice(0, 12)}`;
  const valid = await git.read(root, ["check-ref-format", candidate]);
  return valid.exit_code === 0 ? candidate : `refs/clero/removed/worktree-${head.slice(0, 12)}`;
}

/** Creates `ref` at `commit` (or finds it there already); nothing is removed when it cannot. */
async function saveRef(root: string, ref: string, commit: string, target: string, git: WorktreeGit): Promise<void> {
  const created = await git.run(root, ["update-ref", "-m", "clero: commits of a removed worktree", ref, commit, ""], git.bound(git.readTimeoutMs));
  if (created.exit_code === 0) return;
  const existing = await git.read(root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  if (existing.exit_code === 0 && existing.stdout.trim() === commit) return;
  git.log("git.worktree_remove: keeping the worktree's commits under a ref failed", created, { target, ref });
  throw failure("save_failed", `The commits of the worktree ${target} could not be kept under ${ref}, so it was not removed.`, { path: target });
}

/**
 * Git's own test before it refuses an unforced removal: the worktree's git
 * directory has a `modules` folder (a submodule's repository, also after
 * `submodule deinit`), or a submodule in its index is checked out.
 */
async function hasInitializedSubmodules(target: string, git: WorktreeGit): Promise<boolean> {
  const gitDir = await git.read(target, ["rev-parse", "--absolute-git-dir"]);
  const listed = await git.read(target, ["ls-files", "--stage", "-z"]);
  if (gitDir.exit_code !== 0 || listed.exit_code !== 0) {
    git.log("git.worktree_remove: looking for submodules failed", gitDir.exit_code !== 0 ? gitDir : listed, { target });
    throw failure(listed.timed_out || gitDir.timed_out ? "timed_out" : "status_failed", `Could not read the status of the worktree ${target}.`);
  }
  if (pathExists(path.join(outputPath(gitDir.stdout), "modules"))) return true;
  for (const record of listed.stdout.split("\0")) {
    if (!record.startsWith("160000 ")) continue;
    const file = record.slice(record.indexOf("\t") + 1);
    if (file && pathExists(path.join(target, file, ".git"))) return true;
  }
  return false;
}

/**
 * The repository cwd belongs to. The managed directory is derived from the
 * MAIN worktree (the parent of the common `.git` directory), so a crafted
 * `.git` file or `core.worktree` cannot steer it: the common git directory must
 * be a real directory named `.git` directly inside that root, `core.worktree`
 * must be unset, the repository must not be bare, and cwd must be inside the
 * main checkout or one of its linked worktrees.
 */
export async function repositoryContext(
  cwd: string,
  options: WorktreeOperationOptions = {},
  gitRunner?: WorktreeGit
): Promise<RepositoryContext> {
  const git = gitRunner ?? new WorktreeGit(options);
  const bare = await git.read(cwd, ["rev-parse", "--is-bare-repository"]);
  if (bare.exit_code !== 0) {
    throw invalid("not_a_repository", `Not a git repository: ${cwd}`);
  }
  if (bare.stdout.trim() === "true") {
    throw invalid("bare_repository", `Worktrees are not created from a bare repository: ${cwd}`);
  }
  const inside = await git.read(cwd, ["rev-parse", "--is-inside-work-tree"]);
  if (inside.exit_code !== 0 || inside.stdout.trim() !== "true") {
    throw invalid("not_a_repository", `cwd is not inside a git working tree: ${cwd}`);
  }
  const worktreeSetting = await git.read(cwd, ["config", "--get", "core.worktree"]);
  if (worktreeSetting.exit_code === 0) {
    throw invalid("unsupported_repository_layout", `Worktrees are not created for a repository with core.worktree set: ${cwd}`);
  }
  let dirs = await git.read(cwd, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"]);
  if (dirs.exit_code !== 0) {
    // git older than 2.31 has no --path-format; --show-toplevel is absolute and --git-common-dir relative to cwd.
    dirs = await git.read(cwd, ["rev-parse", "--show-toplevel", "--git-common-dir"]);
  }
  const [topOutput = "", commonOutput = ""] = dirs.exit_code === 0 ? dirs.stdout.split(/\r?\n/) : [];
  if (!topOutput || !commonOutput) {
    throw invalid("not_a_repository", `Could not find the top level of the repository: ${cwd}`);
  }
  const checkoutTop = canonicalExistingPath(path.resolve(cwd, topOutput));
  const rawCommon = path.resolve(cwd, commonOutput);
  let root: string;
  try {
    root = realpathSync.native(path.dirname(rawCommon));
  } catch {
    throw invalid("unsupported_repository_layout", `The repository's git directory cannot be resolved: ${cwd}`);
  }
  const commonDir = path.join(root, path.basename(rawCommon));
  if (path.basename(rawCommon) !== ".git" || !isRealDirectory(commonDir)) {
    throw invalid(
      "unsupported_repository_layout",
      `Worktrees are only created for a repository whose git directory is a .git folder inside its main checkout: ${cwd}`
    );
  }
  const parent = path.dirname(root);
  if (parent === root) {
    throw invalid("unsupported_repository_layout", `A repository at a filesystem root has no managed worktree directory: ${root}`);
  }
  const entries = await worktreeEntries(root, git);
  const main = entries[0];
  if (!main || main.bare || !samePath(canonicalPathOrSelf(main.path), root)) {
    throw invalid("unsupported_repository_layout", `The repository's main checkout is not where its .git folder is: ${cwd}`);
  }
  const known = entries.some((entry) => !entry.bare && !entry.prunable && samePath(canonicalPathOrSelf(entry.path), checkoutTop));
  if (!known) {
    throw invalid("not_a_checkout", `The folder is not a checkout of the repository it points at: ${cwd}`);
  }
  return {
    root,
    checkoutTop,
    commonDir,
    managedDirectory: path.join(parent, MANAGED_DIRECTORY_NAME, path.basename(root))
  };
}

/**
 * The canonical form of a requested worktree path, accepted only as a direct
 * child of the managed directory. Symlinks are resolved through the nearest
 * existing ancestor (a dangling link is refused), so neither `..`, an absolute
 * path elsewhere, nor a symlink inside the managed directory or in its place
 * can point the worktree outside it. The canonical path is what git is given.
 */
export function managedTargetPath(requestedPath: string, context: Pick<RepositoryContext, "managedDirectory">): string {
  const lexical = path.resolve(requestedPath);
  const formProblem = targetPathProblem(lexical, process.platform === "win32" ? path.win32 : path.posix);
  if (formProblem) {
    throw invalid("invalid_path", `The worktree path is not allowed (${formProblem}): ${requestedPath}`);
  }
  if (isSymbolicLink(lexical)) {
    throw invalid("invalid_path", `The worktree path is a symbolic link: ${requestedPath}`);
  }
  let canonical: string;
  try {
    canonical = canonicalPath(lexical);
  } catch {
    throw invalid("invalid_path", `The worktree path cannot be resolved: ${requestedPath}`);
  }
  if (!isDirectChild(canonical, context.managedDirectory)) {
    throw invalid(
      "outside_managed_directory",
      `The worktree path must be a folder directly inside ${context.managedDirectory}: ${requestedPath}`,
      { managed_directory: context.managedDirectory }
    );
  }
  return canonical;
}

/**
 * Why a worktree folder name is refused, or null. Applied on every platform:
 * the names Windows cannot hold (a trailing dot or space, which Windows
 * strips; a colon, which names an alternate data stream; a reserved device
 * name with or without an extension; characters Windows forbids).
 */
export function worktreeNameProblem(name: string): string | null {
  if (!name || name === "." || name === "..") return "an empty or relative name";
  if (hasControlCharacters(name) || /[<>:"|?*\\/]/.test(name)) return "a character that is not allowed in a folder name";
  if (/[. ]$/.test(name)) return "a name that ends in a dot or a space";
  const stem = (name.split(".")[0] ?? "").replace(/ +$/, "").toUpperCase();
  if (WINDOWS_RESERVED_NAMES.has(stem)) return "a reserved device name";
  return null;
}

/**
 * Why an absolute target path is refused, or null. With path.win32 it also
 * checks every component: a colon after the drive letter, a device namespace
 * (`\\?\`, `\\.\`), and components Windows would rewrite or treat as devices.
 */
export function targetPathProblem(absolutePath: string, pathModule: typeof path.posix | typeof path.win32 = path): string | null {
  const nameProblem = worktreeNameProblem(pathModule.basename(absolutePath));
  if (nameProblem) return nameProblem;
  if (pathModule !== path.win32) return null;
  if (/^[\\/]{2}[?.][\\/]/.test(absolutePath)) return "a device namespace path";
  const { root } = path.win32.parse(absolutePath);
  const rest = absolutePath.slice(root.length);
  if (rest.includes(":")) return "a colon after the drive letter";
  for (const component of rest.split(/[\\/]+/).filter(Boolean)) {
    if (/[. ]$/.test(component) && component !== "." && component !== "..") return "a component that ends in a dot or a space";
    const stem = (component.split(".")[0] ?? "").replace(/ +$/, "").toUpperCase();
    if (WINDOWS_RESERVED_NAMES.has(stem)) return "a reserved device name";
  }
  return null;
}

/** candidate is exactly one component below parent; case-insensitive with path.win32. */
export function isDirectChild(candidate: string, parent: string, pathModule: typeof path.posix | typeof path.win32 = path): boolean {
  const relative = pathModule.relative(parent, candidate);
  return relative.length > 0 &&
    !pathModule.isAbsolute(relative) &&
    relative !== ".." &&
    !relative.startsWith(`..${pathModule.sep}`) &&
    !relative.includes(pathModule.sep) &&
    (pathModule.sep !== "\\" || !relative.includes("/"));
}

type AddPlan =
  | { kind: "existing"; entry: WorktreeEntry }
  | { kind: "new"; staleEntry: WorktreeEntry | null };

async function planAdd(context: RepositoryContext, branch: string, target: string, git: WorktreeGit): Promise<AddPlan> {
  const branchRef = `refs/heads/${branch}`;
  const conflict = await branchCaseConflict(context.root, branchRef, git);
  if (conflict) {
    throw failure(
      "branch_case_conflict",
      `A local branch differs from ${branch} only in letter case (${shortBranchName(conflict)}); on this computer they would be the same branch.`
    );
  }
  const entries = await worktreeEntries(context.root, git);
  const lowerRef = branchRef.toLowerCase();
  const atTarget = entries.find((entry) => samePath(canonicalPathOrSelf(entry.path), target)) ?? null;
  const withBranch = entries.find((entry) => entry.branchRef?.toLowerCase() === lowerRef) ?? null;
  let staleEntry: WorktreeEntry | null = null;
  if (atTarget) {
    if (atTarget.locked) {
      throw failure(
        "worktree_locked",
        `The worktree at ${target} is locked (an unfinished or interrupted checkout, or locked by hand); it was left as it is.`,
        { path: target }
      );
    }
    if (atTarget.prunable) {
      if (pathExists(target)) {
        throw failure("broken_worktree", `Git no longer recognises the folder ${target} as a worktree.`, { path: target });
      }
      staleEntry = atTarget;
    }
  }
  if (withBranch && withBranch !== atTarget) {
    const elsewhere = canonicalPathOrSelf(withBranch.path);
    throw failure(
      "branch_checked_out",
      isStrictlyInside(elsewhere, context.managedDirectory)
        ? `Branch ${branch} is already checked out in another worktree: ${elsewhere}`
        : `Branch ${branch} is already checked out in another worktree outside Clero's managed directory.`,
      isStrictlyInside(elsewhere, context.managedDirectory) ? { worktree_path: elsewhere } : {}
    );
  }
  if (withBranch && !staleEntry) {
    return { kind: "existing", entry: withBranch };
  }
  if (atTarget && !staleEntry) {
    throw failure(
      "path_occupied",
      `The worktree path is already used by a worktree of ${atTarget.branchRef ? shortBranchName(atTarget.branchRef) : "a detached HEAD"}: ${target}`,
      { path: target }
    );
  }
  if (pathExists(target) && !isEmptyRealDirectory(target)) {
    throw failure("path_occupied", `The worktree path is already occupied: ${target}`, { path: target });
  }
  return { kind: "new", staleEntry };
}

/**
 * A local branch whose name equals the requested one except for letter case,
 * or that lies in a differently cased `clero/` namespace. On a case-insensitive
 * filesystem both are the same loose ref file, so the task would move the
 * person's branch.
 */
async function branchCaseConflict(root: string, branchRef: string, git: WorktreeGit): Promise<string | null> {
  const listed = await git.read(root, ["for-each-ref", "--format=%(refname)", "refs/heads/"]);
  if (listed.exit_code !== 0) {
    git.log("git.worktree_add: listing branches failed", listed);
    throw failure("list_failed", "Could not list the repository's branches.");
  }
  const lower = branchRef.toLowerCase();
  const namespace = branchRef.slice(0, branchRef.lastIndexOf("/") + 1);
  for (const ref of listed.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)) {
    if (ref === branchRef) continue;
    const refLower = ref.toLowerCase();
    if (refLower === lower) return ref;
    if (refLower.startsWith(namespace.toLowerCase()) && !ref.startsWith(namespace)) return ref;
    if (refLower === namespace.slice(0, -1).toLowerCase()) return ref;
  }
  return null;
}

/**
 * Whether a worktree has work that removing it would lose. It does not depend
 * on the person's settings that hide changes: untracked files are always
 * listed (status.showUntrackedFiles), submodules always compared
 * (diff.ignoreSubmodules, submodule.*.ignore), stat information always used
 * (core.ignoreStat), and files marked assume-unchanged or skip-worktree that
 * exist on disk count as changes. Git-ignored files do not count.
 */
async function worktreeChanges(target: string, git: WorktreeGit): Promise<{ uncommitted: boolean }> {
  const status = await git.read(target, [
    "-c", "core.ignoreStat=false",
    "-c", "status.showUntrackedFiles=all",
    "status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none"
  ]);
  if (status.exit_code !== 0) {
    git.log("git worktree tools: reading the worktree status failed", status, { target });
    throw failure(status.timed_out ? "timed_out" : "status_failed", `Could not read the status of the worktree ${target}.`);
  }
  if (status.stdout.trim().length > 0) return { uncommitted: true };
  const flagged = await git.read(target, ["ls-files", "-v", "-z"]);
  if (flagged.exit_code !== 0) {
    git.log("git worktree tools: listing the worktree's files failed", flagged, { target });
    throw failure(flagged.timed_out ? "timed_out" : "status_failed", `Could not read the status of the worktree ${target}.`);
  }
  for (const record of flagged.stdout.split("\0")) {
    if (record.length < 3) continue;
    const tag = record[0] ?? "";
    const file = record.slice(2);
    // Lower-case tags are assume-unchanged entries: git does not look at them.
    if (tag !== tag.toUpperCase()) return { uncommitted: true };
    if (tag === "S" && pathExists(path.join(target, file))) return { uncommitted: true };
  }
  return { uncommitted: false };
}

/**
 * A fingerprint of the work a forced removal discards: the full porcelain
 * status (with the same settings as worktreeChanges), the files flagged
 * assume-unchanged or skip-worktree, and the size, times, inode and mode of
 * every path those list. A second edit to a file that was already modified
 * leaves the status the same but changes the fingerprint. Edits deep inside
 * an initialized submodule that do not change its status line are not seen.
 */
async function dirtyFingerprint(target: string, git: WorktreeGit): Promise<string> {
  const status = await git.read(target, [
    "-c", "core.ignoreStat=false",
    "-c", "status.showUntrackedFiles=all",
    "status", "--porcelain", "-z", "--untracked-files=all", "--ignore-submodules=none"
  ]);
  const flagged = status.exit_code === 0 ? await git.read(target, ["ls-files", "-v", "-z"]) : status;
  if (status.exit_code !== 0 || flagged.exit_code !== 0) {
    const failed = status.exit_code !== 0 ? status : flagged;
    git.log("git.worktree_remove: reading the worktree status failed", failed, { target });
    throw failure(failed.timed_out ? "timed_out" : "status_failed", `Could not read the status of the worktree ${target}.`);
  }
  const hash = createHash("sha256").update(status.stdout).update("\0\0");
  const paths = new Set<string>();
  for (const record of status.stdout.split("\0")) {
    // "XY path"; the original path of a rename follows as a record of its own.
    if (record) paths.add(/^.. /.test(record) ? record.slice(3) : record);
  }
  for (const record of flagged.stdout.split("\0")) {
    if (record.length < 3) continue;
    const tag = record[0] ?? "";
    if (tag !== tag.toUpperCase() || tag === "S") {
      hash.update(record).update("\0");
      paths.add(record.slice(2));
    }
  }
  for (const file of [...paths].sort()) {
    let token = "missing";
    try {
      const info = lstatSync(path.join(target, ...file.split("/")), { bigint: true });
      token = `${info.size}:${info.mtimeNs}:${info.ctimeNs}:${info.ino}:${info.mode}`;
    } catch {
      // Absent: the token says so.
    }
    hash.update(`${file}\0${token}\0`);
  }
  return hash.digest("hex");
}

async function isAncestor(root: string, ancestor: string, descendant: string, git: WorktreeGit): Promise<boolean> {
  const result = await git.read(root, ["merge-base", "--is-ancestor", ancestor, descendant]);
  if (result.exit_code === 0) return true;
  if (result.exit_code === 1) return false;
  git.log("git.worktree_add: comparing commits failed", result);
  throw failure(result.timed_out ? "timed_out" : "list_failed", "Could not compare the branch with the start point.");
}

async function cleanUpFailedAdd(input: {
  context: RepositoryContext;
  git: WorktreeGit;
  target: string;
  targetExisted: boolean;
  branchRef: string;
  branch: string;
  branchExisted: boolean;
  tracking: boolean;
  startCommit: string;
  movedFrom: string | null;
  adminBefore: Set<string>;
  refLock: string;
  refLockExisted: boolean;
  killed: boolean;
}): Promise<{ targetLeft: boolean }> {
  const { context, git, target } = input;
  const bound = () => git.bound(git.readTimeoutMs);
  let targetLeft = false;
  try {
    // Admin directories this call's git created for the target (absent before, recording the target).
    const created = [...adminDirectoryNames(context.commonDir)]
      .filter((name) => !input.adminBefore.has(name))
      .map((name) => {
        const adminDir = path.join(context.commonDir, "worktrees", name);
        return { adminDir, recorded: adminDirectoryWorktree(adminDir) };
      })
      .filter((item): item is { adminDir: string; recorded: string } =>
        item.recorded !== null && (samePath(item.recorded, target) || samePath(canonicalPathOrSelf(item.recorded), target)));
    const adminDirs = created.map((item) => item.adminDir);
    // The checkout folder is touched only when git registered it for this
    // call (so git found it absent or empty), and then only entry by entry:
    // the .git file pointing at this call's entry and the paths of the commit
    // checked out, each holding exactly what Git writes there (its blob, after
    // Git's own conversions). Anything else in it (another process's files, or
    // a tracked file someone wrote into or replaced) leaves the whole folder as
    // it is. No recursive delete: a folder that is not empty by then stays.
    if (created.length > 0 && isRealDirectory(target) && canonicalExistingPath(target) === target) {
      const tracked = await checkedOutPaths(context.root, input.startCommit, git);
      const listed = tracked ? provenCheckout(target, tracked, adminDirs) : null;
      const proven = listed && (await holdsGitContent(listed, context.commonDir, target, git)) ? listed : null;
      if (proven) {
        removeProvenCheckout(proven, input.targetExisted ? null : target);
      } else {
        const gitFile = path.join(target, ".git");
        if (gitFilePointsAt(gitFile, adminDirs)) removeFileIfPresent(gitFile);
      }
    }
    if (pathExists(target) && !isEmptyRealDirectory(target)) {
      targetLeft = true;
      git.log("git.worktree_add: the worktree folder holds files this call did not create; it was left as it is", null, { target });
    }
    // The entries themselves (git worktree remove would delete the folder recursively).
    for (const adminDir of adminDirs) {
      rmSync(adminDir, { recursive: true, force: true });
    }
    if (input.killed && !input.refLockExisted) {
      removeFileIfPresent(input.refLock);
    }
    const current = await git.read(context.root, ["rev-parse", "--verify", "--quiet", `${input.branchRef}^{commit}`]);
    const currentCommit = current.exit_code === 0 ? current.stdout.trim() : null;
    if (!input.branchExisted && currentCommit === input.startCommit) {
      // Delete the branch only if it still points where this call created it.
      await git.run(context.root, ["update-ref", "-d", input.branchRef, input.startCommit], bound());
      if (input.tracking) {
        await git.run(context.root, ["config", "--remove-section", `branch.${input.branch}`], bound());
      }
    } else if (input.movedFrom && currentCommit === input.startCommit) {
      await git.run(context.root, ["update-ref", input.branchRef, input.movedFrom, input.startCommit], bound());
    }
  } catch (error) {
    git.log("git.worktree_add: cleaning up after a failed worktree add failed", null, {
      target,
      error: error instanceof Error ? error.message : String(error)
    });
    targetLeft = pathExists(target) && !isEmptyRealDirectory(target);
  }
  return { targetLeft };
}

/** Bound for the folder walk of a failed checkout; a larger one is left as it is. */
const MAX_CLEANUP_ENTRIES = 200_000;

type TrackedFile = { mode: string; oid: string };
type TrackedPaths = { files: Map<string, TrackedFile>; directories: Set<string> };

/** The paths (`/`-separated), modes and object ids of `commit`'s tree, or null when git cannot list them. */
async function checkedOutPaths(root: string, commit: string, git: WorktreeGit): Promise<TrackedPaths | null> {
  const listed = await git.read(root, ["ls-tree", "-r", "-z", "--full-tree", commit]);
  if (listed.exit_code !== 0) {
    git.log("git.worktree_add: listing the checked-out commit failed", listed);
    return null;
  }
  const files = new Map<string, TrackedFile>();
  const directories = new Set<string>();
  for (const record of listed.stdout.split("\0")) {
    const tab = record.indexOf("\t");
    if (tab < 0) continue;
    // "<mode> <type> <object>\t<path>"
    const mode = record.slice(0, record.indexOf(" "));
    const oid = record.slice(record.lastIndexOf(" ", tab) + 1, tab);
    const file = record.slice(tab + 1);
    // A submodule is checked out as an empty folder (no recursion).
    if (mode === "160000") directories.add(file);
    else files.set(file, { mode, oid });
    for (let slash = file.indexOf("/"); slash > 0; slash = file.indexOf("/", slash + 1)) {
      directories.add(file.slice(0, slash));
    }
  }
  return { files, directories };
}

type ProvenCheckout = {
  files: string[];
  directories: string[];
  /** Regular files of the tree: their content is compared through git (filters and line endings applied). */
  contents: { relative: string; oid: string }[];
  /** Symbolic links, and the plain files that stand for them: their bytes are the blob itself. */
  raw: { full: string; oid: string; link: boolean }[];
};

/**
 * Every entry of the folder, when each one is the `.git` file of one of
 * `adminDirs` or a path of the checked-out tree of the same kind; otherwise
 * null. Directories are listed parents first. Whether each file holds what
 * Git wrote is checked afterwards (holdsGitContent).
 */
function provenCheckout(target: string, tracked: TrackedPaths, adminDirs: string[]): ProvenCheckout | null {
  const proven: ProvenCheckout = { files: [], directories: [], contents: [], raw: [] };
  let seen = 0;
  const walk = (directory: string, relative: string): boolean => {
    for (const name of readdirSync(directory)) {
      seen += 1;
      if (seen > MAX_CLEANUP_ENTRIES) return false;
      const full = path.join(directory, name);
      const entry = relative ? `${relative}/${name}` : name;
      const info = lstatSync(full);
      if (!relative && name === ".git") {
        if (!info.isFile() || !gitFilePointsAt(full, adminDirs)) return false;
        proven.files.push(full);
        continue;
      }
      const file = tracked.files.get(entry);
      const mode = file?.mode;
      if (info.isDirectory()) {
        if (!tracked.directories.has(entry)) return false;
        proven.directories.push(full);
        if (!walk(full, entry)) return false;
      } else if (info.isSymbolicLink()) {
        if (!file || mode !== "120000") return false;
        proven.files.push(full);
        proven.raw.push({ full, oid: file.oid, link: true });
      } else if (info.isFile()) {
        // A symlink is a plain file where the filesystem has none (core.symlinks=false).
        if (!file || (mode !== "100644" && mode !== "100755" && mode !== "120000")) return false;
        proven.files.push(full);
        if (mode === "120000") proven.raw.push({ full, oid: file.oid, link: false });
        else proven.contents.push({ relative: entry, oid: file.oid });
      } else {
        return false;
      }
    }
    return true;
  };
  try {
    return walk(target, "") ? proven : null;
  } catch {
    return null;
  }
}

/**
 * Whether every file of `proven` holds what Git writes for its path: a link's
 * target, or a stand-in file's bytes, is the blob itself; a regular file,
 * cleaned the way `git add` would clean it (line endings, LFS and other
 * filters, by the checked-out .gitattributes), hashes to the blob of the
 * tree. Git is asked with the common git directory and the folder as its work
 * tree, so this call's half-made worktree entry is not relied on. Anything
 * git cannot hash, or that hashes differently, makes it false: the folder is
 * then kept. A file changed between this check and its unlink is still lost;
 * that window is the time the unlinks take.
 */
async function holdsGitContent(proven: ProvenCheckout, commonDir: string, target: string, git: WorktreeGit): Promise<boolean> {
  try {
    for (const item of proven.raw) {
      const bytes = item.link ? readlinkSync(item.full, { encoding: "buffer" }) : readFileSync(item.full);
      const matches = blobId(bytes, item.oid) === item.oid ||
        // Git for Windows writes a link's target with backslashes.
        (item.link && process.platform === "win32" && blobId(Buffer.from(bytes.toString("utf8").replace(/\\/g, "/")), item.oid) === item.oid);
      if (!matches) return false;
    }
  } catch {
    return false;
  }
  // In chunks, so the command line stays well below the Windows limit.
  for (let start = 0; start < proven.contents.length;) {
    const chunk: { relative: string; oid: string }[] = [];
    let length = 0;
    while (start < proven.contents.length && chunk.length < 200 && (chunk.length === 0 || length < 8_000)) {
      const item = proven.contents[start]!;
      chunk.push(item);
      length += item.relative.length + 3;
      start += 1;
    }
    const hashed = await git.read(target, [
      `--git-dir=${commonDir}`, `--work-tree=${target}`,
      "hash-object", "--", ...chunk.map((item) => item.relative)
    ]);
    if (hashed.exit_code !== 0) {
      git.log("git.worktree_add: comparing the failed checkout with its commit failed; the folder is kept", hashed, { target });
      return false;
    }
    const ids = hashed.stdout.split(/\r?\n/).filter(Boolean);
    if (ids.length !== chunk.length || chunk.some((item, index) => ids[index] !== item.oid)) return false;
  }
  return true;
}

/** Git's object id of a blob holding `content`, in the hash of `likeOid` (SHA-1 or SHA-256). */
function blobId(content: Buffer, likeOid: string): string {
  return createHash(likeOid.length === 64 ? "sha256" : "sha1").update(`blob ${content.length}\0`).update(content).digest("hex");
}

/** Unlinks the proven files, then removes the folders that are empty by then (deepest first), and `ownFolder` itself. */
function removeProvenCheckout(proven: ProvenCheckout, ownFolder: string | null): void {
  for (const file of proven.files) {
    try {
      unlinkSync(file);
    } catch {
      // Gone already, or not removable: the folder then stays.
    }
  }
  for (const directory of [...proven.directories].reverse().concat(ownFolder ? [ownFolder] : [])) {
    try {
      rmdirSync(directory);
    } catch {
      // Not empty (something was added meanwhile) or gone: left as it is.
    }
  }
}

/** A `.git` file (not a folder or link) whose `gitdir:` line names one of `adminDirs`. */
function gitFilePointsAt(gitFile: string, adminDirs: string[]): boolean {
  try {
    if (!lstatSync(gitFile).isFile()) return false;
    const match = /^gitdir: (.+)$/m.exec(readFileSync(gitFile, "utf8"));
    if (!match?.[1]) return false;
    const recorded = path.resolve(path.dirname(gitFile), match[1].trim());
    return adminDirs.some((adminDir) => samePath(recorded, adminDir) || samePath(canonicalPathOrSelf(recorded), canonicalPathOrSelf(adminDir)));
  } catch {
    return false;
  }
}

function adminDirectoryNames(commonDir: string): Set<string> {
  try {
    return new Set(readdirSync(path.join(commonDir, "worktrees")));
  } catch {
    return new Set();
  }
}

/** The worktree folder an admin directory (`.git/worktrees/<id>`) records, as recorded, or null. */
function adminDirectoryWorktree(adminDir: string): string | null {
  try {
    if (!isRealDirectory(adminDir)) return null;
    const gitFile = readFileSync(path.join(adminDir, "gitdir"), "utf8").trim();
    return gitFile ? path.dirname(path.resolve(adminDir, gitFile)) : null;
  } catch {
    return null;
  }
}

function prepareManagedDirectory(context: RepositoryContext): void {
  const container = path.dirname(context.managedDirectory);
  for (const directory of [container, context.managedDirectory]) {
    if (pathExists(directory)) {
      if (!isRealDirectory(directory)) {
        throw invalid("outside_managed_directory", `The managed worktree directory is not a plain folder: ${directory}`);
      }
      continue;
    }
    try {
      mkdirSync(directory);
    } catch {
      throw failure("add_failed", `Could not create the managed worktree directory ${directory}.`);
    }
  }
  if (canonicalExistingPath(context.managedDirectory) !== context.managedDirectory) {
    throw invalid("outside_managed_directory", `The managed worktree directory resolves elsewhere: ${context.managedDirectory}`);
  }
}

function placedInside(target: string, context: RepositoryContext): boolean {
  return isRealDirectory(target) &&
    canonicalExistingPath(target) === target &&
    isDirectChild(target, context.managedDirectory) &&
    canonicalExistingPath(context.managedDirectory) === context.managedDirectory;
}

function assertPlacedInside(target: string, context: RepositoryContext): void {
  if (!placedInside(target, context)) {
    throw failure("outside_managed_directory", `The worktree at ${target} is not inside the managed directory.`);
  }
}

/** cwd relative to the top of its own checkout (the main one or a linked worktree). */
function checkoutSubdirectory(context: RepositoryContext, cwd: string): string {
  const relative = path.relative(context.checkoutTop, canonicalExistingPath(cwd));
  return !relative || relative.startsWith("..") || path.isAbsolute(relative) ? "" : relative;
}

/**
 * The commit a task starts from, resolved in `checkout`: the caller's own
 * checkout (the main one or a linked worktree), so `HEAD`, `HEAD~1`, `@{-1}`
 * and the no-remote fallback mean that checkout's HEAD, not the main
 * checkout's. Branch and remote-tracking names are shared by every checkout
 * of the repository and resolve the same from any of them.
 */
async function resolveStartPoint(checkout: string, startPoint: string | undefined, git: WorktreeGit): Promise<StartPoint> {
  if (startPoint !== undefined) {
    const commit = await revParseCommit(checkout, startPoint, git);
    if (!commit) {
      throw new ToolExecutionError("invalid_arguments", `start_point does not resolve to a commit: ${startPoint}`);
    }
    const fullName = await git.read(checkout, ["rev-parse", "--symbolic-full-name", startPoint]);
    return {
      base: startPoint,
      commit,
      fullRef: fullName.exit_code === 0 ? fullName.stdout.trim() : ""
    };
  }

  const originHead = await git.read(checkout, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"]);
  const candidates = [
    originHead.exit_code === 0 ? originHead.stdout.trim() : "",
    "refs/remotes/origin/main",
    "refs/remotes/origin/master"
  ].filter((ref) => ref.startsWith("refs/remotes/origin/"));
  for (const ref of candidates) {
    const commit = await revParseCommit(checkout, ref, git);
    if (commit) {
      return { base: ref.slice("refs/remotes/".length), commit, fullRef: ref };
    }
  }

  const commit = await revParseCommit(checkout, "HEAD", git);
  if (!commit) {
    throw failure("no_commits", "The repository has no commits to start a worktree from.");
  }
  const current = await git.read(checkout, ["symbolic-ref", "--quiet", "HEAD"]);
  const currentRef = current.exit_code === 0 ? current.stdout.trim() : "";
  return {
    base: currentRef.startsWith("refs/heads/") ? shortBranchName(currentRef) : "HEAD",
    commit,
    fullRef: currentRef
  };
}

async function revParseCommit(root: string, revision: string, git: WorktreeGit): Promise<string | null> {
  const result = await git.read(root, ["rev-parse", "--verify", "--quiet", `${revision}^{commit}`]);
  return result.exit_code === 0 && result.stdout.trim() ? result.stdout.trim() : null;
}

async function worktreeEntries(root: string, git: WorktreeGit): Promise<WorktreeEntry[]> {
  const listed = await git.read(root, ["worktree", "list", "--porcelain"]);
  if (listed.exit_code !== 0) {
    git.log("git worktree tools: listing worktrees failed", listed);
    throw failure(listed.timed_out ? "timed_out" : "list_failed", "Could not list Git worktrees.");
  }
  return parseWorktreeList(listed.stdout);
}

/** Parses `git worktree list --porcelain`, including the `locked` and `prunable` lines. */
export function parseWorktreeList(stdout: string): WorktreeEntry[] {
  const entries: WorktreeEntry[] = [];
  let current: WorktreeEntry | null = null;
  for (const line of stdout.split(/\r?\n/)) {
    if (line.startsWith("worktree ")) {
      current = {
        path: path.resolve(line.slice("worktree ".length)),
        head: null,
        branchRef: null,
        detached: false,
        bare: false,
        locked: false,
        prunable: false
      };
      entries.push(current);
      continue;
    }
    if (!current) continue;
    if (line.startsWith("HEAD ")) {
      const sha = line.slice("HEAD ".length).trim();
      current.head = /^0+$/.test(sha) ? null : sha;
    } else if (line.startsWith("branch ")) {
      current.branchRef = line.slice("branch ".length).trim();
    } else if (line === "detached") {
      current.detached = true;
    } else if (line === "bare") {
      current.bare = true;
    } else if (line === "locked" || line.startsWith("locked ")) {
      current.locked = true;
    } else if (line === "prunable" || line.startsWith("prunable ")) {
      current.prunable = true;
    }
  }
  return entries;
}

function worktreeAddResult(input: {
  target: string;
  subdirectory: string;
  branch: string;
  base: string | null;
  baseCommit: string | null;
  created: boolean;
  updated: boolean;
  fetched: boolean;
  root: string;
}): JsonObject {
  return {
    path: input.target,
    cwd: mappedCwd(input.target, input.subdirectory),
    branch: input.branch,
    base: input.base,
    base_commit: input.baseCommit,
    created: input.created,
    updated: input.updated,
    fetched: input.fetched,
    root: input.root
  };
}

/**
 * The same subdirectory inside the worktree, used only when every component is
 * a real directory (no symlink, which the checked-out content controls) and it
 * resolves strictly inside the worktree; otherwise the worktree's top.
 */
function mappedCwd(target: string, subdirectory: string): string {
  if (!subdirectory) return target;
  let realTop: string;
  try {
    realTop = realpathSync.native(target);
  } catch {
    return target;
  }
  let current = target;
  for (const part of subdirectory.split(path.sep)) {
    if (!part || part === "." || part === "..") return target;
    current = path.join(current, part);
    if (!isRealDirectory(current)) return target;
  }
  try {
    return isStrictlyInside(realpathSync.native(current), realTop) ? current : target;
  } catch {
    return target;
  }
}

function fetchResult(remote: string, result: GitCommandResult): JsonObject {
  return {
    fetched: result.exit_code === 0,
    remote,
    exit_code: result.exit_code,
    stderr: withoutUrlCredentials(result.stderr),
    timed_out: result.timed_out === true
  };
}

function withoutUrlCredentials(text: string): string {
  return text.replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@'"]+@/gi, "$1");
}

function canonicalPath(absolutePath: string): string {
  const missing: string[] = [];
  let existing = absolutePath;
  while (!pathExists(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing) {
      throw new Error(`No existing ancestor: ${absolutePath}`);
    }
    missing.unshift(path.basename(existing));
    existing = parent;
  }
  // Throws for a dangling symlink, which is then refused.
  return path.join(realpathSync.native(existing), ...missing);
}

function canonicalExistingPath(candidate: string): string {
  try {
    return realpathSync.native(candidate);
  } catch {
    return path.resolve(candidate);
  }
}

function canonicalPathOrSelf(candidate: string): string {
  try {
    return canonicalPath(path.resolve(candidate));
  } catch {
    return path.resolve(candidate);
  }
}

/** path.relative compares case-insensitively on Windows, case-sensitively elsewhere (paths here are canonical). */
function isStrictlyInside(candidate: string, parent: string): boolean {
  const relative = path.relative(parent, candidate);
  return relative.length > 0 &&
    !path.isAbsolute(relative) &&
    relative.split(path.sep)[0] !== "..";
}

function samePath(left: string, right: string): boolean {
  return path.relative(left, right) === "";
}

function pathExists(candidate: string): boolean {
  try {
    lstatSync(candidate);
    return true;
  } catch {
    return false;
  }
}

function isSymbolicLink(candidate: string): boolean {
  try {
    return lstatSync(candidate).isSymbolicLink();
  } catch {
    return false;
  }
}

/** A directory that is not a symbolic link (lstat). */
function isRealDirectory(candidate: string): boolean {
  try {
    return lstatSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

function isEmptyRealDirectory(candidate: string): boolean {
  try {
    return lstatSync(candidate).isDirectory() && readdirSync(candidate).length === 0;
  } catch {
    return false;
  }
}

function removeFileIfPresent(candidate: string): void {
  try {
    if (lstatSync(candidate).isFile()) unlinkSync(candidate);
  } catch {
    // Not there.
  }
}

function outputPath(stdout: string): string {
  return stdout.replace(/\r?\n$/, "");
}

function shortBranchName(ref: string): string {
  return ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
}

function remoteBranchName(ref: string, remote: string): string | null {
  const prefix = `refs/remotes/${remote}/`;
  return ref.startsWith(prefix) && ref.length > prefix.length ? ref.slice(prefix.length) : null;
}

function hasControlCharacters(value: string): boolean {
  return [...value].some((character) => {
    const codePoint = character.codePointAt(0) ?? 0;
    return codePoint < 0x20 || codePoint === 0x7F;
  });
}

function stringArgument(args: JsonObject, key: string): string {
  const value = args[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new ToolExecutionError("invalid_arguments", `${key} is required`);
  }
  return value;
}

function optionalStringArgument(args: JsonObject, key: string): string | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw new ToolExecutionError("invalid_arguments", `${key} must be a string`);
  }
  return value;
}

function absolutePathArgument(args: JsonObject, key: string): string {
  const value = stringArgument(args, key);
  if (hasControlCharacters(value)) {
    throw new ToolExecutionError("invalid_arguments", `${key} contains control characters`);
  }
  if (!path.isAbsolute(value)) {
    throw new ToolExecutionError("invalid_arguments", `${key} must be an absolute path: ${value}`);
  }
  return value;
}
