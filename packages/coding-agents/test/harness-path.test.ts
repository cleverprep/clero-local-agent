import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { WorkspacePolicy } from "@clero-local-agent/workspace";
import {
  CodexCliAdapter,
  appBundleHarnessDirectories,
  detectCodingHarnesses,
  harnessEnvironment,
  harnessLookupEnvironment,
  harnessSpawnCommand,
  isAppBundleHarnessDirectory,
  harnessSearchDirectories,
  parseLoginShellPath,
  readLoginShellPath,
  refreshLoginShellPath,
  loginShellPathEntries,
  setLoginShellPathEntries,
  wellKnownHarnessDirectories,
  withHarnessSearchPath,
  type HarnessDetectionInput,
  type HarnessDetectionOptions
} from "@clero-local-agent/coding-agents";

// What a Mac app opened from the Finder or the Dock gets as its PATH.
const APP_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";
const START = "__CLERO_LOGIN_SHELL_PATH_START__";
const END = "__CLERO_LOGIN_SHELL_PATH_END__";
const posix = process.platform !== "win32";

async function withHome(run: (home: string) => Promise<void>): Promise<void> {
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), "clero-harness-path-")));
  try {
    await run(home);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

async function writeExecutable(file: string, content: string): Promise<string> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
  await chmod(file, 0o755);
  return file;
}

/**
 * A harness installed the way npm installs one: its script starts with
 * `#!/usr/bin/env <runtime>`, so it runs only when its runtime (here a
 * stand-in for `node` in ~/.bun/bin) is on the PATH it is started with.
 */
async function writeHarnessNeedingRuntime(home: string, name: string, body: string): Promise<{ file: string; runtime: string }> {
  const runtimeName = "clero-fake-node";
  const runtime = await writeExecutable(path.join(home, ".bun", "bin", runtimeName), '#!/bin/sh\nexec /bin/sh "$@"\n');
  const file = await writeExecutable(path.join(home, ".local", "bin", name), `#!/usr/bin/env ${runtimeName}\n${body}`);
  return { file, runtime };
}

/** Folders that exist inside the test's home folder: the real machine's own install folders are left out. */
const onlyUnder = (home: string) => (directory: string) => directory.startsWith(`${home}${path.sep}`) && existsSync(directory);

const MISSING = path.join(os.tmpdir(), "clero-no-such-folder", "missing");

function codexOnly(command?: string): HarnessDetectionInput {
  return {
    codingEnabled: true,
    provider: "codex",
    providers: ["codex"],
    command,
    claude_command: MISSING,
    antigravity_command: MISSING,
    cursor_command: MISSING
  };
}

const NO_DESKTOP_APPS: HarnessDetectionOptions["desktopApps"] = {
  platform: "darwin",
  homeDirectory: "/Users/nobody",
  readFile: async () => { throw Object.assign(new Error("absent"), { code: "ENOENT" }); }
};

// ---------------------------------------------------------------------------
// The search path

test("a minimal app PATH still finds a harness in ~/.local/bin, after the PATH's own entries", { skip: !posix }, async () => {
  await withHome(async home => {
    await writeExecutable(path.join(home, ".local", "bin", "codex"), "#!/bin/sh\n");
    const env = { PATH: APP_PATH, HOME: home };
    const directories = harnessSearchDirectories(env, { platform: "darwin", loginShellPath: null, isDirectory: onlyUnder(home) });
    assert.deepEqual(directories, ["/usr/bin", "/bin", "/usr/sbin", "/sbin", path.join(home, ".local", "bin")]);
    // Without the widening the harness is not on the lookup path at all.
    assert.equal(directories.slice(0, 4).includes(path.join(home, ".local", "bin")), false);
  });
});

test("search order: the PATH's entries, then the login shell's, then well-known folders that exist; relative and empty entries dropped; no duplicates", () => {
  const home = "/Users/person";
  const existing = new Set([`${home}/.local/bin`, "/opt/homebrew/bin", `${home}/.volta/bin`, "/usr/local/bin"]);
  const directories = harnessSearchDirectories(
    { PATH: "/usr/bin:bin::./tools:/usr/bin/:/opt/homebrew/bin", HOME: home },
    { platform: "darwin", loginShellPath: ["/usr/local/bin", "relative/bin", "", "/usr/bin", `${home}/.nvm/versions/node/v22/bin`], isDirectory: directory => existing.has(directory) }
  );
  assert.deepEqual(directories, [
    "/usr/bin",
    "/opt/homebrew/bin",
    "/usr/local/bin",
    `${home}/.nvm/versions/node/v22/bin`,
    `${home}/.local/bin`,
    `${home}/.volta/bin`
  ]);
});

