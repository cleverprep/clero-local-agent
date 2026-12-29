import type { ChildProcess } from "node:child_process";
import { spawn as spawnProcess } from "node:child_process";
import os from "node:os";
import path from "node:path";
import {
  detectCodingAgents,
  normalizeCodingAgentProviders,
  type CodingAgentProvider
} from "./index.ts";
import { lookupDesktopApp, type DesktopAppLookupOptions, type HarnessDesktopApp } from "./open-in-app.ts";
import {
  absolutePathEntries,
  harnessSearchDirectories,
  isAppBundleHarnessDirectory,
  normalizedDirectory,
  pathKeys,
  withHarnessSearchPath,
  type HarnessSearchPathOptions
} from "./harness-path.ts";

/*
 * Harness detection: on request, reports which coding harnesses this computer
 * has, their versions, whether each is signed in and, where the CLI can list
 * them, its models. Only the fixed commands in HARNESS_PROBES run, only for a
 * harness that is switched on, only from a file with the harness's own name in
 * an absolute location, each without a shell, bounded in time and output. None
 * gets stdin, except the model lists of Codex and Claude Code: these have no
 * plain command, so the CLI's own protocol is spoken over stdin with fixed
 * requests (ModelsDialogue) that never carry a prompt and never start a
 * session. Only parsed values leave this module: never a CLI's stdout, stderr,
 * exit text, environment or error.
 *
 * A bare harness name is looked up in the harness search path
 * (harness-path.ts): this process's absolute PATH entries, then the login
 * shell's, then the well-known install folders that exist, then (macOS) the
 * Codex app's bundled CLI folder. The probes run with that path, app bundle
 * folders left out, after their own PATH, as a task's harness does.
 */

export const HARNESS_DETECTION_REPORT_VERSION = 1;

export type HarnessCheckStatus = "ok" | "failed" | "timeout" | "unsupported" | "skipped";
export type HarnessSignInState = "signed_in" | "signed_out" | "unknown";
export type HarnessModel = { id: string; label: string };

export type HarnessDetection = {
  provider: CodingAgentProvider;
  /** Coding is on and the harness is in the configured list (not the runnable list). */
  enabled: boolean;
  /** `null` when the command is a relative path, which each task resolves in its own folder. */
  installed: boolean | null;
  command: string;
  path: string | null;
  version: string | null;
  sign_in: HarnessSignInState;
  models: HarnessModel[] | null;
  checks: { version: HarnessCheckStatus; sign_in: HarnessCheckStatus; models: HarnessCheckStatus };
  /** Whether the harness's desktop app is on this computer (open-in-app.ts). */
  desktop_app: HarnessDesktopApp;
};

export type HarnessDetectionReport = {
  report_version: number;
  detected_at: string;
  platform: string;
  harnesses: HarnessDetection[];
};

/** The configured commands and harness list to detect, plus whether coding is on. */
export type HarnessDetectionInput = {
  codingEnabled: boolean;
  provider?: unknown;
  providers?: unknown;
  command?: unknown;
  claude_command?: unknown;
  antigravity_command?: unknown;
  cursor_command?: unknown;
};

export type HarnessDetectionLimits = {
  versionMs: number;
  helpMs: number;
  signInMs: number;
  modelsMs: number;
  /** The whole detection; steps still running are stopped, steps not started are skipped. */
  totalMs: number;
  /** Time between SIGTERM and SIGKILL when a step is stopped. */
  killGraceMs: number;
  /** Per stream; past it the step is stopped and counts as failed. */
  maxOutputBytes: number;
};

export const HARNESS_DETECTION_LIMITS: Readonly<HarnessDetectionLimits> = Object.freeze({
  versionMs: 5_000,
  helpMs: 5_000,
  signInMs: 10_000,
  modelsMs: 15_000,
  totalMs: 40_000,
  killGraceMs: 2_000,
  maxOutputBytes: 256 * 1024
});

/** An identical request this soon after a detection finished gets that result again. */
export const HARNESS_DETECTION_REUSE_MS = 5_000;

export type HarnessDetectionOptions = {
  limits?: Partial<HarnessDetectionLimits>;
  /** Clock for `detected_at`. */
  now?: () => Date;
  /** Environment for the command lookup and the probes (default: this process's). */
  env?: NodeJS.ProcessEnv;
  /**
   * How the lookup goes beyond `env`'s own PATH (harness-path.ts); `false`
   * searches only its absolute entries. Default: the login shell's PATH and
   * the well-known install folders for this process's own environment, and
   * nothing more for an explicit `env`, which is taken as complete.
   */
  searchPath?: HarnessSearchPathOptions | false;
  /** Working directory of every probe (default: the user's home directory). */
  homeDirectory?: string;
  /** Default HARNESS_DETECTION_REUSE_MS; 0 always runs afresh. */
  reuseWindowMs?: number;
  /**
   * harnessDetectionGeneration() when the request was taken: a stop or a
   * configuration change since then refuses the request instead of running it.
   */
  generation?: number;
  /** The desktop app lookup (default: this computer's file system). */
  desktopApps?: DesktopAppLookupOptions;
};

type SignInFormat = "json" | "text";
/** How a CLI without a plain model list command is asked for its models over stdin. */
type ModelsDialogue = "codex-app-server" | "claude-initialize";
type ModelsProbe =
  | { readonly subcommand: string; readonly args: readonly string[]; readonly dialogue?: ModelsDialogue }
  /** Argument lists in order of preference: the first whose every `--flag` the help lists is run. */
  | { readonly variants: readonly (readonly string[])[]; readonly dialogue: ModelsDialogue };
type HarnessProbe = {
  readonly signIn: { readonly subcommand: string; readonly args: readonly string[]; readonly format: SignInFormat } | null;
  readonly models: ModelsProbe | null;
};

const VERSION_ARGS: readonly string[] = ["--version"];
const HELP_ARGS: readonly string[] = ["--help"];

const CLAUDE_MODELS_ARGS: readonly string[] = [
  "--print", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--no-session-persistence"
];

/**
 * The only commands detection runs. A sign-in or model command runs only when
 * the CLI's own `--help` lists its subcommand (for Claude Code's model list:
 * every flag it uses): an older CLI without it could take the words as a prompt
 * and start a session.
 *
 * Claude Code runs the person's SessionStart hooks even for a run that is only
 * asked for its models, so its model list always turns them off: with
 * `--safe-mode`, else (a CLI without it) with settings that disable all hooks
 * and no MCP servers; a CLI with neither is not asked.
 */
