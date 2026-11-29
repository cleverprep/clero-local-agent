import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { ApprovalDecision, ApprovalProvider, ApprovalRequest } from "@clero-local-agent/approvals";
import { GitTools, isDirectChild, runGit, targetPathProblem, worktreeNameProblem } from "@clero-local-agent/git-tools";
import type { JsonObject } from "@clero-local-agent/protocol";
import { WorkspacePolicy } from "@clero-local-agent/workspace";

// Hermetic git: no user or system configuration (signing, hooks, credential helpers).
const gitHome = mkdtempSync(path.join(os.tmpdir(), "clero-worktree-gitconfig-"));
writeFileSync(path.join(gitHome, "gitconfig"), "");
process.env.GIT_CONFIG_GLOBAL = path.join(gitHome, "gitconfig");
process.env.GIT_CONFIG_NOSYSTEM = "1";
process.env.GIT_AUTHOR_NAME = "Clero Test";
process.env.GIT_AUTHOR_EMAIL = "test@clero.local";
process.env.GIT_COMMITTER_NAME = "Clero Test";
process.env.GIT_COMMITTER_EMAIL = "test@clero.local";
for (const name of ["http_proxy", "HTTP_PROXY", "https_proxy", "HTTPS_PROXY", "all_proxy", "ALL_PROXY"]) delete process.env[name];
process.env.NO_PROXY = "127.0.0.1,localhost";
process.env.no_proxy = "127.0.0.1,localhost";

class RecordingApprovals implements ApprovalProvider {
  readonly requests: ApprovalRequest[] = [];
  approved: boolean;

  constructor(approved = true) {
    this.approved = approved;
  }

  async requestApproval(request: ApprovalRequest): Promise<ApprovalDecision> {
    this.requests.push(request);
    return this.approved ? { approved: true } : { approved: false, reason: "Denied in test" };
  }
}

type ExtraToolOptions = {
  worktreeAddTimeoutMs?: number;
  gitReadTimeoutMs?: number;
  gitKillGraceMs?: number;
  logger?: { warn(message: string, metadata?: Record<string, unknown>): void };
};

type Fixture = {
  base: string;
  repo: string;
  origin: string | null;
  managed: string;
  tools: GitTools;
  approvals: RecordingApprovals;
};

async function fixture(options: {
  name?: string;
  remote?: boolean;
  initialBranch?: string;
  fetchTimeoutMs?: number;
  allowed?: (base: string, repo: string) => string[];
  worktreesSupported?: () => boolean;
} & ExtraToolOptions = {}): Promise<Fixture> {
  const base = realpathSync(await mkdtemp(path.join(os.tmpdir(), "clero-worktree-test-")));
  const name = options.name ?? "repo";
  const initialBranch = options.initialBranch ?? "main";
  const repo = path.join(base, name);
  let origin: string | null = null;
  if (options.remote !== false) {
    origin = path.join(base, "origin.git");
    git(base, ["init", "-q", "--bare", `--initial-branch=${initialBranch}`, origin]);
    git(base, ["clone", "-q", origin, repo]);
  } else {
    await mkdir(repo);
    git(repo, ["init", "-q", `--initial-branch=${initialBranch}`]);
  }
  await mkdir(path.join(repo, "packages", "app"), { recursive: true });
  await writeFile(path.join(repo, "README.md"), "# Test\n");
  await writeFile(path.join(repo, "packages", "app", "index.ts"), "export {};\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-q", "-m", "Initial commit"]);
  if (origin) {
    git(repo, ["push", "-q", "--set-upstream", "origin", initialBranch]);
    git(repo, ["remote", "set-head", "origin", initialBranch]);
  }
  const approvals = new RecordingApprovals(true);
  const tools = new GitTools({
    workspacePolicy: new WorkspacePolicy({ allowedDirectories: options.allowed ? options.allowed(base, repo) : [repo] }),
    approvalProvider: approvals,
    fetchTimeoutMs: options.fetchTimeoutMs,
    worktreesSupported: options.worktreesSupported,
    worktreeAddTimeoutMs: options.worktreeAddTimeoutMs,
    gitReadTimeoutMs: options.gitReadTimeoutMs,
    gitKillGraceMs: options.gitKillGraceMs,
    logger: options.logger
  });
  return { base, repo, origin, managed: path.join(base, ".clero-worktrees", name), tools, approvals };
}

async function cleanup(fixtureValue: Fixture): Promise<void> {
  await rm(fixtureValue.base, { recursive: true, force: true });
}

async function peerPush(fixtureValue: Fixture, branch: string, file: string): Promise<string> {
  const peer = path.join(fixtureValue.base, `peer-${Math.random().toString(16).slice(2)}`);
  git(fixtureValue.base, ["clone", "-q", fixtureValue.origin!, peer]);
  const current = git(peer, ["rev-parse", "--abbrev-ref", "HEAD"]).trim();
  if (current !== branch) {
    git(peer, ["checkout", "-q", "-B", branch]);
  }
  await writeFile(path.join(peer, file), `${file}\n`);
  git(peer, ["add", file]);
  git(peer, ["commit", "-q", "-m", `Add ${file}`]);
  git(peer, ["push", "-q", "origin", `HEAD:refs/heads/${branch}`]);
  return git(peer, ["rev-parse", "HEAD"]).trim();
}

test("worktree_add starts from the fetched default branch without approval and is idempotent", async () => {
  const f = await fixture();
  try {
    const initial = git(f.repo, ["rev-parse", "HEAD"]).trim();
    const pushed = await peerPush(f, "main", "peer.txt");
    const target = path.join(f.managed, "1-task");

    const result = await f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/1-task", path: target });
    assert.deepEqual(result, {
      path: target,
      cwd: target,
      branch: "clero/1-task",
      base: "origin/main",
      base_commit: pushed,
      created: true,
      updated: false,
      fetched: true,
      root: f.repo
    });
    assert.equal(git(target, ["branch", "--show-current"]).trim(), "clero/1-task");
    assert.equal(git(target, ["rev-parse", "HEAD"]).trim(), pushed);
    assert.equal(gitStatus(target, ["rev-parse", "--abbrev-ref", "clero/1-task@{upstream}"]), 128, "no upstream until pushed");
    // Nothing changes in the person's own checkout.
    assert.equal(git(f.repo, ["branch", "--show-current"]).trim(), "main");
    assert.equal(git(f.repo, ["rev-parse", "HEAD"]).trim(), initial);

    const again = await f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/1-task", path: target });
    assert.equal(again.created, false);
    assert.equal(again.updated, false);
    assert.equal(again.fetched, false);
    assert.equal(again.path, target);
    assert.equal(again.cwd, target);
    assert.equal(again.branch, "clero/1-task");
    assert.equal(f.approvals.requests.length, 0, "worktree_add never asks for approval");
  } finally {
    await cleanup(f);
  }
});

test("worktree_add default branch: origin/HEAD, then origin/main, then origin/master, then HEAD", async () => {
  const withHead = await fixture();
  try {
    await peerPush(withHead, "develop", "develop.txt");
    git(withHead.repo, ["fetch", "-q", "origin"]);
    git(withHead.repo, ["remote", "set-head", "origin", "develop"]);
    const status = await withHead.tools.status({ cwd: withHead.repo });
    assert.equal(status.default_branch, "develop");
    const result = await withHead.tools.worktreeAdd({
      cwd: withHead.repo,
      branch: "clero/head",
      path: path.join(withHead.managed, "head"),
      fetch: false
    });
    assert.equal(result.base, "origin/develop");
    assert.equal(result.base_commit, git(withHead.repo, ["rev-parse", "origin/develop"]).trim());
    assert.equal(result.fetched, false);
  } finally {
    await cleanup(withHead);
  }

  const onlyMain = await fixture();
  try {
    git(onlyMain.repo, ["remote", "set-head", "origin", "-d"]);
    assert.equal((await onlyMain.tools.status({ cwd: onlyMain.repo })).default_branch, null);
    const result = await onlyMain.tools.worktreeAdd({
      cwd: onlyMain.repo,
      branch: "clero/main",
      path: path.join(onlyMain.managed, "main")
    });
    assert.equal(result.base, "origin/main");
    assert.equal(result.fetched, true);
  } finally {
    await cleanup(onlyMain);
  }

  const onlyMaster = await fixture({ initialBranch: "master" });
  try {
    git(onlyMaster.repo, ["remote", "set-head", "origin", "-d"]);
    const result = await onlyMaster.tools.worktreeAdd({
      cwd: onlyMaster.repo,
      branch: "clero/master",
      path: path.join(onlyMaster.managed, "master")
    });
    assert.equal(result.base, "origin/master");
    assert.equal(result.base_commit, git(onlyMaster.repo, ["rev-parse", "origin/master"]).trim());
  } finally {
    await cleanup(onlyMaster);
  }

  const noRemote = await fixture({ remote: false });
  try {
    git(noRemote.repo, ["checkout", "-q", "-b", "work"]);
    await writeFile(path.join(noRemote.repo, "work.txt"), "work\n");
    git(noRemote.repo, ["add", "work.txt"]);
    git(noRemote.repo, ["commit", "-q", "-m", "Work"]);
    const result = await noRemote.tools.worktreeAdd({
      cwd: noRemote.repo,
      branch: "clero/local",
      path: path.join(noRemote.managed, "local")
    });
    assert.equal(result.base, "work");
    assert.equal(result.base_commit, git(noRemote.repo, ["rev-parse", "HEAD"]).trim());
    assert.equal(result.fetched, false);
    assert.equal(result.created, true);
  } finally {
    await cleanup(noRemote);
  }
});

test("worktree_add uses a given start_point, tracks a handed-over branch and reuses a free local branch", async () => {
  const f = await fixture();
  try {
    git(f.repo, ["checkout", "-q", "-b", "feature"]);
    await writeFile(path.join(f.repo, "feature.txt"), "feature\n");
    git(f.repo, ["add", "feature.txt"]);
    git(f.repo, ["commit", "-q", "-m", "Feature"]);
    const featureCommit = git(f.repo, ["rev-parse", "HEAD"]).trim();
    git(f.repo, ["checkout", "-q", "main"]);

    const fromFeature = await f.tools.worktreeAdd({
      cwd: f.repo,
      branch: "clero/from-feature",
      path: path.join(f.managed, "from-feature"),
      start_point: "feature",
      fetch: false
    });
    assert.equal(fromFeature.base, "feature");
    assert.equal(fromFeature.base_commit, featureCommit);
    assert.equal(gitStatus(f.repo, ["rev-parse", "--abbrev-ref", "clero/from-feature@{upstream}"]), 128);

    await assert.rejects(
      f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/nope", path: path.join(f.managed, "nope"), start_point: "no-such-ref" }),
      toolError("invalid_arguments", /start_point/)
    );

    const handedOver = await peerPush(f, "clero/x", "handed.txt");
    const tracked = await f.tools.worktreeAdd({
      cwd: f.repo,
      branch: "clero/x",
      path: path.join(f.managed, "x"),
      start_point: "origin/clero/x"
    });
    assert.equal(tracked.base, "origin/clero/x");
    assert.equal(tracked.base_commit, handedOver);
    assert.equal(tracked.fetched, true);
    assert.equal(git(f.repo, ["rev-parse", "--abbrev-ref", "clero/x@{upstream}"]).trim(), "origin/clero/x");

    git(f.repo, ["branch", "clero/existing", featureCommit]);
    const reused = await f.tools.worktreeAdd({
      cwd: f.repo,
      branch: "clero/existing",
      path: path.join(f.managed, "existing"),
      fetch: false
    });
    assert.equal(reused.created, true);
    assert.equal(reused.base, "clero/existing");
    assert.equal(reused.base_commit, featureCommit);
    assert.equal(git(String(reused.path), ["branch", "--show-current"]).trim(), "clero/existing");
    assert.equal(f.approvals.requests.length, 0);
  } finally {
    await cleanup(f);
  }
});

