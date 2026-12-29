import assert from "node:assert/strict";
import childProcess, { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import fs, { mkdtempSync, rmSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test, { after, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { harnessLoginTarget, probeEnvironment } from "../../coding-agents/src/detection.ts";
import { HarnessLogins, type HarnessLoginLimits } from "../../coding-agents/src/harness-login.ts";
import { harnessEnvironment } from "../../coding-agents/src/harness-path.ts";
import type { CodingAgentProvider } from "../../coding-agents/src/index.ts";
import type { JsonObject } from "../../protocol/src/index.ts";
import { LocalRuntimeDaemon } from "../src/daemon.ts";
import { ConsoleLogger } from "../src/logger.ts";

// Signing in to a harness from the page. Every harness here is a fake program
// in a temporary folder, always named by its absolute path: a real one on this
// computer is never run. The home folder is a temporary one too.

if (!process.env.CLERO_LOGIN_TEST_COMMAND) {
  const home = process.env.HOME = mkdtempSync(path.join(os.tmpdir(), "clero-login-home-"));
  after(() => rmSync(home, { recursive: true, force: true }));
}

const NAMES: Record<CodingAgentProvider, string> = { codex: "codex", "claude-code": "claude", antigravity: "agy", cursor: "cursor-agent" };
const PROVIDERS = Object.keys(NAMES) as CodingAgentProvider[];
const CLAUDE_ARGS = ["--safe-mode", "--no-session-persistence", "--strict-mcp-config", "--tools", "", "-p",
  "--verbose", "--input-format", "stream-json", "--output-format", "stream-json"];

const STATE = "state-marker-5512";
const CODE = "code-marker-7719";
const DEVICE = "WXYZ-98765";
const TOKEN = "token-marker-3308";
const GOOGLE_CLIENT = "1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com";
const LINKS: Record<CodingAgentProvider, string> = {
  codex: "https://auth.openai.com/codex/device",
  "claude-code": `https://claude.com/cai/oauth/authorize?code=true&state=${STATE}`,
  antigravity: "https://accounts.google.com/o/oauth2/auth?" + new URLSearchParams({
    access_type: "offline", client_id: GOOGLE_CLIENT, code_challenge: "c", code_challenge_method: "S256", prompt: "consent",
    redirect_uri: "https://antigravity.google/oauth-callback", response_type: "code",
    scope: "openid https://www.googleapis.com/auth/cloud-platform https://www.googleapis.com/auth/userinfo.email", state: STATE
  }),
  cursor: `https://cursor.com/loginDeepControl?challenge=${STATE}&uuid=7d3cf4f1-6d0c-4d7e-9f5e-0c7d1b0a2f11&mode=login&redirectTarget=cli`
};

/** How a fake harness behaves; everything else is as a current version does it. */
type Behaviour = {
  /** Its help, by its arguments joined with a space; a current version's otherwise. */
  help?: Record<string, string>;
  /** What `login` prints, in pieces 40 ms apart. */
  print?: string[];
  /** Prints this on stderr before that. */
  printError?: string;
  /** Exits with this right after printing. */
  exit?: number;
  /** Keeps redrawing a spinner after the link. */
  redraw?: boolean;
  /** Leaves a helper behind that holds its pipes, for help as for login. */
  helper?: boolean;
  /** Claude Code never answers the code it is given. */
  hang?: boolean;
  /** Prints this as it ends. */
  last?: string;
  /** Claude Code's answer to the first request; "exit" ends without one. */
  begin?: "exit" | "error" | "other-link" | "endless-line";
  silent?: boolean;
};

const FAKE = `#!/usr/bin/env node
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
const name = path.basename(process.argv[1]);
const file = part => path.join(path.dirname(process.argv[1]), name + "." + part);
const args = process.argv.slice(2);
const how = JSON.parse(readFileSync(file("json"), "utf8"));
const LINKS = ${JSON.stringify(Object.fromEntries(PROVIDERS.map(provider => [NAMES[provider], LINKS[provider]])))};
const link = LINKS[name];
const say = text => new Promise(done => process.stdout.write(text, done));
// Node opens its own files at 3 and up: only a socket there can be the agent's.
const holdsControl = async () => (await import("node:fs")).fstatSync(3, { throwIfNoEntry: false })?.isSocket() ?? false;
const wait = ms => new Promise(done => setTimeout(done, ms));
appendFileSync(file("calls"), JSON.stringify({ args, pid: process.pid, guard: process.ppid, control: existsSync("/dev/fd/3") && await holdsControl(), ci: process.env.CI, setupToken: "CLAUDE_CODE_OAUTH_TOKEN" in process.env }) + "\\n");
if (how.helper) {
  const helper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: ["ignore", "inherit", "inherit"] });
  appendFileSync(file("helpers"), helper.pid + "\\n");
  helper.unref();
}
const help = {
  codex: { "--help": "Commands:\\n  login  Manage login\\n", "login --help": "Usage: codex login [OPTIONS] [COMMAND]\\n\\nOptions:\\n      --with-api-key\\n          Read the API key from stdin\\n\\n      --device-auth\\n\\n  -h, --help\\n" },
  "cursor-agent": { "--help": "Commands:\\n  login                        Authenticate with Cursor\\n  logout                       Sign out\\n" },
  agy: { "--help": "Available subcommands:\\n  login           Sign in to Antigravity\\n", "help login": "Flags:\\n  --no-browser   Do not open a browser\\n" },
}[name] ?? {};
const text = (how.help ?? help)[args.join(" ")];
if (text !== undefined) { await say(text); process.exit(0); }
if (args[0] === "--version") { await say("codex-cli 0.167.0\\n"); process.exit(0); }
if (args.join(" ") === "login status") {
  const signedIn = existsSync(file("signed-in"));
  await say(signedIn ? "Logged in using ChatGPT\\n" : "Not logged in\\n");
  process.exit(signedIn ? 0 : 1);
}
if (name === "codex" && args.includes("exec")) {
  // A coding task, as "codex exec --json" does one: the prompt on stdin, events as JSON lines, until it is let go.
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, () => appendFileSync(file("signals"), signal + "\\n"));
  let prompt = "";
  for await (const chunk of process.stdin) prompt += chunk;
  await say('{"type":"thread.started","thread_id":"thread-1"}\\n{"type":"turn.started"}\\n');
  while (!existsSync(file("work-done"))) await wait(10);
  const text = "did " + prompt + " as " + process.pid;
  await say(JSON.stringify({ type: "item.completed", item: { id: "item_1", type: "agent_message", text } }) + '\\n{"type":"turn.completed","usage":{"input_tokens":1,"cached_input_tokens":0,"output_tokens":1}}\\n');
  process.exit(0);
}
const finish = async code => {
  if (how.last) await say(how.last);
  if (code === 0) writeFileSync(file("signed-in"), "");
  process.exit(code);
};
if (how.silent) setInterval(() => {}, 1000);
else if (name === "claude") {
  if (how.begin === "exit") { await say("Unknown option\\n"); process.exit(1); }
  if (how.begin === "endless-line") { await say("x".repeat(300 * 1024)); setInterval(() => {}, 1000); }
  await say('{"type":"system","subtype":"init"}\\n');
  for await (const line of createInterface({ input: process.stdin })) {
    const { request, request_id } = JSON.parse(line);
    const answer = (subtype, response) => say(JSON.stringify({ type: "control_response", response: { subtype, request_id, response, access_token: "${TOKEN}" } }) + "\\n");
    if (request.subtype === "claude_authenticate") {
      if (how.begin === "error") await answer("error");
      else await answer("success", { manualUrl: how.begin === "other-link" ? "https://example.com/oauth/authorize?state=1" : link, automaticUrl: "http://localhost:1" });
    } else if (!how.hang) {
      const good = request.subtype === "claude_oauth_callback" && request.authorizationCode === "${CODE}" && request.state === "${STATE}";
      if (good) writeFileSync(file("signed-in"), "");
      await answer(good ? "success" : "error", { account: { email: "someone@example.com" } });
    }
  }
} else {
  const lines = { codex: "\\n1. Open this link\\n   " + link + "\\n\\n2. Enter this one-time code\\n   ${DEVICE}\\n\\nDevice codes are a common target.\\n",
    agy: "Open this link:\\n  " + link + "\\n\\nEnter the authorization code:\\n",
    "cursor-agent": "Waiting for browser authentication...\\n" + link.slice(0, 80) + "\\n " + link.slice(80) + "\\n" };
  if (how.printError) process.stderr.write(how.printError);
  for (const piece of how.print ?? [lines[name]]) { await say(piece); await wait(40); }
  if (how.exit !== undefined) await finish(how.exit);
  if (name === "agy") {
    let typed = "";
    for await (const chunk of process.stdin) typed += chunk;
    await finish(typed === "${CODE}\\n" ? 0 : 1);
  }
  while (!existsSync(file("answer"))) {
    if (how.redraw) await say("\\u001b[2K\\u001b[1A\\u001b[2K\\u001b[G " + "Waiting for browser authentication... ".repeat(300) + "\\n");
    await wait(10);
  }
  if (how.redraw) await say("\\n".repeat(200 * 1024));
  await finish(Number(readFileSync(file("answer"), "utf8")));
}
`;

/** `guard` started it and leads its process group. */
type Call = { args: string[]; pid: number; guard: number; control: boolean; ci?: string; setupToken: boolean };

async function fakes(t: TestContext, behaviours: Partial<Record<CodingAgentProvider, Behaviour>> = {}) {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "clero-login-test-")));
  const program = path.join(dir, "fake.mjs");
  await writeFile(program, FAKE, { mode: 0o700 });
  for (const provider of PROVIDERS) {
    await symlink(program, path.join(dir, NAMES[provider]));
    await writeFile(path.join(dir, `${NAMES[provider]}.json`), JSON.stringify(behaviours[provider] ?? {}));
  }
  const lines = async (provider: CodingAgentProvider, part: string) =>
    (await readFile(path.join(dir, `${NAMES[provider]}.${part}`), "utf8").catch(() => "")).split("\n").filter(Boolean);
  const calls = async (provider: CodingAgentProvider) => (await lines(provider, "calls")).map(line => JSON.parse(line) as Call);
  const all = {
    dir,
    command: (provider: CodingAgentProvider) => path.join(dir, NAMES[provider]),
    target: (provider: CodingAgentProvider) => ({ installed: true, command: path.join(dir, NAMES[provider]) }),
    calls,
    /** The sign-in commands that ran, without the help checks. */
    logins: async (provider: CodingAgentProvider) => (await calls(provider)).filter(call =>
      provider === "claude-code" || (call.args[0] === "login" && !["--help", "status"].includes(call.args[1] ?? ""))),
    helpers: async (provider: CodingAgentProvider) => (await lines(provider, "helpers")).map(Number),
    /** The person approved it (0) or it went wrong, where the harness waits for its provider. */
    answer: (provider: CodingAgentProvider, code: number) => writeFile(path.join(dir, `${NAMES[provider]}.answer`), String(code))
  };
  t.after(async () => {
    for (const provider of PROVIDERS) {
      for (const pid of [...(await calls(provider)).map(call => call.pid), ...await all.helpers(provider)]) {
        try { process.kill(pid, "SIGKILL"); } catch { /* gone, as it should be */ }
      }
    }
    await rm(dir, { recursive: true, force: true });
  });
  return all;
}
type Fakes = Awaited<ReturnType<typeof fakes>>;

