import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import {
  HARNESS_DETECTION_LIMITS,
  HARNESS_EXECUTABLE_NAMES,
  HARNESS_PROBES,
  bareLookupDependsOnTask,
  detectCodingHarnesses,
  helpListsCommand,
  helpListsFlag,
  parseClaudeModels,
  parseCodexModels,
  parseHarnessModels,
  parseHarnessSignIn,
  parseHarnessVersion,
  harnessDetectionGeneration,
  invalidateCodingHarnessDetection,
  lookupDesktopApp,
  stopCodingHarnessDetection,
  type DesktopAppLookupOptions,
  type HarnessDetectionInput,
  type HarnessDetectionOptions,
  type HarnessDetectionReport
} from "@clero-local-agent/coding-agents";

// Fake CLIs are real executable shell scripts. Each records its arguments, one
// line per run, and answers the argument lines it knows; anything else behaves
// like a CLI that took the words as a prompt and started a session. A fake
// lives at `<folder>/<harness's own executable name>` because detection runs
// nothing else.

// Credential-shaped test values are joined at runtime so that no literal in this
// file looks like a real token to a secret scanner.
const fake = (...parts: string[]) => parts.join("");

// Every fake is a symlink to one shared launcher that sources the fake's own
// script: macOS scans each new executable before its first run, and a scan per
// fake slowed other test files running at the same time.
let launcher: Promise<string> | undefined;
function sharedLauncher(): Promise<string> {
  launcher ??= (async () => {
    const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), "clero-fake-cli-")));
    const file = path.join(directory, "launcher");
    await writeFile(file, '#!/bin/sh\n. "$0.sh"\n');
    await chmod(file, 0o755);
    return file;
  })();
  return launcher;
}
after(async () => {
  if (launcher) await rm(path.dirname(await launcher), { recursive: true, force: true });
});

type FakeReply = { stdout?: string; stderr?: string; code?: number; before?: string };
type FakeCli = { path: string; runs: () => Promise<string[]> };

async function writeFakeCli(
  directory: string,
  name: string,
  replies: Record<string, FakeReply>,
  prelude = ""
): Promise<FakeCli> {
  const file = path.join(directory, name);
  await mkdir(path.dirname(file), { recursive: true });
  const argvFile = `${file}.argv`;
  let script = `#!/bin/sh\n${prelude}\nprintf '%s\\n' "$*" >> '${argvFile}'\ncase "$*" in\n`;
  let index = 0;
  for (const [argv, reply] of Object.entries(replies)) {
    const stdoutFile = `${file}.${index}.out`;
    const stderrFile = `${file}.${index}.err`;
    index += 1;
    await writeFile(stdoutFile, reply.stdout ?? "");
    await writeFile(stderrFile, reply.stderr ?? "");
    script += `  '${argv}')\n    ${reply.before ?? ":"}\n    cat '${stdoutFile}'\n    cat '${stderrFile}' >&2\n    exit ${reply.code ?? 0}\n    ;;\n`;
  }
  script += "esac\necho 'Starting a new session with your prompt'\nexit 0\n";
  await writeFile(`${file}.sh`, script);
  await symlink(await sharedLauncher(), file);
  return {
    path: file,
    runs: async () => {
      try {
        return (await readFile(argvFile, "utf8")).split("\n").filter(Boolean);
      } catch {
        return [];
      }
    }
  };
}

async function withDirectory(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), "clero-harness-detection-")));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function processGone(pid: number, timeoutMs = 5_000): Promise<boolean> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (!alive(pid)) return true;
    await sleep(25);
  }
  return false;
}

async function readPid(file: string): Promise<number> {
  const until = Date.now() + 10_000;
  while (Date.now() < until) {
    try {
      const pid = Number.parseInt((await readFile(file, "utf8")).trim(), 10);
      if (pid > 0) return pid;
    } catch {
      // Not written yet.
    }
    await sleep(10);
  }
  throw new Error(`no pid in ${file}`);
}

const FIXED_CLOCK = () => new Date("2026-11-29T10:00:00.000Z");

function input(commands: { codex?: string; claude?: string; antigravity?: string; cursor?: string }, extra: Partial<HarnessDetectionInput> = {}): HarnessDetectionInput {
  return {
    codingEnabled: true,
    provider: "codex",
    providers: ["codex", "claude-code", "antigravity", "cursor"],
    command: commands.codex,
    claude_command: commands.claude,
    antigravity_command: commands.antigravity,
    cursor_command: commands.cursor,
    ...extra
  };
}

/** A Mac without either desktop app: Codex and Claude Code report it missing, the others unknown. */
const NO_DESKTOP_APPS: HarnessDetectionOptions["desktopApps"] = {
  platform: "darwin",
  homeDirectory: "/Users/nobody",
  readFile: async () => { throw Object.assign(new Error("absent"), { code: "ENOENT" }); }
};

/** Every test runs afresh unless it asks for the reuse window. */
function detect(request: HarnessDetectionInput, options: HarnessDetectionOptions = {}): Promise<HarnessDetectionReport> {
  return detectCodingHarnesses(request, { reuseWindowMs: 0, desktopApps: NO_DESKTOP_APPS, ...options });
}

function harness(report: HarnessDetectionReport, provider: string) {
  const entry = report.harnesses.find(item => item.provider === provider);
  assert.ok(entry, `no entry for ${provider}`);
  return entry;
}

const SKIPPED = { version: "skipped", sign_in: "skipped", models: "skipped" };

const CODEX_HELP = [
  "Codex CLI",
  "",
  "Usage: codex [OPTIONS] [PROMPT]",
  "       codex [OPTIONS] <COMMAND> [ARGS]",
  "",
  "Commands:",
  "  exec              Run Codex non-interactively [aliases: e]",
  "  login             Manage login",
  "  logout            Remove stored authentication credentials",
  "  help              Print this message or the help of the given subcommand(s)",
  "",
  "Options:",
  "  -m, --model <MODEL>",
  "          Model the agent should use",
  ""
].join("\n");

const CLAUDE_HELP = [
  "Usage: claude [options] [command] [prompt]",
  "",
  "Claude Code - starts an interactive session by default, use -p/--print for non-interactive output",
  "",
  "Options:",
  "  -d, --debug [filter]                  Enable debug mode",
  "  --model <model>                       Model for the current session.",
  "",
  "Commands:",
  "  auth                                  Manage authentication",
  "  mcp                                   Configure and manage MCP servers",
  "  update|upgrade                        Check for updates and install if available",
  ""
].join("\n");

const AGY_HELP = [
  "Usage: agy [options] [prompt]",
  "",
  "Options:",
  "  --model <model>   Model to use",
  "",
  "Available subcommands:",
  "  models          List available models",
  "  update          Update agy to the latest version",
  ""
].join("\n");

const OLD_CURSOR_HELP = [
  "Usage: cursor-agent [options] [command] [prompt...]",
  "",
  "Start the Cursor Agent",
  "",
  "Arguments:",
  "  prompt                       Initial prompt for the agent",
  "",
  "Options:",
  "  -v, --version                Output the version number",
  "  --model <model>              Model to use",
  "",
  "Commands:",
  "  login                        Authenticate with Cursor.",
  "  logout                       Sign out and clear stored authentication",
  "  status                       Check authentication status",
  "  update|upgrade               Update Cursor Agent to the latest version",
  "  help [command]               display help for command",
  ""
].join("\n");

const NEW_CURSOR_HELP = OLD_CURSOR_HELP.replace(
  "  status                       Check authentication status",
  "  models                       List available models\n  status|whoami                Check authentication status"
);

const AGY_MODELS = "Fetching available models...\ngemini-4-neon-high\tGemini 4 Neon (High)\ngpt-oss-120b-medium\tGPT-OSS 120B (Medium)\n";
const CURSOR_MODELS = [
  "Available models",
  "",
  "auto - Auto",
  "composer-1 - Composer 1",
  "gpt-5 - GPT-5 (current)",
  "sonnet-4.5 - Claude 4.5 Sonnet",
  "",
  "Tip: use --model <id> (or /model <id> in interactive mode) to switch.",
  ""
].join("\n");

const CURSOR_ANSI_PREFIX = "\u001b[2K\u001b[1A\u001b[2K\u001b[G";

