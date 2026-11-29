import { access } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import type { ApprovalProvider } from "@clero-local-agent/approvals";
import { ToolExecutionError, type ToolDefinition } from "@clero-local-agent/mcp-runtime";
import type { JsonObject } from "@clero-local-agent/protocol";
import type { WorkspacePolicy } from "@clero-local-agent/workspace";
import { GIT_COMMIT_TIMEOUT_MS, GIT_TRANSFER_TIMEOUT_MS, runGit } from "./run-git.ts";
import {
  addWorktree,
  fetchRemote,
  listWorktrees,
  removeWorktree,
  repositoryStatusFacts,
  type WorktreeLogger,
  type WorktreeOperationOptions
} from "./worktrees.ts";

export { GIT_NETWORK_TIMEOUT_MS, runGit, type GitCommandResult } from "./run-git.ts";
export {
  CLERO_WORKTREE_BRANCH_PATTERN,
  GIT_WORKTREE_TOOL_NAMES,
  isDirectChild,
  parseWorktreeList,
  targetPathProblem,
  worktreeNameProblem,
  type WorktreeLogger
} from "./worktrees.ts";

const NO_FSMONITOR = ["-c", "core.fsmonitor=false"];

export type GitToolsOptions = {
  workspacePolicy: WorkspacePolicy;
  approvalProvider: ApprovalProvider;
  /** Bound for fetches; defaults to GIT_NETWORK_TIMEOUT_MS (60 s). */
  fetchTimeoutMs?: number;
  /** Bound for one whole git.worktree_add call; defaults to GIT_WORKTREE_ADD_TIMEOUT_MS (180 s). */
  worktreeAddTimeoutMs?: number;
  /** Bound for each read-only local command of the worktree tools; defaults to GIT_READ_TIMEOUT_MS (30 s). */
  gitReadTimeoutMs?: number;
  /** Time a stopped git command gets between SIGTERM and SIGKILL; defaults to GIT_KILL_GRACE_MS (2 s). */
  gitKillGraceMs?: number;
  /** Local log for raw git output of worktree tool failures (never sent to the server). */
  logger?: WorktreeLogger;
  /**
   * Whether this daemon registered and enabled the worktree tools (git.fetch,
   * git.worktree_*); reported by git.status as worktrees_supported. Defaults to true.
   */
  worktreesSupported?: () => boolean;
};

export class GitTools {
  private readonly options: GitToolsOptions;

  constructor(options: GitToolsOptions) {
    this.options = options;
  }

  definitions(): ToolDefinition[] {
    return [
      {
        name: "git.status",
        description: "Read git status for a discovered project. Prefer project over absolute cwd.",
        requiresLease: false,
        handler: (args) => this.status(args)
      },
      {
        name: "git.diff",
        description: "Read git diff for a discovered project. Prefer project over absolute cwd.",
        requiresLease: false,
        handler: (args) => this.diff(args)
      },
      {
        name: "git.list_branches",
        description: "List local and remote git branches for a discovered project.",
        requiresLease: false,
        handler: (args) => this.listBranches(args)
      },
      {
        name: "git.checkout",
        description: "Switch to or create a git branch after local approval.",
        handler: (args) => this.checkout(args)
      },
      {
        name: "git.commit",
        description: "Create a git commit in a discovered project after local approval. Prefer project over absolute cwd.",
        handler: (args) => this.commit(args)
      },
      {
        name: "git.push",
        description: "Push commits from a discovered project after local approval. Prefer project over absolute cwd.",
        handler: (args) => this.push(args)
      },
      {
        name: "git.pull",
        description: "Pull the configured upstream branch with rebase or merge after local approval.",
        handler: (args) => this.pull(args)
      },
      {
        name: "git.abort_pull",
        description: "Abort an in-progress pull rebase or merge after local approval.",
        handler: (args) => this.abortPull(args)
      },
      {
        name: "git.fetch",
        description: "Fetch a remote (origin by default) with a bounded network time. A failure or timeout is a result with fetched=false.",
        handler: (args) => this.fetch(args)
      },
      {
        name: "git.worktree_list",
        description: "List the git worktrees of a repository and which ones are in Clero's managed directory beside it.",
        requiresLease: false,
        handler: (args) => this.worktreeList(args)
      },
      {
        name: "git.worktree_add",
        description: "Create (or reuse) a worktree of a clero/ task branch inside Clero's managed directory beside the repository. No local approval: the branch name and path are restricted on this device.",
        handler: (args) => this.worktreeAdd(args)
      },
      {
        name: "git.worktree_remove",
        description: "Remove a worktree in Clero's managed directory. Uncommitted or unpushed work, and initialized submodules, are kept unless force=true, which asks for local approval. The branch is always kept; commits no branch holds (a detached HEAD) are kept under refs/clero/removed/ (saved_ref).",
        handler: (args) => this.worktreeRemove(args)
      }
    ];
  }