/** A negative number is a process group's. macOS answers EPERM for a group of zombies. */
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

/** The processes `parent` started. There is not always a `ps` on Linux. */
async function children(parent: number): Promise<number[]> {
  const pairs = process.platform === "linux"
    ? await Promise.all((await readdir("/proc")).filter(name => /^\d+$/.test(name)).map(async pid =>
      [pid, (await readFile(`/proc/${pid}/stat`, "utf8").catch(() => "")).replace(/^.*\) \S /s, "").split(" ")[0]]))
    : childProcess.execFileSync("ps", ["-axo", "pid=,ppid="], { encoding: "utf8" }).split("\n").map(line => line.trim().split(/\s+/));
  return pairs.filter(([, ppid]) => Number(ppid) === parent).map(([pid]) => Number(pid));
}

/** Replaces a function of node:child_process for everyone who imported it. */
function mockChildProcess(t: TestContext, method: "spawn" | "spawnSync" | "exec" | "execSync" | "execFile" | "execFileSync" | "fork", implementation: (...args: any[]) => any) {
  const mocked = t.mock.method(childProcess, method as "spawn", implementation);
  syncBuiltinESMExports();
  t.after(() => { mocked.mock.restore(); syncBuiltinESMExports(); });
  return mocked.mock;
}

async function eventually<T>(what: string, look: () => T | Promise<T>): Promise<NonNullable<T>> {
  const until = Date.now() + 15_000;
  while (Date.now() < until) {
    const found = await look();
    if (found) return found as NonNullable<T>;
    await sleep(10);
  }
  assert.fail(`never: ${what}`);
}
const gone = (pid: number) => eventually(`process ${pid} is gone`, () => !alive(pid));
/** The harness, its helpers and its guard: no process of the group is left. */
const groupGone = (call: Call) => eventually(`group ${call.guard} is gone`, () => call.guard !== process.pid && !alive(-call.guard));

/** Each one is alone on its computer, unless it is given the lock folder of another. */
function manager(t: TestContext, limits: Partial<HarnessLoginLimits> = {}, locks = mkdtempSync(path.join(os.tmpdir(), "clero-login-locks-"))) {
  const signedIn: CodingAgentProvider[] = [];
  const logins = new HarnessLogins(provider => { signedIn.push(provider); }, { drainMs: 200, ...limits }, locks);
  t.after(() => { logins.clear(); rmSync(locks, { recursive: true, force: true }); });
  const flow = (fake: Fakes, provider: CodingAgentProvider, owner = 1, flow_id = randomUUID() as string) => {
    const request = (operation: string, code?: string) =>
      logins.request(provider, owner, { operation, flow_id, ...(code === undefined ? {} : { code }) }, operation === "start" ? fake.target(provider) : undefined);
    const until = (state: string) => eventually(`${provider} is ${state}`, () => {
      const reply = request("status");
      if (reply.state === state) return reply;
      assert.ok(["starting", "authorize", "verifying"].includes(String(reply.state)), `${provider} is ${String(reply.state)}, not ${state}`);
      return null;
    });
    return { flow_id, request, until };
  };
  return { logins, flow, signedIn, locks };
}

/** Where an agent keeps its locks in the home folder `home`: the same for the Connector and the desktop app. */
const lockFolder = (home: string) => path.join(home, ".clero-local-agent", "harness-login");