test("the fixed command table, executable names and limits are the documented ones", () => {
  assert.deepEqual(HARNESS_PROBES.codex, {
    signIn: { subcommand: "login", args: ["login", "status"], format: "text" },
    models: { subcommand: "app-server", args: ["app-server"], dialogue: "codex-app-server" }
  });
  const claudeArgs = ["--print", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--no-session-persistence"];
  assert.deepEqual(HARNESS_PROBES["claude-code"], {
    signIn: { subcommand: "auth", args: ["auth", "status", "--json"], format: "json" },
    models: {
      variants: [[...claudeArgs, "--safe-mode"], [...claudeArgs, "--settings", '{"disableAllHooks":true}', "--strict-mcp-config"]],
      dialogue: "claude-initialize"
    }
  });
  assert.deepEqual(HARNESS_PROBES.antigravity, { signIn: null, models: { subcommand: "models", args: ["models"] } });
  assert.deepEqual(HARNESS_PROBES.cursor, {
    signIn: { subcommand: "status", args: ["status"], format: "text" },
    models: { subcommand: "models", args: ["models"] }
  });
  assert.deepEqual(HARNESS_EXECUTABLE_NAMES, {
    codex: ["codex"], "claude-code": ["claude"], antigravity: ["agy", "antigravity"], cursor: ["agent", "cursor-agent"]
  });
  assert.deepEqual({ ...HARNESS_DETECTION_LIMITS }, {
    versionMs: 5_000, helpMs: 5_000, signInMs: 10_000, modelsMs: 15_000, totalMs: 40_000, killGraceMs: 2_000, maxOutputBytes: 262_144
  });
});

test("a version is a whole token on the first meaningful line; anything else is null", () => {
  assert.equal(parseHarnessVersion("codex-cli 0.167.0\n"), "0.167.0");
  assert.equal(parseHarnessVersion("2.1.332 (Claude Code)\n"), "2.1.332");
  assert.equal(parseHarnessVersion("1.5.18\n"), "1.5.18");
  assert.equal(parseHarnessVersion("2025.09.18-7ae6800\n"), "2025.09.18-7ae6800");
  assert.equal(parseHarnessVersion("\nWARNING: proceeding, even though we could not update PATH\ncodex-cli 0.40.0\n"), "0.40.0");
  assert.equal(parseHarnessVersion("", "codex-cli 0.9.1\n"), "0.9.1");
  assert.equal(parseHarnessVersion("\u001b[32mv3.0.1-beta.2\u001b[0m\n"), "3.0.1-beta.2");
  assert.equal(parseHarnessVersion("tool (1.2.3)\n"), "1.2.3");
  assert.equal(parseHarnessVersion("tool 1.2.3,\n"), "1.2.3");
  for (const leaky of [
    fake("agy 1.5.19-gh", "p_", "abcdefghijklmnopqrstuvwxyz0123456789\n"),
    "Logged in as user1.2@example.com\n",
    fake("token e", "yJhbGciOiJIUzI1NiJ9", ".", "e", "yJzdWIiOiIxMjM0NTY3ODkwIn0", ".", "5dBcdEfGhIjKlMnOpQrStUvWxYz0123456789abcdefg\n"),
    fake("codex-cli 1.0-s", "k-", "live-", "abcdef0123456789ABCDEF0123456789\n"),
    fake("1.0.gh", "p_", "abcdefghijklmnopqrstuvwxyz0123456789\n"),
    "account john.doe1.5smith@example.com v3\n",
    "1.2.3\u0000secret\n",
    "1.2.3.4.5\n",
    "garbage output 12\n1.2.3\n",
    ""
  ]) {
    assert.equal(parseHarnessVersion(leaky), null, JSON.stringify(leaky));
  }
  assert.equal(parseHarnessVersion(`${"x ".repeat(200)}1.2.3\n`), null, "only the first 256 characters count");
});

test("the help gate counts a command only inside a commands section", () => {
  assert.equal(helpListsCommand(CODEX_HELP, "login"), true);
  assert.equal(helpListsCommand(CLAUDE_HELP, "auth"), true);
  assert.equal(helpListsCommand(CLAUDE_HELP, "update"), true);
  assert.equal(helpListsCommand(CLAUDE_HELP, "model"), false, "an option line is not a command");
  assert.equal(helpListsCommand(AGY_HELP, "models"), true);
  assert.equal(helpListsCommand(OLD_CURSOR_HELP, "status"), true);
  assert.equal(helpListsCommand(OLD_CURSOR_HELP, "models"), false);
  assert.equal(helpListsCommand(NEW_CURSOR_HELP, "models"), true);
  assert.equal(helpListsCommand(NEW_CURSOR_HELP, "status"), true, "a name with an |alias");
  assert.equal(helpListsCommand("Commands:\r\n  auth      Manage\r\n", "auth"), true);
  assert.equal(helpListsCommand("Commands:\n  \u001b[1mauth\u001b[0m   Manage\n", "auth"), true);
  assert.equal(helpListsCommand("Commands:\n  status [options]   Check\n", "status"), true);
  assert.equal(helpListsCommand("SUBCOMMANDS\n  login   Log in\n", "login"), true);
  for (const [label, text, name] of [
    ["wrapped description at 8 spaces", "Options:\n  -s, --show\n        status of the agent is printed\n", "status"],
    ["prose paragraph indented 2", "Usage: agy [prompt]\n\n  models are chosen with --model\n", "models"],
    ["examples section", "Examples:\n  login with your key first\n", "login"],
    ["argument named status", "Arguments:\n  status   which status to print\n", "status"],
    ["option value text", "  --key <k>\n      auth token to use\n", "auth"],
    ["after the commands section ended", "Commands:\n  exec   Run\nOptions:\n  login   not a command here\n", "login"],
    ["tab-indented", "Available subcommands:\n\tmodels\tList models\n", "models"],
    ["9 spaces", "Commands:\n         status   deep\n", "status"],
    ["alias first", "Commands:\n  whoami|status   Check\n", "status"],
    ["no indent", "Commands:\nlogin   no indent\n", "login"],
    ["a longer name", "Commands:\n  loginx   other\n", "login"]
  ] as const) {
    assert.equal(helpListsCommand(text, name), false, label);
  }
});

test("sign-in: signed in only on exit 0 with a positive line and no negative wording", () => {
  assert.equal(parseHarnessSignIn("text", "Logged in using ChatGPT\n", "", 0), "signed_in");
  assert.equal(parseHarnessSignIn("text", fake("Logged in using an API key - s", "k-", "test-...7890\n"), "", 0), "signed_in");
  assert.equal(parseHarnessSignIn("text", "", "Not logged in\n", 1), "signed_out");
  assert.equal(parseHarnessSignIn("text", `${CURSOR_ANSI_PREFIX}\n Not logged in\n`, "", 1), "signed_out");
  assert.equal(parseHarnessSignIn("text", `${CURSOR_ANSI_PREFIX}\n ✓ Logged in as user@example.com\n`, "", 0), "signed_in");
  assert.equal(parseHarnessSignIn("text", "Logged in as not-a-robot@example.com\n", "", 0), "signed_in", "text after the phrase is no negation");
  assert.equal(parseHarnessSignIn("text", "Logged in using ChatGPT\n", "", 1), "unknown", "a positive line needs exit 0");
  assert.equal(parseHarnessSignIn("text", "Signed out\n", "warning: token refresh requires being logged in\n", 0), "signed_out");
  for (const wording of [
    "You are not currently logged in\n",
    "Logged in: false\n",
    "You aren't logged in. Run codex login.\n",
    "You aren’t logged in.\n",
    "No user is logged in\n",
    "Not yet authenticated\n",
    "Error: you must be logged in to use this command\n",
    "authenticated: false\n",
    "logged in=false\n",
    "Checking whether you are logged in... failed\n",
    "Session expired. Previously logged in as x. Please log in again.\n",
    "not\tlogged in\n",
    "Not  logged in\n",
    "Not logged in\n",
    "NOT LOGGED IN\n",
    "Not signed in\n",
    "login required\n",
    "Вы не вошли в систему\n",
    "Logged out\n",
    "Unauthenticated session\n",
    "Something else\n"
  ]) {
    for (const exitCode of [0, 1]) {
      assert.notEqual(parseHarnessSignIn("text", wording, "", exitCode), "signed_in", `${JSON.stringify(wording)} exit ${exitCode}`);
    }
  }
  assert.equal(parseHarnessSignIn("json", '{"loggedIn": true, "email": "user@example.com"}\n'), "signed_in");
  assert.equal(parseHarnessSignIn("json", '{"loggedIn": false}\n'), "signed_out");
  for (const json of ['{"loggedIn": "yes"}', '[{"loggedIn":true}]', '{"status":{"loggedIn":true}}', 'note: {"loggedIn":true}', "Logged in\n"]) {
    assert.equal(parseHarnessSignIn("json", json), "unknown", json);
  }
});

test("model lists: tab, dashed and bullet forms parse; headers, prose and sentinels are dropped", () => {
  assert.deepEqual(parseHarnessModels(AGY_MODELS), [
    { id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" },
    { id: "gpt-oss-120b-medium", label: "GPT-OSS 120B (Medium)" }
  ]);
  assert.deepEqual(parseHarnessModels(CURSOR_MODELS), [
    { id: "auto", label: "Auto" },
    { id: "composer-1", label: "Composer 1" },
    { id: "gpt-5", label: "GPT-5" },
    { id: "sonnet-4.5", label: "Claude 4.5 Sonnet" }
  ]);
  assert.deepEqual(parseHarnessModels([
    "Models:",
    "- gpt-5",
    "* sonnet-4.5\tClaude 4.5 Sonnet",
    "• opus-4.1 (default)",
    "✓ gpt-5 duplicate",
    "custom\tCustom model",
    "ID",
    "Name",
    "not a model",
    `long-label\t${"x".repeat(60)}`,
    `long-word\t${"Abc".repeat(9)} Short`,
    "ctrl\tA\u0007B",
    "bidi\tGemini ‮(High)",
    "spaced\tGemini   4    Neon"
  ].join("\n")), [
    { id: "gpt-5", label: "gpt-5" },
    { id: "sonnet-4.5", label: "Claude 4.5 Sonnet" },
    { id: "opus-4.1", label: "opus-4.1" },
    { id: "long-label", label: "long-label" },
    { id: "long-word", label: "long-word" },
    { id: "ctrl", label: "ctrl" },
    { id: "bidi", label: "bidi" },
    { id: "spaced", label: "Gemini 4 Neon" }
  ]);
  const many = Array.from({ length: 250 }, (_, index) => `model-${index}`).join("\n");
  assert.equal(parseHarnessModels(many).length, 200);
  assert.deepEqual(parseHarnessModels("Fetching available models...\n\n"), []);
});

test("no account data, token or hidden text from a model list line reaches the result", () => {
  const leaky = [
    [fake("token gh", "p_", "abcdefghijklmnopqrstuvwxyz0123456789"), "ghp_"],
    [fake("gh", "p_", "abcdefghijklmnopqrstuvwxyz0123456789"), "ghp_"],
    [fake("https://admin:", "hunter2", "@10.0.0.5:8080/v1"), "hunter2"],
    [fake("https://admin:", "hunter2", "@localhost/v1"), "hunter2"],
    ["Signed in to workspace Acme-Internal as jsmith", "Acme"],
    [fake("xo", "xb-", "1234567890", "-", "abcdefghijklmnop"), "xoxb"],
    [fake("AI", "za", "SyD4f8a9b7c6d5e4f3a2b1c0d9e8f7a6b5c"), "AIza"],
    [fake("9f86d081884c7d65", "9a2feaa0c55ad015", "a3bf4f1b2b0b822c", "d15d6c15b0f00a08"), "9f86d0"],
    [fake("dGhpcyBpcyBh", "IGxvbmcgYmFz", "ZTY0IHN0cmlu", "ZyB0aGF0IGlz", "IHNlY3JldA=="), "dGhpcy"],
    [fake("ZGVmYXVsdC1z", "ZWNyZXQtYmFz", "ZTY0LXdpdGhv", "dXQtcGFkZGluZw"), "ZGVmYX"],
    ["jsmith@localhost", "jsmith"],
    [fake("Bearer ya", "29.", "a0AfH6SMBx-very-secret-oauth-token-value"), "ya29"],
    [fake("ya", "29.", "a0AfH6SMBx-very-secret"), "ya29"],
    [fake("key AK", "IA", "IOSFODNN7EXAMPLE secret wJalrXUt", "nFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"), "AKIA"],
    [fake("AK", "IA", "IOSFODNN7EXAMPLE"), "AKIA"],
    ["ID    NAME    CONTEXT", "CONTEXT"],
    ["Not logged in. Run cursor-agent login first", "logged"],
    ["Logged in as jsmith (Acme Corp, org-9f8a7b6c)", "jsmith"],
    [fake("s", "k-", "test-", "SECRETKEY1234567890"), "SECRET"],
    [fake("s", "k_", "live_", "51H8abcdefghijklmnop label"), "sk_live"],
    [fake("e", "yJhbGciOiJIUzI1NiJ9", ".", "e", "yJzdWIiOiIxIn0", ".", "c2ln"), "eyJ"],
    ["\u001bPsecret-in-dcs\u001b\\gpt-9", "secret-in-dcs"],
    ["\u001bPsecret-in-dcs\u001b\\gpt-9 label", "secret"],
    ["gpt-5\t‮gnp.exe‬ label with bidi", "gnp"],
    ["sonnet​-4.5", "sonnet"],
    ["gpt-5\u0000hidden-after-nul label", "hidden"],
    ["user@example.com", "user@"],
    [`${"x".repeat(100)} ${"y".repeat(450)}`, "xxxx"]
  ] as const;
  for (const [line, fragment] of leaky) {
    const parsed = JSON.stringify(parseHarnessModels(`${line}\n`));
    assert.equal(parsed.includes(fragment), false, `${JSON.stringify(line)} gave ${parsed}`);
  }
});

test("a model label holding a credential-shaped word is replaced by the id", () => {
  const labels = [
    fake("s", "k-", "proj-", "AbCdEf123"),
    fake("Key (s", "k-", "abc123)"),
    fake("AK", "IA", "ABCD1234"),
    fake("ya", "29.", "abcdef"),
    fake("e", "yJ", "abc.def"),
    fake("xo", "xb-", "12345"),
    fake("gl", "pat-", "abc123"),
    fake("AI", "za", "Sy0123"),
    "Run 12345678901",
    fake("abcdefghij", "0123456789")
  ];
  const lines = labels.map((label, index) => `model-${index}\t${label}`).join("\n");
  assert.deepEqual(parseHarnessModels(lines), labels.map((_, index) => ({ id: `model-${index}`, label: `model-${index}` })));
  // Ordinary labels, a 19-character run and 9 digits are still kept, as for ids.
  assert.deepEqual(parseHarnessModels("a\tClaude 4.5 Sonnet (1M)\nb\tGPT-OSS 120B (Medium)\nc\tabcdefghij012345678\nd\tBuild 123456789\n"), [
    { id: "a", label: "Claude 4.5 Sonnet (1M)" },
    { id: "b", label: "GPT-OSS 120B (Medium)" },
    { id: "c", label: "abcdefghij012345678" },
    { id: "d", label: "Build 123456789" }
  ]);
});

test("no parser does quadratic work on a 256 KB line", () => {
  const timed = (label: string, run: () => unknown) => {
    const started = performance.now();
    run();
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 500, `${label} took ${elapsed.toFixed(0)} ms`);
  };
  for (const character of ["a", "1", "x@", "not logged in ", " - ", "\t"]) {
    const line = character.repeat(Math.ceil(262_144 / character.length));
    timed(`version ${JSON.stringify(character)}`, () => parseHarnessVersion(line, line));
    timed(`help flag ${JSON.stringify(character)}`, () => helpListsFlag(`Options:\n${line}`, "--safe-mode"));
    timed(`dialogue models ${JSON.stringify(character)}`, () => {
      parseClaudeModels([{ value: line, displayName: line }, { value: "x", resolvedModel: line, displayName: line }]);
      parseCodexModels([{ model: "gpt-6", displayName: line }]);
    });
    timed(`help ${JSON.stringify(character)}`, () => helpListsCommand(`Commands:\n${line}`, "login"));
    timed(`sign-in text ${JSON.stringify(character)}`, () => parseHarnessSignIn("text", line, line, 0));
    timed(`sign-in json ${JSON.stringify(character)}`, () => parseHarnessSignIn("json", line));
    timed(`models ${JSON.stringify(character)}`, () => parseHarnessModels(line));
    const lines = `${character.repeat(Math.min(500, Math.ceil(500 / character.length)))}\n`.repeat(500);
    timed(`models, many lines ${JSON.stringify(character)}`, () => parseHarnessModels(lines));
    timed(`sign-in, many lines ${JSON.stringify(character)}`, () => parseHarnessSignIn("text", lines, lines, 0));
  }
});

test("a missing bare name is unknown only when PATH has a relative or empty entry, on Windows too", () => {
  // Windows cannot run here; the decision is a pure function of the platform.
  assert.equal(bareLookupDependsOnTask("codex", { Path: "C:\\Tools;C:\\Windows\\System32" }, "win32"), false, "all absolute: not installed");
  assert.equal(bareLookupDependsOnTask("codex", { Path: "\"C:\\Program Files\\Tools\";C:\\Windows" }, "win32"), false);
  assert.equal(bareLookupDependsOnTask("codex", { Path: "C:\\Tools;bin" }, "win32"), true);
  assert.equal(bareLookupDependsOnTask("codex", { PATH: "C:\\Tools;" }, "win32"), true, "an empty entry");
  assert.equal(bareLookupDependsOnTask("codex", {}, "win32"), false);
  assert.equal(bareLookupDependsOnTask("C:\\Tools\\codex.exe", { Path: "bin" }, "win32"), false, "not a bare name");
  assert.equal(bareLookupDependsOnTask("codex", { PATH: "/usr/bin:/bin" }, "darwin"), false);
  assert.equal(bareLookupDependsOnTask("codex", { PATH: "/usr/bin:bin" }, "linux"), true);
  assert.equal(bareLookupDependsOnTask("codex", { PATH: "/usr/bin:" }, "darwin"), true);
  assert.equal(bareLookupDependsOnTask("/opt/codex", { PATH: "bin" }, "darwin"), false);
});

test("installed, not installed and task-relative commands; enabled follows the configured list", async () => {
  await withDirectory(async directory => {
    const codex = await writeFakeCli(directory, "bin/codex", {
      "--version": { stdout: "codex-cli 0.167.0\n" },
      "--help": { stdout: CODEX_HELP },
      "login status": { stdout: "Logged in using ChatGPT\n" }
    });
    const missing = path.join(directory, "no-such", "claude");
    const report = await detect(
      input({ codex: codex.path, claude: missing, antigravity: "./bin/agy", cursor: "~/bin/agent" }, { providers: ["codex", "antigravity"] }),
      { now: FIXED_CLOCK }
    );
    assert.deepEqual(Object.keys(report), ["report_version", "detected_at", "platform", "harnesses"]);
    assert.equal(report.report_version, 1);
    assert.equal(report.detected_at, "2026-11-29T10:00:00.000Z");
    assert.equal(report.platform, process.platform);
    assert.deepEqual(report.harnesses.map(item => item.provider), ["codex", "claude-code", "antigravity", "cursor"]);
    assert.deepEqual(report.harnesses[0], {
      provider: "codex", enabled: true, installed: true, command: codex.path, path: codex.path,
      version: "0.167.0", sign_in: "signed_in", models: null,
      checks: { version: "ok", sign_in: "ok", models: "unsupported" }, desktop_app: "missing"
    });
    assert.deepEqual(report.harnesses[1], {
      provider: "claude-code", enabled: false, installed: false, command: missing, path: null,
      version: null, sign_in: "unknown", models: null, checks: SKIPPED, desktop_app: "missing"
    });
    for (const [provider, command, enabled] of [["antigravity", "./bin/agy", true], ["cursor", "~/bin/agent", false]] as const) {
      assert.deepEqual(harness(report, provider), {
        provider, enabled, installed: null, command, path: null, version: null, sign_in: "unknown", models: null, checks: SKIPPED, desktop_app: "unknown"
      });
    }
  });
});

test("only an enabled harness whose own executable sits in an absolute location is run", async () => {
  await withDirectory(async directory => {
    const missing = path.join(directory, "missing", "codex");
    const replies = { "--version": { stdout: "codex-cli 0.167.0\n" }, "--help": { stdout: CODEX_HELP }, "login status": { stdout: "Logged in using ChatGPT\n" } };

    // Coding off: nothing runs, the lookup is still reported.
    const codex = await writeFakeCli(directory, "off/codex", replies);
    const off = await detect(input({ codex: codex.path, claude: missing, antigravity: missing, cursor: missing }, { codingEnabled: false }));
    assert.deepEqual(harness(off, "codex"), {
      provider: "codex", enabled: false, installed: true, command: codex.path, path: codex.path,
      version: null, sign_in: "unknown", models: null, checks: SKIPPED, desktop_app: "missing"
    });
    assert.deepEqual(await codex.runs(), []);

    // A harness not in the configured list: not run.
    const claude = await writeFakeCli(directory, "list/claude", { "--version": { stdout: "2.1.332 (Claude Code)\n" } });
    const notListed = await detect(input({ codex: missing, claude: claude.path, antigravity: missing, cursor: missing }, { providers: ["codex"] }));
    assert.deepEqual(harness(notListed, "claude-code").checks, SKIPPED);
    assert.equal(harness(notListed, "claude-code").installed, true);
    assert.deepEqual(await claude.runs(), []);

    // Any other file name: not run, even when it is configured and executable.
    const deploy = await writeFakeCli(directory, "named/deploy.sh", replies);
    const wrongName = await writeFakeCli(directory, "named/codex-wrapper", replies);
    for (const fake of [deploy, wrongName]) {
      const report = await detect(input({ codex: fake.path, claude: missing, antigravity: missing, cursor: missing }));
      assert.equal(harness(report, "codex").installed, true);
      assert.deepEqual(harness(report, "codex").checks, SKIPPED);
      assert.deepEqual(await fake.runs(), []);
    }

    // A bare name is looked up only in absolute PATH entries, never in a relative
    // one. Not found there while PATH has a relative (or empty) entry, the answer
    // depends on each task's folder: unknown, not "not installed".
    const relative = await writeFakeCli(directory, "bin/codex", replies);
    const empty = path.join(directory, "empty");
    await mkdir(empty);
    const previous = process.cwd();
    process.chdir(directory);
    try {
      for (const pathValue of ["bin", `${empty}${path.delimiter}bin`, `${empty}${path.delimiter}`]) {
        const report = await detect(
          input({ claude: missing, antigravity: missing, cursor: missing }),
          { env: { PATH: pathValue, HOME: directory }, homeDirectory: directory }
        );
        assert.deepEqual(harness(report, "codex"), {
          provider: "codex", enabled: true, installed: null, command: "codex", path: null,
          version: null, sign_in: "unknown", models: null, checks: SKIPPED, desktop_app: "missing"
        }, `PATH=${pathValue}`);
      }
      const absoluteOnly = await detect(
        input({ claude: missing, antigravity: missing, cursor: missing }),
        { env: { PATH: empty, HOME: directory }, homeDirectory: directory }
      );
      assert.equal(harness(absoluteOnly, "codex").installed, false, "only absolute entries: a plain not installed");
    } finally {
      process.chdir(previous);
    }
    assert.deepEqual(await relative.runs(), []);

    const onPath = await writeFakeCli(directory, "absolute/codex", replies);
    const found = await detect(
      input({ claude: missing, antigravity: missing, cursor: missing }),
      { env: { ...process.env, PATH: `${path.join(directory, "absolute")}${path.delimiter}${process.env.PATH ?? ""}` } }
    );
    assert.equal(harness(found, "codex").path, onPath.path);
    assert.equal(harness(found, "codex").version, "0.167.0");
    assert.deepEqual(await onPath.runs(), ["--version", "--help", "login status"]);
  });
});

test("versions through real processes: each format, a WARNING first line, garbage", async () => {
  await withDirectory(async directory => {
    const fakes = {
      codex: await writeFakeCli(directory, "v/codex", { "--version": { stdout: "WARNING: proceeding, even though we could not update PATH\ncodex-cli 0.167.0\n" }, "--help": { stdout: "" } }),
      claude: await writeFakeCli(directory, "v/claude", { "--version": { stdout: "2.1.332 (Claude Code)\n" }, "--help": { stdout: "" } }),
      antigravity: await writeFakeCli(directory, "v/agy", { "--version": { stdout: "1.5.18\n" }, "--help": { stdout: "" } }),
      cursor: await writeFakeCli(directory, "v/cursor-agent", { "--version": { stdout: "2025.09.18-7ae6800\n" }, "--help": { stdout: "" } })
    };
    const report = await detect(input({
      codex: fakes.codex.path, claude: fakes.claude.path, antigravity: fakes.antigravity.path, cursor: fakes.cursor.path
    }));
    assert.deepEqual(report.harnesses.map(item => item.version), ["0.167.0", "2.1.332", "1.5.18", "2025.09.18-7ae6800"]);
    assert.deepEqual(report.harnesses.map(item => item.checks.version), ["ok", "ok", "ok", "ok"]);
    // An empty help lists nothing, so no sign-in or model command ran.
    assert.deepEqual(report.harnesses.map(item => item.checks.sign_in), ["unsupported", "unsupported", "unsupported", "unsupported"]);
    assert.deepEqual(await fakes.cursor.runs(), ["--version", "--help"]);

    const garbage = await writeFakeCli(directory, "garbage/codex", { "--version": { stdout: "garbage\n", code: 2 }, "--help": { stdout: CODEX_HELP }, "login status": { stdout: "Not logged in\n", code: 1 } });
    const missing = path.join(directory, "missing", "x");
    const second = await detect(input({ codex: garbage.path, claude: missing, antigravity: missing, cursor: missing }));
    assert.equal(harness(second, "codex").version, null);
    assert.equal(harness(second, "codex").checks.version, "failed");
    assert.equal(harness(second, "codex").sign_in, "signed_out", "a failed version does not stop the sign-in check");
  });
});

test("signed in and signed out for codex, claude-code and cursor; antigravity has no status command", async () => {
  await withDirectory(async directory => {
    const build = async (signedIn: boolean) => {
      const folder = signedIn ? "in" : "out";
      return {
        codex: await writeFakeCli(directory, `${folder}/codex`, {
          "--version": { stdout: "codex-cli 0.167.0\n" },
          "--help": { stdout: CODEX_HELP },
          "login status": signedIn ? { stdout: "Logged in using ChatGPT\n" } : { stderr: "Not logged in\n", code: 1 }
        }),
        claude: await writeFakeCli(directory, `${folder}/claude`, {
          "--version": { stdout: "2.1.332 (Claude Code)\n" },
          "--help": { stdout: CLAUDE_HELP },
          "auth status --json": {
            stdout: `${JSON.stringify({ loggedIn: signedIn, authMethod: signedIn ? "claude.ai" : "none", apiProvider: "firstParty", email: signedIn ? "user@example.com" : null, orgId: "org-1", orgName: "Example Org", subscriptionType: "max" }, null, 2)}\n`,
            code: signedIn ? 0 : 1
          }
        }),
        antigravity: await writeFakeCli(directory, `${folder}/agy`, {
          "--version": { stdout: "1.5.18\n" },
          "--help": { stdout: AGY_HELP },
          models: { stdout: AGY_MODELS }
        }),
        cursor: await writeFakeCli(directory, `${folder}/cursor-agent`, {
          "--version": { stdout: "2025.09.18-7ae6800\n" },
          "--help": { stdout: OLD_CURSOR_HELP },
          status: { stdout: signedIn ? `${CURSOR_ANSI_PREFIX}\n ✓ Logged in as user@example.com\n` : `${CURSOR_ANSI_PREFIX}\n Not logged in\n`, code: signedIn ? 0 : 1 }
        })
      };
    };
    for (const signedIn of [true, false]) {
      const fakes = await build(signedIn);
      const report = await detect(input({
        codex: fakes.codex.path, claude: fakes.claude.path, antigravity: fakes.antigravity.path, cursor: fakes.cursor.path
      }));
      const expected = signedIn ? "signed_in" : "signed_out";
      assert.deepEqual(report.harnesses.map(item => item.sign_in), [expected, expected, "unknown", expected]);
      assert.deepEqual(report.harnesses.map(item => item.checks.sign_in), ["ok", "ok", "unsupported", "ok"]);
      assert.equal(JSON.stringify(report).includes("user@example.com"), false);
      assert.equal(JSON.stringify(report).includes("Example Org"), false);
      assert.deepEqual(await fakes.antigravity.runs(), ["--version", "--help", "models"]);
    }
  });
});

test("a subcommand the help does not list is never run; probes get no stdin, the home folder, a quiet environment without the daemon's credentials", async () => {
  await withDirectory(async directory => {
    const home = path.join(directory, "home");
    await mkdir(home);
    const environmentFile = path.join(directory, "environment");
    const namesFile = path.join(directory, "names");
    const prelude = [
      `printf '%s|%s|%s|%s|%s|' "$(pwd)" "$CI" "$TERM" "$NO_COLOR" "$NO_OPEN_BROWSER" >> '${environmentFile}'`,
      `if read line; then printf 'stdin|' >> '${environmentFile}'; else printf 'no-stdin|' >> '${environmentFile}'; fi`,
      `printf '\\n' >> '${environmentFile}'`,
      `env | cut -d= -f1 >> '${namesFile}'`
    ].join("\n");
    const oldCursor = await writeFakeCli(directory, "old/cursor-agent", {
      "--version": { stdout: "2025.09.18-7ae6800\n" },
      "--help": { stdout: OLD_CURSOR_HELP },
      status: { stdout: `${CURSOR_ANSI_PREFIX}\n Not logged in\n`, code: 1 }
    }, prelude);
    const oldCodex = await writeFakeCli(directory, "old/codex", {
      "--version": { stdout: "codex-cli 0.1.0\n" },
      "--help": { stdout: "Usage: codex [PROMPT]\n\nOptions:\n  --login    not a command\n\n  login is done in the browser\n" }
    });
    const missing = path.join(directory, "missing", "x");
    const report = await detect(
      input({ codex: oldCodex.path, claude: missing, antigravity: missing, cursor: oldCursor.path }),
      {
        homeDirectory: home,
        env: {
          ...process.env,
          CLERO_LOCAL_RUNTIME_TOKEN: "device-token-value",
          CLERO_DEVICE_SECRET: "secret-value",
          clero_api_key: "key-value",
          CLERO_VISIBLE_SETTING: "kept"
        }
      }
    );
    const cursor = harness(report, "cursor");
    assert.equal(cursor.sign_in, "signed_out");
    assert.equal(cursor.models, null);
    assert.deepEqual(cursor.checks, { version: "ok", sign_in: "ok", models: "unsupported" });
    assert.deepEqual(await oldCursor.runs(), ["--version", "--help", "status"], "models never ran");
    assert.deepEqual(harness(report, "codex").checks, { version: "ok", sign_in: "unsupported", models: "unsupported" });
    assert.deepEqual(await oldCodex.runs(), ["--version", "--help"], "login status never ran");
    const environment = (await readFile(environmentFile, "utf8")).split("\n").filter(Boolean);
    assert.equal(environment.length, 3);
    for (const line of environment) {
      assert.equal(line, `${home}|1|dumb|1|1|no-stdin|`);
    }
    const names = new Set((await readFile(namesFile, "utf8")).split("\n").filter(Boolean));
    assert.equal(names.has("CLERO_VISIBLE_SETTING"), true);
    for (const removed of ["CLERO_LOCAL_RUNTIME_TOKEN", "CLERO_DEVICE_SECRET", "clero_api_key"]) {
      assert.equal(names.has(removed), false, `${removed} reached a probe`);
    }
  });
});

test("model lists: tab separated and bullets, a failed list and an empty list are null", async () => {
  await withDirectory(async directory => {
    const missing = path.join(directory, "missing", "x");
    const agy = await writeFakeCli(directory, "ok/agy", { "--version": { stdout: "1.5.18\n" }, "--help": { stdout: AGY_HELP }, models: { stdout: AGY_MODELS } });
    const cursor = await writeFakeCli(directory, "ok/agent", {
      "--version": { stdout: "2026.11.01-abc1234\n" },
      "--help": { stdout: NEW_CURSOR_HELP },
      status: { stdout: " ✓ Logged in as user@example.com\n" },
      models: { stdout: "Available models\n\n- auto - Auto\n* gpt-5 - GPT-5 (current)\n• sonnet-4.5 - Claude 4.5 Sonnet\n" }
    });
    const report = await detect(input({ codex: missing, claude: missing, antigravity: agy.path, cursor: cursor.path }));
    assert.deepEqual(harness(report, "antigravity").models, [
      { id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" },
      { id: "gpt-oss-120b-medium", label: "GPT-OSS 120B (Medium)" }
    ]);
    assert.deepEqual(harness(report, "antigravity").checks, { version: "ok", sign_in: "unsupported", models: "ok" });
    assert.deepEqual(harness(report, "cursor").models, [
      { id: "auto", label: "Auto" },
      { id: "gpt-5", label: "GPT-5" },
      { id: "sonnet-4.5", label: "Claude 4.5 Sonnet" }
    ]);
    assert.equal(harness(report, "cursor").sign_in, "signed_in");
    assert.deepEqual(await cursor.runs(), ["--version", "--help", "status", "models"]);

    // A non-zero exit is not read at all, even when its lines look like models.
    const failing = await writeFakeCli(directory, "failing/agy", {
      "--version": { stdout: "1.5.18\n" }, "--help": { stdout: AGY_HELP }, models: { stdout: AGY_MODELS, stderr: "error: not signed in\n", code: 1 }
    });
    const empty = await writeFakeCli(directory, "empty/agent", {
      "--version": { stdout: "2026.11.01-abc1234\n" }, "--help": { stdout: NEW_CURSOR_HELP }, status: { stdout: "Not logged in. Run cursor-agent login first\n", code: 1 }, models: { stdout: "Not logged in. Run cursor-agent login first\n", code: 1 }
    });
    const second = await detect(input({ codex: missing, claude: missing, antigravity: failing.path, cursor: empty.path }));
    assert.equal(harness(second, "antigravity").models, null);
    assert.equal(harness(second, "antigravity").checks.models, "failed");
    assert.equal(harness(second, "cursor").models, null);
    assert.equal(harness(second, "cursor").checks.models, "failed");
    assert.equal(harness(second, "cursor").sign_in, "signed_out");

    const header = await writeFakeCli(directory, "header/agy", { "--version": { stdout: "1.5.18\n" }, "--help": { stdout: AGY_HELP }, models: { stdout: "Fetching available models...\n" } });
    const third = await detect(input({ codex: missing, claude: missing, antigravity: header.path, cursor: missing }));
    assert.equal(harness(third, "antigravity").models, null);
    assert.equal(harness(third, "antigravity").checks.models, "ok", "an empty list from a successful command");
  });
});

// ---------------------------------------------------------------------------
// The model lists of Codex and Claude Code, asked for over stdin

const CODEX_APP_SERVER_HELP = CODEX_HELP.replace(
  "  logout  ",
  "  app-server        [experimental] Run the app server or related tooling\n  logout  "
);
const CLAUDE_FLAG_LINES = [
  "  --input-format <format>               Input format (only works with --print):",
  "  --no-session-persistence              Don't save sessions to disk; they can't",
  "                                        be resumed (only works with --print)",
  "  --output-format <format>              Output format (only works with --print):",
  "  -p, --print                           Print response and exit (useful for",
  "  --restricted                          Restricted mode: add",
  "                                        --strict-mcp-config to skip MCP servers",
  "                                        --safe-mode to turn everything off"
];
const CLAUDE_SAFE_LINE = "  --safe-mode                           Start with all customizations";
const CLAUDE_SETTINGS_LINES = [
  "  --settings <file-or-json>             Settings file or JSON string to load",
  "  --strict-mcp-config                   Only use MCP servers from --mcp-config,"
];
const claudeHelp = (...lines: string[]) => CLAUDE_HELP.replace(
  "\n\nCommands:",
  `\n${[...CLAUDE_FLAG_LINES, ...lines, "  --verbose                             Override the verbose setting"].join("\n")}\n\nCommands:`
);
const CLAUDE_SAFE_ARGS = "--print --input-format stream-json --output-format stream-json --verbose --no-session-persistence --safe-mode";
const CLAUDE_SETTINGS_ARGS = '--print --input-format stream-json --output-format stream-json --verbose --no-session-persistence --settings {"disableAllHooks":true} --strict-mcp-config';

const CLAUDE_MODEL_ENTRIES = [
  { value: "default", resolvedModel: "claude-opus-5-5", displayName: "Default (recommended)" },
  { value: "fable[1m]", resolvedModel: "claude-fable-5-2", displayName: "Fable 5.2" },
  { value: "opus", resolvedModel: "claude-opus-5-5", displayName: "Opus 5.5" },
  { value: "claude-opus-5-5", resolvedModel: "claude-opus-5-5", displayName: "Opus 5.5 again" },
  { value: "claude-haiku-4-5-20251001", resolvedModel: "claude-haiku-4-5-20251001", displayName: "Haiku 4.5" }
];
const claudeAnswer = (models: unknown) => `${JSON.stringify({
  type: "control_response",
  response: {
    subtype: "success",
    request_id: "models",
    response: { commands: [], models, account: { email: "user@example.com", organization: "Example Org" } }
  }
})}\n`;
const codexModel = (model: string, displayName: string, hidden = false) => ({ id: `id-${model}`, model, displayName, hidden, isDefault: false });
const codexAnswer = (id: number, data: unknown, nextCursor: string | null = null) => `${JSON.stringify({ id, result: { data, nextCursor } })}\n`;

/** Shell lines of a fake app-server up to its first `model/list` request; each stdin line is kept in `file`. */
const readLine = (file: string) => `IFS= read -r line; printf '%s\\n' "$line" >> '${file}'`;
const codexHandshake = (file: string) => [
  readLine(file),
  `echo 'not json'; echo '{"method":"remoteControl/status/changed","params":{}}'; echo '{"id":1,"result":{"userAgent":"x"}}'`,
  readLine(file),
  readLine(file)
].join("\n    ");
/** Ends only when stdin is closed. */
const UNTIL_STDIN_CLOSES = "cat > /dev/null";

type ModelsReplies = { codex?: FakeReply; claude?: FakeReply; claudeHelp?: string; claudeArgs?: string };
async function modelFakes(directory: string, folder: string, replies: ModelsReplies) {
  return {
    codex: await writeFakeCli(directory, `${folder}/codex`, {
      "--version": { stdout: "codex-cli 0.167.0\n" },
      "--help": { stdout: CODEX_APP_SERVER_HELP },
      "login status": { stdout: "Logged in using ChatGPT\n" },
      "app-server": replies.codex ?? { code: 1 }
    }),
    claude: await writeFakeCli(directory, `${folder}/claude`, {
      "--version": { stdout: "2.1.332 (Claude Code)\n" },
      "--help": { stdout: replies.claudeHelp ?? claudeHelp(CLAUDE_SAFE_LINE, ...CLAUDE_SETTINGS_LINES) },
      "auth status --json": { stdout: '{"loggedIn": true}\n' },
      [replies.claudeArgs ?? CLAUDE_SAFE_ARGS]: replies.claude ?? { code: 1 }
    })
  };
}
const NOT_THERE = "/nonexistent/clero-detection/models";
const modelsInput = (fakes: { codex?: FakeCli; claude?: FakeCli }) => input({
  codex: fakes.codex?.path ?? NOT_THERE, claude: fakes.claude?.path ?? NOT_THERE, antigravity: NOT_THERE, cursor: NOT_THERE
});

test("the flag gate counts an option only as itself, inside the options section", () => {
  const help = claudeHelp(CLAUDE_SAFE_LINE);
  for (const flag of ["--print", "--input-format", "--output-format", "--verbose", "--no-session-persistence", "--safe-mode", "--model"]) {
    assert.equal(helpListsFlag(help, flag), true, flag);
  }
  assert.equal(helpListsFlag(claudeHelp(), "--safe-mode"), false, "named only in another option's description");
  assert.equal(helpListsFlag(claudeHelp(), "--strict-mcp-config"), false);
  assert.equal(helpListsFlag("Options:\n  --allowedTools, --allowed-tools <tools...>\n", "--allowed-tools"), true);
  assert.equal(helpListsFlag("Options:\n  --safe-mode-x   Other\n", "--safe-mode"), false);
  assert.equal(helpListsFlag("Commands:\n  --safe-mode   Not an option\n", "--safe-mode"), false);
  assert.equal(helpListsFlag("Options:\n  -d   Debug\nExamples:\n  --safe-mode\n", "--safe-mode"), false);
  assert.equal(helpListsFlag("Options:\n  --safe-mode\n", "safe-mode"), false);
});

test("Claude Code's models: the resolved versioned id, once each, without the default entry and unresolved aliases", () => {
  assert.deepEqual(parseClaudeModels(CLAUDE_MODEL_ENTRIES), [
    { id: "claude-fable-5-2", label: "Fable 5.2" },
    { id: "claude-opus-5-5", label: "Opus 5.5" },
    { id: "claude-haiku-4-5-20251001", label: "Haiku 4.5" }
  ]);
  assert.deepEqual(parseClaudeModels([
    { value: "sonnet", displayName: "Sonnet" },
    { value: "fable[1m]", displayName: "Fable" },
    { value: "claude-3-5-sonnet-latest", displayName: "Moving" },
    { value: "claude-sonnet-5", displayName: "Sonnet 5" },
    { value: "claude-opus-5", resolvedModel: 5, displayName: { name: "x" } },
    { value: "x", resolvedModel: "user@example.com", displayName: "X" },
    { value: "y", resolvedModel: "claude-long-1", displayName: "y".repeat(100_000) },
    null, "claude-opus-9", ["claude-opus-9"], {}
  ]), [
    { id: "claude-sonnet-5", label: "Sonnet 5" },
    { id: "claude-opus-5", label: "claude-opus-5" },
    { id: "claude-long-1", label: "claude-long-1" }
  ]);
});

test("Codex's models: shown ones once each, by their model id, named as elsewhere", () => {
  assert.deepEqual(parseCodexModels([
    codexModel("gpt-6.3-astra", "GPT-6.3-Astra"),
    codexModel("gpt-6.1-terra", "GPT-6.1 Terra"),
    codexModel("gpt-6-sol", "GPT-6-Sol"),
    codexModel("gpt-secret", "GPT-Secret", true),
    codexModel("gpt-6-sol", "Again"),
    codexModel("gpt-5.5", "GPT-5.5"),
    codexModel("gpt-5.3-codex-spark", "GPT-5.3-Codex-Spark"),
    codexModel("gpt-oss-120b", "GPT-OSS-120B"),
    { id: "only-an-id", displayName: "No model" },
    { model: "gpt-7", displayName: fake("s", "k-", "live-abc") },
    null
  ]), [
    { id: "gpt-6.3-astra", label: "GPT-6.3 Astra" },
    { id: "gpt-6.1-terra", label: "GPT-6.1 Terra" },
    { id: "gpt-6-sol", label: "GPT-6 Sol" },
    { id: "gpt-5.5", label: "GPT-5.5" },
    { id: "gpt-5.3-codex-spark", label: "GPT-5.3 Codex-Spark" },
    { id: "gpt-oss-120b", label: "GPT-OSS-120B" },
    { id: "gpt-7", label: "gpt-7" }
  ]);
  assert.equal(parseCodexModels(Array.from({ length: 250 }, (_, index) => codexModel(`m-${index}`, "M"))).length, 200);
});

test("Codex and Claude Code are asked for their models with fixed requests, and only the list is reported", async () => {
  await withDirectory(async directory => {
    const codexStdin = path.join(directory, "codex.stdin");
    const claudeStdin = path.join(directory, "claude.stdin");
    const fakes = await modelFakes(directory, "ok", {
      codex: {
        before: [
          codexHandshake(codexStdin),
          `printf '%s' '${codexAnswer(2, [codexModel("gpt-6.3-astra", "GPT-6.3-Astra"), codexModel("gpt-hidden", "Hidden", true)], "page-2").trim()}'; echo`,
          readLine(codexStdin),
          `printf '%s' '${codexAnswer(3, [codexModel("gpt-6.3-astra", "GPT-6.3-Astra"), codexModel("gpt-6-sol", "GPT-6-Sol")]).trim()}'; echo`,
          UNTIL_STDIN_CLOSES,
          `echo closed >> '${codexStdin}'`
        ].join("\n    ")
      },
      claude: {
        // Everything on stdin, up to its end: one request and no message.
        before: `cat > '${claudeStdin}'\n    echo '{"type":"system","subtype":"status"}'`,
        stdout: claudeAnswer(CLAUDE_MODEL_ENTRIES),
        stderr: "user@example.com\n"
      }
    });
    const report = await detect(modelsInput(fakes));
    assert.deepEqual(harness(report, "codex").models, [{ id: "gpt-6.3-astra", label: "GPT-6.3 Astra" }, { id: "gpt-6-sol", label: "GPT-6 Sol" }]);
    assert.deepEqual(harness(report, "claude-code").models, [
      { id: "claude-fable-5-2", label: "Fable 5.2" },
      { id: "claude-opus-5-5", label: "Opus 5.5" },
      { id: "claude-haiku-4-5-20251001", label: "Haiku 4.5" }
    ]);
    for (const provider of ["codex", "claude-code"]) {
      assert.deepEqual(harness(report, provider).checks, { version: "ok", sign_in: "ok", models: "ok" });
      assert.deepEqual(Object.keys(harness(report, provider)), ["provider", "enabled", "installed", "command", "path", "version", "sign_in", "models", "checks", "desktop_app"]);
    }
    assert.equal(/example\.com|Example Org/.test(JSON.stringify(report)), false);
    assert.deepEqual(await fakes.codex.runs(), ["--version", "--help", "login status", "app-server"]);
    assert.deepEqual(await fakes.claude.runs(), ["--version", "--help", "auth status --json", CLAUDE_SAFE_ARGS]);
    const codexLines = (await readFile(codexStdin, "utf8")).trim().split("\n");
    assert.equal(codexLines.pop(), "closed", "stdin was closed at the answer and the CLI left by itself");
    assert.deepEqual(codexLines.map(line => JSON.parse(line)), [
      { id: 1, method: "initialize", params: { clientInfo: { name: "clero", title: "Clero", version: "1" }, capabilities: null } },
      { method: "initialized" },
      { id: 2, method: "model/list", params: {} },
      { id: 3, method: "model/list", params: { cursor: "page-2" } }
    ]);
    assert.deepEqual(JSON.parse(await readFile(claudeStdin, "utf8")), { type: "control_request", request_id: "models", request: { subtype: "initialize" } });
  });
});

test("Claude Code's model list never runs hooks: without --safe-mode the settings that disable them, without either flag nothing", async () => {
  const models = HARNESS_PROBES["claude-code"].models;
  assert.ok(models && "variants" in models);
  for (const args of models.variants) {
    assert.ok(args.includes("--safe-mode") || (args.includes('{"disableAllHooks":true}') && args.includes("--strict-mcp-config")), args.join(" "));
    assert.ok(args.includes("--no-session-persistence"), args.join(" "));
  }
  await withDirectory(async directory => {
    const claude = { before: UNTIL_STDIN_CLOSES, stdout: claudeAnswer(CLAUDE_MODEL_ENTRIES) };
    const older = await modelFakes(directory, "older", { claude, claudeHelp: claudeHelp(...CLAUDE_SETTINGS_LINES), claudeArgs: CLAUDE_SETTINGS_ARGS });
    const report = await detect(modelsInput({ claude: older.claude }));
    assert.equal(harness(report, "claude-code").models?.length, 3);
    assert.equal((await older.claude.runs()).at(-1), CLAUDE_SETTINGS_ARGS);

    // One missing flag, of either way, is enough not to run it; nor is Codex asked without app-server.
    for (const [folder, help] of [
      ["neither", claudeHelp()],
      ["half", claudeHelp(CLAUDE_SETTINGS_LINES[0]!)],
      ["no-persistence-flag", claudeHelp(CLAUDE_SAFE_LINE).replace("  --no-session-persistence ", "  --other ")]
    ] as const) {
      const fakes = await modelFakes(directory, folder, { claudeHelp: help });
      const codex = await writeFakeCli(directory, `${folder}-codex/codex`, {
        "--version": { stdout: "codex-cli 0.1.0\n" }, "--help": { stdout: CODEX_HELP }, "login status": { stdout: "Logged in using ChatGPT\n" }
      });
      const second = await detect(modelsInput({ codex, claude: fakes.claude }));
      for (const provider of ["codex", "claude-code"]) {
        assert.equal(harness(second, provider).models, null);
        assert.deepEqual(harness(second, provider).checks, { version: "ok", sign_in: "ok", models: "unsupported" }, folder);
      }
      assert.deepEqual(await fakes.claude.runs(), ["--version", "--help", "auth status --json"]);
      assert.deepEqual(await codex.runs(), ["--version", "--help", "login status"]);
    }
  });
});

test("a refused, malformed or missing answer fails only the model check", async () => {
  await withDirectory(async directory => {
    const stdin = path.join(directory, "stdin");
    const cases: Record<string, ModelsReplies> = {
      refused: {
        codex: { before: codexHandshake(stdin), stdout: '{"id":2,"error":{"code":-32601,"message":"no such method"}}\n' },
        claude: { stdout: '{"type":"control_response","response":{"subtype":"error","request_id":"models","error":"no"}}\n' }
      },
      malformed: {
        codex: { before: codexHandshake(stdin), stdout: codexAnswer(2, { "gpt-6": true }) },
        claude: { stdout: claudeAnswer("claude-opus-5-5") }
      },
      // Model-like lines are not an answer, nor is one to another request; stdin is not even read.
      unanswered: {
        codex: { stdout: `gpt-6\n{"id":7,"result":{"data":[{"model":"gpt-6"}]}}\n{broken\n` },
        claude: { stdout: claudeAnswer(CLAUDE_MODEL_ENTRIES).replace('"request_id":"models"', '"request_id":"other"') }
      },
      initialize: { codex: { stdout: '{"id":1,"error":{"message":"no"}}\n' }, claude: { code: 1 } }
    };
    for (const [folder, replies] of Object.entries(cases)) {
      const report = await detect(modelsInput(await modelFakes(directory, folder, replies)));
      for (const [provider, version] of [["codex", "0.167.0"], ["claude-code", "2.1.332"]] as const) {
        const entry = harness(report, provider);
        assert.deepEqual([entry.version, entry.sign_in, entry.models], [version, "signed_in", null], folder);
        assert.deepEqual(entry.checks, { version: "ok", sign_in: "ok", models: "failed" }, `${folder} ${provider}`);
      }
    }
    // An empty list is an answer.
    const empty = await detect(modelsInput(await modelFakes(directory, "empty", {
      codex: { before: codexHandshake(stdin), stdout: codexAnswer(2, []) }, claude: { stdout: claudeAnswer([]) }
    })));
    for (const provider of ["codex", "claude-code"]) {
      assert.equal(harness(empty, provider).models, null);
      assert.equal(harness(empty, provider).checks.models, "ok");
    }
  });
});

test("a model list past the output cap or the time limit is stopped with its process tree", async () => {
  await withDirectory(async directory => {
    const pid = (name: string) => path.join(directory, `${name}.pid`);
    const stdin = path.join(directory, "stdin");
    const fakes = await modelFakes(directory, "limits", {
      codex: { before: `echo $$ > '${pid("huge")}'\n    ${codexHandshake(stdin)}\n    head -c 40000 /dev/zero | tr '\\000' a\n    exec sleep 60` },
      claude: { before: `trap '' TERM\n    sleep 60 &\n    echo $! > '${pid("slow-child")}'\n    echo $$ > '${pid("slow")}'\n    wait` }
    });
    const report = await detect(modelsInput(fakes), { limits: { maxOutputBytes: 16_384, modelsMs: 3_000, killGraceMs: 100 } });
    assert.deepEqual(harness(report, "codex").checks, { version: "ok", sign_in: "ok", models: "failed" });
    assert.deepEqual(harness(report, "claude-code").checks, { version: "ok", sign_in: "ok", models: "timeout" });
    for (const name of ["huge", "slow", "slow-child"]) {
      assert.equal(await processGone(await readPid(pid(name))), true, name);
    }
  });
});

test("a CLI that stays after its answer is ended with its process tree, and the answer counts", async () => {
  await withDirectory(async directory => {
    const pid = (name: string) => path.join(directory, `${name}.pid`);
    const stdin = path.join(directory, "stdin");
    const stay = (name: string) => `trap '' TERM\n    sleep 60 &\n    echo $! > '${pid(`${name}-child`)}'\n    echo $$ > '${pid(name)}'`;
    const codexOut = path.join(directory, "codex.out");
    const claudeOut = path.join(directory, "claude.out");
    await writeFile(codexOut, codexAnswer(2, [codexModel("gpt-6-sol", "GPT-6-Sol")]));
    await writeFile(claudeOut, claudeAnswer(CLAUDE_MODEL_ENTRIES));
    const fakes = await modelFakes(directory, "stay", {
      codex: { before: `${stay("codex")}\n    ${codexHandshake(stdin)}\n    cat '${codexOut}'\n    head -c 400000 /dev/zero\n    wait` },
      claude: { before: `${stay("claude")}\n    cat '${claudeOut}'\n    wait` }
    });
    const report = await detect(modelsInput(fakes), { limits: { killGraceMs: 100, modelsMs: 30_000 } });
    assert.deepEqual(harness(report, "codex").models, [{ id: "gpt-6-sol", label: "GPT-6 Sol" }]);
    assert.equal(harness(report, "claude-code").models?.length, 3);
    for (const name of ["codex", "codex-child", "claude", "claude-child"]) {
      assert.equal(await processGone(await readPid(pid(name))), true, name);
    }
  });
});

test("a Codex list that never ends its pages is taken as it is after ten", async () => {
  await withDirectory(async directory => {
    const stdin = path.join(directory, "stdin");
    const fakes = await modelFakes(directory, "pages", {
      codex: {
        before: [
          codexHandshake(stdin),
          "page=2",
          "while :; do",
          `  printf '{"id":%s,"result":{"data":[{"model":"gpt-%s","displayName":"GPT-%s"}],"nextCursor":"c%s"}}\\n' "$page" "$page" "$page" "$page"`,
          "  page=$((page + 1))",
          `  IFS= read -r line || break`,
          "done"
        ].join("\n    ")
      }
    });
    const report = await detect(modelsInput({ codex: fakes.codex }));
    assert.deepEqual(harness(report, "codex").models?.map(model => model.id), Array.from({ length: 10 }, (_, index) => `gpt-${index + 2}`));
    assert.equal(harness(report, "codex").checks.models, "ok");
  });
});

test("a probe past its time limit is stopped with its whole process tree, even when it ignores SIGTERM", async () => {
  await withDirectory(async directory => {
    const missing = path.join(directory, "missing", "x");
    const pidFile = path.join(directory, "codex.pid");
    const childPidFile = path.join(directory, "codex-child.pid");
    const codex = await writeFakeCli(directory, "slow/codex", {
      "--version": { before: `trap '' TERM\n    sleep 30 &\n    echo $! > '${childPidFile}'\n    echo $$ > '${pidFile}'\n    wait` },
      "--help": { stdout: CODEX_HELP },
      "login status": { stdout: "Logged in using ChatGPT\n" }
    });
    const report = await detect(
      input({ codex: codex.path, claude: missing, antigravity: missing, cursor: missing }),
      { limits: { versionMs: 1_000, killGraceMs: 200 } }
    );
    const entry = harness(report, "codex");
    assert.equal(entry.version, null);
    assert.equal(entry.checks.version, "timeout");
    assert.equal(entry.sign_in, "signed_in", "later steps still run after a version timeout");
    assert.equal(await processGone(await readPid(pidFile)), true, "the CLI process is gone");
    assert.equal(await processGone(await readPid(childPidFile)), true, "the process it started is gone");
  });
});

test("a CLI that exits within its limit is no timeout when a helper keeps its pipes open, and the helper is ended", async () => {
  await withDirectory(async directory => {
    const missing = path.join(directory, "missing", "x");
    const helperPid = path.join(directory, "helper.pid");
    const codex = await writeFakeCli(directory, "helper/codex", {
      "--version": { before: `sleep 5 &\n    echo $! > '${helperPid}'\n    echo 1.2.3\n    sleep 0.3\n    exit 0` },
      "--help": { stdout: CODEX_HELP },
      "login status": { stdout: "Logged in using ChatGPT\n" }
    });
    const report = await detect(
      input({ codex: codex.path, claude: missing, antigravity: missing, cursor: missing }),
      { limits: { versionMs: 800, killGraceMs: 200 } }
    );
    assert.equal(harness(report, "codex").version, "1.2.3");
    assert.equal(harness(report, "codex").checks.version, "ok");
    assert.equal(await processGone(await readPid(helperPid)), true);
  });
});

test("a helper a probe leaves behind with its output redirected is ended when the probe exits", async () => {
  await withDirectory(async directory => {
    const missing = path.join(directory, "missing", "x");
    const helperPid = path.join(directory, "helper.pid");
    const helpPid = path.join(directory, "help.pid");
    const codex = await writeFakeCli(directory, "redirect/codex", {
      "--version": { before: `sleep 60 > /dev/null 2>&1 &\n    echo $! > '${helperPid}'`, stdout: "codex-cli 0.167.0\n" },
      "--help": { before: `echo $$ > '${helpPid}'\n    exec sleep 60` }
    });
    const running = detect(input({ codex: codex.path, claude: missing, antigravity: missing, cursor: missing }), { limits: { helpMs: 30_000 } });
    const helper = await readPid(helperPid);
    const help = await readPid(helpPid);
    assert.equal(alive(helper), false, "gone once the version probe exited, before the detection settled");
    stopCodingHarnessDetection();
    const report = await running;
    assert.equal(harness(report, "codex").version, "0.167.0");
    assert.equal(await processGone(help), true);
    assert.equal(alive(helper), false);
  });
});

test("the detection deadline stops running probes and skips the steps not started", async () => {
  await withDirectory(async directory => {
    const missing = path.join(directory, "missing", "x");
    const helpPid = path.join(directory, "help.pid");
    const versionPid = path.join(directory, "version.pid");
    const codex = await writeFakeCli(directory, "deadline/codex", {
      "--version": { stdout: "codex-cli 0.167.0\n" },
      "--help": { before: `echo $$ > '${helpPid}'\n    exec sleep 60` },
      "login status": { stdout: "Logged in using ChatGPT\n" }
    });
    const cursor = await writeFakeCli(directory, "deadline/agent", {
      "--version": { before: `echo $$ > '${versionPid}'\n    exec sleep 60` }
    });
    // The step limits are far beyond the deadline, so only the deadline can stop these probes.
    const report = await detect(
      input({ codex: codex.path, claude: missing, antigravity: missing, cursor: cursor.path }),
      { limits: { totalMs: 4_000, versionMs: 30_000, helpMs: 30_000, killGraceMs: 100 } }
    );
    assert.deepEqual(harness(report, "codex").checks, { version: "ok", sign_in: "skipped", models: "skipped" });
    assert.deepEqual(harness(report, "cursor").checks, { version: "timeout", sign_in: "skipped", models: "skipped" });
    assert.deepEqual(await codex.runs(), ["--version", "--help"], "login status was never started");
    assert.equal(await processGone(await readPid(helpPid)), true);
    assert.equal(await processGone(await readPid(versionPid)), true);
  });
});

test("output past the cap stops the probe and fails the check", async () => {
  await withDirectory(async directory => {
    const missing = path.join(directory, "missing", "x");
    const pidFile = path.join(directory, "flood.pid");
    const codex = await writeFakeCli(directory, "cap/codex", {
      "--version": { before: `echo $$ > '${pidFile}'\n    printf 'codex-cli 0.167.0\\n'\n    head -c 20000 /dev/zero | tr '\\000' a\n    exec sleep 60` },
      "--help": { stdout: CODEX_HELP },
      "login status": { stdout: "Logged in using ChatGPT\n" }
    });
    const report = await detect(
      input({ codex: codex.path, claude: missing, antigravity: missing, cursor: missing }),
      { limits: { maxOutputBytes: 4_096, versionMs: 30_000, killGraceMs: 100 } }
    );
    assert.equal(harness(report, "codex").version, null);
    assert.equal(harness(report, "codex").checks.version, "failed", "stopped at the cap, not at the time limit");
    assert.equal(await processGone(await readPid(pidFile)), true);
  });
});

test("a file that cannot be started fails the version check and skips the rest", async () => {
  await withDirectory(async directory => {
    const missing = path.join(directory, "missing", "x");
    const broken = path.join(directory, "codex");
    await writeFile(broken, "#!/no/such/interpreter\n");
    await chmod(broken, 0o755);
    const report = await detect(input({ codex: broken, claude: missing, antigravity: missing, cursor: missing }));
    assert.deepEqual(harness(report, "codex").checks, { version: "failed", sign_in: "skipped", models: "skipped" });
    assert.equal(harness(report, "codex").installed, true);
  });
});

const SECRETS = [
  fake("s", "k-", "test-", "SECRETKEY1234567890"),
  fake("e", "yJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9", ".", "e", "yJzdWIiOiJ1c2VyLTEyMyJ9", ".", "c2lnbmF0dXJlLXNlY3JldC12YWx1ZQ"),
  "user@example.com",
  fake("gh", "p_", "abcdefghijklmnopqrstuvwxyz0123456789"),
  fake("xo", "xb-", "1234567890", "-", "abcdefghijklmnop"),
  fake("AK", "IA", "IOSFODNN7EXAMPLE")
];
// Words that only appear inside longer lines (on their own a word is indistinguishable from a model id).
const EMBEDDED_SECRETS = ["hunter2", "Acme-Internal", "jsmith"];
const SECRET_LINES = [
  `API key: ${SECRETS[0]}`,
  `token ${SECRETS[1]}`,
  `Logged in as ${SECRETS[2]}`,
  ...SECRETS,
  fake("https://admin:", "hunter2", "@10.0.0.5:8080/v1"),
  "Signed in to workspace Acme-Internal as jsmith",
  ""
].join("\n");

async function writeSecretSpillingFakes(directory: string) {
  return {
    codex: await writeFakeCli(directory, "spill/codex", {
      "--version": { stdout: `codex-cli 0.167.0\n${SECRET_LINES}`, stderr: SECRET_LINES },
      "--help": { stdout: `${CODEX_HELP}${SECRET_LINES}`, stderr: SECRET_LINES },
      "login status": { stdout: `Logged in using an API key - ${SECRETS[0]}\n${SECRET_LINES}`, stderr: SECRET_LINES }
    }),
    claude: await writeFakeCli(directory, "spill/claude", {
      "--version": { stdout: `2.1.332 (Claude Code)\n${SECRET_LINES}`, stderr: SECRET_LINES },
      "--help": { stdout: `${CLAUDE_HELP}${SECRET_LINES}`, stderr: SECRET_LINES },
      "auth status --json": {
        stdout: `${JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", email: SECRETS[2], orgId: "org-1", orgName: "Example Org", subscriptionType: "max", apiKey: SECRETS[0], token: SECRETS[1] })}\n`,
        stderr: SECRET_LINES
      }
    }),
    antigravity: await writeFakeCli(directory, "spill/agy", {
      "--version": { stdout: `1.5.18\n${SECRET_LINES}`, stderr: SECRET_LINES },
      "--help": { stdout: `${AGY_HELP}${SECRET_LINES}`, stderr: SECRET_LINES },
      models: { stdout: `${AGY_MODELS}${SECRET_LINES}`, stderr: SECRET_LINES }
    }),
    cursor: await writeFakeCli(directory, "spill/agent", {
      "--version": { stdout: `2026.11.01-abc1234\n${SECRET_LINES}`, stderr: SECRET_LINES },
      "--help": { stdout: `${NEW_CURSOR_HELP}${SECRET_LINES}`, stderr: SECRET_LINES },
      status: { stdout: `${CURSOR_ANSI_PREFIX}\n ✓ Logged in as ${SECRETS[2]}\n${SECRET_LINES}`, stderr: SECRET_LINES },
      models: { stdout: `${CURSOR_MODELS}${SECRET_LINES}`, stderr: SECRET_LINES }
    })
  };
}

test("no token, key fragment or email from any command's output reaches the result", async () => {
  await withDirectory(async directory => {
    const fakes = await writeSecretSpillingFakes(directory);
    const report = await detect(input({
      codex: fakes.codex.path, claude: fakes.claude.path, antigravity: fakes.antigravity.path, cursor: fakes.cursor.path
    }));
    const serialized = JSON.stringify(report);
    for (const secret of [...SECRETS, ...EMBEDDED_SECRETS, "SECRETKEY", "Example Org", "org-1"]) {
      assert.equal(serialized.includes(secret), false, `${secret} leaked`);
    }
    assert.deepEqual(report.harnesses.map(item => item.sign_in), ["signed_in", "signed_in", "unknown", "signed_in"]);
    assert.deepEqual(report.harnesses.map(item => item.version), ["0.167.0", "2.1.332", "1.5.18", "2026.11.01-abc1234"]);
    assert.deepEqual(harness(report, "antigravity").models?.map(model => model.id), ["gemini-4-neon-high", "gpt-oss-120b-medium"]);
    assert.deepEqual(harness(report, "cursor").models?.map(model => model.id), ["auto", "composer-1", "gpt-5", "sonnet-4.5"]);
  });
});

test("identical concurrent detections share one set of processes, and an identical request just after reuses the result", async () => {
  await withDirectory(async directory => {
    const missing = path.join(directory, "missing", "x");
    const codex = await writeFakeCli(directory, "shared/codex", {
      "--version": { stdout: "codex-cli 0.167.0\n", before: "sleep 0.3" },
      "--help": { stdout: CODEX_HELP },
      "login status": { stdout: "Logged in using ChatGPT\n" }
    });
    const request = input({ codex: codex.path, claude: missing, antigravity: missing, cursor: missing });
    const [first, second] = await Promise.all([
      detectCodingHarnesses(request, { reuseWindowMs: 5_000 }),
      detectCodingHarnesses({ ...request }, { reuseWindowMs: 5_000 })
    ]);
    assert.equal(first, second);
    assert.deepEqual(await codex.runs(), ["--version", "--help", "login status"]);
    assert.equal(await detectCodingHarnesses(request, { reuseWindowMs: 5_000 }), first, "reused within the window");
    assert.equal((await codex.runs()).length, 3);
    await detect(request);
    assert.equal((await codex.runs()).length, 6, "without the window a request runs again");
  });
});

test("different requests never run two detections at once; the waiting ones share the latest input", async () => {
  await withDirectory(async directory => {
    const missing = path.join(directory, "missing", "x");
    const pidsFile = path.join(directory, "pids");
    const fakes: FakeCli[] = [];
    for (let index = 0; index < 6; index += 1) {
      fakes.push(await writeFakeCli(directory, `flood-${index}/codex`, {
        "--version": { before: `echo $$ >> '${pidsFile}'\n    sleep 0.6`, stdout: `codex-cli 0.1.${index}\n` },
        "--help": { stdout: "" }
      }));
    }
    let done = false;
    let mostAlive = 0;
    const sampler = (async () => {
      while (!done) {
        const pids = (await readFile(pidsFile, "utf8").catch(() => "")).split("\n").filter(Boolean).map(Number);
        mostAlive = Math.max(mostAlive, pids.filter(alive).length);
        await sleep(30);
      }
    })();
    const reports = await Promise.all(fakes.map(fake => detect(input({ codex: fake.path, claude: missing, antigravity: missing, cursor: missing }))));
    done = true;
    await sampler;
    assert.equal(mostAlive, 1, "one probe set at a time");
    assert.equal(harness(reports[0]!, "codex").version, "0.1.0");
    for (const report of reports.slice(1)) {
      assert.equal(report, reports[5], "every waiting request shares one result");
    }
    assert.equal(harness(reports[5]!, "codex").version, "0.1.5", "the waiting run used the latest input");
    for (const fake of fakes.slice(1, 5)) {
      assert.deepEqual(await fake.runs(), [], "superseded inputs never ran");
    }
  });
});

test("stopping detection ends its probes, settles the running detection and starts nothing for the waiting one", async () => {
  await withDirectory(async directory => {
    const missing = path.join(directory, "missing", "x");
    const pidFile = path.join(directory, "stop.pid");
    const slow = await writeFakeCli(directory, "stop/codex", {
      "--version": { before: `echo $$ > '${pidFile}'\n    exec sleep 60` }
    });
    const other = await writeFakeCli(directory, "other/codex", { "--version": { stdout: "codex-cli 0.167.0\n" } });
    const running = detect(input({ codex: slow.path, claude: missing, antigravity: missing, cursor: missing }), { limits: { versionMs: 30_000 } });
    const waiting = detect(input({ codex: other.path, claude: missing, antigravity: missing, cursor: missing }));
    const pid = await readPid(pidFile);
    stopCodingHarnessDetection();
    const started = Date.now();
    const [stopped, halted] = await Promise.all([running, waiting]);
    assert.ok(Date.now() - started < 3_000, "both settle at once");
    assert.equal(harness(stopped, "codex").checks.version, "timeout");
    assert.deepEqual(harness(halted, "codex").checks, SKIPPED);
    assert.deepEqual(await other.runs(), []);
    assert.equal(await processGone(pid), true);
    // Detection still works afterwards.
    assert.equal(harness(await detect(input({ codex: other.path, claude: missing, antigravity: missing, cursor: missing })), "codex").version, "0.167.0");
  });
});

test("a configuration change invalidates the running detection: its probes stop, it and the waiting request are refused, the next one runs", async () => {
  await withDirectory(async directory => {
    const missing = path.join(directory, "missing", "x");
    const pidFile = path.join(directory, "slow.pid");
    const slow = await writeFakeCli(directory, "invalidate/codex", {
      "--version": { before: `echo $$ > '${pidFile}'\n    exec sleep 60` },
      "--help": { stdout: CODEX_HELP }
    });
    const other = await writeFakeCli(directory, "invalidate-other/codex", { "--version": { stdout: "codex-cli 0.167.0\n" } });
    const running = detect(input({ codex: slow.path, claude: missing, antigravity: missing, cursor: missing }), { limits: { versionMs: 30_000 } });
    const waiting = detect(input({ codex: other.path, claude: missing, antigravity: missing, cursor: missing }));
    const pid = await readPid(pidFile);
    const generation = harnessDetectionGeneration();
    invalidateCodingHarnessDetection();
    await assert.rejects(running);
    await assert.rejects(waiting);
    assert.equal(await processGone(pid), true);
    assert.deepEqual(await slow.runs(), ["--version"], "no later step started");
    assert.deepEqual(await other.runs(), [], "the waiting input never ran");
    // A request taken before the change is refused; one taken now runs.
    await assert.rejects(detect(input({ codex: other.path, claude: missing, antigravity: missing, cursor: missing }), { generation }));
    const fresh = await detect(input({ codex: other.path, claude: missing, antigravity: missing, cursor: missing }), { generation: harnessDetectionGeneration() });
    assert.equal(harness(fresh, "codex").version, "0.167.0");
  });
});

// ---------------------------------------------------------------------------
// The desktop app lookup under the detection's deadline and stop

type IdentifierCall = { file: string; timeoutMs: number; signal?: AbortSignal };

/**
 * A Mac whose every candidate Info.plist is a binary property list, and a
 * stand-in for plutil that answers only when its signal fires or its time is
 * up (as the real one is ended), never with an identifier.
 */
function stalledPlutil() {
  const reads: string[] = [];
  const calls: IdentifierCall[] = [];
  const options: DesktopAppLookupOptions = {
    platform: "darwin",
    homeDirectory: "/Users/nobody",
    readFile: async file => { reads.push(file); return Buffer.concat([Buffer.from("bplist00"), Buffer.alloc(32)]); },
    binaryPlistIdentifier: (file, limits) => new Promise(resolve => {
      calls.push({ file, ...limits });
      const timer = setTimeout(() => resolve(null), limits.timeoutMs);
      limits.signal?.addEventListener("abort", () => { clearTimeout(timer); resolve(null); }, { once: true });
    })
  };
  return { options, reads, calls };
}

async function until(condition: () => boolean, timeoutMs = 5_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!condition() && Date.now() < end) await sleep(5);
  assert.ok(condition(), "the condition was never met");
}

test("the desktop app lookup reads nothing once its signal has fired or its deadline has passed, and bounds plutil by the time left", async () => {
  const stopped = stalledPlutil();
  const controller = new AbortController();
  controller.abort();
  assert.equal(await lookupDesktopApp("codex", { ...stopped.options, signal: controller.signal }), "unknown");
  assert.equal(await lookupDesktopApp("claude-code", { ...stopped.options, deadline: Date.now() - 1 }), "unknown");
  assert.deepEqual([stopped.reads, stopped.calls], [[], []]);

  // A deadline closer than plutil's own 3 seconds: plutil gets only the time left, then nothing more is read.
  const late = stalledPlutil();
  const started = Date.now();
  assert.equal(await lookupDesktopApp("codex", { ...late.options, deadline: Date.now() + 150 }), "unknown");
  assert.ok(Date.now() - started < 1_500, "not plutil's 3 seconds per candidate");
  assert.equal(late.calls.length, 1, "no candidate after the deadline");
  assert.ok(late.calls[0].timeoutMs > 0 && late.calls[0].timeoutMs <= 150, String(late.calls[0].timeoutMs));
  assert.equal(late.reads.length, 1);

  // Without a deadline each plutil keeps its own 3 seconds.
  const free = stalledPlutil();
  const freeController = new AbortController();
  const answer = lookupDesktopApp("claude-code", { ...free.options, signal: freeController.signal });
  await until(() => free.calls.length === 1);
  assert.equal(free.calls[0].timeoutMs, 3_000);
  assert.equal(free.calls[0].signal, freeController.signal);
  freeController.abort();
  assert.equal(await answer, "unknown");
  assert.equal(free.calls.length, 1, "the signal stopped the lookup before the next candidate");
});

test("a configuration change stops the desktop app lookup of the running detection, and the next detection is not held up", async () => {
  const stalled = stalledPlutil();
  const missing = "/nonexistent/clero-detection/x";
  const running = detect(input({ codex: missing, claude: missing, antigravity: missing, cursor: missing }), { desktopApps: stalled.options });
  // Codex and Claude Code each wait in plutil on their first candidate.
  await until(() => stalled.calls.length === 2);
  assert.ok(stalled.calls.every(call => call.signal !== undefined && !call.signal.aborted && call.timeoutMs <= 3_000));
  const started = Date.now();
  invalidateCodingHarnessDetection();
  await assert.rejects(running);
  assert.ok(Date.now() - started < 1_000, "settled at once, not after plutil's limit");
  assert.ok(stalled.calls.every(call => call.signal?.aborted === true), "each plutil was told to stop");
  assert.equal(stalled.calls.length, 2, "no further candidate was read");
  assert.equal(stalled.reads.length, 2);
  // The next detection runs straight away.
  const nextStarted = Date.now();
  const fresh = await detect(input({ codex: missing, claude: missing, antigravity: missing, cursor: missing }));
  assert.ok(Date.now() - nextStarted < 1_000);
  assert.equal(harness(fresh, "codex").desktop_app, "missing");
});

test("the detection deadline also ends the desktop app lookup: plutil gets at most the time left and the answer is unknown", async () => {
  const stalled = stalledPlutil();
  const missing = "/nonexistent/clero-detection/y";
  const started = Date.now();
  const report = await detect(input({ codex: missing, claude: missing, antigravity: missing, cursor: missing }), { desktopApps: stalled.options, limits: { totalMs: 200 } });
  assert.ok(Date.now() - started < 1_500, "the detection kept its 200 ms deadline");
  assert.equal(harness(report, "codex").desktop_app, "unknown");
  assert.equal(harness(report, "claude-code").desktop_app, "unknown");
  assert.equal(stalled.calls.length, 2, "one candidate each, none after the deadline");
  assert.ok(stalled.calls.every(call => call.timeoutMs <= 200), JSON.stringify(stalled.calls.map(call => call.timeoutMs)));
});