  async status(args: JsonObject): Promise<JsonObject> {
    const cwd = this.cwd(args);
    // No fsmonitor: the server reads a task worktree's status unattended, and a
    // relative core.fsmonitor would run a program from the checked-out content.
    const status = await runGit(cwd, [...NO_FSMONITOR, "status", "--porcelain=v2", "--branch"]);
    if (status.exit_code !== 0) {
      return {
        cwd,
        is_repository: false,
        clean: false,
        default_branch: null,
        root: null,
        managed_directory: null,
        worktree: false,
        worktrees_supported: this.worktreesSupported(),
        ...status
      };
    }

    const unstagedLines = await runGit(cwd, [...NO_FSMONITOR, "diff", "--numstat"]);
    const stagedLines = await runGit(cwd, [...NO_FSMONITOR, "diff", "--cached", "--numstat"]);
    const remote = await runGit(cwd, ["remote", "get-url", "origin"]);
    const unstagedCounts = parseNumstat(unstagedLines.stdout, "unstaged");
    const stagedCounts = parseNumstat(stagedLines.stdout, "staged");
    const operation = await detectGitOperation(cwd);
    const facts = await repositoryStatusFacts(cwd, this.worktreeOptions());
    return {
      cwd,
      is_repository: true,
      ...parsePorcelainStatus(status.stdout),
      operation,
      default_branch: facts.default_branch ?? null,
      root: facts.root ?? null,
      managed_directory: facts.managed_directory ?? null,
      worktree: facts.worktree === true,
      worktrees_supported: this.worktreesSupported(),
      lines: {
        ...unstagedCounts,
        ...stagedCounts,
        added: unstagedCounts.unstaged_added + stagedCounts.staged_added,
        deleted: unstagedCounts.unstaged_deleted + stagedCounts.staged_deleted
      },
      remote_url: remote.exit_code === 0 ? sanitizeRemoteUrl(remote.stdout) : null,
      exit_code: status.exit_code,
      stdout: status.stdout,
      stderr: `${status.stderr}${unstagedLines.stderr}${stagedLines.stderr}${remote.stderr}`
    };
  }

  async diff(args: JsonObject): Promise<JsonObject> {
    const cwd = this.cwd(args);
    const gitArgs = booleanArg(args, "staged") ? ["diff", "--staged"] : ["diff"];
    const result = await runGit(cwd, gitArgs);
    return { cwd, ...result };
  }