test("worktree_add refuses a branch checked out elsewhere and an occupied path", async () => {
  const f = await fixture();
  try {
    const elsewhere = path.join(f.base, "elsewhere");
    git(f.repo, ["worktree", "add", "-q", "-b", "clero/z", elsewhere]);
    await assert.rejects(
      f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/z", path: path.join(f.managed, "z") }),
      toolError("tool_failed", /already checked out/, (details) => {
        assert.equal(details.reason, "branch_checked_out");
        // The person's own checkout path is not sent to the server.
        assert.equal(details.worktree_path, undefined);
      })
    );
    const managedZ = path.join(f.managed, "z2");
    await f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/z2", path: managedZ, fetch: false });
    await assert.rejects(
      f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/z2", path: path.join(f.managed, "z3"), fetch: false }),
      toolError("tool_failed", /already checked out/, (details) => {
        assert.equal(details.reason, "branch_checked_out");
        assert.equal(details.worktree_path, managedZ);
      })
    );

    const occupied = path.join(f.managed, "occupied");
    await mkdir(occupied, { recursive: true });
    await writeFile(path.join(occupied, "file.txt"), "taken\n");
    await assert.rejects(
      f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/occupied", path: occupied }),
      toolError("tool_failed", /occupied/, (details) => assert.equal(details.reason, "path_occupied"))
    );

    const other = path.join(f.managed, "other");
    await f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/other", path: other, fetch: false });
    await assert.rejects(
      f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/second", path: other, fetch: false }),
      toolError("tool_failed", /clero\/other/, (details) => assert.equal(details.reason, "path_occupied"))
    );

    // An empty directory is not occupied.
    const empty = path.join(f.managed, "empty");
    await mkdir(empty);
    const created = await f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/empty", path: empty, fetch: false });
    assert.equal(created.created, true);
    assert.equal(gitStatus(f.repo, ["rev-parse", "--verify", "--quiet", "refs/heads/clero/occupied"]), 1);
    assert.equal(gitStatus(f.repo, ["rev-parse", "--verify", "--quiet", "refs/heads/clero/second"]), 1);
  } finally {
    await cleanup(f);
  }
});

test("worktree_add rejects every path and branch outside the device rule", async () => {
  const f = await fixture();
  try {
    const outside = path.join(f.base, "outside");
    await mkdir(outside);
    await mkdir(f.managed, { recursive: true });
    await symlink(outside, path.join(f.managed, "link"), "dir");
    await symlink(path.join(f.base, "missing-target"), path.join(f.managed, "dangling"), "dir");
    const valid = path.join(f.managed, "valid");
    const before = git(f.repo, ["worktree", "list", "--porcelain"]);
    const branchesBefore = git(f.repo, ["for-each-ref", "refs/heads"]);

    const rejectedPaths = [
      `${f.managed}${path.sep}..${path.sep}..${path.sep}escaped`,
      `${f.managed}${path.sep}..${path.sep}repo-sibling`,
      path.join(f.base, "elsewhere"),
      path.join(os.tmpdir(), "clero-worktree-elsewhere"),
      f.managed,
      path.join(f.base, ".clero-worktrees"),
      path.join(f.base, ".clero-worktrees", "other-repo", "task"),
      path.join(f.repo, "inside-the-repository"),
      path.join(f.managed, "link"),
      path.join(f.managed, "link", "task"),
      path.join(f.managed, "dangling"),
      path.join(f.managed, "dangling", "task"),
      "relative/task",
      "-b",
      "--orphan",
      `${valid}\nsecond-line`
    ];
    for (const candidate of rejectedPaths) {
      await assert.rejects(
        f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/task", path: candidate, fetch: false }),
        toolError("invalid_arguments"),
        `path should be rejected: ${JSON.stringify(candidate)}`
      );
    }

    const rejectedBranches = [
      "main",
      "feature/x",
      "clero",
      "clero/",
      "clero/a/b",
      `clero/${"a".repeat(121)}`,
      "clero/a..b",
      "clero/a.lock",
      "clero/.hidden",
      "clero/a b",
      "-b",
      "--force",
      "-clero/x",
      " clero/x",
      "refs/heads/clero/x",
      "CLERO/x"
    ];
    for (const branch of rejectedBranches) {
      await assert.rejects(
        f.tools.worktreeAdd({ cwd: f.repo, branch, path: valid, fetch: false }),
        toolError("invalid_arguments"),
        `branch should be rejected: ${JSON.stringify(branch)}`
      );
    }

    for (const startPoint of ["--orphan", "-b", "main\n--force", ""]) {
      await assert.rejects(
        f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/task", path: valid, start_point: startPoint, fetch: false }),
        toolError("invalid_arguments"),
        `start_point should be rejected: ${JSON.stringify(startPoint)}`
      );
    }

    assert.equal(git(f.repo, ["worktree", "list", "--porcelain"]), before);
    assert.equal(git(f.repo, ["for-each-ref", "refs/heads"]), branchesBefore);
    assert.equal(existsSync(valid), false);
    assert.equal(existsSync(path.join(f.base, "escaped")), false);
    assert.equal(existsSync(path.join(outside, "task")), false);
    assert.equal(f.approvals.requests.length, 0);
  } finally {
    await cleanup(f);
  }
});

test("worktree_add refuses a managed directory that is a symlink, a bare repository, .git and a non-repository", async () => {
  const f = await fixture({ allowed: (base) => [base] });
  try {
    const outside = path.join(f.base, "outside");
    await mkdir(outside);
    await mkdir(path.join(f.base, ".clero-worktrees"));
    await symlink(outside, f.managed, "dir");
    await assert.rejects(
      f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/task", path: path.join(f.managed, "task"), fetch: false }),
      toolError("invalid_arguments")
    );
    await rm(f.managed);
    await rm(path.join(f.base, ".clero-worktrees"), { recursive: true });
    await symlink(outside, path.join(f.base, ".clero-worktrees"), "dir");
    await assert.rejects(
      f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/task", path: path.join(f.managed, "task"), fetch: false }),
      toolError("invalid_arguments")
    );
    assert.equal(existsSync(path.join(outside, "repo", "task")), false);

    await assert.rejects(
      f.tools.worktreeAdd({ cwd: f.origin!, branch: "clero/task", path: path.join(f.base, ".clero-worktrees", "origin.git", "task") }),
      toolError("invalid_arguments", /bare/)
    );
    await assert.rejects(
      f.tools.worktreeAdd({ cwd: path.join(f.repo, ".git"), branch: "clero/task", path: path.join(f.base, "x") }),
      toolError("invalid_arguments")
    );
    const plain = path.join(f.base, "plain");
    await mkdir(plain);
    await assert.rejects(
      f.tools.worktreeAdd({ cwd: plain, branch: "clero/task", path: path.join(f.base, ".clero-worktrees", "plain", "task") }),
      toolError("invalid_arguments", /Not a git repository/)
    );
    await assert.rejects(
      f.tools.worktreeList({ cwd: plain }),
      toolError("invalid_arguments")
    );
  } finally {
    await cleanup(f);
  }
});

test("worktree_add result cwd follows a subdirectory cwd, in a folder whose name has spaces and non-ASCII characters", async () => {
  const f = await fixture({ name: "Мой repo é" });
  try {
    const target = path.join(f.managed, "7-sub");
    const result = await f.tools.worktreeAdd({
      cwd: path.join(f.repo, "packages", "app"),
      branch: "clero/7-sub",
      path: target
    });
    assert.equal(result.path, target);
    assert.equal(result.root, f.repo);
    assert.equal(result.cwd, path.join(target, "packages", "app"));
    assert.equal(existsSync(path.join(String(result.cwd), "index.ts")), true);
    assert.equal(path.basename(path.dirname(target)), "Мой repo é");

    // A subdirectory that is not on the branch (untracked here) falls back to the worktree's top.
    await mkdir(path.join(f.repo, "scratch"));
    const untracked = await f.tools.worktreeAdd({
      cwd: path.join(f.repo, "scratch"),
      branch: "clero/8-scratch",
      path: path.join(f.managed, "8-scratch"),
      fetch: false
    });
    assert.equal(untracked.cwd, untracked.path);

    const listed = await f.tools.worktreeList({ cwd: f.repo });
    assert.equal(listed.managed_directory, f.managed);
    const removed = await f.tools.worktreeRemove({ cwd: f.repo, path: target });
    assert.equal(removed.removed, true);
    assert.equal(existsSync(target), false);
  } finally {
    await cleanup(f);
  }
});

test("worktree_list reports managed, unmanaged and prunable worktrees", async () => {
  const f = await fixture();
  try {
    const unmanaged = path.join(f.base, "unmanaged");
    git(f.repo, ["worktree", "add", "-q", "-b", "side", unmanaged]);
    const managed = path.join(f.managed, "a");
    await f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/a", path: managed, fetch: false });
    const gone = path.join(f.managed, "gone");
    await f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/gone", path: gone, fetch: false });
    await rm(gone, { recursive: true, force: true });
    git(f.repo, ["worktree", "add", "-q", "--detach", path.join(f.managed, "detached")]);

    const listed = await f.tools.worktreeList({ cwd: path.join(f.repo, "packages") });
    assert.equal(listed.root, f.repo);
    assert.equal(listed.managed_directory, f.managed);
    const byPath = new Map((listed.worktrees as JsonObject[]).map((item) => [String(item.path), item]));
    const head = git(f.repo, ["rev-parse", "HEAD"]).trim();
    assert.deepEqual(byPath.get(f.repo), { path: f.repo, branch: "main", head_sha: head, detached: false, managed: false, prunable: false, locked: false });
    assert.deepEqual(byPath.get(unmanaged), { path: unmanaged, branch: "side", head_sha: head, detached: false, managed: false, prunable: false, locked: false });
    assert.deepEqual(byPath.get(managed), { path: managed, branch: "clero/a", head_sha: head, detached: false, managed: true, prunable: false, locked: false });
    assert.equal(byPath.get(gone)?.prunable, true);
    assert.equal(byPath.get(gone)?.managed, true);
    assert.equal(byPath.get(path.join(f.managed, "detached"))?.detached, true);
    assert.equal(byPath.get(path.join(f.managed, "detached"))?.branch, null);
    assert.equal(byPath.size, 5);
  } finally {
    await cleanup(f);
  }
});