export const HARNESS_PROBES: Readonly<Record<CodingAgentProvider, HarnessProbe>> = Object.freeze({
  codex: {
    signIn: { subcommand: "login", args: ["login", "status"], format: "text" },
    models: { subcommand: "app-server", args: ["app-server"], dialogue: "codex-app-server" }
  },
  "claude-code": {
    signIn: { subcommand: "auth", args: ["auth", "status", "--json"], format: "json" },
    models: {
      variants: [
        [...CLAUDE_MODELS_ARGS, "--safe-mode"],
        [...CLAUDE_MODELS_ARGS, "--settings", '{"disableAllHooks":true}', "--strict-mcp-config"]
      ],
      dialogue: "claude-initialize"
    }
  },
  antigravity: { signIn: null, models: { subcommand: "models", args: ["models"] } },
  cursor: {
    signIn: { subcommand: "status", args: ["status"], format: "text" },
    models: { subcommand: "models", args: ["models"] }
  }
});

/** The file names (without `.exe` on Windows) detection is willing to run for each harness. */
export const HARNESS_EXECUTABLE_NAMES: Readonly<Record<CodingAgentProvider, readonly string[]>> = Object.freeze({
  codex: ["codex"],
  "claude-code": ["claude"],
  antigravity: ["agy", "antigravity"],
  cursor: ["agent", "cursor-agent"]
});

/**
 * The detection input for a daemon: the commands and harness list of its
 * stored coding configuration when it has one, else of its capability options.
 * Coding counts as on unless the capability options switch it off.
 */
export function harnessDetectionInput(
  configuration: { readonly [key: string]: unknown } | undefined,
  capabilities: {
    enabled?: unknown;
    provider?: unknown;
    providers?: unknown;
    command?: unknown;
    claudeCommand?: unknown;
    antigravityCommand?: unknown;
    cursorCommand?: unknown;
  } | undefined
): HarnessDetectionInput {
  const codingEnabled = capabilities?.enabled !== false;
  if (configuration) {
    return {
      codingEnabled,
      provider: configuration.provider,
      providers: configuration.providers,
      command: configuration.command,
      claude_command: configuration.claude_command,
      antigravity_command: configuration.antigravity_command,
      cursor_command: configuration.cursor_command
    };
  }
  return {
    codingEnabled,
    provider: capabilities?.provider,
    providers: capabilities?.providers,
    command: capabilities?.command,
    claude_command: capabilities?.claudeCommand,
    antigravity_command: capabilities?.antigravityCommand,
    cursor_command: capabilities?.cursorCommand
  };
}

/** What a detection ran, for the device's own audit log: never any output. */
export function harnessDetectionAuditMetadata(report: HarnessDetectionReport): {
  probed: { provider: string; path: string | null; checks: HarnessDetection["checks"] }[];
} {
  return {
    probed: report.harnesses
      .filter(entry => entry.checks.version !== "skipped")
      .map(entry => ({ provider: entry.provider, path: entry.path, checks: { ...entry.checks } }))
  };
}

type HarnessPlan = {
  provider: CodingAgentProvider;
  enabled: boolean;
  installed: boolean | null;
  command: string;
  path: string | null;
  /** Whether any process may be started for this harness. */
  probe: boolean;
};

type Deferred = {
  promise: Promise<HarnessDetectionReport>;
  resolve: (report: HarnessDetectionReport) => void;
  reject: (error: unknown) => void;
};
type DetectionJob = {
  key: string;
  plans: HarnessPlan[];
  limits: HarnessDetectionLimits;
  env: NodeJS.ProcessEnv;
  homeDirectory: string;
  now: () => Date;
  reuseWindowMs: number;
  desktopApps?: DesktopAppLookupOptions;
};

// At most one detection runs in this process, with at most one waiting; the
// waiting one always carries the most recent request's input.
let runningDetection: { key: string; promise: Promise<HarnessDetectionReport>; controller: AbortController; invalidated: boolean } | null = null;
let waitingDetection: { job: DetectionJob; deferred: Deferred; halted: boolean } | null = null;
let lastDetection: { key: string; finishedAt: number; reuseWindowMs: number; report: HarnessDetectionReport } | null = null;
let exitHookInstalled = false;
let detectionGeneration = 0;

const INVALIDATED = "Harness detection was stopped or its configuration changed.";

/** Changes whenever detection is stopped or invalidated; see HarnessDetectionOptions.generation. */
export function harnessDetectionGeneration(): number {
  return detectionGeneration;
}

/**
 * Probes the four harnesses in parallel (one harness's steps in order:
 * version, help, sign-in, models). Commands are resolved fresh from `input`
 * every time. A request while an identical detection runs shares it; a
 * different one waits for it and then runs with the latest waiting input.
 */
export function detectCodingHarnesses(
  input: HarnessDetectionInput,
  options: HarnessDetectionOptions = {}
): Promise<HarnessDetectionReport> {
  installExitHook();
  if (options.generation !== undefined && options.generation !== detectionGeneration) {
    return Promise.reject(new Error(INVALIDATED));
  }
  const env = options.env ?? process.env;
  const limits = detectionLimits(options.limits);
  const homeDirectory = options.homeDirectory ?? os.homedir();
  const windows = process.platform === "win32";
  const searchPath = options.searchPath ?? (options.env === undefined ? {} : false);
  const searchDirectories = searchPath === false
    ? uniqueEntries(absolutePathEntries(env, process.platform), windows)
    : harnessSearchDirectories(env, { ...searchPath, platform: process.platform });
  const plans = harnessPlans(input, env, searchDirectories);
  const key = JSON.stringify({ plans, limits, homeDirectory, searchDirectories });
  const reuseWindowMs = Math.max(0, options.reuseWindowMs ?? HARNESS_DETECTION_REUSE_MS);
  // The probes get the search path after their own PATH, as a task's harness
  // does: without app bundle folders, whose harness runs by its absolute path anyway.
  const probeEnv = withHarnessSearchPath(env, searchDirectories.filter(directory => !isAppBundleHarnessDirectory(directory, process.platform)), process.platform);
  const job: DetectionJob = { key, plans, limits, env: probeEnv, homeDirectory, now: options.now ?? (() => new Date()), reuseWindowMs, desktopApps: options.desktopApps };

  if (lastDetection && lastDetection.key === key && Date.now() - lastDetection.finishedAt < Math.min(reuseWindowMs, lastDetection.reuseWindowMs)) {
    return Promise.resolve(lastDetection.report);
  }
  if (runningDetection && runningDetection.key === key) {
    return runningDetection.promise;
  }
  if (runningDetection) {
    if (waitingDetection) {
      waitingDetection.job = job;
    } else {
      waitingDetection = { job, deferred: deferred(), halted: false };
    }
    return waitingDetection.deferred.promise;
  }
  return startDetection(job, false);
}