  async listBranches(args: JsonObject): Promise<JsonObject> {
    const cwd = this.cwd(args);
    const [current, local, remote] = await Promise.all([
      runGit(cwd, ["branch", "--show-current"]),
      runGit(cwd, ["for-each-ref", "--format=%(refname:short)\t%(HEAD)\t%(upstream:short)", "refs/heads"]),
      runGit(cwd, ["for-each-ref", "--format=%(refname:short)", "refs/remotes"])
    ]);
    if (local.exit_code !== 0) {
      throw new ToolExecutionError(
        "tool_failed",
        local.stderr.trim() || "Could not list Git branches."
      );
    }

    return {
      cwd,
      current_branch: current.exit_code === 0 ? current.stdout.trim() : "",
      branches: local.stdout
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => {
          const [name = "", head = "", upstream = ""] = line.split("\t");
          return { name, current: head.trim() === "*", upstream };
        }),
      remote_branches: remote.exit_code === 0
        ? remote.stdout
          .split(/\r?\n/)
          .map((name) => name.trim())
          .filter((name) => name.length > 0 && !name.endsWith("/HEAD"))
        : []
    };
  }

  async checkout(args: JsonObject): Promise<JsonObject> {
    const cwd = this.cwd(args);
    const branch = requiredString(args, "branch").trim();
    const create = booleanArg(args, "create");
    if (!branch || branch.startsWith("-") || /[\u0000-\u0020\u007f]/.test(branch)) {
      throw new ToolExecutionError("invalid_arguments", "Enter a valid Git branch name.");
    }
    const validation = await runGit(cwd, ["check-ref-format", "--branch", branch]);
    if (validation.exit_code !== 0) {
      throw new ToolExecutionError(
        "invalid_arguments",
        validation.stderr.trim() || `Invalid Git branch name: ${branch}`
      );
    }

    const approvalToken = optionalString(args, "approval_token");
    const approval = await this.options.approvalProvider.requestApproval({
      tool: "git.checkout",
      summary: create
        ? `Create and switch to branch ${branch} in ${cwd}`
        : `Switch to branch ${branch} in ${cwd}`,
      metadata: approvalToken
        ? { cwd, branch, create, approval_token: approvalToken }
        : { cwd, branch, create }
    });
    if (!approval.approved) {
      throw new ToolExecutionError("approval_denied", `Approval denied: ${approval.reason ?? "No reason provided"}`);
    }

    const result = await runGit(cwd, create
      ? ["switch", "--create", branch]
      : ["switch", branch]);
    if (result.exit_code !== 0) {
      throw new ToolExecutionError(
        "tool_failed",
        result.stderr.trim() || result.stdout.trim() || `Could not switch to ${branch}.`
      );
    }
    return { cwd, approved: true, branch, created: create, ...result };
  }

  async commit(args: JsonObject): Promise<JsonObject> {
    const cwd = this.cwd(args);
    const message = requiredString(args, "message");
    const paths = stringArray(args, "paths");
    const approvalToken = optionalString(args, "approval_token");
    const approval = await this.options.approvalProvider.requestApproval({
      tool: "git.commit",
      summary: `Create git commit in ${cwd}: ${message}`,
      metadata: approvalToken
        ? { cwd, message, paths, approval_token: approvalToken }
        : { cwd, message, paths }
    });

    if (!approval.approved) {
      throw new ToolExecutionError("approval_denied", `Approval denied: ${approval.reason ?? "No reason provided"}`);
    }

    if (paths.length > 0) {
      await runGit(cwd, ["add", "--", ...paths]);
    }

    const result = await runGit(cwd, ["commit", "-m", message], { timeoutMs: GIT_COMMIT_TIMEOUT_MS });
    return { cwd, approved: true, ...result };
  }

  async push(args: JsonObject): Promise<JsonObject> {
    const cwd = this.cwd(args);
    const remote = optionalString(args, "remote") ?? "origin";
    const branch = optionalString(args, "branch");
    const setUpstream = booleanArg(args, "set_upstream");
    const approvalToken = optionalString(args, "approval_token");
    const approval = await this.options.approvalProvider.requestApproval({
      tool: "git.push",
      summary: `Push commits from ${cwd} to ${remote}${branch ? ` ${branch}` : ""}`,
      metadata: approvalToken
        ? { cwd, remote, ...(branch ? { branch } : {}), set_upstream: setUpstream, approval_token: approvalToken }
        : { cwd, remote, ...(branch ? { branch } : {}), set_upstream: setUpstream }
    });

    if (!approval.approved) {
      throw new ToolExecutionError("approval_denied", `Approval denied: ${approval.reason ?? "No reason provided"}`);
    }

    const result = await runGit(
      cwd,
      branch
        ? ["push", ...(setUpstream ? ["--set-upstream"] : []), "--", remote, branch]
        : ["push", "--", remote],
      { timeoutMs: GIT_TRANSFER_TIMEOUT_MS }
    );
    return { cwd, approved: true, ...result };
  }

  async pull(args: JsonObject): Promise<JsonObject> {
    const cwd = this.cwd(args);
    const strategy = requiredString(args, "strategy").trim().toLowerCase();
    if (strategy !== "rebase" && strategy !== "merge") {
      throw new ToolExecutionError(
        "invalid_arguments",
        "Choose either rebase or merge."
      );
    }

    const currentOperation = await detectGitOperation(cwd);
    if (currentOperation) {
      throw new ToolExecutionError(
        "tool_failed",
        `A Git ${currentOperation} is already in progress. Resolve it or abort it before pulling.`
      );
    }
    const worktree = await runGit(cwd, ["status", "--porcelain"]);
    if (worktree.exit_code !== 0) {
      throw new ToolExecutionError(
        "tool_failed",
        worktree.stderr.trim() || "Could not inspect the Git working tree."
      );
    }
    if (worktree.stdout.trim()) {
      throw new ToolExecutionError(
        "tool_failed",
        "Commit or stash local changes before pulling remote changes."
      );
    }

    const approvalToken = optionalString(args, "approval_token");
    const approval = await this.options.approvalProvider.requestApproval({
      tool: "git.pull",
      summary: `Pull the configured upstream into ${cwd} with ${strategy}`,
      metadata: approvalToken
        ? { cwd, strategy, approval_token: approvalToken }
        : { cwd, strategy }
    });
    if (!approval.approved) {
      throw new ToolExecutionError("approval_denied", `Approval denied: ${approval.reason ?? "No reason provided"}`);
    }

    const result = await runGit(
      cwd,
      strategy === "rebase"
        ? ["pull", "--rebase"]
        : ["pull", "--no-rebase", "--no-edit"],
      { timeoutMs: GIT_TRANSFER_TIMEOUT_MS }
    );
    if (result.exit_code === 0) {
      return {
        cwd,
        approved: true,
        strategy,
        operation: null,
        conflicted: false,
        conflict_paths: [],
        ...result
      };
    }

    const conflictPathsResult = await runGit(cwd, ["diff", "--name-only", "--diff-filter=U"]);
    const conflictPaths = conflictPathsResult.exit_code === 0
      ? conflictPathsResult.stdout.split(/\r?\n/).map((path) => path.trim()).filter(Boolean)
      : [];
    const operation = await detectGitOperation(cwd);
    if (conflictPaths.length > 0 && operation) {
      return {
        cwd,
        approved: true,
        strategy,
        operation,
        conflicted: true,
        conflict_paths: conflictPaths,
        ...result
      };
    }

    throw new ToolExecutionError(
      "tool_failed",
      result.stderr.trim() || result.stdout.trim() || "Could not pull remote changes."
    );
  }

  async abortPull(args: JsonObject): Promise<JsonObject> {
    const cwd = this.cwd(args);
    const operation = await detectGitOperation(cwd);
    if (operation !== "rebase" && operation !== "merge") {
      throw new ToolExecutionError(
        "tool_failed",
        "There is no pull rebase or merge to abort."
      );
    }

    const approvalToken = optionalString(args, "approval_token");
    const approval = await this.options.approvalProvider.requestApproval({
      tool: "git.abort_pull",
      summary: `Abort the in-progress Git ${operation} in ${cwd}`,
      metadata: approvalToken
        ? { cwd, operation, approval_token: approvalToken }
        : { cwd, operation }
    });
    if (!approval.approved) {
      throw new ToolExecutionError("approval_denied", `Approval denied: ${approval.reason ?? "No reason provided"}`);
    }

    const result = await runGit(cwd, [operation, "--abort"]);
    if (result.exit_code !== 0) {
      throw new ToolExecutionError(
        "tool_failed",
        result.stderr.trim() || result.stdout.trim() || `Could not abort Git ${operation}.`
      );
    }
    return { cwd, approved: true, aborted: true, operation, ...result };
  }

  async fetch(args: JsonObject): Promise<JsonObject> {
    const cwd = this.cwd(args);
    return { cwd, ...(await fetchRemote(cwd, optionalString(args, "remote"), this.worktreeOptions())) };
  }

  async worktreeList(args: JsonObject): Promise<JsonObject> {
    return listWorktrees(this.cwd(args), this.worktreeOptions());
  }

  /**
   * No approval: the person's Start click is the consent. The device restricts
   * the call instead (a clero/ branch, a path inside the managed directory,
   * not a bare repository, no hooks or fsmonitor, one overall time bound).
   * The target path is not checked against the workspace policy: it is
   * derived from a repository cwd that passed it, and the managed directory
   * beside that repository usually lies outside the configured roots and does
   * not exist yet.
   */
  async worktreeAdd(args: JsonObject): Promise<JsonObject> {
    return addWorktree(this.cwd(args), args, this.worktreeOptions());
  }

  async worktreeRemove(args: JsonObject): Promise<JsonObject> {
    return removeWorktree(this.cwd(args), args, this.options.approvalProvider, this.worktreeOptions());
  }

  private worktreeOptions(): WorktreeOperationOptions {
    return {
      fetchTimeoutMs: this.options.fetchTimeoutMs,
      addTimeoutMs: this.options.worktreeAddTimeoutMs,
      readTimeoutMs: this.options.gitReadTimeoutMs,
      killGraceMs: this.options.gitKillGraceMs,
      logger: this.options.logger
    };
  }

  private worktreesSupported(): boolean {
    return this.options.worktreesSupported ? this.options.worktreesSupported() : true;
  }

  private cwd(args: JsonObject): string {
    return this.options.workspacePolicy.resolveProjectDirectory(optionalString(args, "project") ?? optionalString(args, "cwd"));
  }
}

