import { execFile } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { readdir, readFile, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const maxFiles = 48;
const maxBytes = 256 * 1024;
const active = new Set<TurnChanges>();

type Baseline = { root: string; head: string; branch: string; checkout: string; dirty: Set<string> };
type FileChange = { path: string; added: number; removed: number; patch?: string };
type Repository = { name: string; branch: string; files: FileChange[] };
export type ChangeReport = { repositories: Repository[]; partial: boolean };
type EditEvent = {
  actions?: { kind: string; phase: string; success?: boolean; detail?: string }[];
  data?: { item?: unknown };
};

function within(root: string, file: string) {
  const relative = path.relative(root, file);
  return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}

async function git(cwd: string, ...args: string[]) {
  const { stdout } = await run("git", ["--no-optional-locks", "--literal-pathspecs", "-c", "core.fsmonitor=false", ...args], {
    cwd, timeout: 1200, windowsHide: true, maxBuffer: 1024 * 1024, encoding: "utf8",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1" }
  });
  if (stdout.includes("\uFFFD")) throw new Error("Non UTF-8 git output");
  return stdout;
}

// Compare the full ref, not its tip: a commit on the same branch is valid.
// A detached checkout has no stable ref, so only the original commit qualifies.
async function checkoutAt(root: string) {
  const [head, ref] = (await git(root, "rev-parse", "HEAD", "--symbolic-full-name", "HEAD")).trim().split("\n");
  if (!head || !ref) throw new Error("Unknown checkout");
  if (ref === "HEAD") return { head, checkout: head, branch: head.slice(0, 8) };
  if (!ref.startsWith("refs/heads/")) throw new Error("Unknown branch");
  return { head, checkout: ref, branch: ref.slice("refs/heads/".length) };
}

async function checkCheckout(repo: Baseline) {
  if ((await checkoutAt(repo.root)).checkout !== repo.checkout) throw new Error("Checkout changed");
}

// Store paths, never copies of unrelated user edits. Include ignored paths so
// staging an existing ignored file later cannot make it look like a new file.
async function baseline(directory: string): Promise<Baseline> {
  const root = await realpath((await git(directory, "rev-parse", "--show-toplevel")).trimEnd());
  const initial = await checkoutAt(root);
  const status = await git(root, "status", "--porcelain=v1", "-z", "--no-renames",
    "--untracked-files=normal", "--ignored=matching", "--ignore-submodules=all");
  const dirty = new Set(status.split("\0").filter(Boolean).map(entry => entry.slice(3).replace(/\/$/, "")));
  const repo = { root, dirty, ...initial };
  await checkCheckout(repo);
  return repo;
}

async function discover(cwd: string, allowed: string[]) {
  const candidates = new Set([cwd]);
  const roots = [...new Set([cwd, ...allowed])].filter(dir => dir !== os.homedir() && dir !== path.parse(dir).root);
  // A project may be a folder containing several checkouts, including linked
  // worktrees (.git files). Never recursively scan a user's disk.
  for (const dir of roots.slice(0, 8)) {
    try {
      const entries = await readdir(dir, { withFileTypes: true });
      if (entries.some(entry => entry.name === ".git")) candidates.add(dir);
      if (dir !== cwd && candidates.has(dir)) continue;
      for (const entry of entries.slice(0, 128)) {
        if (!entry.isDirectory() || entry.name.startsWith(".") || entry.name === "node_modules") continue;
        const child = path.join(dir, entry.name);
        if (lstatSync(path.join(child, ".git"), { throwIfNoEntry: false })) candidates.add(child);
        if (candidates.size >= 12) break;
      }
    } catch { /* Unavailable workspace. */ }
  }
  const repos = await Promise.all([...candidates].slice(0, 12).map(dir => baseline(dir).catch(() => undefined)));
  return repos.filter((repo): repo is Baseline => !!repo).sort((a, b) => b.root.length - a.root.length);
}

function fileStamp(file: string): string {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return "deleted";
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxBytes || realpathSync(file) !== file) {
    throw new Error("Not a reviewable file");
  }
  return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(":");
}

