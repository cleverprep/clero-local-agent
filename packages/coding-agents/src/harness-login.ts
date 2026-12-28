import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { Readable } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { helpListsCommand, probeEnvironment, type HarnessLoginTarget } from "./detection.ts";
import { harnessEnvironment } from "./harness-path.ts";
import type { CodingAgentProvider } from "./index.ts";
import type { JsonObject } from "@clero-local-agent/protocol";

// The only sign-in commands. Nothing from a request is ever added to them.
const args = {
  "claude-code": ["--safe-mode", "--no-session-persistence", "--strict-mcp-config", "--tools", "", "-p",
    "--verbose", "--input-format", "stream-json", "--output-format", "stream-json"],
  antigravity: ["login", "--no-browser"],
  cursor: ["login"],
  codex: ["login", "--device-auth"],
};
// The backend shows the owner only these links (_LOGIN_LINKS there).
const destinations = {
  "claude-code": /^https:\/\/(?:claude\.ai\/oauth\/authorize|claude\.com\/cai\/oauth\/authorize)\?[^\s<>]+$/,
  antigravity: /^https:\/\/accounts\.google\.com\/o\/oauth2\/(?:v2\/)?auth\?[^\s<>]+$/,
  codex: /^https:\/\/auth\.openai\.com\/(?:codex\/)?device\/?$/,
  cursor: /^https:\/\/(?:www\.)?cursor\.com\/loginDeepControl\?[^\s<>]+$/,
};
/**
 * Not on Windows yet: nothing there ends a sign-in whose agent died, and
 * taskkill is asynchronous and goes by a number that may be another process's
 * by then. It needs a Job Object with KILL_ON_JOB_CLOSE that owns the whole
 * tree from the moment it is created, a new start that waits for the old
 * tree's end, no taskkill by pid, and a test on a real Windows computer.
 */
const signInSupportedHere = () => process.platform !== "win32";
const MAX_LINK_LENGTH = 8192;
/** Kept of each stream. A spinner redraws for as long as the person takes, so volume never ends a flow. */
const TAIL_LENGTH = 64 * 1024;
/** One line of Claude Code's JSON output may not grow past this. */
const MAX_LINE_LENGTH = 256 * 1024;

export type HarnessLoginLimits = {
  /** A flow's whole life. */
  flowMs: number;
  /** Until the harness must have given its link. */
  startupMs: number;
  /** One check of the harness's own help. */
  helpMs: number;
  /** The provider's answer to the code. */
  verifyMs: number;
  /** An active flow nobody asked about for this long gives way to its owner's next one. */
  abandonedMs: number;
  /** So does one that said nothing since the owner was refused this long ago. */
  retryMs: number;
  /** After the harness exits, for output a helper keeps the pipes open on. */
  drainMs: number;
};
/**
 * The page asks every 1.8 s; when that fails, after at most 15 s more, each
 * time waiting at most 8 s for the answer. A browser lets the timers of a tab
 * in the background run only once a minute, so silence alone means a page that
 * is gone only after 75 s. Someone who reloaded the page is refused once and
 * may ask again after 10 s: a page that is open has asked by then.
 */
const LIMITS: HarnessLoginLimits = {
  flowMs: 10 * 60_000, startupMs: 45_000, helpMs: 10_000, verifyMs: 2 * 60_000, abandonedMs: 75_000, retryMs: 10_000, drainMs: 500
};
/** How many ids that may not start (again) are remembered. */
const MAX_SPENT = 1_000;

/**
 * Runs the harness ("$@") as the leader of a process group of its own. File 3
 * is held open by the agent only: when it closes, because the sign-in is over
 * or the agent was itself killed, the group is killed from the inside, where
 * its number cannot be another's by then. The leader outlives the harness to
 * keep that number and tells its exit code on file 3; from then on it holds
 * none of the harness's pipes. A kill misses a process that is just being
 * forked, so the harness's own process starts a second guard before it becomes
 * the harness: that one can only run once the fork is over. `nice`
 * changes nothing: macOS's own exec gives no code of its own for a script whose
 * interpreter is missing.
 */
