import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { accessSync, constants as fsConstants, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/*
 * Where a coding harness is looked for, and the PATH a harness process gets.
 *
 * An app opened from the macOS Finder or Dock (and a service started by
 * launchd or systemd) does not inherit the PATH of the person's terminal, so
 * a harness installed in ~/.local/bin, Homebrew, npm's global folder and the
 * like is not on this process's own PATH. The search path for a bare harness
 * name is therefore, in this order and without duplicates:
 *
 *   1. the absolute entries of this process's PATH;
 *   2. the absolute entries of the person's login-shell PATH, read once when
 *      the daemon starts and again on every harness detection (see
 *      refreshLoginShellPath; not on Windows);
 *   3. the well-known install folders that exist (wellKnownHarnessDirectories);
 *   4. on macOS, the folders of desktop apps that bundle a harness CLI and
 *      exist (appBundleHarnessDirectories): last, so a CLI the person
 *      installed themselves wins.
 *
 * A relative or empty entry (the current folder) is never part of it. Every
 * place that starts a harness (detection's probes, a task, a follow-up, open
 * in app) looks the name up in that order and gives the process a PATH with
 * its original entries first and the added folders of 2 and 3 after them, so
 * the harness's own needs (`node` for an npm-installed CLI, `git`) resolve
 * too. An app bundle's folder is never put on a PATH (it holds the app's own
 * helper programs): a harness found there is started by its absolute path
 * (harnessSpawnCommand in index.ts).
 */

export type HarnessSearchPathOptions = {
  /** Default: this process's platform. */
  platform?: NodeJS.Platform;
  /** The person's home folder (default: HOME / USERPROFILE of the environment, else os.homedir()). */
  homeDirectory?: string | null;
  /** The login shell's PATH entries (default: the last successful refreshLoginShellPath read). */
  loginShellPath?: readonly string[] | null;
  /** Whether a folder exists (default: the file system). */
  isDirectory?: (directory: string) => boolean;
};

/**
 * The folders the documented installers of the supported harnesses (and the
 * Node version managers their npm packages are installed with) put
 * executables in, whether or not they exist:
 *
 * macOS and Linux: ~/.local/bin (Claude Code's and Codex's own installers),
 * /opt/homebrew/bin and /usr/local/bin (Homebrew; npm's global folder for the
 * official Node installer and Homebrew's Node), npm's global folder from
 * NPM_CONFIG_PREFIX and the common user prefix ~/.npm-global/bin, ~/.bun/bin
 * and ~/.volta/bin; then the folders the desktop host's own pre-start check
 * also accepts: ~/.codex/bin, ~/.gemini/antigravity-cli/bin and ~/.cursor/bin.
 *
 * Windows: %USERPROFILE%\.local\bin (Claude Code's installer),
 * %LOCALAPPDATA%\Programs\OpenAI\Codex\bin (Codex's installer),
 * %LOCALAPPDATA%\Microsoft\WinGet\Links (WinGet), %APPDATA%\npm (npm's default
 * global folder) and NPM_CONFIG_PREFIX, %USERPROFILE%\.bun\bin and
 * %LOCALAPPDATA%\Volta\bin; then, as the host's check, %USERPROFILE%\.npm-global\bin,
 * \.codex\bin, \.gemini\antigravity-cli\bin and \.cursor\bin.
 *
 * Only absolute folders are returned; a relative environment value is ignored.
 */
export function wellKnownHarnessDirectories(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  homeDirectory: string | null
): string[] {
  const windows = platform === "win32";
  const paths = windows ? path.win32 : path.posix;
  const absolute = (value: string | undefined | null): string | null => {
    const trimmed = value?.trim().replace(/^"(.*)"$/, "$1");
    return trimmed && paths.isAbsolute(trimmed) ? trimmed : null;
  };
  const home = absolute(homeDirectory);
  const npmPrefix = absolute(environmentValue(env, "NPM_CONFIG_PREFIX", windows));
  const directories: (string | null)[] = [];
  if (windows) {
    const localAppData = absolute(environmentValue(env, "LOCALAPPDATA", true));
    const appData = absolute(environmentValue(env, "APPDATA", true));
    directories.push(
      home && paths.join(home, ".local", "bin"),
      localAppData && paths.join(localAppData, "Programs", "OpenAI", "Codex", "bin"),
      localAppData && paths.join(localAppData, "Microsoft", "WinGet", "Links"),
      appData && paths.join(appData, "npm"),
      // On Windows npm puts global commands in the prefix folder itself.
      npmPrefix,
      home && paths.join(home, ".bun", "bin"),
      localAppData && paths.join(localAppData, "Volta", "bin")
    );
  } else {
    directories.push(
      home && paths.join(home, ".local", "bin"),
      "/opt/homebrew/bin",
      "/usr/local/bin",
      npmPrefix && paths.join(npmPrefix, "bin"),
      home && paths.join(home, ".npm-global", "bin"),
      home && paths.join(home, ".bun", "bin"),
      home && paths.join(home, ".volta", "bin")
    );
  }
  // Folders the desktop host's pre-start check accepts too, on every platform.
  directories.push(
    windows ? home && paths.join(home, ".npm-global", "bin") : null,
    home && paths.join(home, ".codex", "bin"),
    home && paths.join(home, ".gemini", "antigravity-cli", "bin"),
    home && paths.join(home, ".cursor", "bin")
  );
  return uniqueDirectories(directories.filter((directory): directory is string => directory !== null), windows);
}

/**
 * The folders of desktop apps that bundle a harness CLI, whether or not they
 * exist: on macOS the Codex app's `Contents/Resources` (in ~/Applications,
 * then /Applications, as the desktop host checks them). None elsewhere.
 * Searched last, and never put on a child's PATH.
 */
export function appBundleHarnessDirectories(platform: NodeJS.Platform, homeDirectory: string | null): string[] {
  if (platform !== "darwin") return [];
  const home = homeDirectory?.trim();
  return [
    ...(home && path.posix.isAbsolute(home) ? [path.posix.join(home, "Applications", "Codex.app", "Contents", "Resources")] : []),
    "/Applications/Codex.app/Contents/Resources"
  ];
}

/**
 * The folders a bare harness name is looked up in, in order: the absolute
 * entries of `env`'s PATH, then the login shell's, then the well-known
 * install folders that exist, then (with `appBundles`, the default) the app
 * bundle folders that exist. Normalized, without duplicates (case-insensitive
 * on Windows), never a relative or empty entry.
 */
export function harnessSearchDirectories(
  env: NodeJS.ProcessEnv = process.env,
  options: HarnessSearchPathOptions & { appBundles?: boolean } = {}
): string[] {
  const platform = options.platform ?? process.platform;
  const windows = platform === "win32";
  const paths = windows ? path.win32 : path.posix;
  const isDirectory = options.isDirectory ?? directoryExists;
  const loginShell = windows ? [] : (options.loginShellPath === undefined ? cachedLoginShellPath : options.loginShellPath) ?? [];
  const home = options.homeDirectory === undefined ? homeDirectoryOf(env, windows) : options.homeDirectory;
  return uniqueDirectories([
    ...absolutePathEntries(env, platform),
    ...loginShell.filter(entry => entry !== "" && paths.isAbsolute(entry)),
    ...wellKnownHarnessDirectories(env, platform, home).filter(directory => isDirectory(directory)),
    ...(options.appBundles === false ? [] : appBundleHarnessDirectories(platform, home).filter(directory => isDirectory(directory)))
  ], windows);
}

/** Whether `directory` is one of the app bundle folders (appBundleHarnessDirectories), on any home. */
export function isAppBundleHarnessDirectory(directory: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform !== "darwin") return false;
  return /\/Applications\/Codex\.app\/Contents\/Resources$/.test(normalizedDirectory(directory, false));
}

