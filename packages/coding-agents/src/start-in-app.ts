import { constants as fsConstants, type Dirent } from "node:fs";
import { lstat, open as openFile, readdir, realpath, stat, type FileHandle } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ToolExecutionError, type ToolDefinition, type ToolExecutionContext } from "@clero-local-agent/mcp-runtime";
import { isJsonObject, redactTurnImagePayloads, type JsonObject } from "@clero-local-agent/protocol";
import {
  MACOS_OPEN,
  OPEN_IN_APP_HARNESSES,
  classifyLinkOpenExit,
  defaultOpenInAppRuntime,
  isAgentRunCall,
  lookupDesktopApp,
  runFixedCommand,
  windowsPowerShell,
  type HarnessDesktopApp,
  type OpenInAppAuditLogger,
  type OpenInAppCommand,
  type OpenInAppHarness,
  type OpenInAppRuntime
} from "./open-in-app.ts";

/*
 * Start in the desktop app, and find the session it began.
 *
 * coding_agent.start_in_app: on the server's request for the computer owner's
 * own click, opens the harness's desktop app with a new session in a folder
 * and a prompt filled in (not sent): `codex://threads/new?path=&prompt=` or
 * `claude://code/new?folder=&q=`. The prompt is free text written by other
 * people, so both values are percent-encoded strictly (nothing but
 * A-Z a-z 0-9 - _ . ~ and %XX is left), the link is opened without a shell,
 * on macOS as the single argument of /usr/bin/open and on Windows only as the
 * value of an environment variable that a fixed PowerShell script reads as a
 * parameter, never as part of its command text. Bounded in time and output,
 * stdin closed, the output read only to tell the result.
 *
 * coding_agent.app_session: which session of that harness belongs to a folder,
 * when it began and when its own files last changed. It reads directory
 * listings, file sizes and times; of a Codex session file only its first line
 * (at most 64 KB, read up to its newline) for the session's id, folder and
 * start; of a Claude Code session file only the working folder it records
 * (the first "cwd" value in at most its first 256 KB, nothing else kept).
 * Nothing of any file's content is returned, logged or audited.
 *
 * Neither tool's audit record carries the folder or the prompt.
 */

export const START_IN_APP_TOOL = "coding_agent.start_in_app";
export const APP_SESSION_TOOL = "coding_agent.app_session";

export const START_IN_APP_MAX_CWD_LENGTH = 4096;
/** In characters (Unicode code points), after trimming. */
export const START_IN_APP_MAX_PROMPT_LENGTH = 12_000;
/** The longest finished link each platform opens; a longer one is `prompt_too_long`. */
export const START_IN_APP_MAX_LINK_LENGTH: Readonly<Record<"darwin" | "win32", number>> = Object.freeze({ darwin: 200_000, win32: 30_000 });

/** The environment variable that carries the link to WINDOWS_START_LINK_SCRIPT. */
export const WINDOWS_START_LINK_ENV = "CLERO_START_IN_APP_LINK";
/**
 * Windows: Start-Process opens the link with the application registered for
 * its scheme. PowerShell joins the arguments after `-Command` into the command
 * text, so the link is never one of them: the fixed text names only the
 * environment variable, whose value PowerShell passes to the script block as
 * a parameter without parsing it. Any error exits 1.
 */
export const WINDOWS_START_LINK_SCRIPT =
  `& { param($target) $ErrorActionPreference = 'Stop'; Start-Process -FilePath $target } $env:${WINDOWS_START_LINK_ENV}`;

export type StartInAppCode =
  | "unsupported_platform"
  | "app_not_installed"
  | "cwd_not_found"
  | "cwd_not_allowed"
  | "prompt_too_long"
  | "timeout"
  | "failed";

export type StartInAppResult =
  | { ok: true; harness: OpenInAppHarness; opened: "app" }
  | { ok: false; harness: OpenInAppHarness; code: StartInAppCode };

export type StartInAppInput = { harness: OpenInAppHarness; cwd: string; prompt: string };

const START_INPUT_KEYS: ReadonlySet<string> = new Set(["harness", "cwd", "prompt"]);
const SESSION_INPUT_KEYS: ReadonlySet<string> = new Set(["harness", "cwd", "since"]);
// C0 controls, DEL and C1 controls.
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/;

function parseHarness(value: unknown): OpenInAppHarness {
  if (value !== "codex" && value !== "claude-code") {
    throw new ToolExecutionError("invalid_arguments", "harness must be codex or claude-code.");
  }
  return value;
}

/** An absolute folder for `platform`, at most 4,096 characters, without control characters. */
function parseFolder(value: unknown, platform: NodeJS.Platform): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > START_IN_APP_MAX_CWD_LENGTH ||
    CONTROL_CHARACTERS.test(value) ||
    !(platform === "win32" ? path.win32.isAbsolute(value) : path.posix.isAbsolute(value))
  ) {
    throw new ToolExecutionError("invalid_arguments", `cwd must be an absolute folder path of at most ${START_IN_APP_MAX_CWD_LENGTH} characters.`);
  }
  return value;
}

function codePointLength(text: string): number {
  let count = 0;
  for (const _ of text) count += 1;
  return count;
}

/**
 * The only accepted input: exactly `harness`, `cwd` and `prompt`. Refused
 * with a fixed message that never repeats a value. The prompt is returned
 * trimmed.
 */
export function parseStartInAppInput(args: unknown, platform: NodeJS.Platform = process.platform): StartInAppInput {
  if (!isJsonObject(args)) {
    throw new ToolExecutionError("invalid_arguments", "The input must be an object with harness, cwd and prompt.");
  }
  for (const key of Object.keys(args)) {
    if (!START_INPUT_KEYS.has(key)) {
      throw new ToolExecutionError("invalid_arguments", "Only harness, cwd and prompt are accepted.");
    }
  }
  const harness = parseHarness(args.harness);
  const cwd = parseFolder(args.cwd, platform);
  const raw = args.prompt;
  if (typeof raw !== "string" || raw.includes("\u0000")) {
    throw new ToolExecutionError("invalid_arguments", "prompt must be text without NUL characters.");
  }
  const prompt = raw.trim();
  const length = codePointLength(prompt);
  if (length < 1 || length > START_IN_APP_MAX_PROMPT_LENGTH) {
    throw new ToolExecutionError("invalid_arguments", `prompt must be 1 to ${START_IN_APP_MAX_PROMPT_LENGTH} characters.`);
  }
  if (!isWellFormed(prompt) || !isWellFormed(cwd)) {
    throw new ToolExecutionError("invalid_arguments", "cwd and prompt must be well-formed text.");
  }
  return { harness, cwd, prompt };
}