/**
 * Stops every probe this module started (SIGKILL to its process group) and
 * settles the running detection; a waiting one settles without starting any
 * process. Called when the daemon stops and when this process exits.
 */
export function stopCodingHarnessDetection(): void {
  detectionGeneration += 1;
  runningDetection?.controller.abort();
  if (waitingDetection) waitingDetection.halted = true;
  for (const probe of [...activeProbes]) probe.stop();
}

/**
 * Called when the coding configuration changes: the running detection's
 * probes are stopped (no later step starts under the old settings) and it is
 * refused, as is a waiting request and any request taken before the change.
 * The next request runs with the new configuration.
 */
export function invalidateCodingHarnessDetection(): void {
  detectionGeneration += 1;
  lastDetection = null;
  if (runningDetection) {
    runningDetection.invalidated = true;
    runningDetection.controller.abort();
  }
  const waiting = waitingDetection;
  waitingDetection = null;
  waiting?.deferred.reject(new Error(INVALIDATED));
  for (const probe of [...activeProbes]) probe.stop();
}

function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once("exit", stopCodingHarnessDetection);
}

function startDetection(job: DetectionJob, halted: boolean): Promise<HarnessDetectionReport> {
  const controller = new AbortController();
  if (halted) controller.abort();
  let invalidated = false;
  const promise = runDetection(job, controller.signal).then(report => {
    if (invalidated) throw new Error(INVALIDATED);
    return report;
  });
  const running = {
    key: job.key,
    promise,
    controller,
    get invalidated() { return invalidated; },
    set invalidated(value: boolean) { invalidated = value; }
  };
  runningDetection = running;
  const settle = (report: HarnessDetectionReport | null) => {
    if (runningDetection?.promise === promise) runningDetection = null;
    if (report && !halted) {
      lastDetection = { key: job.key, finishedAt: Date.now(), reuseWindowMs: job.reuseWindowMs, report };
    }
    const next = waitingDetection;
    waitingDetection = null;
    if (next) {
      startDetection(next.job, next.halted).then(next.deferred.resolve, next.deferred.reject);
    }
  };
  promise.then(report => settle(report), () => settle(null));
  return promise;
}