/**
 * `env` with its PATH widened to the harness search path without the app
 * bundle folders: the original entries first, as they were (duplicates
 * removed), then every search folder not already among them. The
 * environment a harness process is started with.
 */
export function harnessEnvironment(
  env: NodeJS.ProcessEnv = process.env,
  options: HarnessSearchPathOptions = {}
): NodeJS.ProcessEnv {
  const platform = options.platform ?? process.platform;
  return withHarnessSearchPath(env, harnessSearchDirectories(env, { ...options, appBundles: false }), platform);
}

/**
 * `env` with its PATH widened to the whole harness search path, app bundle
 * folders included (last): what a bare harness name is resolved against.
 * Never a child's environment.
 */
export function harnessLookupEnvironment(
  env: NodeJS.ProcessEnv = process.env,
  options: HarnessSearchPathOptions = {}
): NodeJS.ProcessEnv {
  const platform = options.platform ?? process.platform;
  return withHarnessSearchPath(env, harnessSearchDirectories(env, options), platform);
}

/** `env` with `directories` appended to its PATH (see harnessEnvironment). */
export function withHarnessSearchPath(
  env: NodeJS.ProcessEnv,
  directories: readonly string[],
  platform: NodeJS.Platform = process.platform
): NodeJS.ProcessEnv {
  const windows = platform === "win32";
  const delimiter = windows ? ";" : ":";
  const keys = pathKeys(env, windows);
  const original = keys.length > 0 ? env[keys[0]!] ?? "" : "";
  const entries: string[] = [];
  const seen = new Set<string>();
  const add = (entry: string, key: string) => {
    if (seen.has(key)) return;
    seen.add(key);
    entries.push(entry);
  };
  for (const entry of original === "" ? [] : original.split(delimiter)) {
    add(entry, directoryKey(cleanPathEntry(entry, windows), windows));
  }
  for (const directory of directories) {
    add(directory, directoryKey(directory, windows));
  }
  const widened: NodeJS.ProcessEnv = { ...env };
  // On Windows the variable keeps its own spelling (`Path`); any other spelling is dropped.
  for (const key of keys.slice(1)) delete widened[key];
  widened[keys[0] ?? "PATH"] = entries.join(delimiter);
  return widened;
}