const GUARD = `guard() { (read _ <&3; kill -s KILL 0) </dev/null >/dev/null 2>&1 & }
guard
code=0; (guard; exec nice -n 0 "$@" 3>&-) || code=$?
exec </dev/null >/dev/null 2>&1
echo "$code" >&3
wait`;

/** One harness process with everything it starts. `ended` is called once, unless `stop` came first; null: it did not run or was killed. */
class Program {
  private readonly child: ChildProcess;
  private readonly ended: (code: number | null) => void;
  private told = "";
  private drain?: NodeJS.Timeout;
  private over = false;

  constructor(command: string, argv: string[], env: NodeJS.ProcessEnv, drainMs: number,
    printed: (stream: "stdout" | "stderr", text: string) => void, ended: (code: number | null) => void) {
    this.ended = ended;
    // Without its guard the harness does not start at all.
    const child = this.child = spawn("/bin/sh", ["-c", GUARD, "sh", command, ...argv],
      { cwd: homedir(), env, detached: true, stdio: ["pipe", "pipe", "pipe", "pipe"] });
    child.on("error", () => this.end());
    // Too many open files: there is nothing but that error.
    if (!child.stdio) return;
    let open = 2;
    // Output still to come is waited for, but not for as long as a helper of the harness holds the pipes.
    const exited = () => {
      if (this.over) return;
      if (!open) this.end();
      else this.drain ??= setTimeout(() => this.end(), drainMs);
    };
    child.once("exit", exited);
    child.once("close", () => this.end());
    for (const stream of ["stdout", "stderr"] as const) {
      child[stream]!.setEncoding("utf8").on("data", (text: string) => { if (!this.over) printed(stream, text); })
        .once("end", () => { open -= 1; if (this.drain) exited(); });
    }
    (child.stdio[3] as Readable).setEncoding("utf8").on("data", (text: string) => {
      this.told += text;
      if (this.told.endsWith("\n")) exited();
    });
    // Its exit tells the outcome, not a line it no longer read.
    for (const stream of child.stdio) stream?.on("error", () => undefined);
  }

  get stdin() {
    return this.child.stdin!;
  }

  private end() {
    if (this.over) return;
    this.stop();
    const code = this.told ? Number(this.told) : null;
    // What sh says of a command it could not run (126, 127) or that a signal ended (128 and the signal).
    this.ended(code === 126 || code === 127 || (code !== null && code > 128 && code <= 128 + 64) ? null : code);
  }

  /** Tells of an exit now that is only waiting for more output. */
  settle() {
    if (this.drain) this.end();
  }

  stop() {
    if (this.over) return;
    this.over = true;
    clearTimeout(this.drain);
    const { child } = this;
    // At once, while the leader is there to hold the number. Closing its channel ends the group in any case.
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      try { process.kill(-child.pid, "SIGKILL"); } catch { /* It is ending by itself. */ }
    }
    for (const stream of child.stdio ?? []) stream?.destroy();
  }
}

/** What this process has written into its locks: its number in any other is of an earlier process. */
const ownLocks = new Set<string>();

/**
 * Several agents may run on one computer, the Connector and one for each
 * organization of the desktop app, and they share the harness's sign-in data.
 * So one harness has one sign-in at a time for the person's whole account
 * here. Gives what lets go of the lock again; null: another agent has it.
 * Trouble with the files never stops a sign-in, which then goes on without.
 */