/** No lone surrogate (which encodeURIComponent refuses). */
function isWellFormed(text: string): boolean {
  return !/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(text);
}

// ---------------------------------------------------------------------------
// The link and the command

/** encodeURIComponent, and also ! ' ( ) *: what is left is A-Z a-z 0-9 - _ . ~ and %XX. */
export function strictPercentEncode(text: string): string {
  return encodeURIComponent(text).replace(/[!'()*]/g, character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
}

const ENCODED = "[A-Za-z0-9\\-_.~%]+";
const LINK_SHAPE = new RegExp(`^(?:codex://threads/new\\?path=${ENCODED}&prompt=${ENCODED}|claude://code/new\\?folder=${ENCODED}&q=${ENCODED})$`);

/** The new-session link: `codex://threads/new?path=&prompt=` or `claude://code/new?folder=&q=`. */
export function startInAppLink(harness: OpenInAppHarness, cwd: string, prompt: string): string {
  return harness === "codex"
    ? `codex://threads/new?path=${strictPercentEncode(cwd)}&prompt=${strictPercentEncode(prompt)}`
    : `claude://code/new?folder=${strictPercentEncode(cwd)}&q=${strictPercentEncode(prompt)}`;
}

/**
 * The command that opens `link`, or null where starting in the app is not
 * supported (every platform but macOS and Windows). Only a link of the exact
 * shape startInAppLink builds is accepted.
 */
export function startInAppCommand(link: string, options: { platform: NodeJS.Platform; env?: NodeJS.ProcessEnv }): OpenInAppCommand | null {
  if (typeof link !== "string" || !LINK_SHAPE.test(link)) {
    throw new Error("A start-in-app link is required.");
  }
  if (options.platform === "darwin") {
    return { file: MACOS_OPEN, args: [link] };
  }
  if (options.platform === "win32") {
    return {
      file: windowsPowerShell(options.env ?? {}),
      args: ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_START_LINK_SCRIPT],
      env: { [WINDOWS_START_LINK_ENV]: link }
    };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Starting

export type StartInAppRuntime = OpenInAppRuntime & {
  /** Whether the harness's desktop app is here; only "missing" refuses (default: lookupDesktopApp). */
  desktopApp: (harness: OpenInAppHarness) => Promise<HarnessDesktopApp>;
  /** The folder's resolved path when it exists and is a directory, else null (default: stat, then realpath). */
  existingFolder: (folder: string) => Promise<string | null>;
};

export type StartInAppSettings = {
  /**
   * The folder the coding turn tool would work in for `cwd` on this computer
   * (its folder policy's own resolution of it), or null when the policy
   * refuses it. Called only for an existing folder. The app is opened in this
   * folder, and only when it is `cwd` itself after resolving symbolic links.
   */
  allowedFolder: (cwd: string) => string | null | Promise<string | null>;
};

async function defaultExistingFolder(folder: string): Promise<string | null> {
  if (!(await stat(folder)).isDirectory()) return null;
  return realpath(folder);
}

/** A folder the link may carry: what parseFolder accepts, and on Windows a drive-letter path. */
function acceptableFolder(folder: string, platform: NodeJS.Platform): boolean {
  try {
    parseFolder(folder, platform);
  } catch {
    return false;
  }
  return isWellFormed(folder) && (platform !== "win32" || WINDOWS_DRIVE_PATH.test(folder));
}

const DESKTOP_APP_LOOKUP_MS = 5_000;

/** A Windows folder this tool touches: a drive-letter path only (no UNC or device path, nothing that reaches the network). */
const WINDOWS_DRIVE_PATH = /^[A-Za-z]:[\\/]/;

/**
 * Opens the harness's desktop app with a new session in `cwd` and `prompt`
 * filled in. Never throws for a run: every outcome is a result.
 */
export async function startInApp(
  input: StartInAppInput,
  settings: StartInAppSettings,
  overrides?: Partial<StartInAppRuntime>
): Promise<StartInAppResult> {
  const base = defaultOpenInAppRuntime(overrides);
  const desktopApp = overrides?.desktopApp ?? ((harness: OpenInAppHarness) =>
    lookupDesktopApp(harness, { platform: base.platform, deadline: Date.now() + DESKTOP_APP_LOOKUP_MS }));
  const { harness, cwd, prompt } = input;
  const refused = (code: StartInAppCode): StartInAppResult => ({ ok: false, harness, code });
  const platform = base.platform;
  if (platform !== "darwin" && platform !== "win32") {
    return refused("unsupported_platform");
  }
  if (platform === "win32" && !WINDOWS_DRIVE_PATH.test(cwd)) {
    return refused("cwd_not_allowed");
  }
  const maxLink = START_IN_APP_MAX_LINK_LENGTH[platform];
  // Refused before the folder is looked at; checked again for the folder the policy resolves.
  if (startInAppLink(harness, cwd, prompt).length > maxLink) {
    return refused("prompt_too_long");
  }
  const existingFolder = overrides?.existingFolder ?? defaultExistingFolder;
  let real: string | null;
  try {
    real = await existingFolder(cwd);
  } catch {
    real = null;
  }
  if (typeof real !== "string") return refused("cwd_not_found");
  let approved: unknown;
  try {
    approved = await settings.allowedFolder(cwd);
  } catch {
    approved = null;
  }
  // The policy may resolve `cwd` to another folder (it trims, and may look a
  // name up): the app opens only the folder the policy approved, and only
  // when that is the requested folder itself.
  if (
    typeof approved !== "string" ||
    !acceptableFolder(approved, platform) ||
    comparableFolder(approved, platform) !== comparableFolder(real, platform)
  ) {
    return refused("cwd_not_allowed");
  }
  const folder = approved;
  const link = startInAppLink(harness, folder, prompt);
  if (link.length > maxLink) {
    return refused("prompt_too_long");
  }
  let app: HarnessDesktopApp;
  try {
    app = await desktopApp(harness);
  } catch {
    app = "unknown";
  }
  if (app === "missing") {
    return refused("app_not_installed");
  }
  let command: OpenInAppCommand | null;
  try {
    command = startInAppCommand(link, { platform, env: base.env });
  } catch {
    return refused("failed");
  }
  if (!command) {
    return refused("unsupported_platform");
  }
  const run = await runFixedCommand(command, base);
  if (run.outcome === "timeout") return refused("timeout");
  if (run.outcome === "spawn_error") return refused("failed");
  const code = classifyLinkOpenExit(platform, run.exitCode, run.output);
  return code === "opened" ? { ok: true, harness, opened: "app" } : refused(code);
}

// ---------------------------------------------------------------------------
// Finding the session

export type AppSessionInput = { harness: OpenInAppHarness; cwd: string; since: string; sinceMs: number };

export type AppSessionResult =
  | {
      ok: true;
      harness: OpenInAppHarness;
      found: boolean;
      session_id: string | null;
      started_at: string | null;
      last_activity_at: string | null;
    }
  | { ok: false; harness: OpenInAppHarness; code: "timeout" | "failed" };

/** Sessions that began before `since` minus this are not the task's. */
export const APP_SESSION_SINCE_SLACK_MS = 60_000;
export const APP_SESSION_TIMEOUT_MS = 5_000;
export const APP_SESSION_MAX_FILES = 300;
/** Codex: at most this much of a session file's first line is read. */
export const APP_SESSION_MAX_FIRST_LINE_BYTES = 64 * 1024;
/** Codex: the first line is read in pieces of this size, stopping at its end. */
export const APP_SESSION_FIRST_LINE_CHUNK_BYTES = 1024;
/** Claude Code: at most this much of a session file's start is scanned for the working folder it records. */
export const APP_SESSION_MAX_CWD_SCAN_BYTES = 256 * 1024;
export const APP_SESSION_CWD_SCAN_CHUNK_BYTES = 16 * 1024;
/** Claude Code: new session files whose creation time is learned in one call stop at this share of the time limit (the rest come next call). */
const METADATA_SHARE_OF_LIMIT = 0.6;
/** Claude Code: at most this many candidate files are checked against the folder they record, earliest first. */
const MAX_VERIFIED_CANDIDATES = 50;

const ISO_TIME = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?)(?:\.(\d{1,9}))?(Z|[+-]\d{2}:?\d{2})$/;

/** An ISO 8601 time with a zone, or null. Fractions past milliseconds are dropped. */
function parseIsoTime(value: unknown): number | null {
  if (typeof value !== "string" || value.length > 64) return null;
  const match = ISO_TIME.exec(value);
  if (!match) return null;
  const fraction = match[2] ? `.${match[2].slice(0, 3).padEnd(3, "0")}` : "";
  const zone = match[3] === "Z" ? "Z" : match[3]!.replace(/^([+-]\d{2})(\d{2})$/, "$1:$2");
  const ms = Date.parse(`${match[1]}${fraction}${zone}`);
  return Number.isFinite(ms) ? ms : null;
}

/** Exactly `harness`, `cwd` (as for start_in_app) and `since` (an ISO 8601 time with a zone). */
export function parseAppSessionInput(args: unknown, platform: NodeJS.Platform = process.platform): AppSessionInput {
  if (!isJsonObject(args)) {
    throw new ToolExecutionError("invalid_arguments", "The input must be an object with harness, cwd and since.");
  }
  for (const key of Object.keys(args)) {
    if (!SESSION_INPUT_KEYS.has(key)) {
      throw new ToolExecutionError("invalid_arguments", "Only harness, cwd and since are accepted.");
    }
  }
  const harness = parseHarness(args.harness);
  const cwd = parseFolder(args.cwd, platform);
  if (!isWellFormed(cwd)) {
    throw new ToolExecutionError("invalid_arguments", "cwd must be well-formed text.");
  }
  const sinceMs = parseIsoTime(args.since);
  if (sinceMs === null) {
    throw new ToolExecutionError("invalid_arguments", "since must be an ISO 8601 time with a time zone.");
  }
  return { harness, cwd, since: args.since as string, sinceMs };
}

export type AppSessionRuntime = {
  platform: NodeJS.Platform;
  /** For CODEX_HOME and CLAUDE_CONFIG_DIR. */
  env: NodeJS.ProcessEnv;
  /** Default: the user's home directory. */
  homeDirectory?: string;
  now: () => number;
  timeoutMs: number;
  maxFiles: number;
  maxFirstLineBytes: number;
};

function defaultSessionRuntime(overrides: Partial<AppSessionRuntime> | undefined): AppSessionRuntime {
  return {
    platform: process.platform,
    env: process.env,
    now: () => Date.now(),
    timeoutMs: APP_SESSION_TIMEOUT_MS,
    maxFiles: APP_SESSION_MAX_FILES,
    maxFirstLineBytes: APP_SESSION_MAX_FIRST_LINE_BYTES,
    ...overrides
  };
}

class LookupTimeout extends Error {}

type Lookup = {
  runtime: AppSessionRuntime;
  paths: typeof path.posix;
  started: number;
  deadline: number;
  threshold: number;
  /** The folder's comparable forms (as given, resolved; Unicode forms on macOS). */
  folderKeys: Set<string>;
  /** The folder's spellings to derive names from (as given and resolved; NFC and NFD on macOS). */
  folderSpellings: string[];
  /** Recorded folders already compared, with the answer. */
  compared: Map<string, Placement>;
};

/** The session the lookup chose: its id, when it began, and the newest change of its own files. */
type FoundSession = { id: string; began: number; lastActivity: number };

/**
 * Finds the session of `cwd` that began at or after `since` minus 60 seconds.
 * Never throws: a lookup past its time limit is `timeout`, any other failure
 * `failed`.
 */
export async function findAppSession(input: AppSessionInput, overrides?: Partial<AppSessionRuntime>): Promise<AppSessionResult> {
  const runtime = defaultSessionRuntime(overrides);
  const { harness } = input;
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<"timeout">(resolve => { timer = setTimeout(() => resolve("timeout"), runtime.timeoutMs); });
  try {
    const outcome = await Promise.race([lookUp(input, runtime).catch((error: unknown) => error instanceof LookupTimeout ? "timeout" as const : "failed" as const), limit]);
    if (outcome === "timeout" || outcome === "failed") return { ok: false, harness, code: outcome };
    return outcome;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function lookUp(input: AppSessionInput, runtime: AppSessionRuntime): Promise<AppSessionResult> {
  const { harness } = input;
  const platform = runtime.platform;
  const paths = platform === "win32" ? path.win32 : path.posix;
  const started = runtime.now();
  const home = runtime.homeDirectory ?? safeHomeDirectory();
  const spellings = await folderSpellings(input.cwd, platform);
  const lookup: Lookup = {
    runtime,
    paths,
    started,
    deadline: started + runtime.timeoutMs,
    threshold: input.sinceMs - APP_SESSION_SINCE_SLACK_MS,
    folderKeys: new Set(spellings.map(spelling => comparableFolder(spelling, platform))),
    folderSpellings: spellings,
    compared: new Map()
  };
  const found = harness === "codex"
    ? await findCodexSession(lookup, harnessHome(runtime.env.CODEX_HOME, home, ".codex", paths))
    : await findClaudeSession(lookup, harnessHome(runtime.env.CLAUDE_CONFIG_DIR, home, ".claude", paths));
  if (!found) {
    return { ok: true, harness, found: false, session_id: null, started_at: null, last_activity_at: null };
  }
  return {
    ok: true,
    harness,
    found: true,
    session_id: found.id,
    started_at: new Date(found.began).toISOString(),
    last_activity_at: new Date(found.lastActivity).toISOString()
  };
}

function safeHomeDirectory(): string | null {
  try {
    return os.homedir();
  } catch {
    return null;
  }
}

/** `$CODEX_HOME` / `$CLAUDE_CONFIG_DIR` when set to an absolute path, else `~/.codex` / `~/.claude`. */
function harnessHome(override: string | undefined, home: string | null, folder: string, paths: typeof path.posix): string | null {
  const value = override?.trim();
  if (value && paths.isAbsolute(value)) return value;
  return home && paths.isAbsolute(home) ? paths.join(home, folder) : null;
}

function checkTime(lookup: Lookup): void {
  if (lookup.runtime.now() > lookup.deadline) throw new LookupTimeout();
}

/** May this lookup touch `file`? On Windows only drive-letter paths (no UNC or device path, nothing on the network). */
function touchable(file: string, platform: NodeJS.Platform): boolean {
  return platform !== "win32" || WINDOWS_DRIVE_PATH.test(file);
}

async function resolvedPath(file: string, platform: NodeJS.Platform): Promise<string | null> {
  if (!touchable(file, platform)) return null;
  try {
    return await realpath(file);
  } catch {
    return null;
  }
}

async function folderSpellings(cwd: string, platform: NodeJS.Platform): Promise<string[]> {
  const spellings = new Set<string>([cwd]);
  const resolved = await resolvedPath(cwd, platform);
  if (resolved) spellings.add(resolved);
  if (platform === "darwin") {
    for (const spelling of [...spellings]) {
      spellings.add(spelling.normalize("NFC"));
      spellings.add(spelling.normalize("NFD"));
    }
  }
  return [...spellings];
}

/** A folder as compared: normalized, without a trailing separator, and on macOS and Windows without regard to case. */
export function comparableFolder(folder: string, platform: NodeJS.Platform): string {
  const paths = platform === "win32" ? path.win32 : path.posix;
  let normalized = paths.normalize(folder);
  const root = paths.parse(normalized).root;
  while (normalized.length > root.length && (normalized.endsWith("/") || (platform === "win32" && normalized.endsWith("\\")))) {
    normalized = normalized.slice(0, -1);
  }
  if (platform === "darwin") return normalized.normalize("NFC").toLowerCase();
  if (platform === "win32") return normalized.toLowerCase();
  return normalized;
}

/** Where a recorded folder is: the task's folder itself, a worktree the Claude app made in it, or elsewhere. */
type Placement = "folder" | "worktree" | "elsewhere";

function placementOf(lookup: Lookup, comparable: string): Placement {
  if (lookup.folderKeys.has(comparable)) return "folder";
  const separator = lookup.runtime.platform === "win32" ? "\\" : "/";
  for (const key of lookup.folderKeys) {
    const prefix = `${key}${separator}.claude${separator}worktrees${separator}`;
    if (comparable.startsWith(prefix)) {
      const name = comparable.slice(prefix.length);
      if (name.length > 0 && !name.includes(separator) && !(lookup.runtime.platform === "win32" && name.includes("/"))) return "worktree";
    }
  }
  return "elsewhere";
}

/** Where `recorded` (a folder a session file records) is, as given and after resolving symbolic links. */
async function placeFolder(lookup: Lookup, recorded: string): Promise<Placement> {
  const cached = lookup.compared.get(recorded);
  if (cached !== undefined) return cached;
  const platform = lookup.runtime.platform;
  let placement = placementOf(lookup, comparableFolder(recorded, platform));
  if (placement === "elsewhere") {
    checkTime(lookup);
    const resolved = await resolvedPath(recorded, platform);
    if (resolved !== null) placement = placementOf(lookup, comparableFolder(resolved, platform));
  }
  lookup.compared.set(recorded, placement);
  return placement;
}

async function listDirectory(directory: string, lookup: Lookup): Promise<Dirent[]> {
  checkTime(lookup);
  try {
    return await readdir(directory, { withFileTypes: true });
  } catch {
    return [];
  }
}

type FileTimes = { size: number; modified: number; created: number };

/** A regular file's size and times (not following a symbolic link), or null. */
async function fileTimes(file: string, lookup: Lookup): Promise<FileTimes | null> {
  checkTime(lookup);
  try {
    const info = await lstat(file);
    if (!info.isFile()) return null;
    return { size: info.size, modified: info.mtimeMs, created: info.birthtimeMs > 0 ? info.birthtimeMs : info.mtimeMs };
  } catch {
    return null;
  }
}

async function openRegularFile(file: string): Promise<FileHandle | null> {
  let handle: FileHandle;
  try {
    // O_NONBLOCK: a FIFO in place of the file must not hang the lookup.
    handle = await openFile(file, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0));
  } catch {
    return null;
  }
  try {
    if ((await handle.stat()).isFile()) return handle;
  } catch {
    // Not readable as a file.
  }
  await handle.close().catch(() => undefined);
  return null;
}

// Codex: ~/.codex/sessions/YYYY/MM/DD/rollout-<local time>-<thread id>.jsonl,
// whose first line is the session meta (id, cwd, timestamp; a subagent's also
// names its parent thread and its root session).

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CODEX_ROLLOUT = /^rollout-(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;
const ONE_DAY_MS = 24 * 60 * 60 * 1000;

function dayNumber(ms: number): number {
  const date = new Date(ms);
  return date.getFullYear() * 10_000 + (date.getMonth() + 1) * 100 + date.getDate();
}

type CodexFile = { meta: CodexSessionMeta; began: number; modified: number };

async function findCodexSession(lookup: Lookup, codexHome: string | null): Promise<FoundSession | null> {
  if (!codexHome || !touchable(codexHome, lookup.runtime.platform)) return null;
  const { paths } = lookup;
  const sessions = paths.join(codexHome, "sessions");
  // Day folders are named by local date; a day of slack covers any time zone.
  const earliestDay = dayNumber(lookup.threshold - ONE_DAY_MS);
  const days: { number: number; folder: string }[] = [];
  for (const year of await listDirectory(sessions, lookup)) {
    if (!year.isDirectory() || !/^\d{4}$/.test(year.name) || Number(year.name) * 10_000 + 1231 < earliestDay) continue;
    const yearFolder = paths.join(sessions, year.name);
    for (const month of await listDirectory(yearFolder, lookup)) {
      if (!month.isDirectory() || !/^\d{2}$/.test(month.name)) continue;
      const monthNumber = Number(year.name) * 10_000 + Number(month.name) * 100;
      if (monthNumber + 31 < earliestDay) continue;
      const monthFolder = paths.join(yearFolder, month.name);
      for (const day of await listDirectory(monthFolder, lookup)) {
        if (!day.isDirectory() || !/^\d{2}$/.test(day.name)) continue;
        const number = monthNumber + Number(day.name);
        if (number >= earliestDay) days.push({ number, folder: paths.join(monthFolder, day.name) });
      }
    }
  }
  days.sort((a, b) => b.number - a.number);
  // The newest candidates by the time in their names, at most maxFiles.
  const candidates: string[] = [];
  for (const day of days) {
    if (candidates.length >= lookup.runtime.maxFiles) break;
    const names = (await listDirectory(day.folder, lookup))
      .filter(entry => entry.isFile() && CODEX_ROLLOUT.test(entry.name))
      .map(entry => entry.name)
      .sort()
      .reverse();
    for (const name of names) {
      if (candidates.length >= lookup.runtime.maxFiles) break;
      candidates.push(paths.join(day.folder, name));
    }
  }
  const files: CodexFile[] = [];
  for (const file of candidates) {
    const times = await fileTimes(file, lookup);
    // A file last changed before the threshold cannot hold a session that began after it.
    if (!times || times.size === 0 || times.modified < lookup.threshold) continue;
    checkTime(lookup);
    const meta = await readCodexSessionMeta(file, lookup.runtime.maxFirstLineBytes);
    if (!meta || (await placeFolder(lookup, meta.cwd)) !== "folder") continue;
    const began = meta.began ?? times.created;
    if (began >= lookup.threshold) files.push({ meta, began, modified: times.modified });
  }
  const first = files
    .filter(file => file.meta.main)
    .sort((a, b) => a.began - b.began || (a.meta.id < b.meta.id ? -1 : 1))[0];
  if (!first) return null;
  // Its activity: its own file and its subagents' (their parent thread or root session is it).
  const own = files.filter(file => file === first || file.meta.parent === first.meta.id || file.meta.root === first.meta.id);
  return { id: first.meta.id, began: first.began, lastActivity: Math.max(...own.map(file => file.modified)) };
}

export type CodexSessionMeta = {
  id: string;
  cwd: string;
  began: number | null;
  /** Not a subagent: no parent thread, a plain source, its own root session. */
  main: boolean;
  /** The parent thread a subagent names, else null. */
  parent: string | null;
  /** The root session (`session_id`); the session's own id when absent. */
  root: string;
};

/**
 * A Codex session file's first line and nothing after it: read in pieces of
 * APP_SESSION_FIRST_LINE_CHUNK_BYTES, stopping at the first newline (the bytes
 * of the last piece past it are overwritten at once and never looked at), at
 * most `maxBytes`. `complete` is whether the newline was reached.
 */
export async function readFirstLine(file: string, maxBytes: number): Promise<{ line: Buffer; complete: boolean } | null> {
  const handle = await openRegularFile(file);
  if (!handle) return null;
  try {
    const line = Buffer.alloc(maxBytes);
    const piece = Buffer.alloc(APP_SESSION_FIRST_LINE_CHUNK_BYTES);
    let length = 0;
    while (length < maxBytes) {
      const want = Math.min(piece.length, maxBytes - length);
      const { bytesRead } = await handle.read(piece, 0, want, length);
      if (bytesRead === 0) break;
      const newline = piece.subarray(0, bytesRead).indexOf(0x0a);
      const keep = newline >= 0 ? newline : bytesRead;
      piece.copy(line, length, 0, keep);
      piece.fill(0);
      length += keep;
      if (newline >= 0) return { line: line.subarray(0, length), complete: true };
    }
    return { line: line.subarray(0, length), complete: false };
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** The session meta of a Codex session file's first line (only that line is read, at most `maxBytes` of it), or null. */
async function readCodexSessionMeta(file: string, maxBytes: number): Promise<CodexSessionMeta | null> {
  const first = await readFirstLine(file, maxBytes);
  if (!first) return null;
  return codexSessionMeta(first.complete ? Buffer.concat([first.line, Buffer.from("\n")]) : first.line);
}

/**
 * The session meta in the start of a Codex session file: its first line when
 * it is all there (ending in a newline), else (a first line longer than what
 * was read) the fields that precede the long ones in it.
 */
export function codexSessionMeta(start: Buffer): CodexSessionMeta | null {
  const newline = start.indexOf(0x0a);
  const text = (newline >= 0 ? start.subarray(0, newline) : start).toString("utf8");
  let line: unknown;
  try {
    line = JSON.parse(text);
  } catch {
    return newline >= 0 ? null : codexSessionMetaFromPrefix(text);
  }
  if (!isJsonObject(line) || line.type !== "session_meta" || !isJsonObject(line.payload)) return null;
  const payload = line.payload;
  const id = typeof payload.id === "string" && UUID.test(payload.id) ? payload.id.toLowerCase() : null;
  const cwd = typeof payload.cwd === "string" && payload.cwd.length > 0 && payload.cwd.length <= START_IN_APP_MAX_CWD_LENGTH ? payload.cwd : null;
  if (!id || !cwd) return null;
  const root = typeof payload.session_id === "string" && UUID.test(payload.session_id) ? payload.session_id.toLowerCase() : id;
  const parent = typeof payload.parent_thread_id === "string" && UUID.test(payload.parent_thread_id) ? payload.parent_thread_id.toLowerCase() : null;
  const main = !("parent_thread_id" in payload) && !isJsonObject(payload.source) && root === id;
  return { id, cwd, began: parseIsoTime(payload.timestamp) ?? parseIsoTime(line.timestamp), main, parent, root };
}

const JSON_STRING = /"((?:[^"\\\u0000-\u001f]|\\.){0,16384})"/;

function codexSessionMetaFromPrefix(text: string): CodexSessionMeta | null {
  const payloadAt = text.indexOf('"payload":{');
  if (payloadAt < 0 || !text.slice(0, payloadAt).includes('"type":"session_meta"')) return null;
  let body = text.slice(payloadAt + '"payload":{'.length);
  const longFields = body.search(/"(?:base_instructions|git|context_window)":/);
  if (longFields >= 0) body = body.slice(0, longFields);
  const field = (name: string): string | null => {
    const at = body.indexOf(`"${name}":`);
    if (at < 0) return null;
    const match = JSON_STRING.exec(body.slice(at + name.length + 3, at + name.length + 3 + 20_000));
    if (!match || match.index !== 0) return null;
    try {
      const value: unknown = JSON.parse(`"${match[1]}"`);
      return typeof value === "string" ? value : null;
    } catch {
      return null;
    }
  };
  const id = field("id")?.toLowerCase();
  const cwd = field("cwd");
  if (!id || !UUID.test(id) || !cwd || cwd.length > START_IN_APP_MAX_CWD_LENGTH) return null;
  const rootField = field("session_id")?.toLowerCase();
  const root = rootField && UUID.test(rootField) ? rootField : id;
  const parentField = field("parent_thread_id")?.toLowerCase();
  const parent = parentField && UUID.test(parentField) ? parentField : null;
  const main = !body.includes('"parent_thread_id":') && !/"source":\{/.test(body) && root === id;
  return { id, cwd, began: parseIsoTime(field("timestamp")), main, parent, root };
}

// Claude Code: <config>/projects/<folder name>/<session id>.jsonl, the folder
// name being the session's folder with every character but A-Z a-z 0-9 as
// "-"; past 200 characters, its first 200, "-" and a hash of the folder. The
// rule loses information (/work/app-ui and /work/app/ui share a name), so
// every candidate is checked against the working folder its file records. A
// session the desktop app runs in a worktree of its own lives under the
// folder's `.claude/worktrees/<name>`. Its subagents' files are
// `<session id>/subagents/*.jsonl`.

/** Claude Code's name for a folder's sessions folder (the same rule, character for character). */
export function claudeProjectFolderName(folder: string): string {
  const name = folder.replace(/[^a-zA-Z0-9]/g, "-");
  if (name.length <= CLAUDE_MAX_FOLDER_NAME) return name;
  let hash = 0;
  for (let index = 0; index < folder.length; index += 1) {
    hash = ((hash << 5) - hash + folder.charCodeAt(index)) | 0;
  }
  return `${name.slice(0, CLAUDE_MAX_FOLDER_NAME)}-${Math.abs(hash).toString(36)}`;
}

const CLAUDE_MAX_FOLDER_NAME = 200;
const CLAUDE_WORKTREES = "--claude-worktrees-";
const CLAUDE_SESSION = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;
const CWD_KEY = Buffer.from('"cwd":"');
/** The longest JSON string a recorded folder of 4,096 characters can take (every character escaped as \uXXXX). */
const MAX_ENCODED_CWD_BYTES = START_IN_APP_MAX_CWD_LENGTH * 6 + 16;

/**
 * The working folder a Claude Code session file records: the value of the
 * first `"cwd":"…"` in its first `maxBytes`. The file is scanned in pieces;
 * of each piece only the last few bytes are carried to the next (a key split
 * between pieces), and once the key is found only the value's bytes are kept
 * until its closing quote. Nothing else of the file is kept. In JSON a `"`
 * inside a string is always escaped, so `"cwd":"` can only be a key; in
 * Claude Code's transcripts the first one is the line's own `cwd`, the folder
 * the session runs in. Null when none is found within `maxBytes`.
 */
export async function readRecordedCwd(file: string, maxBytes: number = APP_SESSION_MAX_CWD_SCAN_BYTES): Promise<string | null> {
  const handle = await openRegularFile(file);
  if (!handle) return null;
  try {
    const piece = Buffer.alloc(APP_SESSION_CWD_SCAN_CHUNK_BYTES);
    let carry = Buffer.alloc(0);
    let value: Buffer | null = null;
    let offset = 0;
    while (offset < maxBytes) {
      const { bytesRead } = await handle.read(piece, 0, Math.min(piece.length, maxBytes - offset), offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
      const fresh = Buffer.from(piece.subarray(0, bytesRead));
      piece.fill(0);
      if (value === null) {
        const window = Buffer.concat([carry, fresh]);
        const at = window.indexOf(CWD_KEY);
        if (at < 0) {
          carry = Buffer.from(window.subarray(Math.max(0, window.length - (CWD_KEY.length - 1))));
          continue;
        }
        value = Buffer.from(window.subarray(at + CWD_KEY.length));
        carry = Buffer.alloc(0);
      } else {
        value = Buffer.concat([value, fresh]);
      }
      const end = closingQuote(value);
      if (end === -2) return null;
      if (end >= 0) return decodedFolder(value.subarray(0, end));
      if (value.length > MAX_ENCODED_CWD_BYTES) return null;
    }
    return null;
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** Where a JSON string's unescaped closing quote is in `bytes`; -1 when not yet there, -2 for a control byte (not JSON). */
function closingQuote(bytes: Buffer): number {
  for (let index = 0; index < bytes.length; index += 1) {
    const byte = bytes[index]!;
    if (byte === 0x5c) {
      index += 1;
      continue;
    }
    if (byte === 0x22) return index;
    if (byte < 0x20) return -2;
  }
  return -1;
}

function decodedFolder(encoded: Buffer): string | null {
  try {
    const folder: unknown = JSON.parse(`"${encoded.toString("utf8")}"`);
    return typeof folder === "string" && folder.length > 0 && folder.length <= START_IN_APP_MAX_CWD_LENGTH ? folder : null;
  } catch {
    return null;
  }
}

/**
 * Creation times of Claude Code session files learned by earlier lookups in
 * this process (a file's creation time never changes), so that a poll learns
 * only the files that are new since the last one. Bounded: emptied when full.
 */
const claudeCreationTimes = new Map<string, number>();
const MAX_REMEMBERED_CREATION_TIMES = 50_000;

/** Forgets what earlier lookups learned (for tests). */
export function forgetAppSessionCreationTimes(): void {
  claudeCreationTimes.clear();
}

type ClaudeCandidate = { file: string; folder: string; id: string; created: number; allowWorktree: boolean };

async function findClaudeSession(lookup: Lookup, claudeHome: string | null): Promise<FoundSession | null> {
  if (!claudeHome || !touchable(claudeHome, lookup.runtime.platform)) return null;
  const { paths } = lookup;
  const projects = paths.join(claudeHome, "projects");
  const insensitive = lookup.runtime.platform === "darwin" || lookup.runtime.platform === "win32";
  const fold = (name: string) => insensitive ? name.toLowerCase() : name;
  const exact = new Set<string>();
  const worktreePrefixes: string[] = [];
  for (const spelling of lookup.folderSpellings) {
    const name = claudeProjectFolderName(spelling);
    exact.add(fold(name));
    if (name.length + CLAUDE_WORKTREES.length < CLAUDE_MAX_FOLDER_NAME) worktreePrefixes.push(fold(`${name}${CLAUDE_WORKTREES}`));
  }
  const folders = (await listDirectory(projects, lookup)).flatMap(entry => {
    if (!entry.isDirectory()) return [];
    const name = fold(entry.name);
    if (exact.has(name)) return [{ name: entry.name, allowWorktree: false }];
    return worktreePrefixes.some(prefix => name.startsWith(prefix) && name.length > prefix.length) ? [{ name: entry.name, allowWorktree: true }] : [];
  });
  // Creation times are learned only within this share of the time limit; a
  // lookup that could not learn them all answers `timeout` (never a guess),
  // and the next one continues from what this one learned.
  const metadataDeadline = lookup.started + lookup.runtime.timeoutMs * METADATA_SHARE_OF_LIMIT;
  const candidates: ClaudeCandidate[] = [];
  for (const { name, allowWorktree } of folders) {
    const folder = paths.join(projects, name);
    // A session file created after the threshold changed its folder then: a
    // folder unchanged since cannot hold one, and its files are not looked at.
    checkTime(lookup);
    let folderChanged: number;
    try {
      folderChanged = (await lstat(folder)).mtimeMs;
    } catch {
      continue;
    }
    if (folderChanged < lookup.threshold) continue;
    for (const entry of await listDirectory(folder, lookup)) {
      const match = entry.isFile() ? CLAUDE_SESSION.exec(entry.name) : null;
      if (!match) continue;
      const file = paths.join(folder, entry.name);
      let created = claudeCreationTimes.get(file);
      if (created === undefined) {
        if (lookup.runtime.now() > metadataDeadline) throw new LookupTimeout();
        const times = await fileTimes(file, lookup);
        if (!times) continue;
        created = times.created;
        if (claudeCreationTimes.size >= MAX_REMEMBERED_CREATION_TIMES) claudeCreationTimes.clear();
        claudeCreationTimes.set(file, created);
      }
      if (created >= lookup.threshold) candidates.push({ file, folder, id: match[1]!.toLowerCase(), created, allowWorktree });
    }
  }
  candidates.sort((a, b) => a.created - b.created || (a.id < b.id ? -1 : 1));
  for (const candidate of candidates.slice(0, MAX_VERIFIED_CANDIDATES)) {
    const times = await fileTimes(candidate.file, lookup);
    if (!times) {
      claudeCreationTimes.delete(candidate.file);
      continue;
    }
    if (times.size === 0) continue;
    checkTime(lookup);
    const recorded = await readRecordedCwd(candidate.file);
    if (recorded === null) continue;
    const placement = await placeFolder(lookup, recorded);
    if (placement !== "folder" && !(placement === "worktree" && candidate.allowWorktree)) continue;
    // Its activity: its own file and its subagents' files.
    let lastActivity = times.modified;
    const subagents = paths.join(candidate.folder, candidate.id, "subagents");
    let counted = 0;
    for (const entry of await listDirectory(subagents, lookup)) {
      if (counted >= lookup.runtime.maxFiles) break;
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
      counted += 1;
      const child = await fileTimes(paths.join(subagents, entry.name), lookup);
      if (child) lastActivity = Math.max(lastActivity, child.modified);
    }
    return { id: candidate.id, began: candidate.created, lastActivity };
  }
  return null;
}

// ---------------------------------------------------------------------------
// The tools

export type StartInAppToolOptions = {
  audit?: OpenInAppAuditLogger;
  /** The coding turn tool's folder policy (see StartInAppSettings.allowedFolder). */
  allowedFolder: (cwd: string) => string | null | Promise<string | null>;
  runtime?: Partial<StartInAppRuntime>;
  sessionRuntime?: Partial<AppSessionRuntime>;
};

/** The server-only coding_agent.start_in_app. Refused for agent runs before anything else. */
export function startInAppToolDefinition(options: StartInAppToolOptions): ToolDefinition {
  return {
    name: START_IN_APP_TOOL,
    description: "Open the harness's desktop app on this computer with a new session in a folder and a prompt filled in, not sent: a new Codex thread in the Codex app, or a new Claude Code session in the Claude desktop app. For the Clero server's own request on the computer owner's click only; refused for agent runs.",
    requiresLease: false,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        harness: { type: "string", enum: [...OPEN_IN_APP_HARNESSES], description: "The harness whose desktop app opens the new session." },
        cwd: { type: "string", description: "The absolute folder the session works in; one the coding turn tool would accept." },
        prompt: { type: "string", description: `The text filled in, 1 to ${START_IN_APP_MAX_PROMPT_LENGTH} characters.` }
      },
      required: ["harness", "cwd", "prompt"]
    },
    handler: (args, context) => handleStartInApp(args, context, options)
  };
}

/** The server-only coding_agent.app_session. Refused for agent runs before anything else. */
export function appSessionToolDefinition(options: Pick<StartInAppToolOptions, "audit" | "sessionRuntime">): ToolDefinition {
  return {
    name: APP_SESSION_TOOL,
    description: "Find the desktop app session of a folder that began at or after a time, and when its files last changed. Returns the session id and times only, never anything of a session's content. Reads folder listings and file sizes and times; of a Codex session file only its first line (at most 64 KB) for the session's id, folder and start; of a Claude Code session file only the folder it records (its first \"cwd\" value, scanning at most its first 256 KB and keeping nothing else). For the Clero server's own request only; refused for agent runs.",
    requiresLease: false,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        harness: { type: "string", enum: [...OPEN_IN_APP_HARNESSES], description: "The harness whose sessions are looked at." },
        cwd: { type: "string", description: "The absolute folder the session works in." },
        since: { type: "string", description: "An ISO 8601 time; sessions that began more than 60 seconds before it are not counted." }
      },
      required: ["harness", "cwd", "since"]
    },
    handler: (args, context) => handleAppSession(args, context, options)
  };
}

/** The given definitions plus coding_agent.start_in_app and coding_agent.app_session, whenever the coding tools are there. */
export function withStartInAppTools(definitions: ToolDefinition[], options: StartInAppToolOptions): ToolDefinition[] {
  if (!definitions.some(definition => definition.name === "coding_agent.get_status")) {
    return definitions;
  }
  return [...definitions, startInAppToolDefinition(options), appSessionToolDefinition(options)];
}

/**
 * What a generic audit record may keep of a call's arguments: for these two
 * tools only the harness (never the folder or the prompt); every other tool's
 * arguments as they are, except attached images (coding_agent.start_task
 * `images`), which keep only { name, mime_type, bytes }, never their bytes.
 */
export function auditedToolArguments(tool: string, args: JsonObject): JsonObject {
  if (tool !== START_IN_APP_TOOL && tool !== APP_SESSION_TOOL) return redactTurnImagePayloads(args) as JsonObject;
  const harness = args.harness === "codex" || args.harness === "claude-code" ? args.harness : null;
  return { harness };
}

function namedHarness(args: JsonObject): OpenInAppHarness | null {
  const named = isJsonObject(args) ? args.harness : undefined;
  return named === "codex" || named === "claude-code" ? named : null;
}

function auditRecorder(options: { audit?: OpenInAppAuditLogger }, context: ToolExecutionContext, event: string, tool: string) {
  return (metadata: JsonObject) => options.audit?.record({ at: new Date().toISOString(), event, requestId: context.requestId, tool, metadata });
}

async function handleStartInApp(args: JsonObject, context: ToolExecutionContext, options: StartInAppToolOptions): Promise<JsonObject> {
  const record = auditRecorder(options, context, "coding_agent_start_in_app", START_IN_APP_TOOL);
  const harness = namedHarness(args);
  if (isAgentRunCall(context)) {
    record({ harness, ok: false, code: null, refused: "agent_run" });
    throw new ToolExecutionError("approval_denied", "coding_agent.start_in_app is only for the Clero server's own request and is refused for agent runs.");
  }
  let input: StartInAppInput;
  try {
    input = parseStartInAppInput(args, options.runtime?.platform ?? process.platform);
  } catch (error: unknown) {
    record({ harness, ok: false, code: null, refused: "invalid_arguments" });
    throw error;
  }
  let result: StartInAppResult;
  try {
    result = await startInApp(input, { allowedFolder: options.allowedFolder }, options.runtime);
  } catch {
    result = { ok: false, harness: input.harness, code: "failed" };
  }
  record({ harness: result.harness, ok: result.ok, code: result.ok ? null : result.code });
  return result;
}

async function handleAppSession(args: JsonObject, context: ToolExecutionContext, options: Pick<StartInAppToolOptions, "audit" | "sessionRuntime">): Promise<JsonObject> {
  const record = auditRecorder(options, context, "coding_agent_app_session", APP_SESSION_TOOL);
  const harness = namedHarness(args);
  if (isAgentRunCall(context)) {
    record({ harness, ok: false, code: null, refused: "agent_run" });
    throw new ToolExecutionError("approval_denied", "coding_agent.app_session is only for the Clero server's own request and is refused for agent runs.");
  }
  let input: AppSessionInput;
  try {
    input = parseAppSessionInput(args, options.sessionRuntime?.platform ?? process.platform);
  } catch (error: unknown) {
    record({ harness, ok: false, code: null, refused: "invalid_arguments" });
    throw error;
  }
  const result = await findAppSession(input, options.sessionRuntime);
  record(result.ok ? { harness: result.harness, ok: true, found: result.found } : { harness: result.harness, ok: false, code: result.code });
  return result;
}
