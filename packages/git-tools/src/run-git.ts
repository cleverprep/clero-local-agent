import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";

export type GitCommandResult = {
  exit_code: number;
  stdout: string;
  stderr: string;
  timed_out?: boolean;
};

export type RunGitOptions = {
  /** Stop the command (and every process it started) after this many milliseconds. */
  timeoutMs?: number;
  /**
   * After the timeout git first gets SIGTERM, so it can remove its lock files;
   * whatever is still running this many milliseconds later gets SIGKILL.
   */
  killGraceMs?: number;
  /** Extra environment variables for this command. */
  env?: Record<string, string>;
};

/** Upper bound for a fetch (git.fetch and the fetch inside git.worktree_add). */
export const GIT_NETWORK_TIMEOUT_MS = 60_000;
/** Upper bound for push and pull, which may transfer more data than a fetch. */
export const GIT_TRANSFER_TIMEOUT_MS = 300_000;
/** Upper bound for one whole git.worktree_add call: fetch, checkout (LFS filters may reach the network) and checks. */
export const GIT_WORKTREE_ADD_TIMEOUT_MS = 180_000;
/** Upper bound for a commit, whose hooks may run linters or tests. */
export const GIT_COMMIT_TIMEOUT_MS = 600_000;
/** Safety bound for every other git command, which should be local and quick. */
export const GIT_LOCAL_TIMEOUT_MS = 300_000;
/** Bound for the read-only local commands of the worktree tools (rev-parse, worktree list, status). */
export const GIT_READ_TIMEOUT_MS = 30_000;
/** Time git gets between SIGTERM and SIGKILL after a timeout. */
export const GIT_KILL_GRACE_MS = 2_000;

/**
 * Settings that keep git from ever asking for credentials or a host-key answer:
 * no terminal prompt, no askpass helper (an empty GIT_ASKPASS stops git from
 * falling back to core.askPass or SSH_ASKPASS), and no Git Credential Manager UI.
 * Credential helpers that answer without asking (keychains, stored tokens) still work.
 */
const NO_PROMPT_ENVIRONMENT: Record<string, string> = {
  GIT_TERMINAL_PROMPT: "0",
  GIT_ASKPASS: "",
  SSH_ASKPASS: "",
  SSH_ASKPASS_REQUIRE: "never",
  GCM_INTERACTIVE: "never"
};

/**
 * Variables that point git at another repository, index or object store than
 * the one cwd belongs to. A daemon started from a git hook or a shell that set
 * them must not carry them into the commands it runs.
 */
const REPOSITORY_STEERING_VARIABLES = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_NAMESPACE",
  "GIT_PREFIX",
  "GIT_QUARANTINE_PATH"
];

export function gitEnvironment(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = { ...base, ...NO_PROMPT_ENVIRONMENT };
  for (const name of REPOSITORY_STEERING_VARIABLES) {
    delete environment[name];
  }
  return environment;
}

export async function runGit(
  cwd: string,
  args: string[],
  options: RunGitOptions = {}
): Promise<GitCommandResult> {
  const timeoutMs = Math.max(1, options.timeoutMs ?? GIT_LOCAL_TIMEOUT_MS);
  const killGraceMs = Math.max(0, options.killGraceMs ?? GIT_KILL_GRACE_MS);
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawn("git", ["-c", "core.askPass=", ...args], {
        cwd,
        env: options.env ? { ...gitEnvironment(), ...options.env } : gitEnvironment(),
        stdio: ["ignore", "pipe", "pipe"],
        // A process group of its own lets a timeout stop the helpers git starts
        // (ssh, git-remote-https, hooks, filters), and no controlling terminal means ssh cannot prompt.
        detached: process.platform !== "win32",
        windowsHide: true
      });
    } catch (error) {
      resolve({
        exit_code: -1,
        stdout: "",
        stderr: `${error instanceof Error ? error.message : String(error)}\n`
      });
      return;
    }
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    let exited = false;
    let forceTimer: NodeJS.Timeout | undefined;
    let giveUpTimer: NodeJS.Timeout | undefined;
    const finish = (result: GitCommandResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (forceTimer) clearTimeout(forceTimer);
      if (giveUpTimer) clearTimeout(giveUpTimer);
      resolve(result);
    };
    const timedOutResult = (): GitCommandResult => ({
      exit_code: -1,
      stdout,
      stderr: `${stderr}git ${args[0] ?? ""} timed out after ${Math.round(timeoutMs / 1000)} s and was stopped.\n`,
      timed_out: true
    });
    const timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      // SIGTERM first: git removes its lock files (index.lock, ref locks) on a
      // catchable signal. Whatever ignores it is killed after the grace period.
      signalProcessTree(child, "SIGTERM");
      forceTimer = setTimeout(() => {
        signalProcessTree(child, "SIGKILL");
        child.stdout?.destroy();
        child.stderr?.destroy();
        // The result waits for git itself to exit (so the caller can inspect
        // what it left behind), but never forever.
        giveUpTimer = setTimeout(() => finish(timedOutResult()), 1_000);
      }, killGraceMs);
    }, timeoutMs);
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("exit", () => {
      exited = true;
      if (timedOut) {
        // Helpers in the group may still hold the pipes; stop them too.
        signalProcessTree(child, "SIGKILL");
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish(timedOutResult());
      }
    });
    child.on("close", (code) => {
      finish(timedOut ? timedOutResult() : { exit_code: code ?? -1, stdout, stderr });
    });
    child.on("error", (error) => {
      if (timedOut && !exited) return;
      finish({ exit_code: -1, stdout, stderr: `${stderr}${error.message}\n` });
    });
  });
}

function signalProcessTree(child: ChildProcess, signal: "SIGTERM" | "SIGKILL"): void {
  const pid = child.pid;
  if (!pid) return;
  if (process.platform === "win32") {
    const systemRoot = process.env.SystemRoot?.trim();
    const taskkill = systemRoot ? path.win32.join(systemRoot, "System32", "taskkill.exe") : "taskkill.exe";
    // Without /F taskkill asks the processes to close; /F terminates them.
    const killArgs = signal === "SIGKILL" ? ["/PID", String(pid), "/T", "/F"] : ["/PID", String(pid), "/T"];
    try {
      const killer = spawn(taskkill, killArgs, { stdio: "ignore", windowsHide: true });
      killer.once("error", () => signalDirectly(child, signal));
    } catch {
      signalDirectly(child, signal);
    }
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    signalDirectly(child, signal);
  }
}

function signalDirectly(child: ChildProcess, signal: "SIGTERM" | "SIGKILL"): void {
  try {
    child.kill(signal);
  } catch {
    // The process already exited.
  }
}