/** Another agent on this computer that starts a Codex sign-in, with the fakes' folder as its home folder. */
function otherAgent(t: TestContext, fake: Fakes) {
  const env = { ...process.env, HOME: fake.dir, CLERO_LOGIN_TEST_COMMAND: fake.command("codex") };
  delete (env as NodeJS.ProcessEnv).NODE_TEST_CONTEXT;
  const agent = spawn(process.execPath, [...process.execArgv.filter(arg => arg === "--experimental-strip-types"), fileURLToPath(import.meta.url)], { env, stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => agent.kill("SIGKILL"));
  let printed = "";
  agent.stdout.setEncoding("utf8").on("data", text => { printed += text; });
  return { printed: () => printed, kill: async () => { agent.kill("SIGKILL"); await gone(agent.pid!); } };
}

/** Finishes a flow the way the person does. */
async function approve(fake: Fakes, provider: CodingAgentProvider, flow: { request: (operation: string, code?: string) => JsonObject }) {
  if (provider === "claude-code") assert.deepEqual(flow.request("submit", `${CODE}#${STATE}`), { state: "verifying" });
  else if (provider === "antigravity") assert.deepEqual(flow.request("submit", CODE), { state: "verifying" });
  else await fake.answer(provider, 0);
}

const challenge = (provider: CodingAgentProvider) =>
  ({ state: "authorize", url: LINKS[provider], ...(provider === "codex" ? { device_code: DEVICE } : {}) });

if (process.env.CLERO_LOGIN_TEST_COMMAND) {
  // This file again, as the agent the test below kills.
  const logins = new HarnessLogins();
  const flow = { flow_id: randomUUID() };
  const command = process.env.CLERO_LOGIN_TEST_COMMAND;
  delete process.env.CLERO_LOGIN_TEST_COMMAND;
  logins.request("codex", 1, { ...flow, operation: "start" }, { installed: true, command });
  console.log("started");
  setInterval(() => console.log(logins.request("codex", 1, { ...flow, operation: "status" }).state), 20);
} else {
  const posix = { skip: process.platform === "win32" && "Uses executable POSIX shebang fixtures" };

  test("every harness signs in with its fixed command, and only its owner's flow sees the challenge", posix, async t => {
    const fake = await fakes(t);
    const { logins, flow, signedIn } = manager(t);
    const before = process.env.CLAUDE_CODE_OAUTH_TOKEN;
    process.env.CLAUDE_CODE_OAUTH_TOKEN = TOKEN;
    t.after(() => { if (before === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN; else process.env.CLAUDE_CODE_OAUTH_TOKEN = before; });
    for (const provider of PROVIDERS) {
      const mine = flow(fake, provider);
      assert.deepEqual(mine.request("start"), { state: "starting" });
      assert.deepEqual(flow(fake, provider, 2, mine.flow_id).request("status"), { state: "expired" });
      assert.deepEqual(await mine.until("authorize"), challenge(provider));
      assert.deepEqual(flow(fake, provider, 2, mine.flow_id).request("submit", CODE), { state: "expired" });
      assert.deepEqual(flow(fake, provider, 2, mine.flow_id).request("cancel"), { state: "expired" });
      await approve(fake, provider, mine);
      assert.deepEqual(await mine.until("complete"), { state: "complete", ...(provider === "claude-code" ? { setup_token_override: true } : {}) });
      assert.deepEqual(mine.request("cancel").state, "complete", "too late");
      const [ran, ...more] = await fake.logins(provider);
      assert.deepEqual(more, []);
      assert.deepEqual(ran!.args, { codex: ["login", "--device-auth"], "claude-code": CLAUDE_ARGS, antigravity: ["login", "--no-browser"], cursor: ["login"] }[provider]);
      assert.equal(ran!.ci, provider === "cursor" ? "false" : "1");
      assert.equal(ran!.setupToken, provider !== "claude-code");
      await gone(ran!.pid);
    }
    assert.deepEqual(signedIn, PROVIDERS);
    logins.clear();
    assert.deepEqual(signedIn, PROVIDERS, "told once each");
  });

  test("a completed sign-in is told even when nobody asks", posix, async t => {
    const fake = await fakes(t);
    const { flow, signedIn } = manager(t);
    await fake.answer("cursor", 0);
    flow(fake, "cursor").request("start");
    await eventually("told", () => signedIn.length);
    assert.deepEqual(signedIn, ["cursor"]);
  });

  test("a wrong code fails, a code of another attempt is refused and the flow goes on", posix, async t => {
    const fake = await fakes(t);
    const { flow, signedIn } = manager(t);
    const claude = flow(fake, "claude-code");
    assert.equal(claude.request("start").state, "starting");
    assert.deepEqual(claude.request("submit", `${CODE}#${STATE}`), { state: "invalid_code" }, "nothing to submit to yet");
    await claude.until("authorize");
    for (const code of [`${CODE}#other`, CODE, `#${STATE}`, `${CODE}#${STATE}#x`, "", "two words", `${CODE}#${STATE}\n`, "x".repeat(4097)]) {
      assert.deepEqual(claude.request("submit", code), { state: "invalid_code" }, JSON.stringify(code).slice(0, 40));
    }
    assert.deepEqual(claude.request("status"), challenge("claude-code"));
    assert.deepEqual(claude.request("submit", `wrong#${STATE}`), { state: "verifying" });
    assert.deepEqual(await claude.until("failed"), { state: "failed" });
    const agy = flow(fake, "antigravity");
    agy.request("start");
    await agy.until("authorize");
    assert.deepEqual(agy.request("submit", "a\nb"), { state: "invalid_code" });
    assert.deepEqual(agy.request("submit", "wrong"), { state: "verifying" });
    assert.deepEqual(await agy.until("failed"), { state: "failed" });
    const codex = flow(fake, "codex");
    codex.request("start");
    await codex.until("authorize");
    assert.deepEqual(codex.request("submit", CODE), { state: "invalid_code" }, "Codex takes no code");
    await fake.answer("codex", 1);
    await codex.until("failed");
    assert.deepEqual(signedIn, []);
  });

  test("a sign-in ends with its process on cancel, on expiry and when cleared", posix, async t => {
    const fake = await fakes(t);
    const { logins, flow } = manager(t);
    const cancelled = flow(fake, "codex");
    assert.equal(logins.active, false);
    cancelled.request("start");
    assert.equal(logins.active, true);
    await cancelled.until("authorize");
    assert.deepEqual(cancelled.request("cancel"), { state: "cancelled" });
    assert.equal(logins.active, false);
    assert.deepEqual(cancelled.request("status"), { state: "cancelled" });
    assert.deepEqual(cancelled.request("start"), { state: "cancelled" }, "the same flow does not start again");
    await gone((await fake.logins("codex"))[0]!.pid);

    const [codex, claude] = [flow(fake, "codex"), flow(fake, "claude-code")];
    codex.request("start");
    claude.request("start");
    await Promise.all([codex.until("authorize"), claude.until("authorize")]);
    logins.keepOnly(["claude-code"]);
    assert.deepEqual(codex.request("status"), { state: "expired" });
    assert.equal(claude.request("status").state, "authorize");
    await gone((await fake.logins("codex"))[1]!.pid);
    logins.clear();
    assert.deepEqual(claude.request("status"), { state: "expired" });
    await gone((await fake.logins("claude-code"))[0]!.pid);

    const short = manager(t, { flowMs: 2_000 });
    const expired = short.flow(fake, "claude-code");
    expired.request("start");
    await expired.until("authorize");
    await expired.until("expired");
    await gone((await fake.logins("claude-code"))[1]!.pid);
    assert.deepEqual(short.signedIn, []);
  });

  test("a harness without a link in time: unsupported when it said something else, failed when it said nothing", posix, async t => {
    const quiet = await fakes(t, { codex: { silent: true }, "claude-code": { silent: true } });
    const other = await fakes(t, { codex: { print: ["Visit https://example.com/device\n ABCD-1234 \n"] }, antigravity: { print: ["Working...\n"] } });
    const run = async (fake: Fakes, provider: CodingAgentProvider, state: string) => {
      const one = manager(t, { startupMs: 2_500 }).flow(fake, provider);
      assert.deepEqual(one.request("start"), { state: "starting" });
      assert.deepEqual(await one.until(state), { state });
      await gone((await fake.logins(provider))[0]!.pid);
    };
    await Promise.all([run(quiet, "codex", "failed"), run(quiet, "claude-code", "failed"), run(other, "codex", "unsupported"), run(other, "antigravity", "unsupported")]);
  });

  test("an older harness is unsupported and never gets a word it does not know", posix, async t => {
    const cases: [CodingAgentProvider, Behaviour, string[][]][] = [
      ["antigravity", { help: { "--help": "Available subcommands:\n  models   List\n" } }, [["--help"]]],
      ["antigravity", { help: { "--help": "Available subcommands:\n  login    Sign in to Antigravity\n", "help login": "Flags:\n" } }, [["--help"], ["help", "login"]]],
      ["cursor", { help: { "--help": "Usage: a login is needed\n\nCommands:\n  status    Check\n" } }, [["--help"]]],
      ["codex", { help: { "login --help": "Options:\n  --with-api-key\n  --no-device-auth\n" } }, [["login", "--help"]]],
      ["claude-code", { begin: "exit" }, [CLAUDE_ARGS]],
      ["claude-code", { begin: "error" }, [CLAUDE_ARGS]],
      ["claude-code", { begin: "other-link" }, [CLAUDE_ARGS]]
    ];
    for (const [provider, behaviour, calls] of cases) {
      const fake = await fakes(t, { [provider]: behaviour });
      const one = manager(t).flow(fake, provider);
      assert.deepEqual(one.request("start"), { state: "starting" });
      assert.deepEqual(await one.until("unsupported"), { state: "unsupported" });
      assert.deepEqual((await fake.calls(provider)).map(call => call.args), calls);
    }
  });

  test("a harness that is not installed, or that Clero may not run itself", async t => {
    const { logins } = manager(t);
    const flow = { flow_id: randomUUID() as string };
    const ask = (operation: string, target?: { installed: boolean; command: string | null }) => logins.request("codex", 1, { ...flow, operation }, target);
    assert.deepEqual(ask("start", { installed: false, command: null }), { state: "unavailable" });
    assert.deepEqual(ask("status"), { state: "expired" });
    assert.deepEqual(ask("start"), { state: "unavailable" });
    assert.deepEqual(ask("start", { installed: true, command: null }), { state: "starting" }, "the page tells an agent too old by this");
    assert.deepEqual(ask("status"), { state: "unsupported" });
    flow.flow_id = randomUUID();
    assert.deepEqual(ask("start", { installed: true, command: path.join(os.tmpdir(), "clero-no-such-folder", "codex") }), { state: "starting" });
    await eventually("failed", () => ask("status").state === "failed");
  });

  test("on Windows every sign-in is unsupported before anything runs", posix, async t => {
    const fake = await fakes(t);
    const { flow } = manager(t);
    const never = (["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"] as const)
      .map(method => mockChildProcess(t, method, () => { throw new Error("no process may start"); }));
    const commands = { command: fake.command("codex"), claude_command: fake.command("claude-code"), antigravity_command: fake.command("antigravity"), cursor_command: fake.command("cursor") };
    for (const provider of PROVIDERS) {
      assert.deepEqual(harnessLoginTarget({ codingEnabled: true, providers: PROVIDERS, ...commands }, provider), fake.target(provider), "looking it up runs nothing");
    }
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    try {
      for (const provider of PROVIDERS) {
        const one = flow(fake, provider);
        assert.deepEqual(one.request("start"), { state: "starting" }, "the page tells an agent too old by this");
        assert.deepEqual(one.request("status"), { state: "unsupported" });
        assert.deepEqual(one.request("start"), { state: "unsupported" });
      }
      await sleep(50);
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
    assert.deepEqual(never.map(mock => mock.callCount()), never.map(() => 0));
    for (const provider of PROVIDERS) assert.deepEqual(await fake.calls(provider), []);
  });

  test("only the four operations of a canonical flow id are known", async t => {
    const { logins } = manager(t);
    const flow_id = randomUUID();
    const target = { installed: true, command: null };
    for (const input of [{ flow_id }, { flow_id, operation: "restart" }, { flow_id, operation: ["start"] }, { operation: "start" },
      { flow_id: flow_id.toUpperCase().replace(/^./, "A"), operation: "start" }, { flow_id: flow_id.replaceAll("-", ""), operation: "start" },
      { flow_id: `{${flow_id}}`, operation: "start" }, { flow_id: "-".repeat(36), operation: "start" }, { flow_id: `${flow_id}\n`, operation: "start" }] as JsonObject[]) {
      assert.deepEqual(logins.request("codex", 1, input, target), { state: "failed" }, JSON.stringify(input));
    }
    assert.deepEqual(logins.request("codex", 1, { flow_id, operation: "status" }), { state: "expired" }, "nothing started");
  });

  test("one sign-in per harness: a second start is busy, the same one is repeated, an abandoned one gives way to its owner", posix, async t => {
    const fake = await fakes(t);
    const { flow } = manager(t, { abandonedMs: 1_500 });
    const first = flow(fake, "claude-code");
    const second = flow(fake, "claude-code");
    const other = flow(fake, "claude-code", 2);
    assert.deepEqual([first.request("start"), second.request("start"), first.request("start")], [{ state: "starting" }, { state: "busy" }, { state: "starting" }]);
    await first.until("authorize");
    assert.deepEqual(first.request("start"), challenge("claude-code"));
    assert.deepEqual(second.request("start"), { state: "busy" });
    assert.equal((await fake.logins("claude-code")).length, 1);
    await sleep(1_600);
    assert.deepEqual(other.request("start"), { state: "busy" }, "another owner waits for it to end");
    assert.deepEqual(second.request("start"), { state: "starting" });
    assert.deepEqual(first.request("status"), { state: "expired" });
    assert.deepEqual(first.request("start"), { state: "expired" }, "a page that comes back does not take it over in turn");
    await second.until("authorize");
    const processes = await fake.logins("claude-code");
    assert.equal(processes.length, 2);
    await gone(processes[0]!.pid);
    assert.equal(alive(processes[1]!.pid), true);
    second.request("cancel");
    assert.deepEqual(other.request("start"), { state: "starting" }, "a finished one is in nobody's way");
  });

  test("a page that was reloaded takes its sign-in over by asking twice, unless the old page is still there", posix, async t => {
    const fake = await fakes(t);
    const { flow } = manager(t, { retryMs: 400, abandonedMs: 60_000 });
    const [old, tab, other] = [flow(fake, "claude-code"), flow(fake, "claude-code"), flow(fake, "claude-code", 2)];
    old.request("start");
    await old.until("authorize");
    const busy = (one: typeof old, why: string) => assert.deepEqual(one.request("start"), { state: "busy" }, why);
    busy(tab, "the first time");
    await sleep(450);
    assert.equal(old.request("status").state, "authorize");
    busy(tab, "the old page asked in between");
    busy(other, "another owner's refusal counts for nothing");
    await sleep(250);
    busy(tab, "too soon");
    await sleep(250);
    busy(other, "another owner never takes it");
    assert.deepEqual(tab.request("start"), { state: "starting" }, "asking in between did not start the wait again");
    assert.deepEqual([old.request("status"), old.request("start")], [{ state: "expired" }, { state: "expired" }]);
    await tab.until("authorize");
    assert.equal((await fake.logins("claude-code")).length, 2);
  });

  test("a code that is being checked is never cut short by another start, and has its own time limit", posix, async t => {
    const fake = await fakes(t, { "claude-code": { hang: true } });
    const { flow } = manager(t, { retryMs: 50, abandonedMs: 100, verifyMs: 700 });
    const [first, second] = [flow(fake, "claude-code"), flow(fake, "claude-code")];
    first.request("start");
    await first.until("authorize");
    await approve(fake, "claude-code", first);
    for (const _ of [1, 2, 3]) {
      assert.deepEqual(second.request("start"), { state: "busy" });
      await sleep(150);
    }
    assert.deepEqual(await first.until("failed"), { state: "failed" });
    await gone((await fake.logins("claude-code"))[0]!.pid);
    assert.deepEqual(second.request("start"), { state: "starting" });
  });

  test("an id that was cancelled, replaced or dropped never starts again", posix, async t => {
    const fake = await fakes(t);
    const { logins, flow, signedIn } = manager(t, { abandonedMs: 0, flowMs: 60_000 });
    // The cancel overtook the start.
    const early = flow(fake, "codex");
    assert.deepEqual(early.request("cancel"), { state: "expired" });
    assert.deepEqual([early.request("start"), early.request("start")], [{ state: "cancelled" }, { state: "cancelled" }]);
    assert.deepEqual(flow(fake, "cursor", 1, early.flow_id).request("start"), { state: "starting" }, "another harness's id");
    // Another owner's cancel is another id's.
    const mine = flow(fake, "codex");
    assert.deepEqual(flow(fake, "codex", 2, mine.flow_id).request("cancel"), { state: "expired" });
    assert.deepEqual(mine.request("start"), { state: "starting" });
    await mine.until("authorize");
    const next = flow(fake, "codex");
    assert.deepEqual(next.request("start"), { state: "starting" });
    assert.deepEqual([mine.request("start"), mine.request("status")], [{ state: "expired" }, { state: "expired" }], "replaced");
    next.request("cancel");
    const last = flow(fake, "codex");
    assert.deepEqual(last.request("start"), { state: "starting" });
    assert.deepEqual(next.request("start"), { state: "cancelled" }, "cancelled, then replaced");
    logins.keepOnly(["cursor"]);
    assert.deepEqual(last.request("start"), { state: "expired" }, "its harness was switched off");
    logins.clear();
    assert.deepEqual([early.request("start"), last.request("start"), next.request("start")], [{ state: "cancelled" }, { state: "expired" }, { state: "cancelled" }]);
    const done = flow(fake, "codex");
    done.request("start");
    await done.until("authorize");
    await fake.answer("codex", 0);
    await done.until("complete");
    logins.clear();
    assert.deepEqual(done.request("start"), { state: "expired" }, "completed, then dropped");
    assert.deepEqual(signedIn, ["codex"]);
  });

  test("what was refused is remembered for one sign-in's time, and not without end", posix, async t => {
    const fake = await fakes(t);
    const short = manager(t, { flowMs: 300 });
    const one = short.flow(fake, "codex");
    one.request("cancel");
    assert.deepEqual(one.request("start"), { state: "cancelled" });
    await sleep(350);
    assert.deepEqual(one.request("start"), { state: "starting" });
    const { logins, flow } = manager(t);
    const [first, second] = [flow(fake, "cursor"), flow(fake, "cursor")];
    first.request("cancel");
    second.request("cancel");
    for (let i = 0; i < 999; i++) logins.request("cursor", 1, { flow_id: randomUUID(), operation: "cancel" });
    assert.deepEqual(second.request("start"), { state: "cancelled" });
    assert.deepEqual(first.request("start"), { state: "starting" }, "the oldest went first");
  });

  test("a harness that had ended well when the cancel came is signed in", posix, async t => {
    // Its helper holds the pipes, so the end is not told yet.
    const fake = await fakes(t, { cursor: { helper: true } });
    const { logins, flow, signedIn } = manager(t, { drainMs: 3_000 });
    const one = flow(fake, "cursor");
    one.request("start");
    await one.until("authorize");
    await fake.answer("cursor", 0);
    await gone((await fake.logins("cursor"))[0]!.pid);
    await sleep(200);
    assert.equal(one.request("status").state, "authorize");
    assert.deepEqual(one.request("cancel"), { state: "complete" });
    assert.deepEqual(signedIn, ["cursor"]);
    assert.equal(logins.active, false);
  });

  test("a helper that keeps the harness's pipes open delays nothing and ends with the sign-in", posix, async t => {
    const fake = await fakes(t, Object.fromEntries(PROVIDERS.map(provider => [provider, { helper: true }])));
    const { flow } = manager(t);
    for (const provider of ["codex", "antigravity", "cursor"] as const) {
      const one = flow(fake, provider);
      one.request("start");
      await one.until("authorize");
      await approve(fake, provider, one);
      await one.until("complete");
      const helpers = await fake.helpers(provider);
      assert.equal(helpers.length, (await fake.calls(provider)).length);
      await Promise.all(helpers.map(gone));
    }
  });

  test("a spinner may redraw for as long as the person takes", posix, async t => {
    const fake = await fakes(t, { cursor: { redraw: true }, "claude-code": { begin: "endless-line" } });
    const { flow } = manager(t);
    const cursor = flow(fake, "cursor");
    cursor.request("start");
    await cursor.until("authorize");
    await sleep(500); // About 11 KB every 10 ms, then 200 KB at the end.
    assert.deepEqual(cursor.request("status"), challenge("cursor"));
    await fake.answer("cursor", 0);
    await cursor.until("complete");
    const claude = flow(fake, "claude-code");
    claude.request("start");
    await claude.until("failed");
  });

  test("a link and code that arrive in pieces are read whole", posix, async t => {
    const link = LINKS.cursor;
    const wrapped = (width: number, indent: string) => link.match(new RegExp(`.{1,${width}}`, "g"))!.join(`\n${indent}`);
    const cases: [CodingAgentProvider, string[]][] = [
      ["codex", ["AAAA-1111 is not it\nhttps://auth.openai.com/cod", "ex/device", "\n\n   \u001b[9", "4mWXYZ-9876", "5", "\u001b[0m", "\n"]],
      ["antigravity", [LINKS.antigravity.slice(0, 90), LINKS.antigravity.slice(90, 200), LINKS.antigravity.slice(200), "\n"]],
      ["cursor", [link.slice(0, 70), link.slice(70, -2), "li", "\n"]],
      ["cursor", [wrapped(79, " ").slice(0, 130), `${wrapped(79, " ").slice(130)}\n`]],
      ["cursor", [`${wrapped(60, "").slice(0, 100)}`, `${wrapped(60, "").slice(100)}\nWaiting for the browser\n`]],
      ["cursor", [`   ${wrapped(76, "   ")}\n   Waiting for the browser\n`]]
    ];
    for (const [provider, print] of cases) {
      const fake = await fakes(t, { [provider]: { print } });
      const one = manager(t).flow(fake, provider);
      one.request("start");
      assert.deepEqual(await one.until("authorize"), challenge(provider), JSON.stringify(print));
    }
    const cut = await fakes(t, { cursor: { print: [`${link.replace("&mode=login&redirectTarget=cli", "")}\nWaiting\n`] } });
    const one = manager(t, { startupMs: 1_500 }).flow(cut, "cursor");
    one.request("start");
    await one.until("unsupported");
  });

  test("an older Cursor that could not store its tokens failed, whatever it exits with", posix, async t => {
    for (const last of [`Failed to store authentication tokens.\nAccess token: ${TOKEN}\n`, `Failed to store authentication\n tokens.\nAccess token: ${TOKEN}\n`, "Login failed or timed out.\n"]) {
      const fake = await fakes(t, { cursor: { last } });
      const { flow, signedIn } = manager(t);
      const one = flow(fake, "cursor");
      one.request("start");
      await one.until("authorize");
      await fake.answer("cursor", 0);
      assert.deepEqual(await one.until("failed"), { state: "failed" });
      assert.deepEqual(signedIn, []);
    }
  });

  test("an agent that is killed leaves nothing behind, whatever its sign-in was doing", posix, async t => {
    const cases: [string, Behaviour, (fake: Fakes, printed: () => string) => unknown][] = [
      ["just starting", { helper: true }, (_fake, printed) => printed().includes("started")],
      ["its help", { helper: true, silent: true, help: {} }, async fake => (await fake.helpers("codex")).length],
      ["no link yet", { helper: true, print: [] }, async fake => (await fake.logins("codex")).length && (await fake.helpers("codex")).length === 2],
      ["a link", { helper: true }, (_fake, printed) => printed().includes("authorize")]
    ];
    await Promise.all(cases.map(async ([when, behaviour, reached]) => {
      const fake = await fakes(t, { codex: behaviour });
      const agent = otherAgent(t, fake);
      await eventually(when, () => reached(fake, agent.printed));
      await agent.kill();
      // A harness that was only just being started had time to write itself down.
      await sleep(500);
      const calls = await fake.calls("codex");
      if (when === "a link") assert.equal(calls.length, 2);
      await Promise.all([...calls.map(groupGone), ...calls.map(call => gone(call.pid)), ...(await fake.helpers("codex")).map(gone)]);
    }));
  });

  test("a harness that the first kill missed, being forked just then, does not outlive its sign-in", posix, async t => {
    const fake = await fakes(t, { codex: { silent: true, help: {} } });
    const one = manager(t).flow(fake, "codex");
    one.request("start");
    const call = await eventually("the harness runs", async () => (await fake.calls("codex"))[0]);
    // As such a kill leaves it: its leader and the first guard are gone, the harness is not.
    const first = (await children(call.guard)).filter(pid => pid !== call.pid);
    assert.equal(first.length, 1);
    for (const pid of [...first, call.guard]) process.kill(pid, "SIGKILL");
    await one.until("failed");
    await gone(call.pid);
  });

  test("two agents on one computer do not sign the same harness in at once", posix, async t => {
    const fake = await fakes(t);
    const one = manager(t);
    const two = manager(t, {}, one.locks);
    const [first, second] = [one.flow(fake, "claude-code"), two.flow(fake, "claude-code")];
    assert.deepEqual(first.request("start"), { state: "starting" });
    assert.deepEqual([second.request("start"), second.request("start")], [{ state: "busy" }, { state: "busy" }]);
    assert.deepEqual(two.flow(fake, "codex").request("start"), { state: "starting" }, "another harness is free");
    await first.until("authorize");
    const lock = path.join(one.locks, "claude-code.lock");
    assert.equal((await stat(lock)).mode & 0o777, 0o600);
    assert.deepEqual(Object.keys(JSON.parse(await readFile(lock, "utf8"))), ["pid", "nonce"]);
    first.request("cancel");
    assert.deepEqual(second.request("start"), { state: "starting" }, "refused, not over: it may ask again");
    assert.deepEqual(one.flow(fake, "claude-code").request("start"), { state: "busy" });
    one.logins.clear();
    assert.deepEqual(one.flow(fake, "claude-code").request("start"), { state: "busy" }, "only its own lock is let go");
    await second.until("authorize");
    await approve(fake, "claude-code", second);
    await second.until("complete");
    assert.deepEqual(one.flow(fake, "claude-code").request("start"), { state: "starting" });
    one.logins.clear();
    two.logins.clear();
    assert.deepEqual(await readdir(one.locks), []);
  });

  test("an agent that was killed holds no harness", posix, async t => {
    const fake = await fakes(t);
    const agent = otherAgent(t, fake);
    await eventually("a link", () => agent.printed().includes("authorize"));
    const { flow } = manager(t, {}, lockFolder(fake.dir));
    const mine = flow(fake, "codex");
    assert.deepEqual(mine.request("start"), { state: "busy" });
    assert.equal((await stat(lockFolder(fake.dir))).mode & 0o777, 0o700);
    await agent.kill();
    assert.deepEqual(mine.request("start"), { state: "starting" });
    await mine.until("authorize");
  });

  test("a lock left behind is taken over, a newer one is not, and trouble with it stops no sign-in", posix, async t => {
    const fake = await fakes(t);
    const start = (locks: string, command: string | null = fake.command("codex")) => {
      const { logins } = manager(t, {}, locks);
      const { state } = logins.request("codex", 1, { flow_id: randomUUID(), operation: "start" }, { installed: true, command });
      logins.clear();
      return state;
    };
    const locks = path.join(fake.dir, "locks");
    const lock = path.join(locks, "codex.lock");
    const put = async (text: string, minutes = 0) => {
      await mkdir(locks, { recursive: true });
      await writeFile(lock, text);
      await utimes(lock, new Date(), new Date(Date.now() - minutes * 60_000));
    };
    const parent = JSON.stringify({ pid: process.ppid, nonce: "a" });
    await put(parent, 10.5);
    assert.equal(start(locks), "busy", "a process that is there holds it");
    assert.equal(await readFile(lock, "utf8"), parent);
    assert.equal(start(locks, null), "starting", "nothing runs, so nothing is locked");
    await put(parent, 11.5);
    assert.equal(start(locks), "starting", "no sign-in takes that long");
    for (const text of ["", "{", "null", '{"pid":-1}', '{"pid":"1"}']) {
      await put(text);
      assert.equal(start(locks), "busy", `${text} may be a lock that is just being written`);
      await put(text, 11.5);
      assert.equal(start(locks), "starting", text);
    }
    await put(JSON.stringify({ pid: process.pid, nonce: "b" }));
    assert.equal(start(locks), "starting", "this process's number, but not its lock");
    assert.deepEqual(await readdir(locks), []);

    // Between judging the old lock and taking it away, another agent did so and has it now.
    await put("", 11.5);
    const rename = fs.renameSync;
    const mocked = t.mock.method(fs, "renameSync", (from: string, to: string) => {
      fs.writeFileSync(from, parent);
      fs.utimesSync(from, new Date(), new Date());
      rename(from, to);
    });
    syncBuiltinESMExports();
    try {
      assert.equal(start(locks), "busy");
    } finally {
      mocked.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(mocked.mock.callCount(), 1);
    assert.equal(await readFile(lock, "utf8"), parent, "it still has it");
    assert.deepEqual(await readdir(locks), ["codex.lock"]);

    assert.equal(start(path.join(fake.dir, "codex.json", "locks")), "starting", "no such folder can be");
    const readOnly = path.join(fake.dir, "read-only");
    await mkdir(readOnly, { mode: 0o500 });
    assert.equal(start(path.join(readOnly, "locks")), "starting");
    assert.equal(start(readOnly), "starting");
  });

  test("without its guard a harness never starts", posix, async t => {
    const fake = await fakes(t);
    const { flow, logins } = manager(t);
    const real = childProcess.spawn as any;
    let files = true;
    mockChildProcess(t, "spawn", (command: string, ...rest: any[]) => {
      if (files || command !== "/bin/sh") return real(command === "/bin/sh" ? path.join(fake.dir, "no-sh") : command, ...rest);
      // Node's answer when this process may open no more files.
      const child = new EventEmitter();
      process.nextTick(() => child.emit("error", new Error("spawn EMFILE")));
      return child;
    });
    for (files of [true, false]) {
      for (const provider of PROVIDERS) {
        const one = flow(fake, provider);
        one.request("start");
        assert.deepEqual(await one.until("failed"), { state: "failed" });
        await sleep(20);
        assert.deepEqual(await fake.calls(provider), []);
      }
    }
    assert.equal(logins.active, false);
  });

  test("nothing is left of a sign-in, its guard included, however it ended", posix, async t => {
    const fake = await fakes(t, { codex: { helper: true }, "claude-code": { helper: true }, cursor: { helper: true }, antigravity: { helper: true } });
    const { flow } = manager(t, { flowMs: 4_000 });
    const ends: [CodingAgentProvider, string, (one: ReturnType<typeof flow>) => unknown][] = [
      ["antigravity", "complete", one => approve(fake, "antigravity", one)],
      ["codex", "failed", () => fake.answer("codex", 1)],
      ["claude-code", "complete", one => approve(fake, "claude-code", one)],
      ["claude-code", "cancelled", one => one.request("cancel")],
      ["cursor", "expired", () => undefined]
    ];
    for (const [provider, state, end] of ends) {
      const one = flow(fake, provider);
      one.request("start");
      await one.until("authorize");
      const ran = (await fake.calls(provider)).at(-1)!;
      assert.equal(alive(-ran.guard), true, "its guard leads a group of its own");
      assert.equal(ran.control, false, "only the guard has the agent's channel");
      await end(one);
      await one.until(state);
      await Promise.all((await fake.calls(provider)).map(groupGone));
      await Promise.all((await fake.helpers(provider)).map(gone));
    }
  });

  test("a harness that was killed or could not run failed, one that exited is known by its code", posix, async t => {
    const run = async (script: string, provider: CodingAgentProvider = "claude-code", mode = 0o700) => {
      const fake = await fakes(t);
      const command = path.join(fake.dir, "harness.sh");
      await writeFile(command, script, { mode });
      const { logins } = manager(t);
      const ask = (operation: string) => logins.request(provider, 1, { flow_id: "00000000-0000-4000-8000-000000000001", operation }, { installed: true, command });
      ask("start");
      return eventually("an end", () => { const { state } = ask("status"); return state !== "starting" && state; });
    };
    // An exit before any link means a version without the sign-in; anything else says nothing about the version.
    assert.equal(await run("#!/bin/sh\nexit 0\n"), "unsupported");
    assert.equal(await run("#!/bin/sh\nexit 3\n"), "unsupported");
    assert.equal(await run("#!/bin/sh\nexit 255\n"), "unsupported");
    assert.equal(await run("#!/bin/sh\nkill -s KILL $$\n"), "failed");
    assert.equal(await run("#!/bin/sh\nkill -s TERM $$\n"), "failed");
    assert.equal(await run("#!/no/such/shell\n"), "failed");
    assert.equal(await run("#!/bin/sh\nexit 0\n", "claude-code", 0o600), "failed", "not executable");
  });

  test("the harness gets its command, arguments and environment as they are", posix, async t => {
    const fake = await fakes(t);
    const folder = path.join(fake.dir, "it's \"$HOME\" `id` *");
    await mkdir(folder);
    const command = path.join(folder, "-n $1");
    await writeFile(command, `#!/usr/bin/env node
require("node:fs").writeFileSync(${JSON.stringify(path.join(fake.dir, "seen"))}, JSON.stringify([process.argv.slice(1), process.cwd(), process.env]));`, { mode: 0o700 });
    process.env.CLERO_LOGIN_TEST_VALUE = "two\nlines 'and' \"quotes\" $HOME ü";
    t.after(() => { delete process.env.CLERO_LOGIN_TEST_VALUE; });
    const { CLAUDE_CODE_OAUTH_TOKEN: _, ...expected } = probeEnvironment(harnessEnvironment());
    const { logins } = manager(t);
    const ask = (operation: string) => logins.request("claude-code", 1, { flow_id: "00000000-0000-4000-8000-000000000002", operation }, { installed: true, command });
    ask("start");
    await eventually("it ended", () => ask("status").state === "unsupported");
    const [argv, cwd, env] = JSON.parse(await readFile(path.join(fake.dir, "seen"), "utf8"));
    assert.deepEqual(argv, [command, ...CLAUDE_ARGS]);
    assert.equal(cwd, await realpath(os.homedir()));
    // What any shell sets, and what macOS adds to every program.
    for (const name of ["PWD", "OLDPWD", "SHLVL", "_", "__CF_USER_TEXT_ENCODING"]) { delete env[name]; delete expected[name]; }
    assert.deepEqual(env, expected);
  });

  test("a group's number is never signalled once its leader is gone", posix, async t => {
    const fake = await fakes(t, { "claude-code": { helper: true } });
    const { flow } = manager(t, { drainMs: 1_000 });
    const one = flow(fake, "claude-code");
    one.request("start");
    await one.until("authorize");
    const [ran] = await fake.calls("claude-code");
    const kill = process.kill.bind(process);
    const signalled: number[] = [];
    t.mock.method(process, "kill", (pid: number, signal?: any) => { if (signal !== 0) signalled.push(pid); return kill(pid, signal); });
    assert.notEqual(ran!.guard, process.pid);
    kill(ran!.guard, "SIGKILL"); // Its leader alone: the harness and its helper still have the number.
    await one.until("failed");
    assert.deepEqual(signalled, []);
    await groupGone(ran!);
    await Promise.all([ran!.pid, ...await fake.helpers("claude-code")].map(gone));
  });

  // ---- Through the daemon ----

  class FakeWebSocket {
    static readonly OPEN = 1;
    static last: FakeWebSocket;
    readyState = FakeWebSocket.OPEN;
    readonly sent: any[] = [];
    private readonly listeners = new Map<string, ((event: any) => void)[]>();
    constructor() { FakeWebSocket.last = this; }
    send(data: string) { this.sent.push(JSON.parse(data)); }
    close() { this.readyState = 3; }
    addEventListener(type: string, listener: (event: any) => void) { this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]); }
    emit(type: string, event: any = {}) { for (const listener of this.listeners.get(type) ?? []) listener(event); }
    /** What the server sends, as text. */
    receive(message: JsonObject) { this.emit("message", { data: JSON.stringify(message) }); }
  }

  /** A connected daemon, asked the way the server asks (harness_login in local_runtime_harness_report_service.py). */
  async function connected(t: TestContext, fake: Fakes) {
    const original = globalThis.WebSocket;
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
    const stored: JsonObject = { enabled: true, provider: "codex", providers: PROVIDERS,
      command: fake.command("codex"), claude_command: fake.command("claude-code"), antigravity_command: fake.command("antigravity"), cursor_command: fake.command("cursor") };
    const daemon = new LocalRuntimeDaemon({
      wsUrl: "wss://example.invalid/runtime", token: "synthetic", allowedDirectories: [fake.dir], interactiveApprovals: false,
      logger: new ConsoleLogger("debug"),
      codingAgentConfiguration: { get: () => stored, set: async config => Object.assign(stored, config) },
      capabilities: { browser: { enabled: false }, codex: { enabled: true, provider: "codex", providers: PROVIDERS,
        command: fake.command("codex"), claudeCommand: fake.command("claude-code"), antigravityCommand: fake.command("antigravity"), cursorCommand: fake.command("cursor") } }
    });
    t.after(async () => { await daemon.stop(); globalThis.WebSocket = original; });
    await daemon.start();
    const socket = FakeWebSocket.last;
    socket.emit("open");
    socket.receive({ type: "connected", connection_id: 7, session_id: "session-7" });
    let requests = 0;
    const control = async (action: string, args: JsonObject) => {
      const request_id = `lrc_${++requests}`;
      socket.receive({ type: "control_request", request_id, action, arguments: args });
      return eventually(`an answer to ${action}`, () => socket.sent.find(message => message.request_id === request_id));
    };
    const flow = (provider: CodingAgentProvider, more: JsonObject = {}) => {
      const flow_id = randomUUID() as string;
      const request = async (operation: string, code?: string) => {
        const reply = await control("harness_login", { provider, operation, flow_id, owner_id: 5, ...(code === undefined ? {} : { code }), ...more });
        assert.deepEqual([reply.type, reply.status], ["control_result", "ok"]);
        assert.deepEqual(relayed(provider, reply.result), reply.result, "the server passes on all of it, and nothing more was sent");
        return reply.result as JsonObject;
      };
      const until = async (state: string) => {
        let reply: JsonObject;
        do { reply = await request("status"); } while (reply.state !== state && ["starting", "authorize", "verifying"].includes(String(reply.state)));
        assert.equal(reply.state, state);
        return reply;
      };
      return { flow_id, request, until };
    };
    return { daemon, runtime: daemon as any, socket, control, flow };
  }

  // The server's rules, as harness_login there has them.
  const RELAYED_LINKS: Record<CodingAgentProvider, RegExp> = {
    "claude-code": /^https:\/\/(?:claude\.ai\/oauth\/authorize|claude\.com\/cai\/oauth\/authorize)\?[^\s<>]+$/,
    antigravity: /^https:\/\/accounts\.google\.com\/o\/oauth2\/(?:v2\/)?auth\?[^\s<>]+$/,
    codex: /^https:\/\/auth\.openai\.com\/(?:codex\/)?device\/?$/,
    cursor: /^https:\/\/(?:www\.)?cursor\.com\/loginDeepControl\?[^\s<>]+$/
  };
  const GOOGLE_SCOPES = ["openid", ...["cloud-platform", "userinfo.email", "userinfo.profile", "cclog", "experimentsandconfigs", "aicode"].map(scope => `https://www.googleapis.com/auth/${scope}`)];
  function relayed(provider: CodingAgentProvider, result: any): JsonObject {
    if (result.state === "authorize") {
      if (result.url.length > 8192 || !RELAYED_LINKS[provider].test(result.url)) return { state: "failed" };
      if (provider === "antigravity") {
        const params = [...new URL(result.url).searchParams];
        const value = Object.fromEntries(params);
        const known = ["client_id", "redirect_uri", "scope", "response_type", "access_type", "state", "code_challenge", "code_challenge_method", "prompt"];
        if (new Set(params.map(([name]) => name)).size !== params.length || params.some(([name]) => !known.includes(name)) ||
            value.client_id !== GOOGLE_CLIENT || value.redirect_uri !== "https://antigravity.google/oauth-callback" || value.response_type !== "code" ||
            !(value.scope ?? "").split(" ").every(scope => GOOGLE_SCOPES.includes(scope))) return { state: "failed" };
      }
      if (provider !== "codex") return { state: "authorize", url: result.url };
      return /^[A-Z0-9]{4,5}-[A-Z0-9]{4,5}$/.test(result.device_code) ? { state: "authorize", url: result.url, device_code: result.device_code } : { state: "failed" };
    }
    if (result.state === "complete" && provider === "claude-code" && result.setup_token_override === true) return { state: "complete", setup_token_override: true };
    return ["starting", "verifying", "complete", "unavailable", "busy", "expired", "cancelled", "unsupported", "invalid_code"].includes(result.state)
      ? { state: result.state } : { state: "failed" };
  }

  test("the server's requests are answered by its rules, and nothing of the sign-in is logged", posix, async t => {
    const logged: string[] = [];
    for (const method of ["log", "info", "warn", "error", "debug"] as const) {
      t.mock.method(console, method, (...args: unknown[]) => { logged.push(args.map(arg => typeof arg === "string" ? arg : JSON.stringify(arg)).join(" ")); });
    }
    const fake = await fakes(t, { cursor: { last: `Failed to store authentication tokens.\nAccess token: ${TOKEN}\n` } });
    const { socket, flow } = await connected(t, fake);
    assert.equal(socket.sent.find(message => message.type === "hello").capabilities.harness_login, true);
    for (const provider of PROVIDERS) {
      const one = flow(provider);
      assert.deepEqual(await one.request("start"), { state: "starting" });
      assert.deepEqual(await one.until("authorize"), challenge(provider));
      if (provider === "claude-code") {
        assert.deepEqual(await one.request("submit", `${CODE}#other`), { state: "invalid_code" });
        assert.deepEqual(await one.request("submit", `${CODE}#${STATE}`), { state: "verifying" });
      } else if (provider === "antigravity") assert.deepEqual(await one.request("submit", CODE), { state: "verifying" });
      else await fake.answer(provider, 0);
      await one.until(provider === "cursor" ? "failed" : "complete");
    }
    const text = logged.join("\n");
    assert.match(text, /received websocket message/);
    const inbound = logged.filter(line => line.includes("harness_login") && line.includes("received websocket message"));
    assert.ok(inbound.length >= 12);
    for (const line of inbound) assert.deepEqual(Object.keys(JSON.parse(line).inbound), ["type", "request_id", "action"]);
    for (const secret of [CODE, STATE, DEVICE, TOKEN, "https://claude.com", "https://auth.openai.com", "https://accounts.google.com", "https://cursor.com", "someone@example.com"]) {
      assert.equal(text.includes(secret), false, `${secret} is in the log`);
    }
  });

  test("Antigravity that is signed in already completes without a link, and the account it names stays there", posix, async t => {
    const logged: string[] = [];
    for (const method of ["log", "info", "warn", "error", "debug"] as const) {
      t.mock.method(console, method, (...args: unknown[]) => { logged.push(args.map(arg => typeof arg === "string" ? arg : JSON.stringify(arg)).join(" ")); });
    }
    const line = "\u001b[32mAlready authenticated as someone@example.com.\u001b[0m\n";
    const cases: [Behaviour, string][] = [
      [{ print: [line], exit: 0 }, "complete"],
      [{ print: ["Checking...\nAlready authenticated.\n"], exit: 0 }, "complete"],
      [{ print: [], printError: line, exit: 0 }, "complete"],
      [{ print: [line], exit: 1 }, "failed"],
      [{ print: ["Nothing to do.\n"], exit: 0 }, "failed"],
      [{ print: ["Not sure: Already authenticated?\n"], exit: 0 }, "failed"]
    ];
    for (const [behaviour, state] of cases) {
      const fake = await fakes(t, { antigravity: behaviour });
      const { daemon, flow, runtime } = await connected(t, fake);
      runtime.quotaReads.set("antigravity", {});
      const one = flow("antigravity");
      assert.deepEqual(await one.request("start"), { state: "starting" });
      assert.deepEqual(await one.until(state), { state }, JSON.stringify(behaviour));
      assert.equal(runtime.quotaReads.has("antigravity"), state === "failed", "told of a completed sign-in only");
      await daemon.stop();
    }
    // Only Antigravity's words are known to mean this.
    const cursor = await fakes(t, { cursor: { print: [line], exit: 0 } });
    const one = manager(t).flow(cursor, "cursor");
    one.request("start");
    assert.deepEqual(await one.until("failed"), { state: "failed" });
    assert.equal(logged.some(text => text.includes("someone@example.com")), false);
  });

  test("the daemon refuses what it should not run, and looks the harness up itself", posix, async t => {
    t.mock.method(console, "log", () => undefined);
    const fake = await fakes(t);
    const { control, runtime } = await connected(t, fake);
    const request = async (change: JsonObject) => (await control("harness_login",
      { provider: "codex", operation: "start", flow_id: randomUUID(), owner_id: 5, ...change })).result;
    for (const change of [{ owner_id: 0 }, { owner_id: "5" }, { owner_id: 1.5 }, { owner_id: null }, { provider: "custom" }, { provider: null }] as JsonObject[]) {
      assert.deepEqual(await request(change), { state: "unavailable" }, JSON.stringify(change));
    }
    assert.deepEqual(await request({ operation: "login" }), { state: "failed" });
    const codex = runtime.options.capabilities.codex;
    codex.providers = ["codex"];
    assert.deepEqual(await request({ provider: "cursor" }), { state: "unavailable" });
    codex.enabled = false;
    assert.deepEqual(await request({}), { state: "unavailable" });
    codex.enabled = true;
    codex.command = path.join(fake.dir, "missing", "codex");
    assert.deepEqual(await request({}), { state: "unavailable" });
    // A program of another name is there, but not one Clero runs by itself.
    codex.command = path.join(fake.dir, "fake.mjs");
    const flow_id = randomUUID();
    assert.deepEqual(await request({ flow_id, command: "/bin/echo" }), { state: "starting" });
    assert.deepEqual(await request({ flow_id, operation: "status" }), { state: "unsupported" });
    for (const provider of PROVIDERS) assert.deepEqual(await fake.calls(provider), []);
  });

  test("sign-ins of the same harness and of another leave a running coding task alone, and saving the settings ends neither", posix, async t => {
    t.mock.method(console, "log", () => undefined);
    const fake = await fakes(t);
    const { control, flow, socket } = await connected(t, fake);
    const kill = process.kill.bind(process);
    const signalled: number[] = [];
    t.mock.method(process, "kill", (pid: number, signal?: any) => { if (signal !== 0) signalled.push(Math.abs(pid)); return kill(pid, signal); });
    let calls = 0;
    const tool = async (name: string, args: JsonObject) => {
      const request_id = `lrt_${++calls}`;
      socket.receive({ type: "tool_call", request_id, agent_id: 3, tool: `coding_agent.${name}`, arguments: args });
      const reply = await eventually(`an answer to ${name}`, () => socket.sent.find(message => message.request_id === request_id && message.type === "tool_result"));
      assert.equal(reply.status, "ok", JSON.stringify(reply));
      return reply.result;
    };
    const { task_id } = await tool("start_task", { prompt: "the work", cwd: fake.dir });
    const task = await eventually("the task runs", async () => (await fake.calls("codex")).find(call => call.args.includes("exec")));
    const works = async (when: string) => {
      assert.equal(alive(task.pid), true, when);
      assert.equal((await tool("get_status", { task_id })).status, "running", when);
    };
    await works("before");

    const cancelled = flow("codex");
    assert.deepEqual(await cancelled.request("start"), { state: "starting" });
    await works("a sign-in to the same harness starts");
    await cancelled.until("authorize");
    await works("it has a link");
    assert.deepEqual(await cancelled.request("cancel"), { state: "cancelled" });
    await groupGone((await fake.logins("codex"))[0]!);
    await works("it was cancelled");
    const [codex, claude, other] = [flow("codex"), flow("claude-code"), flow("cursor")];
    for (const one of [codex, claude, other]) assert.deepEqual(await one.request("start"), { state: "starting" });
    await Promise.all([codex, claude, other].map(one => one.until("authorize")));
    await works("three at once");
    await fake.answer("codex", 0);
    await codex.until("complete");
    await works("the same harness is signed in");
    assert.deepEqual(await claude.request("submit", `${CODE}#${STATE}`), { state: "verifying" });
    await claude.until("complete");
    assert.deepEqual(await other.request("cancel"), { state: "cancelled" });
    await works("another one is signed in, and one was cancelled");

    // The settings: a sign-in goes on until its harness is switched off, a task in any case.
    const [again, last] = [flow("codex"), flow("claude-code")];
    await rm(path.join(fake.dir, "codex.answer"));
    for (const one of [again, last]) await one.request("start");
    await Promise.all([again.until("authorize"), last.until("authorize")]);
    const processes = [(await fake.logins("codex")).at(-1)!, (await fake.logins("claude-code")).at(-1)!] as const;
    assert.equal((await control("set_coding_agent_config", { model: "other" })).status, "ok");
    assert.deepEqual([(await again.request("status")).state, (await last.request("status")).state], ["authorize", "authorize"]);
    assert.equal((await control("set_coding_agent_config", { providers: ["codex"] })).status, "ok");
    assert.deepEqual(await last.request("status"), { state: "unavailable" });
    await groupGone(processes[1]);
    assert.deepEqual([(await again.request("status")).state, alive(processes[0].pid)], ["authorize", true]);
    await works("its settings were saved");
    assert.equal((await control("set_coding_agent_config", { enabled: false })).status, "ok");
    assert.deepEqual(await again.request("status"), { state: "unavailable" });
    await groupGone(processes[0]);
    assert.equal(alive(task.pid), true);
    assert.equal((await control("set_coding_agent_config", { enabled: true })).status, "ok");
    await works("coding was switched off and on");

    await writeFile(path.join(fake.dir, "codex.work-done"), "");
    const done = await eventually("the task ends", async () => { const status = await tool("get_status", { task_id }); return status.status !== "running" && status; });
    assert.deepEqual([done.status, done.exit_code, done.final_message], ["completed", 0, `did the work as ${task.pid}`]);
    assert.equal((await fake.calls("codex")).filter(call => call.args.includes("exec")).length, 1, "one process from start to end");
    assert.equal(signalled.includes(task.pid), false);
    assert.equal(await readFile(path.join(fake.dir, "codex.signals"), "utf8").catch(() => ""), "");
  });

  test("a harness is detected anew after its sign-in", posix, async t => {
    t.mock.method(console, "log", () => undefined);
    const fake = await fakes(t);
    const { control, flow, runtime } = await connected(t, fake);
    const signIn = async () => (await control("detect_coding_agents", {})).result.harnesses.find((item: any) => item.provider === "codex").sign_in;
    const codex = flow("codex");
    await codex.request("start");
    await codex.until("authorize");
    assert.equal(await signIn(), "signed_out");
    runtime.quotaReads.set("codex", {});
    runtime.quotaReads.set("claude-code", {});
    await fake.answer("codex", 0);
    await eventually("the sign-in is known", () => !runtime.quotaReads.has("codex"));
    assert.equal(await signIn(), "signed_in", "not the report of a moment ago");
    assert.equal(runtime.quotaReads.has("claude-code"), true);
  });

  test("losing the connection or stopping ends every sign-in, and an answer that cannot be sent is dropped", posix, async t => {
    t.mock.method(console, "log", () => undefined);
    t.mock.method(console, "error", () => undefined);
    const fake = await fakes(t);
    const first = await connected(t, fake);
    const codex = first.flow("codex");
    await codex.request("start");
    await codex.until("authorize");
    first.socket.readyState = 3;
    first.socket.receive({ type: "control_request", request_id: "late", action: "harness_login", arguments: { provider: "codex", operation: "status", flow_id: codex.flow_id, owner_id: 5 } });
    await sleep(50);
    assert.deepEqual(first.runtime.pendingRuntimeMessages, []);
    first.socket.emit("close", { code: 1006 });
    await gone((await fake.logins("codex"))[0]!.pid);
    await first.daemon.stop();

    const second = await connected(t, fake);
    const claude = second.flow("claude-code");
    await claude.request("start");
    await claude.until("authorize");
    const stopped = second.daemon.stop();
    await gone((await fake.logins("claude-code"))[0]!.pid);
    await stopped;
    second.socket.receive({ type: "control_request", request_id: "late", action: "harness_login", arguments: { provider: "claude-code", operation: "start", flow_id: randomUUID(), owner_id: 5 } });
    await sleep(200);
    assert.equal((await fake.logins("claude-code")).length, 1, "nothing starts after a stop");
  });

  test("a request that a lost connection still delivers starts nothing and is not answered on the next one", posix, async t => {
    t.mock.method(console, "log", () => undefined);
    const fake = await fakes(t);
    const { flow, runtime, socket: old } = await connected(t, fake);
    const claude = flow("claude-code");
    await claude.request("start");
    await claude.until("authorize");
    const late = () => old.receive({ type: "control_request", request_id: "late", action: "harness_login", arguments: { provider: "codex", operation: "start", flow_id: randomUUID(), owner_id: 5 } });
    runtime.websocket.reconnect();
    await gone((await fake.logins("claude-code"))[0]!.pid);
    late();
    const socket = await eventually("another connection", () => FakeWebSocket.last === old ? undefined : FakeWebSocket.last);
    late();
    socket.receive({ type: "connected", connection_id: 8, session_id: "session-8" });
    late();
    await sleep(300);
    assert.equal(runtime.harnessLogins.active, false);
    assert.deepEqual(await fake.calls("codex"), []);
    assert.equal([...old.sent, ...socket.sent].some(message => message.request_id === "late"), false);
  });
}