test("the well-known folders per platform, from the environment, never relative", () => {
  assert.deepEqual(wellKnownHarnessDirectories({ NPM_CONFIG_PREFIX: "/opt/npm-global" }, "darwin", "/Users/person"), [
    "/Users/person/.local/bin",
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/opt/npm-global/bin",
    "/Users/person/.npm-global/bin",
    "/Users/person/.bun/bin",
    "/Users/person/.volta/bin",
    "/Users/person/.codex/bin",
    "/Users/person/.gemini/antigravity-cli/bin",
    "/Users/person/.cursor/bin"
  ]);
  assert.deepEqual(
    wellKnownHarnessDirectories({ npm_config_prefix: "relative/prefix" }, "linux", null),
    ["/opt/homebrew/bin", "/usr/local/bin"],
    "no home folder and a relative prefix: only the fixed folders"
  );
  assert.deepEqual(wellKnownHarnessDirectories({
    LOCALAPPDATA: "C:\\Users\\person\\AppData\\Local",
    AppData: "C:\\Users\\person\\AppData\\Roaming",
    NPM_CONFIG_PREFIX: "D:\\npm"
  }, "win32", "C:\\Users\\person"), [
    "C:\\Users\\person\\.local\\bin",
    "C:\\Users\\person\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin",
    "C:\\Users\\person\\AppData\\Local\\Microsoft\\WinGet\\Links",
    "C:\\Users\\person\\AppData\\Roaming\\npm",
    "D:\\npm",
    "C:\\Users\\person\\.bun\\bin",
    "C:\\Users\\person\\AppData\\Local\\Volta\\bin",
    "C:\\Users\\person\\.npm-global\\bin",
    "C:\\Users\\person\\.codex\\bin",
    "C:\\Users\\person\\.gemini\\antigravity-cli\\bin",
    "C:\\Users\\person\\.cursor\\bin"
  ]);
});

test("Windows: Path in any spelling, quotes removed, case-insensitive duplicates, no login shell, relative and empty entries dropped", () => {
  const env = {
    Path: 'C:\\Windows\\System32;"C:\\Program Files\\Git\\cmd";relative\\bin;;c:\\users\\person\\.local\\bin\\',
    USERPROFILE: "C:\\Users\\person",
    LOCALAPPDATA: "C:\\Users\\person\\AppData\\Local",
    APPDATA: "C:\\Users\\person\\AppData\\Roaming"
  };
  const directories = harnessSearchDirectories(env, { platform: "win32", loginShellPath: ["/usr/local/bin"], isDirectory: () => true });
  assert.deepEqual(directories, [
    "C:\\Windows\\System32",
    "C:\\Program Files\\Git\\cmd",
    "c:\\users\\person\\.local\\bin",
    "C:\\Users\\person\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin",
    "C:\\Users\\person\\AppData\\Local\\Microsoft\\WinGet\\Links",
    "C:\\Users\\person\\AppData\\Roaming\\npm",
    "C:\\Users\\person\\.bun\\bin",
    "C:\\Users\\person\\AppData\\Local\\Volta\\bin",
    "C:\\Users\\person\\.npm-global\\bin",
    "C:\\Users\\person\\.codex\\bin",
    "C:\\Users\\person\\.gemini\\antigravity-cli\\bin",
    "C:\\Users\\person\\.cursor\\bin"
  ]);

  const child =withHarnessSearchPath({ Path: "C:\\Windows;relative;C:\\windows\\", PATH: "ignored", Other: "x" }, ["C:\\WINDOWS", "C:\\Tools"], "win32");
  assert.equal(child.Path, "C:\\Windows;relative;C:\\Tools", "the original entries first, as they were; duplicates in any case once");
  assert.equal("PATH" in child, false, "one PATH variable, in its own spelling");
  assert.equal(child.Other, "x");
});