/** The absolute entries of `env`'s PATH, normalized, in order (duplicates kept). */
export function absolutePathEntries(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string[] {
  const windows = platform === "win32";
  const paths = windows ? path.win32 : path.posix;
  const key = pathKeys(env, windows)[0];
  const value = key ? env[key] : undefined;
  return (value ?? "")
    .split(windows ? ";" : ":")
    .map(entry => cleanPathEntry(entry, windows))
    .filter(entry => entry !== "" && paths.isAbsolute(entry))
    .map(entry => normalizedDirectory(entry, windows));
}

/** The names of `env`'s PATH variable: `PATH` outside Windows, any spelling on Windows. */
export function pathKeys(env: NodeJS.ProcessEnv, windows: boolean): string[] {
  if (!windows) return env.PATH === undefined ? [] : ["PATH"];
  return Object.keys(env).filter(name => name.toUpperCase() === "PATH");
}

export function normalizedDirectory(directory: string, windows: boolean): string {
  const paths = windows ? path.win32 : path.posix;
  const normalized = paths.normalize(directory);
  const root = paths.parse(normalized).root;
  return normalized.length > root.length ? normalized.replace(/[\\/]+$/, "") : normalized;
}

function cleanPathEntry(entry: string, windows: boolean): string {
  return windows ? entry.trim().replace(/^"(.*)"$/, "$1") : entry;
}

function directoryKey(entry: string, windows: boolean): string {
  const paths = windows ? path.win32 : path.posix;
  if (entry === "" || !paths.isAbsolute(entry)) return `relative:${entry}`;
  const normalized = normalizedDirectory(entry, windows);
  return windows ? normalized.toLowerCase() : normalized;
}

function uniqueDirectories(directories: readonly string[], windows: boolean): string[] {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const directory of directories) {
    const normalized = normalizedDirectory(directory, windows);
    const key = windows ? normalized.toLowerCase() : normalized;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(normalized);
  }
  return unique;
}

function environmentValue(env: NodeJS.ProcessEnv, name: string, caseInsensitive: boolean): string | undefined {
  if (env[name] !== undefined) return env[name];
  const lower = name.toLowerCase();
  if (env[lower] !== undefined) return env[lower];
  if (!caseInsensitive) return undefined;
  const key = Object.keys(env).find(candidate => candidate.toUpperCase() === name);
  return key ? env[key] : undefined;
}

function homeDirectoryOf(env: NodeJS.ProcessEnv, windows: boolean): string | null {
  const fromEnv = environmentValue(env, windows ? "USERPROFILE" : "HOME", windows)?.trim();
  if (fromEnv) return fromEnv;
  try {
    return os.homedir() || null;
  } catch {
    return null;
  }
}