async function change(repo: Baseline, file: string, stamp: string): Promise<FileChange | undefined> {
  const name = path.relative(repo.root, file).split(path.sep).join("/");
  if (!name || name.length > 512 || /[\x00-\x1f\\]/.test(name)
    || /(^|\/)(\.git|\.env(?:\..*)?|\.npmrc|\.netrc|\.pypirc|id_rsa|id_ed25519|credentials(?:\.json)?|[^/]+\.(pem|p12|key))($|\/)/i.test(name)) {
    throw new Error("Excluded path");
  }
  let prefix = "";
  for (const part of name.split("/")) {
    prefix = prefix ? prefix + "/" + part : part;
    if (repo.dirty.has(prefix)) throw new Error("Pre-existing edits");
  }
  if (stamp !== fileStamp(file) || await realpath(path.dirname(file)) !== path.dirname(file)
    || await realpath((await git(path.dirname(file), "rev-parse", "--show-toplevel")).trimEnd()) !== repo.root) {
    throw new Error("Worktree changed");
  }
  const previous = await git(repo.root, "ls-tree", "-z", repo.head, "--", name);
  let patch: string;
  if (previous) {
    if (!/^100(644|755) blob /.test(previous)) throw new Error("Non-regular file");
    const diff = await git(repo.root, "diff", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames",
      "--unified=0", "--no-relative", repo.head, "--", name);
    if (!diff) return;
    const start = diff.indexOf("\n@@ ");
    if (start < 0) throw new Error("No text hunks");
    patch = diff.slice(start + 1).replace(/^(@@ .*? @@).*$/gm, "$1").replace(/\n$/, "");
  } else {
    if (stamp === "deleted") return;
    if (await git(repo.root, "ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--", name)) {
      throw new Error("Ignored file");
    }
    const content = new TextDecoder("utf-8", { fatal: true }).decode(await readFile(file));
    if (!content || content.includes("\0")) throw new Error("No text");
    const lines = content.replace(/\n$/, "").split("\n");
    patch = "@@ -0,0 +1," + lines.length + " @@\n+" + lines.join("\n+");
  }
  if (fileStamp(file) !== stamp || patch.includes("\0")) throw new Error("Unstable file");
  const added = patch.match(/^\+/gm)?.length ?? 0;
  const removed = patch.match(/^-/gm)?.length ?? 0;
  if (added + removed) return { path: name, added, removed, patch };
}

// Only successful, structured file actions qualify. Never infer authorship
// from a shell command, the whole workspace diff, or the bounded event tail.
export class TurnChanges {
  private cwd = "";
  private allowed: string[] = [];
  private repos: Baseline[] = [];
  private claims = new Set<string>();
  private conflicts = new Set<string>();
  private edits = new Map<string, string>();
  private partial = false;

  static async prepare(cwd: string, allowed: string[]) {
    const tracker = new TurnChanges();
    tracker.cwd = cwd;
    // Also consider adjacent checkouts when the parent is in the permitted workspace.
    const parent = path.dirname(cwd);
    const roots = allowed.some(root => within(root, parent)) ? [parent, ...allowed] : allowed;
    tracker.allowed = [cwd, ...roots.filter(dir => dir !== path.parse(dir).root && dir !== os.homedir())];
    tracker.repos = await discover(cwd, tracker.allowed).catch(() => []);
    return tracker;
  }

  start() {
    // A peer can finish before this harness emits its own first file event.
    for (const peer of active) {
      for (const file of peer.claims) this.conflicts.add(file);
    }
    active.add(this);
  }

  observe(event: EditEvent) {
    for (const action of event.actions ?? []) {
      if (action.kind !== "file_change") continue;
      const item = event.data?.item as { changes?: { path?: string }[] } | undefined;
      const paths = Array.isArray(item?.changes) ? item.changes.map(entry => entry?.path) : [action.detail];
      for (const name of paths) {
        if (typeof name !== "string" || !name || name.endsWith("…") || name.includes("\0")) {
          this.partial = true;
          continue;
        }
        const file = path.resolve(this.cwd, name);
        if (!this.allowed.some(root => within(root, file)) || (!this.claims.has(file) && this.claims.size >= maxFiles)) {
          this.partial = true;
          continue;
        }
        this.claims.add(file);
        for (const other of active) {
          if (other === this) continue;
          other.conflicts.add(file);
          if (other.claims.has(file)) this.conflicts.add(file);
        }
        if (action.phase === "completed" && action.success === true) {
          try { this.edits.set(file, fileStamp(file)); } catch { this.partial = true; }
        }
      }
    }
  }

  async finish(): Promise<ChangeReport | undefined> {
    const groups = new Map<Baseline, Repository>();
    let remaining = 48 * 1024;
    const deadline = Date.now() + 2500;
    try {
      for (const [file, stamp] of this.edits) {
        const repo = this.repos.find(candidate => within(candidate.root, file));
        if (!repo || this.conflicts.has(file) || Date.now() > deadline) {
          this.partial = true;
          continue;
        }
        try {
          if (!groups.has(repo)) await checkCheckout(repo);
          const entry = await change(repo, file, stamp);
          if (!entry) continue;
          const bytes = Buffer.byteLength(entry.patch ?? "");
          if (bytes > Math.min(remaining, 16 * 1024)
            || /-----BEGIN [^\n]*PRIVATE KEY-----|(?:password|api[_-]?key|secret|access[_-]?token)["']?\s*[:=]/i.test(entry.patch ?? "")) delete entry.patch;
          else remaining -= bytes;
          const group = groups.get(repo) ?? { name: path.basename(repo.root), branch: repo.branch, files: [] };
          group.files.push(entry);
          groups.set(repo, group);
        } catch { this.partial = true; }
      }
      // Discard the entire repository if it changed while collecting hunks.
      await Promise.all([...groups.keys()].map(async repo => {
        try {
          await checkCheckout(repo);
        } catch {
          groups.delete(repo);
          this.partial = true;
        }
      }));
      if (groups.size) return { repositories: [...groups.values()], partial: this.partial };
    } finally {
      active.delete(this);
    }
  }
}