function lock(folder: string | undefined, provider: CodingAgentProvider, staleMs: number): (() => void) | null {
  let file = "";
  const nonce = randomUUID();
  const mine = JSON.stringify({ pid: process.pid, nonce });
  const code = (error: unknown) => (error as NodeJS.ErrnoException).code;
  /** null: there, but not readable; undefined: not there. */
  const read = (name: string) => {
    try { return readFileSync(name, "utf8"); } catch (error) { return code(error) === "ENOENT" ? undefined : null; }
  };
  /** Takes away the lock that holds `text`. A newer one, put there by someone who did the same just before, is put back. */
  const remove = (text: string | null) => {
    const aside = `${file}.${nonce}`;
    try { renameSync(file, aside); } catch (error) {
      if (code(error) === "ENOENT") return;
      throw error;
    }
    try {
      if (read(aside) !== text) linkSync(aside, file);
    } catch { /* Yet another one is there already. */ } finally { unlinkSync(aside); }
  };
  /** Whether the process that wrote it is there. What cannot be read may be a lock that is just being written. */
  const held = (text: string | null) => {
    let pid: unknown;
    try { pid = JSON.parse(text ?? "").pid; } catch { return true; }
    if (!Number.isSafeInteger(pid) || Number(pid) <= 0) return true;
    if (pid === process.pid) return ownLocks.has(text!);
    try { return process.kill(Number(pid), 0); } catch (error) { return code(error) !== "ESRCH"; }
  };
  try {
    // The same for every agent of the person's account on this computer.
    folder ??= path.join(homedir(), ".clero-local-agent", "harness-login");
    file = path.join(folder, `${provider}.lock`);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    for (let tries = 0; tries < 5; tries += 1) {
      try {
        const opened = openSync(file, "wx", 0o600);
        try { writeSync(opened, mine); } catch (error) {
          unlinkSync(file);
          throw error;
        } finally { closeSync(opened); }
        ownLocks.add(mine);
        return () => {
          ownLocks.delete(mine);
          try { if (read(file) === mine) remove(mine); } catch { /* It goes stale. */ }
        };
      } catch (error) { if (code(error) !== "EEXIST") throw error; }
      const text = read(file);
      const written = statSync(file, { throwIfNoEntry: false })?.mtimeMs;
      if (text === undefined || written === undefined) continue;
      if (Math.abs(Date.now() - written) <= staleMs && held(text)) return null;
      remove(text);
    }
    return null; // Others are taking it right now.
  } catch {
    return () => undefined;
  }
}