test("macOS: the Codex app's bundled CLI folders are searched last, only when they exist, and never put on a child's PATH", () => {
  const home = "/Users/person";
  const userApp = `${home}/Applications/Codex.app/Contents/Resources`;
  const systemApp = "/Applications/Codex.app/Contents/Resources";
  const env = { PATH: APP_PATH, HOME: home };
  const present = new Set([`${home}/.local/bin`, userApp, systemApp]);
  const options = { platform: "darwin" as const, loginShellPath: ["/opt/login/bin"], isDirectory: (directory: string) => present.has(directory) };
  assert.deepEqual(harnessSearchDirectories(env, options), [...APP_PATH.split(":"), "/opt/login/bin", `${home}/.local/bin`, userApp, systemApp]);
  assert.equal(harnessEnvironment(env, options).PATH, `${APP_PATH}:/opt/login/bin:${home}/.local/bin`, "the child never gets an app bundle folder");
  assert.equal(harnessLookupEnvironment(env, options).PATH, `${APP_PATH}:/opt/login/bin:${home}/.local/bin:${userApp}:${systemApp}`);

  const absent = { ...options, isDirectory: (directory: string) => directory === `${home}/.local/bin` };
  assert.deepEqual(harnessSearchDirectories(env, absent), [...APP_PATH.split(":"), "/opt/login/bin", `${home}/.local/bin`], "no app installed: no app folder");
  assert.deepEqual(appBundleHarnessDirectories("linux", home), []);
  assert.deepEqual(appBundleHarnessDirectories("win32", "C:\\Users\\person"), []);
  assert.equal(isAppBundleHarnessDirectory(systemApp, "darwin"), true);
  assert.equal(isAppBundleHarnessDirectory(`${userApp}/`, "darwin"), true);
  assert.equal(isAppBundleHarnessDirectory(`${home}/.local/bin`, "darwin"), false);
  assert.equal(isAppBundleHarnessDirectory(systemApp, "linux"), false);
});

test("the child's PATH: its original entries first, then the added folders, without duplicates", () => {
  const env = { PATH: "/usr/bin:/bin:/usr/bin:./local", HOME: "/Users/person", KEEP: "1" };
  const child = harnessEnvironment(env, {
    platform: "darwin",
    loginShellPath: ["/opt/homebrew/bin", "/bin"],
    isDirectory: directory => directory === "/Users/person/.local/bin"
  });
  assert.equal(child.PATH, "/usr/bin:/bin:./local:/opt/homebrew/bin:/Users/person/.local/bin");
  assert.equal(child.KEEP, "1");
  assert.equal(env.PATH, "/usr/bin:/bin:/usr/bin:./local", "the daemon's own environment is not changed");
  assert.equal(withHarnessSearchPath({}, ["/a"], "linux").PATH, "/a", "no PATH at all: just the search path");
});

// ---------------------------------------------------------------------------
// The login shell's PATH

test("the login-shell output is read only between the markers", () => {
  assert.deepEqual(parseLoginShellPath(`Welcome!\nnvm: using v22\n${START}/a/bin:/b/bin:/a/bin:relative::${END}\ngoodbye ${START}/evil${END}`), ["/a/bin", "/b/bin"]);
  assert.deepEqual(parseLoginShellPath(`${START}${END}`), [], "an empty PATH");
  assert.equal(parseLoginShellPath("no markers at all"), null);
  assert.equal(parseLoginShellPath(`${START}/a/bin`), null, "no end marker");
  assert.deepEqual(parseLoginShellPath(`${START}/a/bin:/b\u0007/bin${END}`), ["/a/bin"], "an entry with a control character is dropped");
});

/** A login shell (/bin/sh -l) whose start-up file is `profile`, in a home folder of its own. */
async function loginShellRead(home: string, profile: string, timeoutMs = 5_000) {
  await writeFile(path.join(home, ".profile"), profile);
  return readLoginShellPath({ platform: process.platform, shell: "/bin/sh", env: { HOME: home, PATH: APP_PATH }, timeoutMs });
}