function directoryExists(directory: string): boolean {
  try {
    return statSync(directory).isDirectory();
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// The login shell's PATH

/** How long the login shell may take to print its PATH before it is stopped. */
export const LOGIN_SHELL_PATH_TIMEOUT_MS = 5_000;
const LOGIN_SHELL_MAX_OUTPUT_BYTES = 64 * 1024;
/** After the shell exits, how long a helper it left holding the pipe may delay the result. */
const LOGIN_SHELL_PIPE_DRAIN_MS = 200;
const LOGIN_SHELL_PATH_START = "__CLERO_LOGIN_SHELL_PATH_START__";
const LOGIN_SHELL_PATH_END = "__CLERO_LOGIN_SHELL_PATH_END__";
/** The only thing the login shell is asked to do (fish joins a quoted $PATH with colons too). */
const LOGIN_SHELL_SCRIPT = `printf '%s%s%s' '${LOGIN_SHELL_PATH_START}' "$PATH" '${LOGIN_SHELL_PATH_END}'`;
/** Shells that accept `-l -c <script>`; any other login shell is not started. */
const LOGIN_SHELL_NAMES = new Set(["sh", "bash", "zsh", "dash", "ksh", "mksh", "yash", "fish"]);

export type LoginShellPathRead =
  | { status: "ok"; shell: string; entries: string[] }
  | { status: "unsupported" | "no_shell" | "timeout" | "failed" | "empty"; shell: string | null };

export type LoginShellPathOptions = {
  platform?: NodeJS.Platform;
  /** The daemon's environment; the shell gets it without the daemon's own credentials. */
  env?: NodeJS.ProcessEnv;
  /** The login shell (default: $SHELL, else the account's shell). Must be an absolute, executable sh-like shell. */
  shell?: string | null;
  /** Working directory of the shell (default: the home folder). */
  cwd?: string;
  timeoutMs?: number;
  spawn?: (file: string, args: string[], options: SpawnOptions) => ChildProcess;
};

/**
 * Asks the person's login shell for its PATH: `<shell> -l -c <print PATH
 * between markers>`, without a terminal, with stdin closed, in its own
 * process group, stopped (with whatever it started) after the time limit.
 * Only the text between the markers is read, so whatever the shell's start-up
 * files print around it cannot change the answer; a non-zero exit, a timeout
 * or no markers is a failure. Never throws.
 */
export async function readLoginShellPath(options: LoginShellPathOptions = {}): Promise<LoginShellPathRead> {
  const run = await runLoginShell(LOGIN_SHELL_SCRIPT, options);
  if (run.status !== "ok") return run;
  const entries = parseLoginShellPath(run.output);
  if (entries === null) return { status: "failed", shell: run.shell };
  return entries.length > 0 ? { status: "ok", shell: run.shell, entries } : { status: "empty", shell: run.shell };
}

/**
 * The exported variables `names` of the person's login shell, read as its PATH
 * is, in a run of their own so that a problem here never costs the PATH. A
 * variable that is not set is left out; null when the shell could not be read.
 * Never throws.
 */
export async function readLoginShellVariables(
  names: readonly string[],
  options: LoginShellPathOptions = {}
): Promise<Record<string, string> | null> {
  const wanted = names.filter(name => /^[A-Z_][A-Z0-9_]*$/.test(name));
  const mark = (name: string, side: string) => `__CLERO_LOGIN_SHELL_${side}_${name}__`;
  // printenv prints exported variables only: those a harness started from the shell gets.
  const script = wanted.map(name => `printf '%s' '${mark(name, "START")}'; printenv ${name}; printf '%s' '${mark(name, "END")}'`).join("; ");
  const run = await runLoginShell(script, options);
  if (run.status !== "ok") return null;
  const values: Record<string, string> = {};
  for (const name of wanted) {
    const start = run.output.indexOf(mark(name, "START"));
    const end = run.output.indexOf(mark(name, "END"), start);
    if (start < 0 || end < 0) return null;
    const value = run.output.slice(start + mark(name, "START").length, end).replace(/\n$/, "");
    if (value) values[name] = value;
  }
  return values;
}

type LoginShellRun =
  | { status: "ok"; shell: string; output: string }
  | { status: "unsupported" | "no_shell" | "timeout" | "failed"; shell: string | null };

function runLoginShell(script: string, options: LoginShellPathOptions): Promise<LoginShellRun> {
  const platform = options.platform ?? process.platform;
  if (platform === "win32") return Promise.resolve({ status: "unsupported", shell: null });
  const env = options.env ?? process.env;
  const shell = options.shell === undefined ? loginShell(env) : usableShell(options.shell);
  if (!shell) return Promise.resolve({ status: "no_shell", shell: null });
  const spawn = options.spawn ?? (nodeSpawn as unknown as NonNullable<LoginShellPathOptions["spawn"]>);
  const timeoutMs = options.timeoutMs ?? LOGIN_SHELL_PATH_TIMEOUT_MS;
  return new Promise(resolve => {
    let child: ChildProcess;
    try {
      child = spawn(shell, ["-l", "-c", script], {
        cwd: options.cwd ?? homeDirectoryOf(env, false) ?? "/",
        env: shellEnvironment(env),
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
        windowsHide: true
      });
    } catch {
      resolve({ status: "failed", shell });
      return;
    }
    let output = Buffer.alloc(0);
    let settled = false;
    let drainTimer: NodeJS.Timeout | undefined;
    let exitCode: number | null = null;
    let exited = false;
    const killGroup = () => {
      if (!child.pid) return;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
          // Already gone.
        }
      }
    };
    const finish = (read: LoginShellRun) => {
      if (settled) return;
      settled = true;
      clearTimeout(limitTimer);
      if (drainTimer) clearTimeout(drainTimer);
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve(read);
    };
    const answer = (): LoginShellRun => exitCode === 0
      ? { status: "ok", shell, output: output.toString("utf8") }
      : { status: "failed", shell };
    const limitTimer = setTimeout(() => {
      killGroup();
      finish({ status: "timeout", shell });
    }, timeoutMs);
    child.stdout?.on("data", (chunk: Buffer) => {
      if (settled) return;
      output = Buffer.concat([output, chunk]);
      if (output.length > LOGIN_SHELL_MAX_OUTPUT_BYTES) {
        killGroup();
        finish({ status: "failed", shell });
      }
    });
    // Start-up noise on stderr is read and dropped so that it cannot block the shell.
    child.stderr?.on("data", () => undefined);
    child.on("error", () => finish({ status: "failed", shell }));
    child.on("exit", code => {
      exited = true;
      exitCode = code;
      // Whatever its start-up files left running in its group is ended now.
      killGroup();
      drainTimer = setTimeout(() => finish(answer()), LOGIN_SHELL_PIPE_DRAIN_MS);
    });
    child.on("close", () => {
      if (exited) finish(answer());
    });
  });
}