function deferred(): Deferred {
  let resolve!: (report: HarnessDetectionReport) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<HarnessDetectionReport>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

export function harnessQuotaExecutable(input: HarnessDetectionInput, provider: CodingAgentProvider): string | null {
  const plans = harnessPlans(input, process.env, harnessSearchDirectories(process.env));
  return plans.find(plan => plan.provider === provider && plan.probe)?.path ?? null;
}

/** A harness to sign in to: whether it is there, and its executable when Clero may run it itself. */
export type HarnessLoginTarget = { installed: boolean; command: string | null };

/** A command only a task's folder can answer counts as installed: the sign-in is then refused as one Clero cannot run. */
export function harnessLoginTarget(input: HarnessDetectionInput, provider: CodingAgentProvider): HarnessLoginTarget {
  const plan = harnessPlans(input, process.env, harnessSearchDirectories(process.env)).find(plan => plan.provider === provider);
  return { installed: plan !== undefined && plan.installed !== false, command: plan?.probe ? plan.path : null };
}

function harnessPlans(input: HarnessDetectionInput, env: NodeJS.ProcessEnv, searchDirectories: string[]): HarnessPlan[] {
  const windows = process.platform === "win32";
  const { providers } = normalizeCodingAgentProviders(input.provider, input.providers);
  // A bare name is looked up only in the absolute folders of the search path:
  // never in the daemon's current folder or a relative PATH entry.
  return detectCodingAgents(input, { env: withPathEntries(env, searchDirectories, windows) }).map(agent => {
    const unanswerable = isTaskRelativeCommand(agent.command, windows) ||
      (!agent.installed && bareLookupDependsOnTask(agent.command, env, process.platform));
    const enabled = input.codingEnabled === true && providers.includes(agent.provider);
    const installed = unanswerable ? null : agent.installed;
    const resolved = unanswerable ? null : agent.path;
    return {
      provider: agent.provider,
      enabled,
      installed,
      command: agent.command,
      path: resolved,
      probe: enabled && installed === true && resolved !== null &&
        mayProbe(agent.provider, agent.command, resolved, searchDirectories, windows)
    };
  });
}

/**
 * Only the harness's own executable, at an absolute path, found for a bare
 * name in an absolute folder of the search path. On Windows a `.cmd` or `.bat` file is never
 * run: it would go through cmd.exe, which is a shell.
 */
function mayProbe(
  provider: CodingAgentProvider,
  command: string,
  resolved: string,
  absoluteEntries: string[],
  windows: boolean
): boolean {
  const paths = windows ? path.win32 : path.posix;
  if (!paths.isAbsolute(resolved)) return false;
  let name = paths.basename(resolved);
  if (windows) {
    if (/\.(?:cmd|bat)$/i.test(name)) return false;
    name = name.replace(/\.exe$/i, "").toLowerCase();
  }
  if (!HARNESS_EXECUTABLE_NAMES[provider].includes(name)) return false;
  if (hasPathSeparator(command.trim(), windows)) return true;
  const directory = normalizedDirectory(paths.dirname(resolved), windows);
  return absoluteEntries.some(entry => windows ? entry.toLowerCase() === directory.toLowerCase() : entry === directory);
}

function hasPathSeparator(command: string, windows: boolean): boolean {
  return command.includes("/") || (windows && (command.includes("\\") || command.includes(":")));
}

/**
 * A relative path with a separator (including `~/…`, which spawn does not
 * expand): the adapters run it relative to each task's folder, so whether it
 * is installed cannot be answered here.
 */
function isTaskRelativeCommand(command: string, windows: boolean): boolean {
  const trimmed = command.trim();
  return hasPathSeparator(trimmed, windows) && !(windows ? path.win32 : path.posix).isAbsolute(trimmed);
}

/**
 * Whether a bare command name not found in the absolute PATH entries could
 * still be found by a task: only through a relative (or empty) PATH entry,
 * which a task resolves in its own folder, on any platform. On Windows spawn
 * also searches the task's own folder; an executable placed there is not seen
 * by detection.
 */
export function bareLookupDependsOnTask(
  command: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform
): boolean {
  const windows = platform === "win32";
  return !hasPathSeparator(command.trim(), windows) && hasRelativePathEntry(env, windows);
}

function hasRelativePathEntry(env: NodeJS.ProcessEnv, windows: boolean): boolean {
  const paths = windows ? path.win32 : path.posix;
  const key = pathKeys(env, windows)[0];
  const value = key ? env[key] : undefined;
  if (!value) return false;
  return value
    .split(windows ? ";" : ":")
    .map(entry => windows ? entry.trim().replace(/^"(.*)"$/, "$1") : entry)
    .some(entry => entry === "" || !paths.isAbsolute(entry));
}

/** `env` whose PATH is exactly `entries`: all the bare-name lookup searches. */
function withPathEntries(env: NodeJS.ProcessEnv, entries: string[], windows: boolean): NodeJS.ProcessEnv {
  const lookup: NodeJS.ProcessEnv = { ...env };
  const keys = pathKeys(env, windows);
  for (const key of keys.slice(1)) delete lookup[key];
  lookup[keys[0] ?? "PATH"] = entries.join(windows ? ";" : ":");
  return lookup;
}

function uniqueEntries(entries: string[], windows: boolean): string[] {
  const seen = new Set<string>();
  return entries.filter(entry => {
    const key = windows ? entry.toLowerCase() : entry;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

async function runDetection(job: DetectionJob, stop: AbortSignal): Promise<HarnessDetectionReport> {
  const detectedAt = job.now().toISOString();
  const deadline = new AbortController();
  const deadlineAt = Date.now() + job.limits.totalMs;
  const deadlineTimer = setTimeout(() => deadline.abort(), job.limits.totalMs);
  const onStop = () => deadline.abort();
  if (stop.aborted) deadline.abort();
  stop.addEventListener("abort", onStop, { once: true });
  try {
    const context = { limits: job.limits, env: probeEnvironment(job.env), cwd: job.homeDirectory, signal: deadline.signal };
    // The desktop app lookup runs after the probe, under the same deadline, and is stopped with it.
    const desktopApps: DesktopAppLookupOptions = { homeDirectory: job.homeDirectory, ...job.desktopApps, signal: deadline.signal, deadline: deadlineAt };
    const harnesses = await Promise.all(job.plans.map(async plan => ({ ...await probeHarness(plan, context), desktop_app: await lookupDesktopApp(plan.provider, desktopApps) })));
    return {
      report_version: HARNESS_DETECTION_REPORT_VERSION,
      detected_at: detectedAt,
      platform: process.platform,
      harnesses
    };
  } finally {
    clearTimeout(deadlineTimer);
    stop.removeEventListener("abort", onStop);
  }
}

type ProbeContext = {
  limits: HarnessDetectionLimits;
  env: NodeJS.ProcessEnv;
  cwd: string;
  signal: AbortSignal;
};

async function probeHarness(plan: HarnessPlan, context: ProbeContext): Promise<Omit<HarnessDetection, "desktop_app">> {
  const probe = HARNESS_PROBES[plan.provider];
  const entry: Omit<HarnessDetection, "desktop_app"> = {
    provider: plan.provider,
    enabled: plan.enabled,
    installed: plan.installed,
    command: plan.command,
    path: plan.path,
    version: null,
    sign_in: "unknown",
    models: null,
    checks: { version: "skipped", sign_in: "skipped", models: "skipped" }
  };
  const executable = plan.path;
  if (!plan.probe || !executable) {
    return entry;
  }
  const run = (args: readonly string[], timeoutMs: number, dialogue?: ProbeDialogue) => runProbe(executable, args, {
    timeoutMs,
    dialogue,
    killGraceMs: context.limits.killGraceMs,
    maxOutputBytes: context.limits.maxOutputBytes,
    cwd: context.cwd,
    env: context.env,
    signal: context.signal
  });

  const version = await run(VERSION_ARGS, context.limits.versionMs);
  if (version.outcome === "not_started") {
    return entry;
  }
  if (!probe.signIn) entry.checks.sign_in = "unsupported";
  if (!probe.models) entry.checks.models = "unsupported";
  if (version.outcome === "spawn_error") {
    // The file cannot be run at all, so the later steps are pointless.
    entry.checks.version = "failed";
    return entry;
  }
  if (version.outcome === "exited") {
    entry.version = parseHarnessVersion(version.stdout, version.stderr);
  }
  entry.checks.version = version.outcome === "timeout" ? "timeout" : entry.version ? "ok" : "failed";

  const help = await run(HELP_ARGS, context.limits.helpMs);
  if (help.outcome !== "exited") {
    // Without the help text the gate cannot be answered: sign-in and models stay skipped.
    return entry;
  }
  const helpText = `${help.stdout}\n${help.stderr}`;

  if (probe.signIn) {
    if (!helpListsCommand(helpText, probe.signIn.subcommand)) {
      entry.checks.sign_in = "unsupported";
    } else {
      const status = await run(probe.signIn.args, context.limits.signInMs);
      if (status.outcome === "exited") {
        entry.sign_in = parseHarnessSignIn(probe.signIn.format, status.stdout, status.stderr, status.exitCode);
        entry.checks.sign_in = entry.sign_in === "unknown" ? "failed" : "ok";
      } else if (status.outcome === "timeout") {
        entry.checks.sign_in = "timeout";
      } else if (status.outcome !== "not_started") {
        entry.checks.sign_in = "failed";
      }
    }
  }

  if (probe.models) {
    const args = modelsArguments(probe.models, helpText);
    if (!args) {
      entry.checks.models = "unsupported";
    } else {
      const dialogue = probe.models.dialogue;
      const list = await run(args, context.limits.modelsMs, dialogue && MODELS_DIALOGUES[dialogue]());
      const models = dialogue
        ? list.answer
        : list.outcome === "exited" && list.exitCode === 0 ? parseHarnessModels(list.stdout) : null;
      if (models) {
        entry.models = models.length > 0 ? models : null;
        entry.checks.models = "ok";
      } else if (list.outcome === "timeout") {
        entry.checks.models = "timeout";
      } else if (list.outcome !== "not_started") {
        // A failed list is not read at all.
        entry.checks.models = "failed";
      }
    }
  }
  return entry;
}

/** The model list arguments the CLI's own help allows, or null when it lists none of them. */
function modelsArguments(probe: ModelsProbe, helpText: string): readonly string[] | null {
  if ("variants" in probe) {
    return probe.variants.find(args => args.every(arg => !arg.startsWith("--") || helpListsFlag(helpText, arg))) ?? null;
  }
  return helpListsCommand(helpText, probe.subcommand) ? probe.args : null;
}

function detectionLimits(overrides: Partial<HarnessDetectionLimits> | undefined): HarnessDetectionLimits {
  const limits: HarnessDetectionLimits = { ...HARNESS_DETECTION_LIMITS };
  for (const name of Object.keys(limits) as (keyof HarnessDetectionLimits)[]) {
    const value = overrides?.[name];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
      limits[name] = value;
    }
  }
  return limits;
}

/** The daemon's environment without its own credentials, plus settings that keep CLIs quiet. */
export function probeEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const probeEnv: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    const upper = name.toUpperCase();
    if (upper === "CLERO_LOCAL_RUNTIME_TOKEN" || (upper.startsWith("CLERO_") && /TOKEN|SECRET|KEY/.test(upper))) continue;
    probeEnv[name] = value;
  }
  return { ...probeEnv, CI: "1", TERM: "dumb", NO_COLOR: "1", NO_OPEN_BROWSER: "1" };
}

// ---------------------------------------------------------------------------
// Running one probe

type ProbeOutcome = "exited" | "answered" | "timeout" | "overflow" | "spawn_error" | "not_started";
type ProbeRun = {
  outcome: ProbeOutcome;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  /** What a dialogue ended with; null without one, without an answer or for a refused request. */
  answer: HarnessModel[] | null;
};
/**
 * A conversation in JSON lines with a CLI over its stdin and stdout. It ends
 * with `done` (null: the CLI refused or its answer is not a model list).
 */
type ProbeDialogue = {
  readonly opening: string;
  /** Whether stdin is closed after the opening line, instead of at the answer. */
  readonly closeAfterOpening: boolean;
  /** Takes each whole stdout line that is a JSON object; null waits for the next one. */
  readonly receive: (message: Record<string, unknown>) => { send: string } | { done: HarnessModel[] | null } | null;
};
type ProbeRunOptions = {
  timeoutMs: number;
  dialogue?: ProbeDialogue;
  killGraceMs: number;
  maxOutputBytes: number;
  cwd: string;
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
};

/** Probes running now, so that stopCodingHarnessDetection can end them. */
const activeProbes = new Set<{ stop: () => void }>();

/** How long a probe whose own process exited may keep its pipes open (a stray helper) before its output is taken as is. */
const PIPE_DRAIN_MS = 500;
/** After SIGKILL the result waits this long for the process to go, then gives up waiting. */
const KILL_WAIT_MS = 1_000;
/** After a dialogue's answer stdin is closed, and the CLI has this long to exit by itself before it is stopped. */
const ANSWER_EXIT_MS = 1_000;

/**
 * Runs one fixed command without a shell and never throws. On its time limit,
 * the detection deadline or the output cap, the whole process tree is stopped:
 * SIGTERM to its process group (taskkill /T on Windows), SIGKILL (taskkill /T /F)
 * after the grace period. With a dialogue the run is over at its answer: the
 * CLI's stdin is closed, its later output is dropped, and it is stopped the
 * same way when it does not exit by itself. Such a run returns no output.
 */
function runProbe(file: string, args: readonly string[], options: ProbeRunOptions): Promise<ProbeRun> {
  if (options.signal.aborted) {
    return Promise.resolve({ outcome: "not_started", exitCode: null, stdout: "", stderr: "", answer: null });
  }
  const windows = process.platform === "win32";
  const dialogue = options.dialogue;
  return new Promise(resolve => {
    let child: ChildProcess;
    try {
      child = spawnProcess(file, [...args], {
        cwd: options.cwd,
        env: options.env,
        stdio: [dialogue ? "pipe" : "ignore", "pipe", "pipe"],
        // Its own process group lets a stop reach whatever the CLI started.
        detached: !windows,
        windowsHide: true
      });
    } catch {
      resolve({ outcome: "spawn_error", exitCode: null, stdout: "", stderr: "", answer: null });
      return;
    }
    const output = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
    const sizes = { stdout: 0, stderr: 0 };
    let stopping: "timeout" | "overflow" | "answered" | null = null;
    let answered: { models: HarnessModel[] | null } | null = null;
    let partialLine: Buffer[] = [];
    let settled = false;
    let exited = false;
    let exitCode: number | null = null;
    let forceTimer: NodeJS.Timeout | undefined;
    let waitTimer: NodeJS.Timeout | undefined;
    let drainTimer: NodeJS.Timeout | undefined;
    let answerTimer: NodeJS.Timeout | undefined;

    const handle = {
      stop: () => {
        // The daemon is going away: no grace period.
        if (!exited || !windows) signalProcessTree(child, "SIGKILL");
        destroyPipes();
        finish(stopping ?? "timeout");
      }
    };
    activeProbes.add(handle);

    const finish = (outcome: ProbeOutcome) => {
      if (settled) return;
      settled = true;
      activeProbes.delete(handle);
      clearTimeout(limitTimer);
      if (forceTimer) clearTimeout(forceTimer);
      if (waitTimer) clearTimeout(waitTimer);
      if (drainTimer) clearTimeout(drainTimer);
      if (answerTimer) clearTimeout(answerTimer);
      options.signal.removeEventListener("abort", onDeadline);
      resolve({
        // An answer already given counts, however the process ended after it.
        outcome: answered ? "answered" : outcome,
        exitCode: outcome === "exited" ? exitCode : null,
        stdout: Buffer.concat(output.stdout).toString("utf8"),
        stderr: Buffer.concat(output.stderr).toString("utf8"),
        answer: answered ? answered.models : null
      });
    };
    const destroyPipes = () => {
      child.stdin?.destroy();
      child.stdout?.destroy();
      child.stderr?.destroy();
    };
    const stop = (reason: "timeout" | "overflow" | "answered") => {
      if (stopping || settled) return;
      stopping = reason;
      clearTimeout(limitTimer);
      if (drainTimer) clearTimeout(drainTimer);
      if (answerTimer) clearTimeout(answerTimer);
      signalProcessTree(child, "SIGTERM");
      forceTimer = setTimeout(() => {
        signalProcessTree(child, "SIGKILL");
        destroyPipes();
        waitTimer = setTimeout(() => finish(reason), KILL_WAIT_MS);
      }, options.killGraceMs);
    };
    const onDeadline = () => stop("timeout");
    const limitTimer = setTimeout(() => stop("timeout"), options.timeoutMs);
    options.signal.addEventListener("abort", onDeadline, { once: true });

    const settleAnswer = (models: HarnessModel[] | null) => {
      answered = { models };
      partialLine = [];
      clearTimeout(limitTimer);
      child.stdin?.end();
      if (!exited) answerTimer = setTimeout(() => stop("answered"), ANSWER_EXIT_MS);
    };
    const converse = (talk: ProbeDialogue, chunk: Buffer) => {
      let start = 0;
      for (let end = chunk.indexOf(10); end >= 0; end = chunk.indexOf(10, start)) {
        partialLine.push(chunk.subarray(start, end));
        start = end + 1;
        const line = Buffer.concat(partialLine).toString("utf8").trim();
        partialLine = [];
        const message = line.startsWith("{") ? jsonObject(line) : null;
        const step = message && talk.receive(message);
        if (!step) continue;
        if ("done" in step) {
          settleAnswer(step.done);
          return;
        }
        child.stdin?.write(`${step.send}\n`);
      }
      if (start < chunk.length) partialLine.push(chunk.subarray(start));
    };
    const collect = (stream: "stdout" | "stderr") => (chunk: Buffer) => {
      if (stopping || settled || answered) return;
      const room = options.maxOutputBytes - sizes[stream];
      if (chunk.length > room) {
        if (room > 0 && !dialogue) output[stream].push(chunk.subarray(0, room));
        sizes[stream] = options.maxOutputBytes;
        stop("overflow");
        return;
      }
      sizes[stream] += chunk.length;
      if (!dialogue) {
        output[stream].push(chunk);
      } else if (stream === "stdout") {
        converse(dialogue, chunk);
      }
    };
    child.stdout?.on("data", collect("stdout"));
    child.stderr?.on("data", collect("stderr"));
    child.on("exit", code => {
      exited = true;
      exitCode = code;
      if (stopping) {
        // Helpers in the group may still hold the pipes; stop them too. Not on
        // Windows: there the pid may already belong to another process.
        const reason = stopping;
        if (!windows) signalProcessTree(child, "SIGKILL");
        destroyPipes();
        finish(reason);
        return;
      }
      // It exited within its limit: a helper holding the pipes cannot turn that into a timeout.
      clearTimeout(limitTimer);
      if (answerTimer) clearTimeout(answerTimer);
      // Whatever it left in its process group (a helper holding the pipes or
      // with its output redirected) is ended now, before the run settles.
      if (!windows) signalProcessTree(child, "SIGKILL");
      drainTimer = setTimeout(() => {
        destroyPipes();
        finish("exited");
      }, PIPE_DRAIN_MS);
    });
    child.on("close", () => {
      if (stopping) {
        finish(stopping);
      } else if (exited) {
        finish("exited");
      }
    });
    child.on("error", () => {
      if (stopping && !exited) return;
      finish(stopping ?? (exited ? "exited" : "spawn_error"));
    });
    if (dialogue && child.stdin) {
      // A CLI that closed its stdin or exited: the exit or the time limit settles the run.
      child.stdin.on("error", () => undefined);
      child.stdin.write(`${dialogue.opening}\n`);
      if (dialogue.closeAfterOpening) child.stdin.end();
    }
  });
}

export function signalProcessTree(child: ChildProcess, signal: "SIGTERM" | "SIGKILL"): void {
  const pid = child.pid;
  if (!pid) return;
  if (process.platform === "win32") {
    const systemRoot = process.env.SystemRoot?.trim();
    const taskkill = systemRoot ? path.win32.join(systemRoot, "System32", "taskkill.exe") : "taskkill.exe";
    // Without /F taskkill asks the processes to close; /F terminates them.
    const killArgs = signal === "SIGKILL" ? ["/PID", String(pid), "/T", "/F"] : ["/PID", String(pid), "/T"];
    try {
      const killer = spawnProcess(taskkill, killArgs, { stdio: "ignore", windowsHide: true });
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

// ---------------------------------------------------------------------------
// The model list dialogues: fixed requests only

/** `model/list` answers in pages; a list still unfinished after this many is taken as it is. */
const MAX_MODEL_PAGES = 10;
const MAX_CURSOR_LENGTH = 512;

const MODELS_DIALOGUES: Readonly<Record<ModelsDialogue, () => ProbeDialogue>> = {
  "codex-app-server": codexModelsDialogue,
  "claude-initialize": claudeModelsDialogue
};

/** Codex's app-server: `initialize`, then `model/list` page by page. No thread is started. */
function codexModelsDialogue(): ProbeDialogue {
  const entries: unknown[] = [];
  let request = 1;
  let lastCursor = "";
  const listRequest = (cursor?: string) => {
    request += 1;
    return JSON.stringify({ id: request, method: "model/list", params: cursor === undefined ? {} : { cursor } });
  };
  return {
    opening: JSON.stringify({
      id: 1, method: "initialize", params: { clientInfo: { name: "clero", title: "Clero", version: "1" }, capabilities: null }
    }),
    // app-server exits when its stdin closes, so it stays open until the answer.
    closeAfterOpening: false,
    receive: message => {
      // Notifications and app-server's own requests carry a method; answers do not.
      if ("method" in message || message.id !== request) return null;
      const result = record(message.result);
      if (!result) return { done: null };
      if (request === 1) return { send: `${JSON.stringify({ method: "initialized" })}\n${listRequest()}` };
      if (!Array.isArray(result.data)) return { done: null };
      entries.push(...result.data);
      const cursor = result.nextCursor;
      if (typeof cursor === "string" && cursor && cursor !== lastCursor && cursor.length <= MAX_CURSOR_LENGTH && request <= MAX_MODEL_PAGES) {
        lastCursor = cursor;
        return { send: listRequest(cursor) };
      }
      return { done: parseCodexModels(entries) };
    }
  };
}

/** Claude Code's stream-json control channel: `initialize` alone, without any user message. */
function claudeModelsDialogue(): ProbeDialogue {
  const requestId = "models";
  return {
    opening: JSON.stringify({ type: "control_request", request_id: requestId, request: { subtype: "initialize" } }),
    closeAfterOpening: true,
    receive: message => {
      const response = message.type === "control_response" ? record(message.response) : null;
      if (response?.request_id !== requestId) return null;
      const models = response.subtype === "success" ? record(response.response)?.models : null;
      return { done: Array.isArray(models) ? parseClaudeModels(models) : null };
    }
  };
}

// ---------------------------------------------------------------------------
// Parsing (on the device; only these values leave it). Every parser skips a
// line longer than MAX_PARSED_LINE before any regular expression runs, and
// every quantifier is bounded, so 256 KB of output parses in linear time.

const MAX_PARSED_LINE = 512;

// OSC (ESC ] … BEL or ESC \), DCS / SOS / PM / APC (ESC P|X|^|_ … ESC \), CSI, other two-byte escapes.
const ANSI_ESCAPES = /\u001B\][^\u0007\u001B]{0,512}(?:\u0007|\u001B\\)?|\u001B[PX^_][^\u001B]{0,512}(?:\u001B\\)?|\u001B\[[0-?]{0,32}[ -/]{0,8}[@-~]|\u001B[@-Z\\-_]|\u009B[0-?]{0,32}[ -/]{0,8}[@-~]/g;

function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPES, "");
}

function splitLines(text: string): string[] {
  return text.split(/\r\n|\r|\n/);
}

/** The lines of `text` short enough to parse, with escape sequences removed. */
function parsedLines(text: string): string[] {
  const lines: string[] = [];
  for (const raw of splitLines(text)) {
    if (raw.length <= MAX_PARSED_LINE) lines.push(stripAnsi(raw));
  }
  return lines;
}

const VERSION_TOKEN = /^v?(\d{1,20}(?:\.\d{1,20}){1,3}(?:[-+][0-9A-Za-z.]{1,24})?)$/;

/**
 * The first line of stdout (then stderr) that is not empty and does not start
 * with `WARNING:`; in its first 256 characters, the first whitespace-separated
 * token that is a whole version number (`1.2.3`, `v1.2.3-beta.1`), without `v`.
 */
export function parseHarnessVersion(stdout: string, stderr = ""): string | null {
  for (const text of [stdout, stderr]) {
    for (const raw of splitLines(text)) {
      const line = stripAnsi(raw.slice(0, 1_024)).trim();
      if (!line || line.startsWith("WARNING:")) continue;
      for (const word of line.slice(0, 256).split(/\s+/)) {
        const match = VERSION_TOKEN.exec(word.replace(/^\(/, "").replace(/[,)]$/, ""));
        if (match) return match[1] ?? null;
      }
      return null;
    }
  }
  return null;
}

const SIGN_IN_NEGATION = /\b(?:not|no|never|must|need to|required|please)\b|n't\b/;
const SIGN_IN_PHRASE = /\b(?:logged in|signed in|authenticated|log in|login|sign in)\b/;
const SIGN_IN_FALSE = /\b(?:logged in|signed in|authenticated|log in|login|sign in) ?[:=] ?(?:false|no)\b/;
const SIGNED_OUT_WORDS = /\b(?:logged out|signed out|login required|session expired|unauthenticated)\b/;
const SIGNED_IN_START = /^(?:logged in|signed in|authenticated)\b/;
const LEADING_MARKS = /^[-*•✓✔✅>]{1,4} ?/u;

/**
 * `json`: stdout is one status object and only its top-level `loggedIn`
 * boolean is read. `text`: signed out on any negative wording, whatever the
 * exit code; signed in only on exit 0 with a line that starts with "logged in",
 * "signed in" or "authenticated" and no negative wording anywhere.
 */
export function parseHarnessSignIn(
  format: SignInFormat,
  stdout: string,
  stderr = "",
  exitCode: number | null = 0
): HarnessSignInState {
  if (format === "json") {
    const loggedIn = jsonObject(stdout)?.loggedIn;
    return loggedIn === true ? "signed_in" : loggedIn === false ? "signed_out" : "unknown";
  }
  const lines = [...parsedLines(stdout), ...parsedLines(stderr)]
    .map(line => line.toLowerCase().replace(/[‘’]/g, "'").replace(/\s+/g, " ").trim())
    .filter(Boolean);
  if (lines.some(isNegativeSignInLine)) return "signed_out";
  if (exitCode === 0 && lines.some(line => SIGNED_IN_START.test(line.replace(LEADING_MARKS, "").trim()))) {
    return "signed_in";
  }
  return "unknown";
}

function isNegativeSignInLine(line: string): boolean {
  if (SIGNED_OUT_WORDS.test(line) || SIGN_IN_FALSE.test(line)) return true;
  // A negation counts only before a sign-in phrase: "Logged in as not-a-robot" is not one.
  const negation = SIGN_IN_NEGATION.exec(line);
  return negation !== null && SIGN_IN_PHRASE.test(line.slice(negation.index + negation[0].length));
}

function jsonObject(text: string): Record<string, unknown> | null {
  try {
    return record(JSON.parse(text.replace(/^﻿/, "").trim()));
  } catch {
    return null;
  }
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

const HELP_GATE_NAME = /^[a-z][a-z0-9-]{0,31}$/;
const HELP_COMMANDS_HEADER = /^(?:available )?(?:sub)?commands:?$/i;
const HELP_GATE_FLAG = /^--[a-z][a-z0-9-]{0,47}$/;
const HELP_OPTIONS_HEADER = /^options:?$/i;

/**
 * Whether help output lists `name` as a command: inside a commands section (a
 * `Commands:` / `Available subcommands:` header up to the next line that is not
 * indented), a line of 1 to 8 spaces, the name, optionally `|alias`, then
 * whitespace or the end of the line. Only the first word of a two-word command
 * (`login` of `login status`) is gated.
 */
export function helpListsCommand(helpText: string, name: string): boolean {
  if (!HELP_GATE_NAME.test(name)) return false;
  return helpSectionLists(helpText, HELP_COMMANDS_HEADER, new RegExp(`^ {1,8}${name}(?:\\|[A-Za-z0-9_-]{1,32})?(?:\\s|$)`));
}

/**
 * Whether help output lists `flag` (`--safe-mode`) as an option: inside an
 * `Options:` section, a line of 1 to 8 spaces, optionally a short form and
 * another long spelling (`-p, `, `--allowedTools, `), then the whole flag. A
 * flag named in another option's description does not count.
 */
export function helpListsFlag(helpText: string, flag: string): boolean {
  if (!HELP_GATE_FLAG.test(flag)) return false;
  return helpSectionLists(helpText, HELP_OPTIONS_HEADER, new RegExp(`^ {1,8}(?:-[A-Za-z0-9], )?(?:--[A-Za-z0-9-]{1,48}, )?${flag}(?:[\\s,=]|$)`));
}

/** Whether a line matches `listed` between a line that is `header` and the next one that is not indented. */
function helpSectionLists(helpText: string, header: RegExp, listed: RegExp): boolean {
  let inSection = false;
  for (const line of parsedLines(helpText)) {
    const trimmed = line.trim();
    if (header.test(trimmed)) {
      inSection = true;
    } else if (!trimmed) {
      continue;
    } else if (!/^\s/.test(line)) {
      inSection = false;
    } else if (inSection && listed.test(line)) {
      return true;
    }
  }
  return false;
}

const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._/[\]=-]{0,63}$/;
const MODEL_HEADERS = new Set(["models", "available models", "model", "id", "name"]);
const MODEL_BULLET = /^[-*•✓✔>] {0,4}/u;
const MODEL_MARKER = / ?\((?:current|default)\)$/i;
const MODEL_DASHED = /^(\S{1,64}) {1,8}[-–] {1,8}(.{1,256})$/u;
// Shapes of credentials rather than model names.
const LONG_ALPHANUMERIC_RUN = /[A-Za-z0-9]{20}/;
const LONG_DIGIT_RUN = /[0-9]{10}/;
const CREDENTIAL_PREFIX = /^(?:xox[a-z]-|sk-|glpat-|AKIA|ASIA|AIza|ya29\.|eyJ)/;
const MODEL_LABEL = /^[A-Za-z0-9 .()+/-]{1,48}$/;
const LONG_LABEL_WORD = /[^ ]{25}/;
const MAX_MODELS = 200;

/**
 * One model per line, exactly `id`, `id<TAB>label` or `id - label` (one
 * leading bullet allowed); any other line is dropped whole. Ids and labels are
 * held to strict allow-lists: a label that does not fit is replaced by the id.
 */
export function parseHarnessModels(stdout: string): HarnessModel[] {
  const models: HarnessModel[] = [];
  const seen = new Set<string>();
  for (const parsed of parsedLines(stdout)) {
    const line = parsed.trim().replace(MODEL_BULLET, "").trim().replace(MODEL_MARKER, "").trim();
    if (!line || line.endsWith("...") || line.endsWith("…") || line.endsWith(":")) continue;
    if (MODEL_HEADERS.has(line.toLowerCase())) continue;
    let id: string;
    let label = "";
    const tab = line.indexOf("\t");
    const dashed = tab < 0 ? MODEL_DASHED.exec(line) : null;
    if (tab >= 0) {
      id = line.slice(0, tab);
      label = line.slice(tab + 1);
    } else if (dashed) {
      id = dashed[1] ?? "";
      label = dashed[2] ?? "";
    } else if (!/\s/.test(line)) {
      id = line;
    } else {
      continue;
    }
    if (!isModelId(id) || seen.has(id)) continue;
    seen.add(id);
    models.push({ id, label: modelLabel(label, id) });
    if (models.length >= MAX_MODELS) break;
  }
  return models;
}

/** A Claude Code id that names one version (`claude-opus-5-5`), not an alias that moves with each release (`opus`). */
const CLAUDE_VERSIONED_ID = /^claude-(?!.*-latest$)[a-z0-9.-]{0,60}[0-9]/;

/**
 * Claude Code's `initialize` models, `{ value, resolvedModel, displayName }`:
 * the id is what an entry's alias stands for now (`opus` is `claude-opus-5-5`),
 * so a saved model stays that version. An alias that does not say what it
 * stands for, and the `default` entry (no model of its own), are left out.
 */
export function parseClaudeModels(entries: readonly unknown[]): HarnessModel[] {
  return listedModels(entries, entry => {
    if (entry.value === "default") return null;
    const resolved = entry.resolvedModel;
    if (typeof resolved === "string" && resolved) return { id: resolved, label: entry.displayName };
    return typeof entry.value === "string" && entry.value.length <= MAX_PARSED_LINE && CLAUDE_VERSIONED_ID.test(entry.value)
      ? { id: entry.value, label: entry.displayName }
      : null;
  });
}

/** `GPT-6.3-Astra` reads `GPT-6.3 Astra`: only the hyphen between the version and a name. */
const GPT_NAME_HYPHEN = /^(GPT-[0-9]{1,3}(?:\.[0-9]{1,3})?)-(?=[A-Z])/;

/** Codex's `model/list` entries, `{ model, displayName, hidden }`, without the hidden ones. */
export function parseCodexModels(entries: readonly unknown[]): HarnessModel[] {
  return listedModels(entries, entry => entry.hidden === true ? null : {
    id: entry.model,
    label: typeof entry.displayName === "string" ? entry.displayName.replace(GPT_NAME_HYPHEN, "$1 ") : ""
  });
}

/** The entries `read` accepts, held to the same rules as a printed list's lines. */
function listedModels(
  entries: readonly unknown[],
  read: (entry: Record<string, unknown>) => { id: unknown; label: unknown } | null
): HarnessModel[] {
  const models: HarnessModel[] = [];
  const seen = new Set<string>();
  for (const value of entries) {
    const entry = record(value);
    const model = entry && read(entry);
    if (!model || typeof model.id !== "string" || !isModelId(model.id) || seen.has(model.id)) continue;
    seen.add(model.id);
    const label = typeof model.label === "string" && model.label.length <= MAX_PARSED_LINE ? model.label : "";
    models.push({ id: model.id, label: modelLabel(label, model.id) });
    if (models.length >= MAX_MODELS) break;
  }
  return models;
}

function isModelId(id: string): boolean {
  return MODEL_ID.test(id) &&
    id.toLowerCase() !== "custom" &&
    !id.includes("//") &&
    !LONG_ALPHANUMERIC_RUN.test(id) &&
    !LONG_DIGIT_RUN.test(id) &&
    !CREDENTIAL_PREFIX.test(id);
}

function modelLabel(raw: string, id: string): string {
  const label = raw.replace(/ {2,}/g, " ").trim().replace(MODEL_MARKER, "").trim();
  if (!label || !MODEL_LABEL.test(label) || LONG_LABEL_WORD.test(label)) return id;
  // The id's credential rules, per word.
  if (LONG_ALPHANUMERIC_RUN.test(label) || LONG_DIGIT_RUN.test(label)) return id;
  return label.split(" ").some(word => CREDENTIAL_PREFIX.test(word.replace(/^\(+/, ""))) ? id : label;
}