function parsePorcelainStatus(stdout: string): JsonObject {
  let branch: string | null = null;
  let headSha: string | null = null;
  let upstream: string | null = null;
  let ahead = 0;
  let behind = 0;
  let staged = 0;
  let unstaged = 0;
  let untracked = 0;
  let conflicted = 0;
  const changedPaths: JsonObject[] = [];

  for (const line of stdout.split(/\r?\n/)) {
    if (line.startsWith("# branch.head ")) {
      const value = line.slice("# branch.head ".length).trim();
      branch = value === "(detached)" ? null : value;
      continue;
    }
    if (line.startsWith("# branch.oid ")) {
      const value = line.slice("# branch.oid ".length).trim();
      headSha = value === "(initial)" ? null : value;
      continue;
    }
    if (line.startsWith("# branch.upstream ")) {
      upstream = line.slice("# branch.upstream ".length).trim() || null;
      continue;
    }
    if (line.startsWith("# branch.ab ")) {
      const match = line.match(/\+(\d+)\s+-(\d+)/);
      ahead = Number(match?.[1] ?? 0);
      behind = Number(match?.[2] ?? 0);
      continue;
    }
    if (line.startsWith("? ")) {
      const filePath = line.slice(2);
      untracked += 1;
      changedPaths.push({ path: filePath, staged: false, unstaged: false, untracked: true, conflicted: false });
      continue;
    }
    if (line.startsWith("u ")) {
      const parts = line.split(" ");
      const filePath = parts.slice(10).join(" ");
      conflicted += 1;
      changedPaths.push({ path: filePath, staged: false, unstaged: false, untracked: false, conflicted: true });
      continue;
    }
    if (!line.startsWith("1 ") && !line.startsWith("2 ")) {
      continue;
    }

    const parts = line.split(" ");
    const xy = parts[1] ?? "..";
    const filePath = line.startsWith("2 ")
      ? parts.slice(9).join(" ").split("\t")[0] ?? ""
      : parts.slice(8).join(" ");
    const isStaged = xy[0] !== ".";
    const isUnstaged = xy[1] !== ".";
    if (isStaged) staged += 1;
    if (isUnstaged) unstaged += 1;
    changedPaths.push({
      path: filePath,
      staged: isStaged,
      unstaged: isUnstaged,
      untracked: false,
      conflicted: false
    });
  }

  return {
    branch,
    head_sha: headSha,
    detached: branch === null && headSha !== null,
    upstream,
    ahead,
    behind,
    clean: staged === 0 && unstaged === 0 && untracked === 0 && conflicted === 0,
    files: {
      changed: changedPaths.length,
      staged,
      unstaged,
      untracked,
      conflicted
    },
    changed_paths: changedPaths.slice(0, 500)
  };
}