test("a login shell's PATH is read, whatever its start-up files print around it", { skip: !posix }, async () => {
  await withHome(async home => {
    const read = await loginShellRead(home, `echo "Hello from the profile: PATH=/noise/bin"\necho "an error" >&2\nprintf 'no newline at the end'\nexport PATH="$HOME/custom/bin:$PATH"\n`);
    assert.equal(read.status, "ok", JSON.stringify(read));
    assert.ok(read.status === "ok" && read.entries[0] === path.join(home, "custom", "bin"), JSON.stringify(read));
    assert.ok(read.status === "ok" && read.entries.includes("/usr/bin"));
    assert.ok(read.status === "ok" && !read.entries.includes("/noise/bin"));
  });
});

test("a login shell that hangs is stopped at the time limit, with what it started", { skip: !posix }, async () => {
  await withHome(async home => {
    const pidFile = path.join(home, "sleeper.pid");
    const started = Date.now();
    const read = await loginShellRead(home, `sleep 30 &\necho $! > '${pidFile}'\nwait\n`, 400);
    assert.equal(read.status, "timeout");
    assert.ok(Date.now() - started < 3_000, "the limit holds");
    const pid = Number.parseInt((await readFile(pidFile, "utf8")).trim(), 10);
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.throws(() => process.kill(pid, 0), "the profile's background process is gone");
  });
});

test("a login shell that exits non-zero, or prints nothing, gives no PATH", { skip: !posix }, async () => {
  await withHome(async home => {
    assert.equal((await loginShellRead(home, "exit 3\n")).status, "failed");
    assert.equal((await loginShellRead(home, "exec /usr/bin/true\n")).status, "failed", "no markers: nothing printed");
  });
});

test("no login shell is started on Windows, or for a shell that is not an absolute sh-like shell", async () => {
  assert.equal((await readLoginShellPath({ platform: "win32" })).status, "unsupported");
  assert.equal((await readLoginShellPath({ platform: "darwin", shell: "zsh" })).status, "no_shell", "relative");
  assert.equal((await readLoginShellPath({ platform: "darwin", shell: "/bin/csh" })).status, "no_shell", "csh does not take -l -c");
  assert.equal((await readLoginShellPath({ platform: "darwin", shell: path.join(MISSING, "zsh") })).status, "no_shell", "not there");
});

test("a failed refresh keeps the last good login-shell PATH", { skip: !posix }, async () => {
  setLoginShellPathEntries(["/kept/bin"]);
  try {
    await withHome(async home => {
      await writeFile(path.join(home, ".profile"), "exit 1\n");
      const entries = await refreshLoginShellPath({ shell: "/bin/sh", env: { HOME: home, PATH: APP_PATH } });
      assert.deepEqual(entries, ["/kept/bin"]);
      await writeFile(path.join(home, ".profile"), 'export PATH="/fresh/bin:$PATH"\n');
      assert.equal((await refreshLoginShellPath({ shell: "/bin/sh", env: { HOME: home, PATH: APP_PATH } }))?.[0], "/fresh/bin");
      assert.equal(loginShellPathEntries()?.[0], "/fresh/bin");
    });
  } finally {
    setLoginShellPathEntries(null);
  }
});

// ---------------------------------------------------------------------------
// Detection and a task start use it

test("detection finds and probes a harness in ~/.local/bin under a minimal app PATH, and its probes find the harness's runtime", { skip: !posix }, async () => {
  await withHome(async home => {
    const { file } = await writeHarnessNeedingRuntime(home, "codex", 'case "$1" in --version) echo "codex-cli 0.200.0";; esac\nexit 0\n');
    const env = { PATH: APP_PATH, HOME: home };
    const searchPath = { loginShellPath: null, isDirectory: onlyUnder(home) };

    const before = await detectCodingHarnesses(codexOnly(), { env, homeDirectory: home, reuseWindowMs: 0, desktopApps: NO_DESKTOP_APPS, searchPath: false });
    assert.equal(before.harnesses[0]?.installed, false, "only the app's PATH: not found");

    const after = await detectCodingHarnesses(codexOnly(), { env, homeDirectory: home, reuseWindowMs: 0, desktopApps: NO_DESKTOP_APPS, searchPath });
    assert.equal(after.harnesses[0]?.installed, true);
    assert.equal(after.harnesses[0]?.path, file);
    assert.equal(after.harnesses[0]?.version, "0.200.0", "the probe ran with ~/.bun/bin on its PATH");
  });
});