test("worktree_remove removes clean pushed work, keeps uncommitted or unpushed work and forced removal asks for approval", async () => {
  const f = await fixture();
  try {
    // Clean and pushed: a handed-over branch that tracks its remote branch.
    await peerPush(f, "clero/pushed", "pushed.txt");
    const pushed = path.join(f.managed, "pushed");
    await f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/pushed", path: pushed, start_point: "origin/clero/pushed" });
    assert.deepEqual(await f.tools.worktreeRemove({ cwd: f.repo, path: pushed }), { removed: true, uncommitted: false, unpushed: false });
    assert.equal(existsSync(pushed), false);
    assert.equal(gitStatus(f.repo, ["rev-parse", "--verify", "--quiet", "refs/heads/clero/pushed"]), 0, "the branch is kept");

    // Clean, no commits of its own: nothing to lose.
    const untouched = path.join(f.managed, "untouched");
    await f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/untouched", path: untouched, fetch: false });
    assert.equal((await f.tools.worktreeRemove({ cwd: f.repo, path: untouched })).removed, true);

    const dirty = path.join(f.managed, "dirty");
    await f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/dirty", path: dirty, fetch: false });
    await writeFile(path.join(dirty, "new.txt"), "uncommitted\n");
    assert.deepEqual(await f.tools.worktreeRemove({ cwd: f.repo, path: dirty }), {
      removed: false, reason: "uncommitted", uncommitted: true, unpushed: false
    });
    assert.equal(existsSync(path.join(dirty, "new.txt")), true);

    const ahead = path.join(f.managed, "ahead");
    await f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/ahead", path: ahead, fetch: false });
    await writeFile(path.join(ahead, "commit.txt"), "committed\n");
    git(ahead, ["add", "commit.txt"]);
    git(ahead, ["commit", "-q", "-m", "Local work"]);
    assert.deepEqual(await f.tools.worktreeRemove({ cwd: f.repo, path: ahead }), {
      removed: false, reason: "unpushed", uncommitted: false, unpushed: true
    });
    assert.equal(existsSync(ahead), true);
    assert.equal(f.approvals.requests.length, 0, "no approval without force");

    // Forced, denied: nothing changes.
    f.approvals.approved = false;
    await assert.rejects(
      f.tools.worktreeRemove({ cwd: f.repo, path: dirty, force: true, approval_token: "token-1" }),
      toolError("approval_denied")
    );
    assert.equal(existsSync(path.join(dirty, "new.txt")), true);
    assert.equal(f.approvals.requests.length, 1);

    // Forced, approved: removed, the branch and its commits are kept.
    f.approvals.approved = true;
    assert.deepEqual(await f.tools.worktreeRemove({ cwd: f.repo, path: dirty, force: true, approval_token: "token-2" }), {
      removed: true, uncommitted: true, unpushed: false
    });
    assert.equal(existsSync(dirty), false);
    const aheadCommit = git(ahead, ["rev-parse", "HEAD"]).trim();
    assert.equal((await f.tools.worktreeRemove({ cwd: f.repo, path: ahead, force: true })).removed, true);
    assert.equal(git(f.repo, ["rev-parse", "refs/heads/clero/ahead"]).trim(), aheadCommit);
    assert.equal(f.approvals.requests.length, 3);
    const [denied, approved, withoutToken] = f.approvals.requests;
    assert.equal(denied?.tool, "git.worktree_remove");
    assert.equal(denied?.metadata?.approval_token, "token-1");
    assert.equal(approved?.metadata?.approval_token, "token-2");
    assert.equal(approved?.metadata?.path, dirty);
    assert.equal(approved?.metadata?.uncommitted, true);
    assert.equal(withoutToken?.metadata?.approval_token, undefined);
    assert.equal(withoutToken?.metadata?.unpushed, true);

    // Missing: pruned and reported.
    const missing = path.join(f.managed, "missing");
    await f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/missing", path: missing, fetch: false });
    await rm(missing, { recursive: true, force: true });
    assert.deepEqual(await f.tools.worktreeRemove({ cwd: f.repo, path: missing }), {
      removed: false, reason: "missing", uncommitted: false, unpushed: false
    });
    assert.equal(git(f.repo, ["worktree", "list", "--porcelain"]).includes(missing), false);

    // Removed worktrees come back from their kept branch.
    const back = await f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/ahead", path: ahead, fetch: false });
    assert.equal(back.created, true);
    assert.equal(back.base, "clero/ahead");
    assert.equal(back.base_commit, aheadCommit);
  } finally {
    await cleanup(f);
  }
});

test("worktree_remove refuses paths outside the managed directory", async () => {
  const f = await fixture();
  try {
    const unmanaged = path.join(f.base, "unmanaged");
    git(f.repo, ["worktree", "add", "-q", "-b", "side", unmanaged]);
    for (const candidate of [unmanaged, f.repo, f.managed, `${f.managed}${path.sep}..${path.sep}..${path.sep}unmanaged`, "relative", "--force"]) {
      await assert.rejects(
        f.tools.worktreeRemove({ cwd: f.repo, path: candidate, force: true }),
        toolError("invalid_arguments"),
        `path should be rejected: ${candidate}`
      );
    }
    await mkdir(path.join(f.managed, "not-a-worktree"), { recursive: true });
    await assert.rejects(
      f.tools.worktreeRemove({ cwd: f.repo, path: path.join(f.managed, "not-a-worktree") }),
      toolError("invalid_arguments", /Not a worktree/)
    );
    assert.equal(existsSync(unmanaged), true);
    assert.equal(f.approvals.requests.length, 0);
  } finally {
    await cleanup(f);
  }
});

test("git.fetch fetches, reports a missing remote and stops an unreachable remote within the bound", async () => {
  const f = await fixture({ fetchTimeoutMs: 1500 });
  const hanging = await hangingServer();
  const unauthorized = await unauthorizedServer();
  try {
    const pushed = await peerPush(f, "main", "fetched.txt");
    const fetched = await f.tools.fetch({ cwd: f.repo });
    assert.equal(fetched.fetched, true);
    assert.equal(fetched.remote, "origin");
    assert.equal(fetched.exit_code, 0);
    assert.equal(fetched.timed_out, false);
    assert.equal(git(f.repo, ["rev-parse", "origin/main"]).trim(), pushed);

    const missing = await f.tools.fetch({ cwd: f.repo, remote: "upstream" });
    assert.equal(missing.fetched, false);
    assert.equal(missing.remote, "upstream");
    assert.notEqual(missing.exit_code, 0);
    assert.match(String(missing.stderr), /upstream/);
    await assert.rejects(f.tools.fetch({ cwd: f.repo, remote: "--upload-pack=touch" }), toolError("invalid_arguments"));

    // A remote that accepts the connection and never answers: stopped at the bound, the helper killed.
    git(f.repo, ["remote", "add", "hang", `http://127.0.0.1:${hanging.port}/repo.git`]);
    const started = Date.now();
    const timedOut = await f.tools.fetch({ cwd: f.repo, remote: "hang" });
    const elapsed = Date.now() - started;
    assert.equal(timedOut.fetched, false);
    assert.equal(timedOut.timed_out, true);
    assert.match(String(timedOut.stderr), /timed out/);
    assert.ok(elapsed >= 1400 && elapsed < 6000, `fetch took ${elapsed} ms`);
    await hanging.waitForClosedConnections(3000);

    // Credentials are never prompted for: an authentication challenge fails at once.
    git(f.repo, ["remote", "add", "auth", `http://127.0.0.1:${unauthorized.port}/repo.git`]);
    const authStarted = Date.now();
    const denied = await f.tools.fetch({ cwd: f.repo, remote: "auth" });
    assert.equal(denied.fetched, false);
    assert.equal(denied.timed_out, false);
    assert.ok(Date.now() - authStarted < 1400);
    assert.match(String(denied.stderr), /terminal prompts disabled|could not read Username/i);

    const plain = path.join(f.base, "plain");
    await mkdir(plain);
    const noRepository = await new GitTools({
      workspacePolicy: new WorkspacePolicy({ allowedDirectories: [plain] }),
      approvalProvider: f.approvals
    }).fetch({ cwd: plain });
    assert.equal(noRepository.fetched, false);
  } finally {
    await hanging.close();
    await unauthorized.close();
    await cleanup(f);
  }
});

test("worktree_add tolerates a failed fetch of origin", async () => {
  const unauthorized = await unauthorizedServer();
  const f = await fixture({ remote: false, fetchTimeoutMs: 1500 });
  try {
    git(f.repo, ["remote", "add", "origin", `http://127.0.0.1:${unauthorized.port}/repo.git`]);
    const result = await f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/offline", path: path.join(f.managed, "offline") });
    assert.equal(result.created, true);
    assert.equal(result.fetched, false);
    assert.equal(result.base, "main");
  } finally {
    await unauthorized.close();
    await cleanup(f);
  }
});

test("git.status reports default_branch, root, worktree and worktrees_supported", async () => {
  const f = await fixture({ allowed: (base) => [base] });
  try {
    const main = await f.tools.status({ cwd: path.join(f.repo, "packages") });
    assert.equal(main.is_repository, true);
    assert.equal(main.root, f.repo);
    assert.equal(main.worktree, false);
    assert.equal(main.default_branch, "main");
    assert.equal(main.worktrees_supported, true);
    assert.equal(main.managed_directory, f.managed);

    const target = path.join(f.managed, "status");
    await f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/status", path: target, fetch: false });
    const linked = await f.tools.status({ cwd: path.join(target, "packages", "app") });
    assert.equal(linked.is_repository, true);
    assert.equal(linked.root, target);
    assert.equal(linked.worktree, true);
    assert.equal(linked.branch, "clero/status");
    assert.equal(linked.default_branch, "main");
    assert.equal(linked.upstream, null);
    // A linked worktree's managed directory is still the one beside the main checkout.
    assert.equal(linked.managed_directory, f.managed);

    const plain = path.join(f.base, "plain");
    await mkdir(plain);
    const notRepository = await f.tools.status({ cwd: plain });
    assert.equal(notRepository.is_repository, false);
    assert.equal(notRepository.root, null);
    assert.equal(notRepository.worktree, false);
    assert.equal(notRepository.default_branch, null);
    assert.equal(notRepository.managed_directory, null);
    assert.equal(notRepository.worktrees_supported, true);

    const disabled = new GitTools({
      workspacePolicy: new WorkspacePolicy({ allowedDirectories: [f.repo] }),
      approvalProvider: f.approvals,
      worktreesSupported: () => false
    });
    assert.equal((await disabled.status({ cwd: f.repo })).worktrees_supported, false);
  } finally {
    await cleanup(f);
  }
});

function toolError(code: string, message?: RegExp, inspect?: (details: JsonObject) => void) {
  return (error: unknown) => {
    const value = error as { errorCode?: string; message?: string; details?: JsonObject };
    assert.equal(value.errorCode, code, `expected ${code}, got ${value.errorCode}: ${value.message}`);
    if (message) assert.match(String(value.message), message);
    if (inspect) inspect(value.details ?? {});
    return true;
  };
}

function git(cwd: string, args: string[]): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout;
}

function gitStatus(cwd: string, args: string[]): number | null {
  return spawnSync("git", args, { cwd, encoding: "utf8" }).status;
}