function parseNumstat(stdout: string, prefix: "staged" | "unstaged"): Record<string, number> {
  let added = 0;
  let deleted = 0;
  for (const line of stdout.split(/\r?\n/)) {
    const [rawAdded, rawDeleted] = line.split("\t");
    const parsedAdded = Number(rawAdded);
    const parsedDeleted = Number(rawDeleted);
    if (Number.isFinite(parsedAdded)) added += parsedAdded;
    if (Number.isFinite(parsedDeleted)) deleted += parsedDeleted;
  }
  return {
    [`${prefix}_added`]: added,
    [`${prefix}_deleted`]: deleted
  };
}

function sanitizeRemoteUrl(value: string): string {
  const remote = value.trim();
  if (!remote) return "";
  if (remote.startsWith("git@")) return remote;
  if (!/^(https?|ssh):\/\//i.test(remote)) {
    return remote.includes("@") ? remote.slice(remote.lastIndexOf("@") + 1) : remote;
  }
  try {
    const parsed = new URL(remote);
    if (parsed.protocol === "ssh:" && parsed.username === "git") {
      parsed.username = "git";
    } else {
      parsed.username = "";
    }
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return "";
  }
}

async function detectGitOperation(cwd: string): Promise<"rebase" | "merge" | null> {
  const mergeHead = await runGit(cwd, ["rev-parse", "-q", "--verify", "MERGE_HEAD"]);
  if (mergeHead.exit_code === 0) return "merge";

  const rebaseHead = await runGit(cwd, ["rev-parse", "-q", "--verify", "REBASE_HEAD"]);
  if (rebaseHead.exit_code === 0) return "rebase";

  for (const marker of ["rebase-merge", "rebase-apply"]) {
    const gitPath = await runGit(cwd, ["rev-parse", "--git-path", marker]);
    if (gitPath.exit_code !== 0 || !gitPath.stdout.trim()) continue;
    try {
      const markerPath = gitPath.stdout.trim();
      await access(isAbsolute(markerPath) ? markerPath : resolve(cwd, markerPath));
      return "rebase";
    } catch {
      // The marker does not exist.
    }
  }
  return null;
}

function requiredString(args: JsonObject, key: string): string {
  const value = args[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${key} is required`);
  }
  return value;
}

function optionalString(args: JsonObject, key: string): string | undefined {
  const value = args[key];
  return typeof value === "string" ? value : undefined;
}

function booleanArg(args: JsonObject, key: string): boolean {
  return args[key] === true;
}

function stringArray(args: JsonObject, key: string): string[] {
  const value = args[key];
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}