test("a harness found only through the login shell's PATH is found and probed", { skip: !posix }, async () => {
  await withHome(async home => {
    const file = await writeExecutable(path.join(home, "nvm", "bin", "codex"), '#!/bin/sh\necho "0.201.0"\n');
    const report = await detectCodingHarnesses(codexOnly(), {
      env: { PATH: APP_PATH, HOME: home }, homeDirectory: home, reuseWindowMs: 0, desktopApps: NO_DESKTOP_APPS,
      searchPath: { loginShellPath: [path.join(home, "nvm", "bin")], isDirectory: () => false }
    });
    assert.equal(report.harnesses[0]?.path, file);
    assert.equal(report.harnesses[0]?.version, "0.201.0");
  });
});

test("a person's custom command keeps winning over a harness found on the search path", { skip: !posix }, async () => {
  await withHome(async home => {
    await writeExecutable(path.join(home, ".local", "bin", "codex"), '#!/bin/sh\necho "1.0.0"\n');
    const custom = await writeExecutable(path.join(home, "mine", "codex"), '#!/bin/sh\necho "9.9.9"\n');
    const report = await detectCodingHarnesses(codexOnly(custom), {
      env: { PATH: APP_PATH, HOME: home }, homeDirectory: home, reuseWindowMs: 0, desktopApps: NO_DESKTOP_APPS,
      searchPath: { loginShellPath: null, isDirectory: onlyUnder(home) }
    });
    assert.equal(report.harnesses[0]?.command, custom);
    assert.equal(report.harnesses[0]?.path, custom);
    assert.equal(report.harnesses[0]?.version, "9.9.9");
  });
});

test("a relative or empty PATH entry is still never searched by detection", { skip: !posix }, async () => {
  await withHome(async home => {
    await writeExecutable(path.join(home, "bin", "codex"), '#!/bin/sh\necho "1.0.0"\n');
    const previous = process.cwd();
    process.chdir(home);
    try {
      const report = await detectCodingHarnesses(codexOnly(), {
        env: { PATH: `bin:${APP_PATH}:`, HOME: home }, homeDirectory: home, reuseWindowMs: 0, desktopApps: NO_DESKTOP_APPS,
        searchPath: { loginShellPath: ["bin", ""], isDirectory: onlyUnder(home) }
      });
      assert.equal(report.harnesses[0]?.path, null);
      assert.equal(report.harnesses[0]?.checks.version, "skipped");
    } finally {
      process.chdir(previous);
    }
  });
});