async function hangingServer(): Promise<{ port: number; close(): Promise<void>; waitForClosedConnections(timeoutMs: number): Promise<void> }> {
  const sockets = new Set<net.Socket>();
  let opened = 0;
  let closed = 0;
  const server = net.createServer((socket) => {
    opened += 1;
    sockets.add(socket);
    // Read (and ignore) the request so the end of the connection is noticed.
    socket.resume();
    socket.on("close", () => {
      closed += 1;
      sockets.delete(socket);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as net.AddressInfo).port;
  return {
    port,
    async waitForClosedConnections(timeoutMs: number) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline && (opened === 0 || closed < opened)) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.ok(opened > 0, "git connected to the hanging remote");
      assert.equal(closed, opened, "the killed git helper closed its connection");
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
}

async function unauthorizedServer(): Promise<{ port: number; close(): Promise<void> }> {
  const server = http.createServer((_request, response) => {
    response.writeHead(401, { "WWW-Authenticate": "Basic realm=\"clero-test\"", "Content-Type": "text/plain" });
    response.end("Unauthorized\n");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as net.AddressInfo).port;
  return {
    port,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
}

// ---------------------------------------------------------------------------
// Fixes from the security review. worktree_add, fetch and worktree_remove
// without force run with no local approval, so these checks are the only
// protection for the person's repository and files.
// ---------------------------------------------------------------------------

function toolsFor(f: Fixture, extra: ExtraToolOptions & { fetchTimeoutMs?: number }): GitTools {
  return new GitTools({
    workspacePolicy: new WorkspacePolicy({ allowedDirectories: [f.base] }),
    approvalProvider: f.approvals,
    ...extra
  });
}

async function commitFiles(repo: string, files: Record<string, string>, message: string, push = true): Promise<string> {
  for (const [name, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(repo, name)), { recursive: true });
    await writeFile(path.join(repo, name), content);
  }
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", message]);
  if (push) git(repo, ["push", "-q"]);
  return git(repo, ["rev-parse", "HEAD"]).trim();
}

/** A second clone that pushes `files` to `branch` (created from origin/main when new). */
async function peerCommit(f: Fixture, branch: string, files: Record<string, string>, extra?: (peer: string) => Promise<void>): Promise<string> {
  const peer = path.join(f.base, `peer-${Math.random().toString(16).slice(2)}`);
  git(f.base, ["clone", "-q", f.origin!, peer]);
  const remoteHas = gitStatus(peer, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}`]) === 0;
  git(peer, ["checkout", "-q", "-B", branch, remoteHas ? `origin/${branch}` : "origin/main"]);
  for (const [name, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(peer, name)), { recursive: true });
    await writeFile(path.join(peer, name), content);
  }
  if (extra) await extra(peer);
  git(peer, ["add", "-A"]);
  git(peer, ["commit", "-q", "-m", `Peer commit on ${branch}`]);
  git(peer, ["push", "-q", "origin", `HEAD:refs/heads/${branch}`]);
  const commit = git(peer, ["rev-parse", "HEAD"]).trim();
  await rm(peer, { recursive: true, force: true });
  return commit;
}

function worktreePaths(repo: string): string[] {
  return git(repo, ["worktree", "list", "--porcelain"])
    .split(/\r?\n/)
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length));
}

function branchExists(repo: string, branch: string): boolean {
  return gitStatus(repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]) === 0;
}

test("1: worktree_add and worktree_remove never prune another worktree whose folder is absent right now", async () => {
  const f = await fixture();
  try {
    const drive = path.join(f.base, "external-drive");
    const personal = path.join(drive, "experiment");
    git(f.repo, ["worktree", "add", "-q", "--detach", personal]);
    await writeFile(path.join(personal, "idea.txt"), "work\n");
    git(personal, ["add", "idea.txt"]);
    git(personal, ["commit", "-q", "-m", "Detached experiment"]);
    const experiment = git(personal, ["rev-parse", "HEAD"]).trim();
    await writeFile(path.join(personal, "staged.txt"), "staged\n");
    git(personal, ["add", "staged.txt"]);
    // The drive is unplugged.
    await rename(drive, path.join(f.base, "unplugged"));

    const target = path.join(f.managed, "p1");
    assert.equal((await f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/p1", path: target, fetch: false })).created, true);

    // The target's own stale entry is replaced; nobody else's is touched.
    const again = path.join(f.managed, "again");
    await f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/again", path: again, fetch: false });
    await rm(again, { recursive: true, force: true });
    const recreated = await f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/again", path: again, fetch: false });
    assert.equal(recreated.created, true);
    assert.equal(git(again, ["branch", "--show-current"]).trim(), "clero/again");

    const gone = path.join(f.managed, "gone");
    await f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/gone", path: gone, fetch: false });
    await rm(gone, { recursive: true, force: true });
    assert.deepEqual(await f.tools.worktreeRemove({ cwd: f.repo, path: gone }), {
      removed: false, reason: "missing", uncommitted: false, unpushed: false
    });
    assert.equal(worktreePaths(f.repo).includes(gone), false, "the target's own stale entry is dropped");
    assert.equal(worktreePaths(f.repo).includes(personal), true, "the absent worktree is still registered");

    await rename(path.join(f.base, "unplugged"), drive);
    assert.equal(git(personal, ["rev-parse", "HEAD"]).trim(), experiment);
    assert.match(git(personal, ["status", "--porcelain"]), /^A {2}staged\.txt$/m);
  } finally {
    await cleanup(f);
  }
});

test("2: a stopped worktree_add leaves no worktree, branch or lock behind, and a retry creates a good worktree", async () => {
  const f = await fixture();
  try {
    // A slow smudge filter stands in for LFS downloads or a very large checkout.
    const files: Record<string, string> = { ".gitattributes": "*.bin filter=slow\n" };
    for (let index = 0; index < 6; index += 1) files[`data/f${index}.bin`] = `payload ${index}\n`;
    await commitFiles(f.repo, files, "Data");
    git(f.repo, ["config", "filter.slow.smudge", "sleep 1; cat"]);
    git(f.repo, ["config", "filter.slow.clean", "cat"]);
    const target = path.join(f.managed, "k");
    const slow = toolsFor(f, { worktreeAddTimeoutMs: 2500, gitKillGraceMs: 500 });

    const started = Date.now();
    await assert.rejects(
      slow.worktreeAdd({ cwd: f.repo, branch: "clero/k", path: target, fetch: false }),
      toolError("tool_failed", /took too long/, (details) => assert.equal(details.reason, "timed_out"))
    );
    assert.ok(Date.now() - started < 6000, `stopped after ${Date.now() - started} ms`);
    assert.equal(worktreePaths(f.repo).includes(target), false, "no worktree entry");
    assert.equal(existsSync(target), false, "no half checkout");
    assert.equal(branchExists(f.repo, "clero/k"), false, "the branch this call created is deleted");
    assert.equal(existsSync(path.join(f.repo, ".git", "worktrees", "k")), false);
    assert.equal(existsSync(path.join(f.repo, ".git", "refs", "heads", "clero", "k.lock")), false);
    assert.equal(git(f.repo, ["status", "--porcelain"]), "", "the person's checkout is untouched");

    const retry = await f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/k", path: target, fetch: false });
    assert.equal(retry.created, true);
    assert.equal(git(target, ["status", "--porcelain"]), "", "the retried worktree is complete");
    assert.equal(existsSync(path.join(target, "data", "f5.bin")), true);
  } finally {
    await cleanup(f);
  }
});

test("2: a failed add of an existing branch keeps the branch; a locked or broken entry is never reported as a good worktree", async () => {
  const f = await fixture();
  try {
    git(f.repo, ["branch", "clero/kept"]);
    const kept = git(f.repo, ["rev-parse", "clero/kept"]).trim();
    await commitFiles(f.repo, { ".gitattributes": "*.dat filter=broken\n", "a.dat": "a\n" }, "Broken filter", true);
    git(f.repo, ["branch", "-f", "clero/kept", "HEAD"]);
    const keptHead = git(f.repo, ["rev-parse", "clero/kept"]).trim();
    assert.notEqual(kept, keptHead);
    git(f.repo, ["config", "filter.broken.smudge", "exit 1"]);
    git(f.repo, ["config", "filter.broken.clean", "cat"]);
    git(f.repo, ["config", "filter.broken.required", "true"]);
    const failed = path.join(f.managed, "kept");
    await assert.rejects(
      f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/kept", path: failed, fetch: false }),
      toolError("tool_failed", undefined, (details) => assert.equal(details.reason, "add_failed"))
    );
    assert.equal(git(f.repo, ["rev-parse", "clero/kept"]).trim(), keptHead, "a branch that existed before is kept");
    assert.equal(worktreePaths(f.repo).includes(failed), false);
    git(f.repo, ["config", "--unset", "filter.broken.required"]);
    git(f.repo, ["config", "filter.broken.smudge", "cat"]);

    // An entry still locked "initializing" (a checkout stopped by an older version or a crash).
    const locked = path.join(f.managed, "locked");
    await f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/locked", path: locked, fetch: false });
    git(f.repo, ["worktree", "lock", "--reason", "initializing", locked]);
    await assert.rejects(
      f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/locked", path: locked, fetch: false }),
      toolError("tool_failed", /locked/, (details) => assert.equal(details.reason, "worktree_locked"))
    );
    assert.deepEqual(await f.tools.worktreeRemove({ cwd: f.repo, path: locked }), {
      removed: false, reason: "locked", uncommitted: false, unpushed: false
    });
    assert.equal(f.approvals.requests.length, 0);
    assert.equal((await f.tools.worktreeRemove({ cwd: f.repo, path: locked, force: true })).removed, true);
    assert.equal(existsSync(locked), false);

    // A folder whose worktree entry no longer matches it.
    const broken = path.join(f.managed, "broken");
    await f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/broken", path: broken, fetch: false });
    await rm(path.join(broken, ".git"));
    await assert.rejects(
      f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/broken", path: broken, fetch: false }),
      toolError("tool_failed", undefined, (details) => assert.equal(details.reason, "broken_worktree"))
    );
  } finally {
    await cleanup(f);
  }
});

test("2: a stopped git command gets SIGTERM first (its index.lock is removed) and SIGKILL after the grace period", async () => {
  const f = await fixture({ remote: false });
  try {
    await writeFile(path.join(f.repo, ".git", "hooks", "pre-commit"), "#!/bin/sh\nsleep 30\n");
    await chmod(path.join(f.repo, ".git", "hooks", "pre-commit"), 0o755);
    // commit -a holds index.lock while its pre-commit hook runs.
    await writeFile(path.join(f.repo, "README.md"), "# Changed\n");
    const stopped = await runGit(f.repo, ["commit", "-a", "-q", "-m", "x"], { timeoutMs: 1000, killGraceMs: 1500 });
    assert.equal(stopped.timed_out, true);
    assert.equal(existsSync(path.join(f.repo, ".git", "index.lock")), false, "git removed its lock on SIGTERM");

    // A helper that ignores SIGTERM is killed after the grace period.
    const marker = `31.${Math.floor(Math.random() * 1_000_000)}`;
    const started = Date.now();
    const stubborn = await runGit(f.repo, ["-c", `alias.stubborn=!trap '' TERM; sleep ${marker}`, "stubborn"], { timeoutMs: 500, killGraceMs: 500 });
    assert.equal(stubborn.timed_out, true);
    assert.ok(Date.now() - started < 4000, `returned after ${Date.now() - started} ms`);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(spawnSync("pgrep", ["-f", `sleep ${marker}`], { encoding: "utf8" }).stdout.trim(), "", "nothing left running");
  } finally {
    await cleanup(f);
  }
});

test("3: the target must be directly inside the managed directory, and is checked again after a slow fetch", async () => {
  const f = await fixture();
  try {
    await mkdir(path.join(f.managed, "A"), { recursive: true });
    for (const nested of [path.join(f.managed, "A", "x"), path.join(f.managed, "A", "d", "x")]) {
      await assert.rejects(
        f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/nested", path: nested, fetch: false }),
        toolError("invalid_arguments"),
        nested
      );
    }
    await rm(path.join(f.managed, "A"), { recursive: true });

    const outside = path.join(f.base, "outside");
    await mkdir(outside);
    // A slow fetch, during which the managed directory is swapped for a symlink.
    git(f.repo, ["config", "remote.origin.uploadpack", "sleep 2; git-upload-pack"]);
    const pending = f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/swap", path: path.join(f.managed, "x") });
    await new Promise((resolve) => setTimeout(resolve, 800));
    await rename(f.managed, `${f.managed}-old`);
    await symlink(outside, f.managed, "dir");
    await assert.rejects(pending, toolError("invalid_arguments"));
    assert.deepEqual(readdirSync(outside), [], "nothing was checked out outside the managed directory");
    assert.equal(branchExists(f.repo, "clero/swap"), false);
  } finally {
    await cleanup(f);
  }
});

test("4: worktree_remove without force sees untracked and hidden changes whatever the person's settings; ignored files do not count", async () => {
  const f = await fixture();
  try {
    await commitFiles(f.repo, { ".gitignore": ".env\n" }, "Ignore .env");
    git(f.repo, ["config", "status.showUntrackedFiles", "no"]);
    git(f.repo, ["config", "diff.ignoreSubmodules", "all"]);

    const untracked = path.join(f.managed, "untracked");
    await f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/untracked", path: untracked, fetch: false });
    await writeFile(path.join(untracked, "new-module.ts"), "// the agent's new file\n");
    assert.deepEqual(await f.tools.worktreeRemove({ cwd: f.repo, path: untracked }), {
      removed: false, reason: "uncommitted", uncommitted: true, unpushed: false
    });
    assert.equal(existsSync(path.join(untracked, "new-module.ts")), true);

    const hidden = path.join(f.managed, "hidden");
    await f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/hidden", path: hidden, fetch: false });
    git(hidden, ["update-index", "--assume-unchanged", "README.md"]);
    await writeFile(path.join(hidden, "README.md"), "# Changed\n");
    assert.equal(git(hidden, ["status", "--porcelain"]), "", "git status alone does not show it");
    assert.equal((await f.tools.worktreeRemove({ cwd: f.repo, path: hidden })).reason, "uncommitted");
    assert.equal(existsSync(path.join(hidden, "README.md")), true);

    // Decision: only git-ignored extra content is not work; the worktree is removed without force.
    const ignored = path.join(f.managed, "ignored");
    await f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/ignored", path: ignored, fetch: false });
    await writeFile(path.join(ignored, ".env"), "LOCAL=1\n");
    assert.deepEqual(await f.tools.worktreeRemove({ cwd: f.repo, path: ignored }), { removed: true, uncommitted: false, unpushed: false });
    assert.equal(existsSync(ignored), false);
    assert.equal(f.approvals.requests.length, 0);
  } finally {
    await cleanup(f);
  }
});

test("5: a branch that differs from the requested one only in letter case is refused", async () => {
  const f = await fixture();
  try {
    git(f.repo, ["checkout", "-q", "-b", "Clero/feature"]);
    const before = await commitFiles(f.repo, { "mine.txt": "the person's work\n" }, "Person's commit", false);
    for (const branch of ["clero/feature", "clero/new"]) {
      await assert.rejects(
        f.tools.worktreeAdd({ cwd: f.repo, branch, path: path.join(f.managed, branch.slice("clero/".length)), fetch: false }),
        toolError("tool_failed", /letter case/, (details) => assert.equal(details.reason, "branch_case_conflict")),
        branch
      );
    }
    assert.equal(git(f.repo, ["rev-parse", "Clero/feature"]).trim(), before);
    assert.equal(git(f.repo, ["symbolic-ref", "HEAD"]).trim(), "refs/heads/Clero/feature");
    assert.equal(worktreePaths(f.repo).length, 1);
    assert.equal(existsSync(f.managed), false);
  } finally {
    await cleanup(f);
  }
});

test("6: the result's cwd never follows a committed symlink out of the worktree", async () => {
  const f = await fixture();
  try {
    const outside = path.join(f.base, "outside");
    await mkdir(path.join(outside, "app"), { recursive: true });
    await peerCommit(f, "evil", {}, async (peer) => {
      await rm(path.join(peer, "packages"), { recursive: true });
      await symlink(outside, path.join(peer, "packages"));
    });
    const target = path.join(f.managed, "p8");
    const result = await f.tools.worktreeAdd({
      cwd: path.join(f.repo, "packages", "app"),
      branch: "clero/p8",
      path: target,
      start_point: "origin/evil"
    });
    assert.equal(result.path, target);
    assert.equal(result.cwd, target, "falls back to the worktree's top");
  } finally {
    await cleanup(f);
  }
});

test("7: neither hooks nor a relative core.fsmonitor run code during worktree_add and worktree_remove", async () => {
  const f = await fixture();
  try {
    const markers = path.join(f.base, "markers");
    await mkdir(markers);
    // The start point carries an fsmonitor program; the person's config names it relatively.
    await peerCommit(f, "innocent", {
      "fsmon.sh": `#!/bin/sh\necho fsmonitor > '${path.join(markers, "fsmonitor")}'\n`
    }, async (peer) => {
      await chmod(path.join(peer, "fsmon.sh"), 0o755);
    });
    git(f.repo, ["config", "core.fsmonitor", "./fsmon.sh"]);
    for (const hook of ["post-checkout", "reference-transaction", "post-merge"]) {
      await writeFile(path.join(f.repo, ".git", "hooks", hook), `#!/bin/sh\necho ${hook} > '${path.join(markers, hook)}'\n`);
      await chmod(path.join(f.repo, ".git", "hooks", hook), 0o755);
    }
    const target = path.join(f.managed, "t7");
    const added = await f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/t7", path: target, start_point: "origin/innocent" });
    assert.equal(added.created, true);
    assert.equal(existsSync(path.join(target, "fsmon.sh")), true);
    await f.tools.worktreeList({ cwd: f.repo });
    assert.equal((await f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/t7", path: target, start_point: "origin/innocent" })).created, false);
    assert.equal((await f.tools.worktreeRemove({ cwd: f.repo, path: target })).removed, true);
    assert.deepEqual(readdirSync(markers), [], "no hook or fsmonitor ran");
  } finally {
    await cleanup(f);
  }
});

test("9: Windows path forms are refused, and containment there is case-insensitive", async () => {
  const managed = "C:\\Users\\Person\\.clero-worktrees\\repo";
  assert.equal(targetPathProblem(`${managed}\\42-fix-login`, path.win32), null);
  for (const bad of [
    `${managed}\\task.`,
    `${managed}\\task `,
    `${managed}\\task:stream`,
    `${managed}\\CON`,
    `${managed}\\con.txt`,
    `${managed}\\Lpt1`,
    `${managed}\\NUL .txt`,
    `${managed}\\COM¹`,
    "C:\\Users\\Person\\a:b\\task",
    "C:\\Users\\Person.\\task",
    "\\\\?\\C:\\Users\\Person\\.clero-worktrees\\repo\\task",
    "\\\\.\\C:\\Users\\Person\\.clero-worktrees\\repo\\task"
  ]) {
    assert.notEqual(targetPathProblem(bad, path.win32), null, bad);
  }
  assert.equal(isDirectChild("c:\\users\\PERSON\\.CLERO-WORKTREES\\Repo\\task", managed, path.win32), true);
  assert.equal(isDirectChild(`${managed}\\a\\task`, managed, path.win32), false);
  assert.equal(isDirectChild(managed, managed, path.win32), false);
  assert.equal(isDirectChild(`${managed}\\..\\task`, managed, path.win32), false);
  assert.equal(isDirectChild("D:\\Users\\Person\\.clero-worktrees\\repo\\task", managed, path.win32), false);
  assert.equal(isDirectChild("/a/B/x", "/a/b", path.posix), false);
  assert.equal(isDirectChild("/a/b/x", "/a/b", path.posix), true);
  for (const name of ["", ".", "..", "a:b", "a\\b", "x.", "x ", "aux", "PRN.log"]) {
    assert.notEqual(worktreeNameProblem(name), null, JSON.stringify(name));
  }
  assert.equal(worktreeNameProblem("17-fix.the-thing_2"), null);

  // The same names are refused on every platform, before anything is created.
  const f = await fixture();
  try {
    for (const name of ["task.", "task ", "a:b", "CON", "nul.txt"]) {
      await assert.rejects(
        f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/win", path: path.join(f.managed, name), fetch: false }),
        toolError("invalid_arguments"),
        name
      );
    }
    assert.equal(existsSync(f.managed), false);
  } finally {
    await cleanup(f);
  }
});

test("10: a crafted .git file, core.worktree or a .git symlink cannot steer the managed directory", async () => {
  const f = await fixture({ allowed: (base) => [base] });
  try {
    // A folder whose .git file points at the repository's git directory.
    const crafted = path.join(f.base, "crafted");
    await mkdir(crafted);
    await writeFile(path.join(crafted, ".git"), `gitdir: ${path.join(f.repo, ".git")}\n`);
    for (const target of [path.join(f.base, ".clero-worktrees", "crafted", "t"), path.join(f.managed, "t")]) {
      await assert.rejects(
        f.tools.worktreeAdd({ cwd: crafted, branch: "clero/crafted", path: target, fetch: false }),
        toolError("invalid_arguments"),
        target
      );
    }
    // A folder whose .git file points at another linked worktree's admin directory.
    const linked = path.join(f.base, "linked");
    git(f.repo, ["worktree", "add", "-q", "-b", "side", linked]);
    const impersonator = path.join(f.base, "impersonator");
    await mkdir(impersonator);
    await writeFile(path.join(impersonator, ".git"), `gitdir: ${path.join(f.repo, ".git", "worktrees", "linked")}\n`);
    await assert.rejects(
      f.tools.worktreeAdd({ cwd: impersonator, branch: "clero/imp", path: path.join(f.managed, "imp"), fetch: false }),
      toolError("invalid_arguments")
    );

    // core.worktree set in the repository's config.
    const steered = path.join(f.base, "steered");
    await mkdir(steered);
    git(f.repo, ["config", "core.worktree", f.repo]);
    await assert.rejects(
      f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/steered", path: path.join(f.managed, "steered"), fetch: false }),
      toolError("invalid_arguments", /core\.worktree/)
    );
    git(f.repo, ["config", "--unset", "core.worktree"]);

    // .git as a symlink to a git directory elsewhere.
    const symlinked = path.join(f.base, "symlinked");
    git(f.base, ["clone", "-q", f.origin!, path.join(f.base, "real-clone")]);
    await mkdir(symlinked);
    await symlink(path.join(f.base, "real-clone", ".git"), path.join(symlinked, ".git"), "dir");
    git(symlinked, ["checkout", "-q", "-f", "main"]);
    await assert.rejects(
      f.tools.worktreeAdd({ cwd: symlinked, branch: "clero/sym", path: path.join(f.base, ".clero-worktrees", "symlinked", "sym"), fetch: false }),
      toolError("invalid_arguments")
    );

    assert.equal(existsSync(path.join(f.base, ".clero-worktrees")), false, "nothing was created");
    assert.equal(branchExists(f.repo, "clero/crafted"), false);
    assert.equal(f.approvals.requests.length, 0);
  } finally {
    await cleanup(f);
  }
});

test("10: from a folder that is a linked worktree, the managed directory is beside the main checkout and cwd maps from that folder", async () => {
  const f = await fixture({ allowed: (base) => [base] });
  try {
    const personal = path.join(f.base, "person-wt");
    git(f.repo, ["worktree", "add", "-q", "-b", "side", personal]);
    const target = path.join(f.managed, "lw");
    const result = await f.tools.worktreeAdd({ cwd: path.join(personal, "packages", "app"), branch: "clero/lw", path: target, fetch: false });
    assert.equal(result.created, true);
    assert.equal(result.path, target);
    assert.equal(result.root, f.repo);
    assert.equal(result.cwd, path.join(target, "packages", "app"));
    // A path beside the linked worktree is not the managed directory.
    await assert.rejects(
      f.tools.worktreeAdd({ cwd: personal, branch: "clero/beside", path: path.join(f.base, ".clero-worktrees", "person-wt", "x"), fetch: false }),
      toolError("invalid_arguments")
    );
    const listed = await f.tools.worktreeList({ cwd: personal });
    assert.equal(listed.managed_directory, f.managed);
    assert.equal(listed.root, f.repo);
    assert.equal((await f.tools.worktreeRemove({ cwd: personal, path: target })).removed, true);
  } finally {
    await cleanup(f);
  }
});

test("11: one worktree_add call has one overall deadline, and read-only commands a short bound", async () => {
  const f = await fixture();
  try {
    git(f.repo, ["config", "remote.origin.uploadpack", "sleep 20; git-upload-pack"]);
    const bounded = toolsFor(f, { worktreeAddTimeoutMs: 3000, fetchTimeoutMs: 60_000, gitKillGraceMs: 300 });
    const started = Date.now();
    await assert.rejects(
      bounded.worktreeAdd({ cwd: f.repo, branch: "clero/deadline", path: path.join(f.managed, "deadline") }),
      toolError("tool_failed", undefined, (details) => assert.equal(details.reason, "timed_out"))
    );
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 5000, `the whole call took ${elapsed} ms`);
    assert.equal(branchExists(f.repo, "clero/deadline"), false);
    git(f.repo, ["config", "--unset", "remote.origin.uploadpack"]);

    // A status that hangs (a slow clean filter) is stopped at the read bound.
    await commitFiles(f.repo, { ".gitattributes": "*.bin filter=slow\n", "big.bin": "data\n" }, "Filtered");
    git(f.repo, ["config", "filter.slow.smudge", "cat"]);
    git(f.repo, ["config", "filter.slow.clean", "cat"]);
    const target = path.join(f.managed, "slow-status");
    await f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/slow-status", path: target, fetch: false });
    git(f.repo, ["config", "filter.slow.clean", "sleep 20; cat"]);
    const later = new Date(Date.now() + 5000);
    await utimes(path.join(target, "big.bin"), later, later);
    const readBounded = toolsFor(f, { gitReadTimeoutMs: 1000, gitKillGraceMs: 300 });
    const removeStarted = Date.now();
    await assert.rejects(
      readBounded.worktreeRemove({ cwd: f.repo, path: target }),
      toolError("tool_failed", undefined, (details) => assert.equal(details.reason, "timed_out"))
    );
    assert.ok(Date.now() - removeStarted < 5000, `remove took ${Date.now() - removeStarted} ms`);
    assert.equal(existsSync(target), true);
  } finally {
    await cleanup(f);
  }
});

test("12: errors carry a reason code and a fixed sentence; raw git, hook and filter output only reaches the local log", async () => {
  const logged: Array<{ message: string; metadata?: Record<string, unknown> }> = [];
  const f = await fixture({ logger: { warn: (message, metadata) => logged.push({ message, metadata }) } });
  try {
    await commitFiles(f.repo, { ".gitattributes": "*.dat filter=leaky\n", "a.dat": "a\n" }, "Leaky filter");
    git(f.repo, ["config", "filter.leaky.smudge", `echo "SECRET-FILTER-OUTPUT ${f.base}" >&2; exit 1`]);
    git(f.repo, ["config", "filter.leaky.clean", "cat"]);
    git(f.repo, ["config", "filter.leaky.required", "true"]);
    const target = path.join(f.managed, "leaky");
    await assert.rejects(
      f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/leaky", path: target, fetch: false }),
      (error: unknown) => {
        const value = error as { errorCode?: string; message?: string; details?: JsonObject };
        assert.equal(value.errorCode, "tool_failed");
        assert.equal(value.details?.reason, "add_failed");
        assert.equal(value.message, "Git could not create the worktree of clero/leaky.");
        assert.doesNotMatch(JSON.stringify(value.details), /SECRET|\//);
        return true;
      }
    );
    assert.ok(logged.some((entry) => String(entry.metadata?.stderr ?? "").includes("SECRET-FILTER-OUTPUT")), "the raw text is logged locally");
    assert.equal(branchExists(f.repo, "clero/leaky"), false);
    assert.equal(existsSync(target), false);
  } finally {
    await cleanup(f);
  }
});

test("13: a start_point ahead of an existing branch or worktree fast-forwards it; diverged or dirty work is refused unchanged", async () => {
  const f = await fixture();
  try {
    const first = await peerCommit(f, "clero/x", { "one.txt": "1\n" });
    const target = path.join(f.managed, "x");
    const created = await f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/x", path: target, start_point: "origin/clero/x" });
    assert.equal(created.created, true);
    assert.equal(created.updated, false);
    assert.equal(created.base_commit, first);

    // (a) The local branch exists at the older commit (its worktree was removed); the other person pushed since.
    assert.equal((await f.tools.worktreeRemove({ cwd: f.repo, path: target })).removed, true);
    const second = await peerCommit(f, "clero/x", { "two.txt": "2\n" });
    const fromBranch = await f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/x", path: target, start_point: "origin/clero/x" });
    assert.equal(fromBranch.created, true);
    assert.equal(fromBranch.updated, true);
    assert.equal(fromBranch.base, "origin/clero/x");
    assert.equal(fromBranch.base_commit, second);
    assert.equal(git(target, ["rev-parse", "HEAD"]).trim(), second);

    // (b) The worktree exists, clean, at the older commit.
    const third = await peerCommit(f, "clero/x", { "three.txt": "3\n" });
    const fastForwarded = await f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/x", path: target, start_point: "origin/clero/x" });
    assert.equal(fastForwarded.created, false);
    assert.equal(fastForwarded.updated, true);
    assert.equal(fastForwarded.base_commit, third);
    assert.equal(git(target, ["rev-parse", "HEAD"]).trim(), third);
    assert.equal(git(target, ["status", "--porcelain"]), "");
    const same = await f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/x", path: target, start_point: "origin/clero/x" });
    assert.equal(same.updated, false);
    // A plain idempotent call without start_point.
    const plain = await f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/x", path: target });
    assert.equal(plain.created, false);
    assert.equal(plain.updated, false);

    // (c) The worktree has uncommitted changes.
    await peerCommit(f, "clero/x", { "four.txt": "4\n" });
    await writeFile(path.join(target, "local.txt"), "uncommitted\n");
    await assert.rejects(
      f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/x", path: target, start_point: "origin/clero/x" }),
      toolError("tool_failed", undefined, (details) => assert.equal(details.reason, "uncommitted"))
    );
    assert.equal(git(target, ["rev-parse", "HEAD"]).trim(), third);
    assert.equal(existsSync(path.join(target, "local.txt")), true);
    await rm(path.join(target, "local.txt"));

    // (d) The local branch has a commit of its own: diverged, in the worktree and as a free branch.
    git(target, ["commit", "-q", "--allow-empty", "-m", "Local only"]);
    const local = git(target, ["rev-parse", "HEAD"]).trim();
    await assert.rejects(
      f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/x", path: target, start_point: "origin/clero/x" }),
      toolError("tool_failed", undefined, (details) => assert.equal(details.reason, "diverged"))
    );
    assert.equal(git(target, ["rev-parse", "HEAD"]).trim(), local);
    assert.equal((await f.tools.worktreeRemove({ cwd: f.repo, path: target, force: true })).removed, true);
    await assert.rejects(
      f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/x", path: target, start_point: "origin/clero/x" }),
      toolError("tool_failed", undefined, (details) => assert.equal(details.reason, "diverged"))
    );
    assert.equal(git(f.repo, ["rev-parse", "clero/x"]).trim(), local, "the branch is unchanged");
    assert.equal(existsSync(target), false, "no worktree was created");
  } finally {
    await cleanup(f);
  }
});

// ---------------------------------------------------------------------------
// Fixes from the second review: forced removal of a detached HEAD, initialized
// submodules, cleanup after a failed add, and ignored files on a fast-forward.
// ---------------------------------------------------------------------------

test("14: a forced removal never leaves commits unreachable: a detached HEAD's commits are kept under refs/clero/removed/, and the approval says so", async () => {
  const f = await fixture();
  try {
    const detached = path.join(f.managed, "detached");
    await f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/detached", path: detached, fetch: false });
    git(detached, ["checkout", "-q", "--detach"]);
    await writeFile(path.join(detached, "work.txt"), "detached work\n");
    git(detached, ["add", "work.txt"]);
    git(detached, ["commit", "-q", "-m", "Detached work"]);
    const work = git(detached, ["rev-parse", "HEAD"]).trim();
    await writeFile(path.join(detached, "draft.txt"), "uncommitted\n");

    // Without force a detached HEAD with commits of its own is unpushed (and here also dirty).
    assert.deepEqual(await f.tools.worktreeRemove({ cwd: f.repo, path: detached }), {
      removed: false, reason: "uncommitted", uncommitted: true, unpushed: true
    });
    await rm(path.join(detached, "draft.txt"));
    assert.deepEqual(await f.tools.worktreeRemove({ cwd: f.repo, path: detached }), {
      removed: false, reason: "unpushed", uncommitted: false, unpushed: true
    });
    assert.equal(f.approvals.requests.length, 0);

    const savedRef = `refs/clero/removed/detached-${work.slice(0, 12)}`;
    assert.deepEqual(await f.tools.worktreeRemove({ cwd: f.repo, path: detached, force: true }), {
      removed: true, uncommitted: false, unpushed: true, saved_ref: savedRef
    });
    assert.equal(existsSync(detached), false);
    assert.equal(git(f.repo, ["rev-parse", savedRef]).trim(), work, "the commits are reachable from a named ref");
    assert.notEqual(git(f.repo, ["for-each-ref", "--contains", work]).trim(), "");
    const [request] = f.approvals.requests;
    assert.equal(request?.metadata?.saved_ref, savedRef);
    assert.match(String(request?.summary), new RegExp(`kept under ${savedRef}`));
    assert.doesNotMatch(String(request?.summary), /branch/);

    // On a branch, the branch keeps the commits and no extra ref is made; the approval names the branch.
    const ahead = path.join(f.managed, "ahead");
    await f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/ahead", path: ahead, fetch: false });
    await writeFile(path.join(ahead, "a.txt"), "a\n");
    git(ahead, ["add", "a.txt"]);
    git(ahead, ["commit", "-q", "-m", "Branch work"]);
    const branchWork = git(ahead, ["rev-parse", "HEAD"]).trim();
    assert.deepEqual(await f.tools.worktreeRemove({ cwd: f.repo, path: ahead, force: true }), {
      removed: true, uncommitted: false, unpushed: true
    });
    assert.equal(git(f.repo, ["rev-parse", "refs/heads/clero/ahead"]).trim(), branchWork);
    assert.match(String(f.approvals.requests[1]?.summary), /the branch clero\/ahead keeps its unpushed commits/);
    assert.equal(git(f.repo, ["for-each-ref", "refs/clero/removed/"]).trim().split("\n").length, 1, "only the detached HEAD got a ref");

    // A detached HEAD on a pushed commit has nothing to lose: removed without force.
    const pushedDetached = path.join(f.managed, "pushed-detached");
    await f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/pushed-detached", path: pushedDetached, fetch: false });
    git(pushedDetached, ["checkout", "-q", "--detach"]);
    assert.deepEqual(await f.tools.worktreeRemove({ cwd: f.repo, path: pushedDetached }), {
      removed: true, uncommitted: false, unpushed: false
    });

    // HEAD moves while the approval is pending: nothing is removed.
    const moving = path.join(f.managed, "moving");
    await f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/moving", path: moving, fetch: false });
    git(moving, ["checkout", "-q", "--detach"]);
    git(moving, ["commit", "-q", "--allow-empty", "-m", "First"]);
    const racing = new GitTools({
      workspacePolicy: new WorkspacePolicy({ allowedDirectories: [f.repo] }),
      approvalProvider: {
        async requestApproval() {
          git(moving, ["commit", "-q", "--allow-empty", "-m", "Made while the approval was pending"]);
          return { approved: true };
        }
      }
    });
    await assert.rejects(
      racing.worktreeRemove({ cwd: f.repo, path: moving, force: true }),
      toolError("tool_failed", /changed while/, (details) => assert.equal(details.reason, "changed"))
    );
    assert.equal(existsSync(moving), true);
  } finally {
    await cleanup(f);
  }
});

test("15: a clean, pushed worktree with an initialized submodule is refused with reason submodules; work inside the submodule counts; force says what goes", async () => {
  const f = await fixture();
  try {
    const subOrigin = path.join(f.base, "sub.git");
    const subWork = path.join(f.base, "sub-work");
    git(f.base, ["init", "-q", "--bare", "--initial-branch=main", subOrigin]);
    git(f.base, ["clone", "-q", subOrigin, subWork]);
    await commitFiles(subWork, { "lib.txt": "lib\n" }, "Library", false);
    git(subWork, ["push", "-q", "origin", "HEAD:refs/heads/main"]);
    git(f.repo, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", subOrigin, "lib/sub"]);
    git(f.repo, ["commit", "-q", "-m", "Add a submodule"]);
    git(f.repo, ["push", "-q"]);

    const target = path.join(f.managed, "with-sub");
    await f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/with-sub", path: target });
    git(target, ["-c", "protocol.file.allow=always", "submodule", "update", "-q", "--init"]);
    assert.equal(git(target, ["status", "--porcelain", "--ignore-submodules=none"]), "", "clean and pushed");

    assert.deepEqual(await f.tools.worktreeRemove({ cwd: f.repo, path: target }), {
      removed: false, reason: "submodules", uncommitted: false, unpushed: false
    });
    assert.equal(existsSync(path.join(target, "lib", "sub", "lib.txt")), true);

    // A commit inside the submodule is work (the superproject sees new commits there).
    git(path.join(target, "lib", "sub"), ["commit", "-q", "--allow-empty", "-m", "Submodule work"]);
    assert.equal((await f.tools.worktreeRemove({ cwd: f.repo, path: target })).reason, "uncommitted");
    git(path.join(target, "lib", "sub"), ["reset", "-q", "--hard", "HEAD~1"]);
    // Deinitialized but still holding the submodule's repository: still refused, as Git does.
    git(target, ["submodule", "deinit", "-q", "--all"]);
    assert.equal((await f.tools.worktreeRemove({ cwd: f.repo, path: target })).reason, "submodules");
    assert.equal(f.approvals.requests.length, 0);

    assert.deepEqual(await f.tools.worktreeRemove({ cwd: f.repo, path: target, force: true }), {
      removed: true, uncommitted: false, unpushed: false
    });
    assert.equal(existsSync(target), false);
    assert.match(String(f.approvals.requests[0]?.summary), /submodules are deleted with it/);
    assert.equal(f.approvals.requests[0]?.metadata?.submodules, true);
  } finally {
    await cleanup(f);
  }
});

test("16: a failed worktree_add removes only what it created: never files another process put in the target", { skip: process.platform === "win32" }, async () => {
  const f = await fixture();
  const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
  const shimDirectory = await mkdtemp(path.join(os.tmpdir(), "clero-git-shim-"));
  // Stands in for another process writing into the target between the tool's check and git, or for a git that fails after registering the worktree.
  await writeFile(path.join(shimDirectory, "git"), [
    "#!/bin/sh",
    "target=''; prev=''; add=0",
    "for a in \"$@\"; do",
    "  if [ \"$prev\" = worktree ] && [ \"$a\" = add ]; then add=1; fi",
    "  if [ \"$prev\" = -- ] && [ -z \"$target\" ]; then target=\"$a\"; fi",
    "  prev=\"$a\"",
    "done",
    "if [ \"$add\" = 1 ]; then",
    "  case \"$CLERO_TEST_SHIM\" in",
    "    populate) mkdir -p \"$target\"; echo theirs > \"$target/their-notes.txt\" ;;",
    "    fail-after) \"$CLERO_REAL_GIT\" \"$@\" || exit $?; exit 1 ;;",
    "    fail-after-foreign) \"$CLERO_REAL_GIT\" \"$@\" || exit $?; echo theirs > \"$target/their-notes.txt\"; exit 1 ;;",
    "  esac",
    "fi",
    "exec \"$CLERO_REAL_GIT\" \"$@\"",
    ""
  ].join("\n"));
  await chmod(path.join(shimDirectory, "git"), 0o755);
  const savedPath = process.env.PATH;
  process.env.PATH = `${shimDirectory}${path.delimiter}${savedPath ?? ""}`;
  process.env.CLERO_REAL_GIT = realGit;
  const occupied = (target: string) => toolError("tool_failed", /occupied/, (details) => {
    assert.equal(details.reason, "path_occupied");
    assert.equal(details.path, target);
  });
  try {
    // (a) The target appears, with someone's file, after the check: git refuses, and the file stays.
    process.env.CLERO_TEST_SHIM = "populate";
    const appeared = path.join(f.managed, "appeared");
    await assert.rejects(f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/appeared", path: appeared, fetch: false }), occupied(appeared));
    assert.equal(existsSync(path.join(appeared, "their-notes.txt")), true, "another process's file is kept");
    assert.equal(worktreePaths(f.repo).includes(appeared), false);
    assert.equal(branchExists(f.repo, "clero/appeared"), false);

    // (b) The same in an empty folder the tool was given.
    const given = path.join(f.managed, "given");
    await mkdir(given);
    await assert.rejects(f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/given", path: given, fetch: false }), occupied(given));
    assert.deepEqual(readdirSync(given), ["their-notes.txt"]);

    // (c) Git registered the worktree and checked it out, then failed: all of it was this call's, so all of it goes.
    process.env.CLERO_TEST_SHIM = "fail-after";
    const own = path.join(f.managed, "own");
    await assert.rejects(
      f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/own", path: own, fetch: false }),
      toolError("tool_failed", undefined, (details) => assert.equal(details.reason, "add_failed"))
    );
    assert.equal(existsSync(own), false);
    assert.equal(worktreePaths(f.repo).includes(own), false);
    assert.equal(branchExists(f.repo, "clero/own"), false);
    await mkdir(own);
    await assert.rejects(f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/own", path: own, fetch: false }), toolError("tool_failed"));
    assert.deepEqual(readdirSync(own), [], "the given empty folder is kept, emptied of the checkout");

    // (d) The same, but another file appeared in the checkout: the folder is left with it, and is no worktree.
    process.env.CLERO_TEST_SHIM = "fail-after-foreign";
    const mixed = path.join(f.managed, "mixed");
    await assert.rejects(f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/mixed", path: mixed, fetch: false }), occupied(mixed));
    assert.equal(existsSync(path.join(mixed, "their-notes.txt")), true);
    assert.equal(existsSync(path.join(mixed, ".git")), false, "the .git file this call made is removed");
    assert.equal(worktreePaths(f.repo).includes(mixed), false, "no worktree entry is left");
    assert.equal(branchExists(f.repo, "clero/mixed"), false);

    delete process.env.CLERO_TEST_SHIM;
    const retry = await f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/own", path: path.join(f.managed, "own-retry"), fetch: false });
    assert.equal(retry.created, true);
  } finally {
    process.env.PATH = savedPath;
    delete process.env.CLERO_TEST_SHIM;
    delete process.env.CLERO_REAL_GIT;
    await rm(shimDirectory, { recursive: true, force: true });
    await cleanup(f);
  }
});

test("17: moving an existing worktree forward never overwrites a git-ignored file; the refusal is ignored_would_be_overwritten", async () => {
  const f = await fixture();
  try {
    await commitFiles(f.repo, { ".gitignore": ".env\n" }, "Ignore .env");
    const target = path.join(f.managed, "env");
    await f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/env", path: target, fetch: false });
    const before = git(target, ["rev-parse", "HEAD"]).trim();
    await writeFile(path.join(target, ".env"), "SECRET=local\n");
    // The other person's newer work starts tracking .env.
    await peerCommit(f, "clero/env", { ".env": "SECRET=committed\n" }, async (peer) => writeFile(path.join(peer, ".gitignore"), ""));

    await assert.rejects(
      f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/env", path: target, start_point: "origin/clero/env" }),
      toolError("tool_failed", /ignore/, (details) => assert.equal(details.reason, "ignored_would_be_overwritten"))
    );
    assert.equal(git(target, ["rev-parse", "HEAD"]).trim(), before, "nothing moved");
    assert.equal(await readFile(path.join(target, ".env"), "utf8"), "SECRET=local\n", "the local .env is untouched");

    await rename(path.join(target, ".env"), path.join(f.base, "env-backup"));
    const moved = await f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/env", path: target, start_point: "origin/clero/env" });
    assert.equal(moved.updated, true);
  } finally {
    await cleanup(f);
  }
});

test("18: a forced removal reads again what the approval covered: files written, edits to a dirty file and a submodule initialized while it waits stop it", async () => {
  const f = await fixture();
  /** GitTools whose approval runs `meanwhile` before it answers yes, as if the person worked while the dialog was open. */
  const pendingWhile = (meanwhile: () => Promise<void> | void) => new GitTools({
    workspacePolicy: new WorkspacePolicy({ allowedDirectories: [f.repo] }),
    approvalProvider: { async requestApproval() { await meanwhile(); return { approved: true }; } }
  });
  const changed = (target: string) => toolError("tool_failed", /changed while/, (details) => {
    assert.equal(details.reason, "changed");
    assert.equal(details.path, target);
  });
  try {
    // (a) Dirty at the start (an untracked draft); a new file is written while the approval waits.
    const newFile = path.join(f.managed, "new-file");
    await f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/new-file", path: newFile, fetch: false });
    await writeFile(path.join(newFile, "draft.txt"), "draft\n");
    await assert.rejects(
      pendingWhile(() => writeFile(path.join(newFile, "later.txt"), "written while waiting\n"))
        .worktreeRemove({ cwd: f.repo, path: newFile, force: true }),
      changed(newFile)
    );
    assert.equal(await readFile(path.join(newFile, "later.txt"), "utf8"), "written while waiting\n");

    // (b) A tracked file already modified at the start is edited again: git status reads the same, the work is not.
    const edited = path.join(f.managed, "edited");
    await f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/edited", path: edited, fetch: false });
    await writeFile(path.join(edited, "README.md"), "# Test\nfirst edit\n");
    await assert.rejects(
      pendingWhile(() => writeFile(path.join(edited, "README.md"), "# Test\nfirst edit\nsecond edit, made while waiting\n"))
        .worktreeRemove({ cwd: f.repo, path: edited, force: true }),
      changed(edited)
    );
    assert.match(await readFile(path.join(edited, "README.md"), "utf8"), /second edit/);

    // (c) Dirty at the start, and the change is undone while waiting: what is there now is not what was shown either.
    const undone = path.join(f.managed, "undone");
    await f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/undone", path: undone, fetch: false });
    await writeFile(path.join(undone, "draft.txt"), "draft\n");
    await assert.rejects(
      pendingWhile(() => rm(path.join(undone, "draft.txt"))).worktreeRemove({ cwd: f.repo, path: undone, force: true }),
      changed(undone)
    );
    assert.equal(existsSync(undone), true);

    // (d) Nothing happens while waiting: the forced removal goes ahead, dirty as it was shown.
    assert.deepEqual(await pendingWhile(() => undefined).worktreeRemove({ cwd: f.repo, path: newFile, force: true }), {
      removed: true, uncommitted: true, unpushed: false
    });
    assert.equal(existsSync(newFile), false);

    // (e) Clean and pushed, with a submodule that is not initialized; it is initialized while waiting.
    const subOrigin = path.join(f.base, "sub.git");
    const subWork = path.join(f.base, "sub-work");
    git(f.base, ["init", "-q", "--bare", "--initial-branch=main", subOrigin]);
    git(f.base, ["clone", "-q", subOrigin, subWork]);
    await commitFiles(subWork, { "lib.txt": "lib\n" }, "Library", false);
    git(subWork, ["push", "-q", "origin", "HEAD:refs/heads/main"]);
    git(f.repo, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", subOrigin, "lib/sub"]);
    git(f.repo, ["commit", "-q", "-m", "Add a submodule"]);
    git(f.repo, ["push", "-q"]);
    const withSub = path.join(f.managed, "late-sub");
    await f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/late-sub", path: withSub });
    await assert.rejects(
      pendingWhile(() => { git(withSub, ["-c", "protocol.file.allow=always", "submodule", "update", "-q", "--init"]); })
        .worktreeRemove({ cwd: f.repo, path: withSub, force: true }),
      changed(withSub)
    );
    assert.equal(existsSync(path.join(withSub, "lib", "sub", "lib.txt")), true, "the submodule initialized meanwhile is kept");
  } finally {
    await cleanup(f);
  }
});

test("19: a failed worktree_add keeps a tracked file whose content is not what Git wrote", { skip: process.platform === "win32" }, async () => {
  const f = await fixture();
  const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
  const shimDirectory = await mkdtemp(path.join(os.tmpdir(), "clero-git-shim-"));
  // Git checks the worktree out, another process then writes into one of its tracked files (or replaces it), and git fails.
  await writeFile(path.join(shimDirectory, "git"), [
    "#!/bin/sh",
    "target=''; prev=''; add=0",
    "for a in \"$@\"; do",
    "  if [ \"$prev\" = worktree ] && [ \"$a\" = add ]; then add=1; fi",
    "  if [ \"$prev\" = -- ] && [ -z \"$target\" ]; then target=\"$a\"; fi",
    "  prev=\"$a\"",
    "done",
    "if [ \"$add\" = 1 ]; then",
    "  case \"$CLERO_TEST_SHIM\" in",
    "    overwrite) \"$CLERO_REAL_GIT\" \"$@\" || exit $?; echo 'their edit' > \"$target/README.md\"; exit 1 ;;",
    "    replace) \"$CLERO_REAL_GIT\" \"$@\" || exit $?; rm \"$target/packages/app/index.ts\"; echo 'their file' > \"$target/packages/app/index.ts\"; exit 1 ;;",
    "    fail-after) \"$CLERO_REAL_GIT\" \"$@\" || exit $?; exit 1 ;;",
    "  esac",
    "fi",
    "exec \"$CLERO_REAL_GIT\" \"$@\"",
    ""
  ].join("\n"));
  await chmod(path.join(shimDirectory, "git"), 0o755);
  const savedPath = process.env.PATH;
  process.env.PATH = `${shimDirectory}${path.delimiter}${savedPath ?? ""}`;
  process.env.CLERO_REAL_GIT = realGit;
  const kept = (target: string) => toolError("tool_failed", /occupied/, (details) => {
    assert.equal(details.reason, "path_occupied");
    assert.equal(details.path, target);
  });
  try {
    // (a) A tracked file overwritten in place.
    process.env.CLERO_TEST_SHIM = "overwrite";
    const overwritten = path.join(f.managed, "overwritten");
    await assert.rejects(f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/overwritten", path: overwritten, fetch: false }), kept(overwritten));
    assert.equal(await readFile(path.join(overwritten, "README.md"), "utf8"), "their edit\n", "their edit is kept");
    assert.equal(worktreePaths(f.repo).includes(overwritten), false, "no worktree entry is left");
    assert.equal(branchExists(f.repo, "clero/overwritten"), false);

    // (b) A tracked file replaced by another file of the same kind.
    process.env.CLERO_TEST_SHIM = "replace";
    const replaced = path.join(f.managed, "replaced");
    await assert.rejects(f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/replaced", path: replaced, fetch: false }), kept(replaced));
    assert.equal(await readFile(path.join(replaced, "packages", "app", "index.ts"), "utf8"), "their file\n");

    // (c) Content exactly as Git wrote it, line endings converted on checkout and a symbolic link included: all of it goes.
    await symlink("README.md", path.join(f.repo, "readme-link"));
    await commitFiles(f.repo, { ".gitattributes": "*.txt text eol=crlf\n", "notes.txt": "one\ntwo\n" }, "CRLF notes and a link");
    process.env.CLERO_TEST_SHIM = "fail-after";
    const own = path.join(f.managed, "own-crlf");
    await assert.rejects(
      f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/own-crlf", path: own, fetch: false }),
      toolError("tool_failed", undefined, (details) => assert.equal(details.reason, "add_failed"))
    );
    assert.equal(existsSync(own), false);
  } finally {
    process.env.PATH = savedPath;
    delete process.env.CLERO_TEST_SHIM;
    delete process.env.CLERO_REAL_GIT;
    await rm(shimDirectory, { recursive: true, force: true });
    await cleanup(f);
  }
});

test("20: start points that depend on the checkout resolve in the caller's linked worktree", async () => {
  const withRemote = await fixture({ allowed: (base) => [base] });
  const withoutRemote = await fixture({ remote: false, allowed: (base) => [base] });
  try {
    // HEAD of a linked worktree that is ahead of the main checkout.
    const personal = path.join(withRemote.base, "person-wt");
    git(withRemote.repo, ["worktree", "add", "-q", "-b", "side", personal]);
    const sideCommit = await commitFiles(personal, { "side.txt": "side\n" }, "Side work", false);
    const mainCommit = git(withRemote.repo, ["rev-parse", "HEAD"]).trim();
    assert.notEqual(sideCommit, mainCommit);
    const fromHead = await withRemote.tools.worktreeAdd({
      cwd: path.join(personal, "packages", "app"), branch: "clero/from-head", path: path.join(withRemote.managed, "from-head"), start_point: "HEAD", fetch: false
    });
    assert.equal(fromHead.base_commit, sideCommit, "HEAD is the caller's checkout's HEAD");
    assert.equal(git(String(fromHead.path), ["rev-parse", "HEAD"]).trim(), sideCommit);
    // Another checkout-relative form.
    const fromParent = await withRemote.tools.worktreeAdd({
      cwd: personal, branch: "clero/from-parent", path: path.join(withRemote.managed, "from-parent"), start_point: "HEAD~0", fetch: false
    });
    assert.equal(fromParent.base_commit, sideCommit);
    // A branch name means the same from every checkout.
    const fromMain = await withRemote.tools.worktreeAdd({
      cwd: personal, branch: "clero/from-main", path: path.join(withRemote.managed, "from-main"), start_point: "main", fetch: false
    });
    assert.equal(fromMain.base_commit, mainCommit);

    // No remote and no start_point: the fallback is the caller's checkout, not the main one.
    const other = path.join(withoutRemote.base, "person-wt");
    git(withoutRemote.repo, ["worktree", "add", "-q", "-b", "side", other]);
    const otherCommit = await commitFiles(other, { "side.txt": "side\n" }, "Side work", false);
    const fallback = await withoutRemote.tools.worktreeAdd({
      cwd: other, branch: "clero/fallback", path: path.join(withoutRemote.managed, "fallback"), fetch: false
    });
    assert.equal(fallback.base, "side");
    assert.equal(fallback.base_commit, otherCommit);
    // And from the main checkout it is still the main checkout's HEAD.
    const fromRoot = await withoutRemote.tools.worktreeAdd({
      cwd: withoutRemote.repo, branch: "clero/fallback-root", path: path.join(withoutRemote.managed, "fallback-root"), fetch: false
    });
    assert.equal(fromRoot.base, "main");
    assert.equal(fromRoot.base_commit, git(withoutRemote.repo, ["rev-parse", "HEAD"]).trim());
  } finally {
    await cleanup(withRemote);
    await cleanup(withoutRemote);
  }
});

test("21: dropping the stale entry of a missing worktree keeps its detached commits under refs/clero/removed/", async () => {
  const f = await fixture();
  // Unreachable objects are pruned at once, as an aggressive gc would.
  const collectGarbage = () => git(f.repo, ["-c", "gc.reflogExpire=now", "-c", "gc.reflogExpireUnreachable=now", "gc", "-q", "--prune=now"]);
  const lostDetachedWork = async (name: string) => {
    const target = path.join(f.managed, name);
    await f.tools.worktreeAdd({ cwd: f.repo, branch: `clero/${name}`, path: target, fetch: false });
    git(target, ["checkout", "-q", "--detach"]);
    await writeFile(path.join(target, "work.txt"), `${name}\n`);
    git(target, ["add", "work.txt"]);
    git(target, ["commit", "-q", "-m", `Detached work in ${name}`]);
    const work = git(target, ["rev-parse", "HEAD"]).trim();
    // Only this worktree's HEAD holds the commit; then its folder disappears.
    assert.equal(readFileSync(path.join(f.repo, ".git", "worktrees", name, "HEAD"), "utf8").trim(), work);
    await rm(target, { recursive: true, force: true });
    return { target, work, savedRef: `refs/clero/removed/${name}-${work.slice(0, 12)}` };
  };
  try {
    // worktree_remove of a worktree whose folder is gone.
    const removed = await lostDetachedWork("lost-remove");
    const removal = await f.tools.worktreeRemove({ cwd: f.repo, path: removed.target });
    assert.equal(worktreePaths(f.repo).includes(removed.target), false, "the stale entry is dropped");
    collectGarbage();
    assert.equal(gitStatus(f.repo, ["cat-file", "-e", `${removed.work}^{commit}`]), 0, "the detached commit survives gc");
    assert.equal(git(f.repo, ["rev-parse", removed.savedRef]).trim(), removed.work);
    assert.deepEqual(removal, { removed: false, reason: "missing", uncommitted: false, unpushed: false, saved_ref: removed.savedRef });

    // worktree_add at the path of a worktree whose folder is gone.
    const replaced = await lostDetachedWork("lost-add");
    const added = await f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/lost-add", path: replaced.target, fetch: false });
    assert.equal(added.created, true);
    collectGarbage();
    assert.equal(gitStatus(f.repo, ["cat-file", "-e", `${replaced.work}^{commit}`]), 0, "the detached commit survives gc");
    assert.equal(git(f.repo, ["rev-parse", replaced.savedRef]).trim(), replaced.work);
    assert.equal(added.saved_ref, replaced.savedRef);

    // Nothing to keep: a stale entry on a branch, or a detached HEAD on a commit a branch holds.
    const onBranch = path.join(f.managed, "lost-branch");
    await f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/lost-branch", path: onBranch, fetch: false });
    await rm(onBranch, { recursive: true, force: true });
    const pushedDetached = path.join(f.managed, "lost-pushed");
    await f.tools.worktreeAdd({ cwd: f.repo, branch: "clero/lost-pushed", path: pushedDetached, fetch: false });
    git(pushedDetached, ["checkout", "-q", "--detach"]);
    await rm(pushedDetached, { recursive: true, force: true });
    for (const target of [onBranch, pushedDetached]) {
      assert.deepEqual(await f.tools.worktreeRemove({ cwd: f.repo, path: target }), {
        removed: false, reason: "missing", uncommitted: false, unpushed: false
      });
    }
    assert.deepEqual(git(f.repo, ["for-each-ref", "--format=%(refname)", "refs/clero/removed/"]).trim().split("\n").sort(), [replaced.savedRef, removed.savedRef].sort());
  } finally {
    await cleanup(f);
  }
});