/** Cursor's link. It is wrapped to the terminal's width even when stdout is a pipe; older versions do not indent the rest. */
function cursorLink(output: string): string | undefined {
  const complete = (link: string) => {
    const query = new URL(link).searchParams;
    return query.get("redirectTarget") === "cli" && query.has("uuid") && query.has("challenge");
  };
  for (const match of output.matchAll(/https:\/\/(?:www\.)?cursor\.com\/loginDeepControl\?[^\s<>"]+(?:\r?\n[ \t]+[A-Za-z0-9%&=+_./?-]+)*/g)) {
    const link = match[0].replace(/\s+/g, "");
    // The output may have been cut inside the link: then nothing follows it yet.
    const whole = link.endsWith("redirectTarget=cli") || output.slice(match.index + match[0].length).trim();
    if (whole && complete(link)) return link;
  }
  return output.replace(/\s+/g, "")
    .match(/https:\/\/(?:www\.)?cursor\.com\/loginDeepControl\?[A-Za-z0-9%&=+_.~-]*?redirectTarget=cli/g)?.find(complete);
}

/** The link of a whole output, and Codex's code after it; whitespace after each tells that it is all there. */
function challenge(provider: Exclude<CodingAgentProvider, "claude-code">, output: string): JsonObject | undefined {
  if (provider === "cursor") {
    const url = cursorLink(output);
    return url && url.length <= MAX_LINK_LENGTH && destinations.cursor.test(url) ? { state: "authorize", url } : undefined;
  }
  for (const match of output.matchAll(/https:\/\/[^\s<>"'\x00-\x1f\x7f-￿]+(?=\s)/g)) {
    const url = match[0];
    if (url.length > MAX_LINK_LENGTH || !destinations[provider].test(url)) continue;
    if (provider === "antigravity") return { state: "authorize", url };
    const code = output.slice(match.index + url.length).match(/\s([A-Z0-9]{4,5}-[A-Z0-9]{4,5})(?=\s)/)?.[1];
    if (code) return { state: "authorize", url, device_code: code };
  }
}

class Login {
  readonly id: string;
  readonly owner: number;
  readonly provider: CodingAgentProvider;
  private readonly limits: HarnessLoginLimits;
  private readonly signedIn: (provider: CodingAgentProvider) => void;
  private readonly release: () => void;
  private limit: NodeJS.Timeout;
  private program?: Program;
  private output = { stdout: "", stderr: "" };
  private printed = false;
  private over = false;
  result: JsonObject = { state: "starting" };

  constructor(id: string, owner: number, provider: CodingAgentProvider, limits: HarnessLoginLimits,
    signedIn: (provider: CodingAgentProvider) => void, release: () => void) {
    this.id = id;
    this.owner = owner;
    this.provider = provider;
    this.limits = limits;
    this.signedIn = signedIn;
    this.release = release;
    this.limit = setTimeout(() => {
      if (this.result.state === "starting") this.stop(this.printed ? "unsupported" : "failed");
    }, limits.startupMs);
    this.limit.unref();
  }

  get active() {
    return !this.over;
  }

  async run(command: string) {
    const provider = this.provider;
    const env = probeEnvironment(harnessEnvironment());
    // A setup token can run Claude tasks but cannot authorize a subscription login.
    if (provider === "claude-code") delete env.CLAUDE_CODE_OAUTH_TOKEN;
    // Cursor's Ink renderer suppresses the authorization link entirely in CI mode.
    if (provider === "cursor") env.CI = "false";
    try {
      const supported = await this.supported(command, env);
      if (this.over) return;
      if (!supported) return this.end("unsupported");
      this.program = new Program(command, args[provider], env, this.limits.drainMs,
        (stream, text) => this.received(stream, text), code => this.exited(code));
      if (provider === "claude-code") this.control("begin", { subtype: "claude_authenticate", loginWithClaudeAi: true });
    } catch {
      this.end("failed");
    }
  }

  /** Whether the harness's own help lists the sign-in: an older one takes unknown words as a prompt. */
  private async supported(command: string, env: NodeJS.ProcessEnv): Promise<boolean> {
    const help = (argv: string[]) => this.help(command, argv, env);
    switch (this.provider) {
      case "antigravity":
        return /^\s*login\s+Sign in\b/im.test(await help(["--help"])) && (await help(["help", "login"])).includes("--no-browser");
      case "cursor":
        return helpListsCommand(await help(["--help"]), "login");
      case "codex":
        return /(?:^|\s)--device-auth(?=[\s,=]|$)/.test(await help(["login", "--help"]));
      default:
        // Claude Code is asked over its control channel, which refuses what it does not know.
        return true;
    }
  }

  private help(command: string, argv: string[], env: NodeJS.ProcessEnv): Promise<string> {
    return new Promise((resolve, reject) => {
      if (this.over) return resolve("");
      const text = { stdout: "", stderr: "" };
      const program = this.program = new Program(command, argv, env, this.limits.drainMs,
        (stream, chunk) => { text[stream] = (text[stream] + chunk).slice(-TAIL_LENGTH); },
        code => {
          clearTimeout(limit);
          if (code === null) reject(new Error("The harness did not run."));
          else resolve(stripVTControlCharacters(`${text.stdout}\n${text.stderr}`));
        });
      const limit = setTimeout(() => {
        program.stop();
        reject(new Error("The harness did not answer."));
      }, this.limits.helpMs);
      limit.unref();
      program.stdin.end();
    });
  }

  private received(stream: "stdout" | "stderr", text: string) {
    if (text.trim()) this.printed = true;
    if (this.provider === "claude-code") {
      if (stream === "stderr") return;
      const lines = (this.output.stdout + text).split("\n");
      this.output.stdout = lines.pop() ?? "";
      for (const line of lines) if (!this.over) this.claudeResponse(line);
      if (this.output.stdout.length > MAX_LINE_LENGTH) this.end("failed");
      return;
    }
    this.output[stream] = (this.output[stream] + text).slice(-TAIL_LENGTH);
    if (this.provider !== "cursor" && this.result.state !== "starting") return;
    const output = stripVTControlCharacters(this.output[stream]);
    // An older Cursor says this, prints the token beside it and exits with 0. The words may be wrapped too.
    if (this.provider === "cursor" && /failedtostoreauthenticationtokens|loginfailedortimedout/i.test(output.replace(/\s+/g, ""))) {
      return this.end("failed");
    }
    if (this.result.state === "starting") this.result = challenge(this.provider, output) ?? this.result;
  }

  private exited(code: number | null) {
    if (this.provider === "claude-code") {
      return this.end(code !== null && this.result.state === "starting" ? "unsupported" : "failed");
    }
    // agy says so, gives no link and exits with 0. The line may name the account: only that it is there counts.
    const already = this.provider === "antigravity" && [this.output.stdout, this.output.stderr]
      .some(output => /^[ \t]*Already authenticated\b/m.test(stripVTControlCharacters(output)));
    this.end(code === 0 && (this.result.state !== "starting" || already) ? "complete" : "failed");
  }

  private control(id: string, request: JsonObject) {
    this.program?.stdin.write(JSON.stringify({ type: "control_request", request_id: id, request }) + "\n");
  }

  private claudeResponse(line: string) {
    let event;
    try { event = JSON.parse(line); } catch { return; }
    if (event?.type !== "control_response") return;
    const reply = event.response;
    if (reply?.request_id === "begin") {
      const url = reply.response?.manualUrl;
      if (reply.subtype !== "success" || typeof url !== "string" || url.length > MAX_LINK_LENGTH || !destinations["claude-code"].test(url)) {
        return this.end("unsupported");
      }
      this.result = { state: "authorize", url };
    } else if (reply?.request_id === "finish") {
      this.end(reply.subtype === "success" ? "complete" : "failed");
    }
  }

  submit(code: unknown): JsonObject {
    if (this.result.state !== "authorize" || typeof code !== "string" || !/^[\x21-\x7e]{1,4096}$/.test(code)) return { state: "invalid_code" };
    if (this.provider === "claude-code") {
      const [authorizationCode, state, extra] = code.split("#");
      if (!authorizationCode || !state || extra !== undefined || state !== new URL(String(this.result.url)).searchParams.get("state")) {
        return { state: "invalid_code" };
      }
      this.control("finish", { subtype: "claude_oauth_callback", authorizationCode, state });
    } else if (this.provider === "antigravity") {
      this.program?.stdin.end(code + "\n");
    } else return { state: "invalid_code" };
    this.result = { state: "verifying" };
    clearTimeout(this.limit);
    this.limit = setTimeout(() => this.stop("failed"), this.limits.verifyMs);
    this.limit.unref();
    return this.result;
  }

  /** Ends it from outside, unless the harness had come to an end of its own by then. */
  stop(state: string) {
    this.program?.settle();
    this.end(state);
  }

  end(state: string) {
    if (this.over) return;
    this.over = true;
    clearTimeout(this.limit);
    this.program?.stop();
    this.release();
    // It may hold what the harness printed about the account.
    this.output = { stdout: "", stderr: "" };
    this.result = { state, ...(state === "complete" && this.provider === "claude-code" && process.env.CLAUDE_CODE_OAUTH_TOKEN
      ? { setup_token_override: true } : {}) };
    if (state === "complete") this.signedIn(this.provider);
  }
}

type Flow = { login: Login; expiry: NodeJS.Timeout; askedAt: number; refusedAt?: number };

/** Login handles and provider challenges exist only for the life of this socket. */
export class HarnessLogins {
  private readonly flows = new Map<CodingAgentProvider, Flow>();
  /** Ids that may not start (again) and what they are told, oldest first. These outlive the socket. */
  private readonly spent = new Map<string, { state: "cancelled" | "expired"; until: number }>();
  private readonly limits: HarnessLoginLimits;
  private readonly onSignedIn: (provider: CodingAgentProvider) => void;
  private readonly locks?: string;

  /** `onSignedIn` is called once for each completed sign-in, whether or not anyone asks about it. `locks`: another folder for the locks, for tests. */
  constructor(onSignedIn: (provider: CodingAgentProvider) => void = () => undefined, limits: Partial<HarnessLoginLimits> = {},
    locks?: string) {
    this.onSignedIn = onSignedIn;
    this.locks = locks;
    this.limits = { ...LIMITS, ...limits };
  }

  /** Whether any sign-in is under way. */
  get active(): boolean {
    return [...this.flows.values()].some(({ login }) => login.active);
  }

  /** `target` is needed for "start" only. */
  request(provider: CodingAgentProvider, owner: number, input: JsonObject, target?: HarnessLoginTarget): JsonObject {
    const { flow_id: id, operation } = input;
    if (typeof id !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id) ||
        typeof operation !== "string" || !["start", "status", "submit", "cancel"].includes(operation)) return { state: "failed" };
    const flow = this.flows.get(provider);
    if (flow && flow.login.owner === owner && flow.login.id === id) {
      flow.askedAt = Date.now();
      flow.refusedAt = undefined;
      if (operation === "cancel") flow.login.stop("cancelled");
      return operation === "submit" ? flow.login.submit(input.code) : flow.login.result;
    }
    // A cancel may overtake its start.
    if (operation === "cancel") this.spend(provider, owner, id, "cancelled");
    if (operation !== "start") return { state: "expired" };
    const spent = this.spent.get(`${provider} ${owner} ${id}`);
    if (spent && spent.until > Date.now()) return { state: spent.state };
    if (!target?.installed) return { state: "unavailable" };
    if (flow?.login.active && !this.givesWay(flow, owner)) return { state: "busy" };
    if (flow?.login.active) this.forget(provider);
    // An installed harness Clero may not run itself is, for example, one named by a path in a task's folder.
    const command = signInSupportedHere() ? target.command : null;
    const release = command === null ? () => undefined : lock(this.locks, provider, this.limits.flowMs + 60_000);
    if (!release) return { state: "busy" };
    this.forget(provider);
    const login = new Login(id, owner, provider, this.limits, this.onSignedIn, release);
    const expiry = setTimeout(() => this.forget(provider), this.limits.flowMs);
    expiry.unref();
    this.flows.set(provider, { login, expiry, askedAt: Date.now() });
    if (command === null) login.end("unsupported");
    else void login.run(command);
    // Always this first, whatever is known by now: an agent too old for sign-in answers "start" with an error.
    return { state: "starting" };
  }

  /** Ends the sign-ins of harnesses that are no longer enabled. */
  keepOnly(providers: readonly CodingAgentProvider[]) {
    for (const provider of [...this.flows.keys()]) if (!providers.includes(provider)) this.forget(provider);
  }

  clear() {
    this.keepOnly([]);
  }

  /** Whether `owner` may start another one instead of this active one. A refusal is remembered here. */
  private givesWay(flow: Flow, owner: number): boolean {
    // Whatever the page does, the harness may be storing the sign-in right now.
    if (flow.login.owner !== owner || flow.login.result.state === "verifying") return false;
    const now = Date.now();
    if (now - flow.askedAt >= this.limits.abandonedMs) return true;
    flow.refusedAt ??= now;
    return now - flow.refusedAt >= this.limits.retryMs;
  }

  private spend(provider: CodingAgentProvider, owner: number, id: string, state: "cancelled" | "expired") {
    const key = `${provider} ${owner} ${id}`;
    const now = Date.now();
    this.spent.delete(key);
    this.spent.set(key, { state, until: now + this.limits.flowMs });
    for (const [old, { until }] of this.spent) {
      if (until > now && this.spent.size <= MAX_SPENT) break;
      this.spent.delete(old);
    }
  }

  private forget(provider: CodingAgentProvider) {
    const flow = this.flows.get(provider);
    if (!flow) return;
    const { login } = flow;
    this.flows.delete(provider);
    clearTimeout(flow.expiry);
    login.stop("expired");
    this.spend(provider, login.owner, login.id, login.result.state === "cancelled" ? "cancelled" : "expired");
  }
}