/**
 * The PATH entries between the markers of a login-shell read: null without
 * both markers; otherwise the absolute entries without control characters,
 * normalized, without duplicates (possibly none).
 */
export function parseLoginShellPath(output: string): string[] | null {
  const start = output.indexOf(LOGIN_SHELL_PATH_START);
  if (start < 0) return null;
  const valueStart = start + LOGIN_SHELL_PATH_START.length;
  const end = output.indexOf(LOGIN_SHELL_PATH_END, valueStart);
  if (end < 0) return null;
  const entries = output
    .slice(valueStart, end)
    .split(":")
    .filter(entry => entry !== "" && path.posix.isAbsolute(entry) && !/[\u0000-\u001f\u007f]/.test(entry));
  return uniqueDirectories(entries, false);
}

/** $SHELL when it is usable, else the account's shell from the user database. */
function loginShell(env: NodeJS.ProcessEnv): string | null {
  const fromEnv = usableShell(env.SHELL);
  if (fromEnv) return fromEnv;
  try {
    return usableShell(os.userInfo().shell);
  } catch {
    return null;
  }
}

function usableShell(candidate: string | null | undefined): string | null {
  const shell = candidate?.trim();
  if (!shell || !path.posix.isAbsolute(shell) || !LOGIN_SHELL_NAMES.has(path.posix.basename(shell))) return null;
  try {
    if (!statSync(shell).isFile()) return null;
    accessSync(shell, fsConstants.X_OK);
    return shell;
  } catch {
    return null;
  }
}

/** The daemon's environment without its own credentials. */
function shellEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const shellEnv: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    const upper = name.toUpperCase();
    if (upper === "CLERO_LOCAL_RUNTIME_TOKEN" || (upper.startsWith("CLERO_") && /TOKEN|SECRET|KEY/.test(upper))) continue;
    shellEnv[name] = value;
  }
  return shellEnv;
}

let cachedLoginShellPath: readonly string[] | null = null;
let pendingLoginShellRead: Promise<readonly string[] | null> | null = null;

/** The login shell's PATH entries from the last successful read, or null. */
export function loginShellPathEntries(): readonly string[] | null {
  return cachedLoginShellPath;
}

/**
 * Reads the login shell's PATH again (one read at a time; a call while one
 * runs shares it) and keeps it for every later lookup. A read that fails or
 * times out keeps what the last successful read found (nothing before the
 * first): detection and tasks carry on without it. Resolves to the entries in
 * use afterwards; never rejects.
 */
export function refreshLoginShellPath(options: LoginShellPathOptions = {}): Promise<readonly string[] | null> {
  pendingLoginShellRead ??= readLoginShellPath(options)
    .then(read => {
      if (read.status === "ok") cachedLoginShellPath = Object.freeze([...read.entries]);
      return cachedLoginShellPath;
    }, () => cachedLoginShellPath)
    .finally(() => {
      pendingLoginShellRead = null;
    });
  return pendingLoginShellRead;
}

/** Replaces the kept login-shell PATH (tests, and hosts that read it themselves). */
export function setLoginShellPathEntries(entries: readonly string[] | null): void {
  cachedLoginShellPath = entries === null ? null : Object.freeze([...entries]);
}