test("a task start finds the harness on the search path and gives it a PATH on which its runtime resolves", { skip: !posix }, async () => {
  await withHome(async home => {
    const workspace = await realpath(await mkdtemp(path.join(os.tmpdir(), "clero-harness-path-task-")));
    const pathFile = path.join(home, "child-path.txt");
    await writeHarnessNeedingRuntime(home, "codex", `printf '%s' "$PATH" > '${pathFile}'\nexit 0\n`);
    const saved = { PATH: process.env.PATH, HOME: process.env.HOME };
    setLoginShellPathEntries(null);
    process.env.PATH = APP_PATH;
    process.env.HOME = home;
    try {
      const adapter = new CodexCliAdapter({ workspacePolicy: new WorkspacePolicy({ allowedDirectories: [workspace] }), command: "codex" });
      const start = await adapter.startTask({ prompt: "hello" }, { requestId: "req_path" });
      const taskId = String(start.task_id);
      const until = Date.now() + 10_000;
      let status = await adapter.getStatus(taskId);
      while (status.status === "running" && Date.now() < until) {
        await new Promise(resolve => setTimeout(resolve, 25));
        status = await adapter.getStatus(taskId);
      }
      assert.notEqual(status.status, "running");
      const childPath = (await readFile(pathFile, "utf8")).split(":");
      assert.deepEqual(childPath.slice(0, 4), APP_PATH.split(":"), "the original entries first");
      assert.ok(childPath.includes(path.join(home, ".local", "bin")));
      assert.ok(childPath.includes(path.join(home, ".bun", "bin")));
      assert.equal(new Set(childPath).size, childPath.length, "no duplicates");
    } finally {
      process.env.PATH = saved.PATH;
      if (saved.HOME === undefined) delete process.env.HOME; else process.env.HOME = saved.HOME;
      await rm(workspace, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// The Codex app's bundled CLI (macOS)

const darwin = process.platform === "darwin";

test("detection finds the Codex app's bundled CLI when nothing else is installed, and the person's own CLI wins over it", { skip: !darwin }, async () => {
  await withHome(async home => {
    const appCodex = await writeExecutable(path.join(home, "Applications", "Codex.app", "Contents", "Resources", "codex"), '#!/bin/sh\necho "codex-cli 0.300.0"\n');
    const options: HarnessDetectionOptions = {
      env: { PATH: APP_PATH, HOME: home }, homeDirectory: home, reuseWindowMs: 0, desktopApps: NO_DESKTOP_APPS,
      searchPath: { loginShellPath: null, isDirectory: onlyUnder(home) }
    };
    const appOnly = await detectCodingHarnesses(codexOnly(), options);
    assert.equal(appOnly.harnesses[0]?.path, appCodex);
    assert.equal(appOnly.harnesses[0]?.version, "0.300.0", "probed by its absolute path");

    const ownCodex = await writeExecutable(path.join(home, ".local", "bin", "codex"), '#!/bin/sh\necho "codex-cli 0.167.0"\n');
    const both = await detectCodingHarnesses(codexOnly(), options);
    assert.equal(both.harnesses[0]?.path, ownCodex, "a CLI the person installed wins over the app's");
    assert.equal(both.harnesses[0]?.version, "0.167.0");

    await rm(path.join(home, "Applications"), { recursive: true, force: true });
    await rm(ownCodex);
    const none = await detectCodingHarnesses(codexOnly(), options);
    assert.equal(none.harnesses[0]?.installed, false, "no app folder: nothing found");
  });
});

test("a task starts the Codex app's bundled CLI by its absolute path, without the app folder on its PATH", { skip: !darwin }, async () => {
  await withHome(async home => {
    const workspace = await realpath(await mkdtemp(path.join(os.tmpdir(), "clero-harness-path-app-")));
    const report = path.join(home, "child.txt");
    const resources = path.join(home, "Applications", "Codex.app", "Contents", "Resources");
    const appCodex = await writeExecutable(path.join(resources, "codex"), `#!/bin/sh\nprintf '%s\\n%s' "$0" "$PATH" > '${report}'\nexit 0\n`);
    const saved = { PATH: process.env.PATH, HOME: process.env.HOME };
    setLoginShellPathEntries(null);
    process.env.PATH = APP_PATH;
    process.env.HOME = home;
    try {
      assert.equal(harnessSpawnCommand("codex"), appCodex);
      assert.equal(harnessSpawnCommand(" /custom/codex "), " /custom/codex ", "a command with a folder is used as is");
      const adapter = new CodexCliAdapter({ workspacePolicy: new WorkspacePolicy({ allowedDirectories: [workspace] }), command: "codex" });
      const start = await adapter.startTask({ prompt: "hello" }, { requestId: "req_app" });
      const taskId = String(start.task_id);
      const until = Date.now() + 10_000;
      let status = await adapter.getStatus(taskId);
      while (status.status === "running" && Date.now() < until) {
        await new Promise(resolve => setTimeout(resolve, 25));
        status = await adapter.getStatus(taskId);
      }
      const [started, childPath] = (await readFile(report, "utf8")).split("\n");
      assert.equal(started, appCodex);
      assert.equal(childPath?.split(":").includes(resources), false, "the app's helper programs are not on the harness's PATH");

      // Once the person installs their own CLI, the bare name is spawned again.
      await writeExecutable(path.join(home, ".local", "bin", "codex"), "#!/bin/sh\n");
      assert.equal(harnessSpawnCommand("codex"), "codex");
    } finally {
      process.env.PATH = saved.PATH;
      if (saved.HOME === undefined) delete process.env.HOME; else process.env.HOME = saved.HOME;
      await rm(workspace, { recursive: true, force: true });
    }
  });
});
