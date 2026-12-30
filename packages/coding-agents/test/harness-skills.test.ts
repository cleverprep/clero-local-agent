import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, truncate, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { HarnessSkillRow, HarnessSkillsList } from "@clero-local-agent/protocol";
import { readLoginShellVariables } from "../src/harness-path.ts";
import { compareHarnessSkills, COMPARE_LIMITS, HarnessSkillsCompareError } from "../src/harness-skills/compare.ts";
import { differentParts, linesOf } from "../src/harness-skills/difference.ts";
import { harnessSkillFingerprint } from "../src/harness-skills/files.ts";
import { pluginLocations, shownPath, skillFolders, skillHomes, type SkillHomes } from "../src/harness-skills/folders.ts";
import { listHarnessSkills, withinTime } from "../src/harness-skills/list.ts";
import { hasClashingPaths, isSkillFilePath, isSkillFolderName } from "../src/harness-skills/names.ts";
import { codexPluginSettings } from "../src/harness-skills/plugins.ts";
import { readSkillHeader, shownText } from "../src/harness-skills/text.ts";

// The skills of the coding apps, in invented home folders. Nothing here looks at the real one.

const isWindows = process.platform === "win32";
const sha256 = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");
const skillText = (name: string, description = "Does a thing") => `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`;

type Home = { home: string; homes: SkillHomes; write: (file: string, content: string | Buffer) => Promise<string>; list: () => Promise<HarnessSkillsList> };

async function withHome(run: (home: Home) => Promise<void>, variables: (home: string) => Record<string, string> = () => ({})) {
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), "clero-harness-skills-")));
  const homes = skillHomes(home, variables(home));
  try {
    await run({
      home,
      homes,
      write: async (file, content) => {
        const location = path.join(home, file);
        await mkdir(path.dirname(location), { recursive: true });
        await writeFile(location, content);
        return location;
      },
      list: () => listHarnessSkills({ homes })
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

const row = (list: HarnessSkillsList, name: string, kind = "personal"): HarnessSkillRow => {
  const found = list.skills.filter(item => item.name === name && item.kind === kind);
  assert.equal(found.length, 1, `one ${kind} row ${name}`);
  return found[0]!;
};

test("an empty home has every known folder missing and no skill", async () => {
  await withHome(async ({ list }) => {
    const answer = await list();
    assert.deepEqual(answer.skills, []);
    assert.equal(answer.complete, true);
    assert.deepEqual([answer.kept_count, answer.blocked], [0, null]);
    assert.ok(answer.folders.length > 5);
    assert.ok(answer.folders.every(folder => folder.state === "missing" && folder.path.startsWith("~") && !folder.link));
  });
});

test("copies with one real path are one copy, other contents under the name another, and each says which apps read it", async () => {
  await withHome(async ({ home, write, list }) => {
    await write(".agents/skills/pdf/SKILL.md", skillText("pdf"));
    await write(".agents/skills/pdf/scripts/run.py", "print(1)\n");
    await mkdir(path.join(home, ".claude/skills"), { recursive: true });
    await symlink(path.join("..", "..", ".agents", "skills", "pdf"), path.join(home, ".claude/skills/pdf"), "junction");
    await write(".cursor/skills/pdf/SKILL.md", skillText("pdf", "Another one"));
    const { copies } = row(await list(), "pdf");
    assert.equal(copies.length, 2);
    const [shared, other] = copies as [typeof copies[0], typeof copies[0]];
    assert.deepEqual(shared.places.map(({ folder, link, apps }) => ({ folder, link, apps })), [
      { folder: "agents", link: false, apps: ["codex", "cursor", "antigravity"] },
      { folder: "claude", link: true, apps: ["claude-code", "cursor"] }
    ]);
    assert.equal(shared.places[0]!.path, path.join("~", ".agents", "skills", "pdf"));
    assert.deepEqual([shared.state, shared.files, shared.bytes], ["ok", 2, skillText("pdf").length + 9]);
    assert.deepEqual([other.title, other.description, other.places[0]!.folder], ["pdf", "Another one", "cursor"]);
    assert.notEqual(shared.fingerprint, other.fingerprint);
    // The rule of the documentation, by hand.
    const line = (file: string, text: string) => `${file}\0${sha256(text)}\n`;
    assert.equal(shared.fingerprint, sha256(line("SKILL.md", skillText("pdf")) + line("scripts/run.py", "print(1)\n")));
    assert.equal(shared.clero, null);
    assert.equal(shared.lock, null);
  });
});

test("the hash of SKILL.md is Git's own", async () => {
  await withHome(async ({ write, list }) => {
    const file = await write(".claude/skills/one/SKILL.md", skillText("one", "Ünïcode"));
    const git = execFileSync("git", ["hash-object", "--no-filters", file], { encoding: "utf8" }).trim();
    assert.equal(row(await list(), "one").copies[0]!.skill_md_hash, git);
  });
});

test("the fingerprint does not depend on order, on the Unicode form of names or on files that systems leave", async () => {
  const files = [{ path: "b.md", sha256: "b".repeat(64) }, { path: "a/é.md", sha256: "a".repeat(64) }, { path: "SKILL.md", sha256: "c".repeat(64) }];
  assert.equal(harnessSkillFingerprint(files), harnessSkillFingerprint([...files].reverse().map(file => ({ ...file, path: file.path.normalize("NFD") }))));
  // The example in docs/harness-skills.md, for the server.
  assert.equal(harnessSkillFingerprint([{ path: "docs/é.md", sha256: sha256("b") }, { path: "SKILL.md", sha256: sha256("a") }]), "9ff6ed210e2b243368d769aec15d1a0525d6cfe656f4b999e76d5b6f9f2630e6");
  await withHome(async ({ write, list }) => {
    for (const app of [".claude", ".cursor"]) await write(`${app}/skills/one/SKILL.md`, skillText("one"));
    for (const junk of [".DS_Store", "docs/Thumbs.db", "__pycache__/x.pyc", ".git/HEAD"]) await write(`.cursor/skills/one/${junk}`, "junk");
    const { copies } = row(await list(), "one");
    assert.equal(copies.length, 2);
    assert.equal(copies[0]!.fingerprint, copies[1]!.fingerprint);
  });
});

test("what is no skill is left out: files, hidden and empty folders, and the folder of synced skills", async () => {
  await withHome(async ({ home, write, list }) => {
    await write(".claude/skills/README.md", "hello");
    await write(".claude/skills/.trash/old/SKILL.md", skillText("old"));
    await write(".claude/skills/group/deep/SKILL.md", skillText("deep"));
    await mkdir(path.join(home, ".claude/skills/empty"));
    await write(".claude/skills/synced/account-1/mail/SKILL.md", skillText("mail"));
    const { skills } = await list();
    assert.deepEqual(skills.map(({ name, kind }) => [name, kind]), [["mail", "builtin"]]);
    assert.deepEqual(skills[0]!.copies[0]!.places[0]!.apps, ["claude-code", "cursor"]);
  });
});

test("broken links, loops, links inside and folders without rights are rows that say so", { skip: isWindows }, async () => {
  await withHome(async ({ home, write, list }) => {
    const skills = path.join(home, ".claude/skills");
    await write(".claude/skills/good/SKILL.md", skillText("good"));
    await symlink("nowhere", path.join(skills, "gone"));
    await symlink("loop-b", path.join(skills, "loop-a"));
    await symlink("loop-a", path.join(skills, "loop-b"));
    const secret = await write("private/key.txt", "SECRET-KEY-TEXT");
    await write(".claude/skills/spy/SKILL.md", skillText("spy"));
    await symlink(secret, path.join(skills, "spy/notes.md"));
    await write(".claude/skills/around/SKILL.md", skillText("around"));
    await symlink("..", path.join(skills, "around/up"));
    await mkdir(path.join(skills, "spy-text"));
    await symlink(secret, path.join(skills, "spy-text/SKILL.md"));
    await write(".claude/skills/pipe/SKILL.md", skillText("pipe"));
    execFileSync("mkfifo", [path.join(skills, "pipe/queue")]);
    await mkdir(path.join(skills, "pipe-text"));
    execFileSync("mkfifo", [path.join(skills, "pipe-text/SKILL.md")]);
    await write(".claude/skills/closed/SKILL.md", skillText("closed"));
    await write(".cursor/skills/any/SKILL.md", skillText("any"));
    await chmod(path.join(skills, "closed"), 0o000);
    await chmod(path.join(home, ".cursor/skills"), 0o000);
    try {
      const answer = await list();
      const states = Object.fromEntries(answer.skills.map(item => [item.name, item.copies[0]!.state]));
      const isRoot = process.getuid?.() === 0;
      assert.deepEqual(states, {
        good: "ok", gone: "broken_link", "loop-a": "broken_link", "loop-b": "broken_link", spy: "has_links", around: "has_links",
        "spy-text": "has_links", pipe: "unreadable", "pipe-text": "unreadable", closed: isRoot ? "ok" : "unreadable", ...(isRoot ? { any: "ok" } : {})
      });
      if (!isRoot) assert.equal(answer.folders.find(folder => folder.id === "cursor")?.state, "unreadable");
      assert.equal(JSON.stringify(answer).includes("SECRET-KEY-TEXT"), false);
      assert.ok(answer.duration_ms < 5_000, "a pipe holds nothing up");
    } finally {
      await chmod(path.join(skills, "closed"), 0o755);
      await chmod(path.join(home, ".cursor/skills"), 0o755);
    }
  });
});

test("a skill with too many or too large files is a row without a fingerprint", async () => {
  await withHome(async ({ home, write, list }) => {
    await write(".claude/skills/heavy/SKILL.md", skillText("heavy"));
    await truncate(await write(".claude/skills/heavy/film.bin", ""), 6 * 1024 * 1024);
    await write(".claude/skills/many/SKILL.md", skillText("many"));
    await Promise.all(Array.from({ length: 300 }, (_, index) => write(`.claude/skills/many/f/${index}.txt`, "x")));
    await truncate(await write(".claude/skills/long/SKILL.md", skillText("long", "Has a huge text")), 40 * 1024 * 1024);
    let deep = ".claude/skills/deep";
    await write(`${deep}/SKILL.md`, skillText("deep"));
    for (let level = 0; level < 25; level += 1) deep += "/d";
    await mkdir(path.join(home, deep), { recursive: true });
    const answer = await list();
    for (const name of ["heavy", "many", "long", "deep"]) {
      const copy = row(answer, name).copies[0]!;
      assert.deepEqual([copy.state, copy.fingerprint, copy.files, copy.title], ["too_large", null, null, name]);
    }
    assert.equal(row(answer, "long").copies[0]!.description, "Has a huge text");
    assert.deepEqual(["heavy", "long"].map(name => row(answer, name).copies[0]!.skill_md_hash), [
      createHash("sha1").update(`blob ${skillText("heavy").length}\0${skillText("heavy")}`).digest("hex"), null
    ]);
  });
});

test("when the number or the time runs out, the skills are still named", async () => {
  await withHome(async ({ homes, write }) => {
    for (const name of ["a", "b", "c"]) await write(`.claude/skills/${name}/SKILL.md`, skillText(name));
    const few = await listHarnessSkills({ homes, maxReadSkills: 2 });
    assert.deepEqual(few.skills.map(item => item.copies[0]!.state).sort(), ["not_read", "ok", "ok"]);
    assert.equal(few.complete, true);
    const none = await listHarnessSkills({ homes, timeLimitMs: 0 });
    assert.equal(none.complete, false);
    assert.deepEqual(none.skills, []);
    assert.equal(await withinTime(() => new Promise(() => undefined), 10), undefined, "a file system that never answers is not waited for");
  });
});

test("plugins: only what the app's own list has active, and the newest folder where there is no list", async () => {
  await withHome(async ({ home, write, list }) => {
    const claude = (name: string, version: string) => path.join(home, ".claude/plugins/cache/shop", name, version);
    const install = (name: string, installPath = claude(name, "2.0.0")) => [{ scope: "user", version: "2.0.0", installPath }];
    await write(".claude/plugins/installed_plugins.json", JSON.stringify({
      version: 2, plugins: { "on@shop": install("on"), "off@shop": install("off"), "away@shop": install("away", path.join(home, "elsewhere")), "odd@shop": "?" }
    }));
    await write(".claude/settings.json", JSON.stringify({ enabledPlugins: { "on@shop": true, "off@shop": false, "away@shop": true, "odd@shop": true } }));
    for (const plugin of ["on", "off"]) {
      for (const version of ["1.0.0", "2.0.0"]) await write(`.claude/plugins/cache/shop/${plugin}/${version}/skills/${plugin}-skill/SKILL.md`, skillText(version));
    }
    await write("elsewhere/skills/away-skill/SKILL.md", skillText("away"));
    await write(".codex/config.toml", "model = \"x\"\n[plugins.\"no@m\"]\nenabled = false\n[plugins.\"yes@m\"] # mine\nenabled = true\n[other]\nenabled = false\n");
    for (const plugin of ["no", "yes", "unsaid"]) await write(`.codex/plugins/cache/m/${plugin}/1/skills/codex-${plugin}/SKILL.md`, skillText(plugin));
    await write(".gemini/config/config.json", JSON.stringify({ plugins: { g: { enabled: true, installedFrom: { version: "3.1" } }, h: { enabled: false } } }));
    for (const plugin of ["g", "h"]) await write(`.gemini/config/plugins/${plugin}/skills/gemini-${plugin}/SKILL.md`, skillText(plugin));
    await write(".cursor/plugins/cache/m/c/abc/skills/cursor-c/SKILL.md", skillText("c"));
    await write(".codex/skills/.system/creator/SKILL.md", skillText("creator"));
    const answer = await list();
    const plugins = answer.skills.filter(item => item.kind === "plugin").map(item => [item.name, item.plugin, item.copies[0]!.places[0]!.apps]);
    assert.deepEqual(plugins, [
      ["on-skill", { name: "on", version: "2.0.0", active: true }, ["claude-code"]],
      ["codex-unsaid", { name: "unsaid", version: "1", active: null }, ["codex"]],
      ["codex-yes", { name: "yes", version: "1", active: true }, ["codex"]],
      ["cursor-c", { name: "c", version: "abc", active: null }, ["cursor"]],
      ["gemini-g", { name: "g", version: "3.1", active: true }, ["antigravity"]]
    ]);
    assert.equal(row(answer, "on-skill", "plugin").copies[0]!.title, "2.0.0");
    assert.deepEqual(row(answer, "creator", "builtin").copies[0]!.places[0]!.apps, ["codex"]);
  });
  assert.deepEqual([...codexPluginSettings("[plugins.'a@b']\r\nenabled=true\r\n[[plugins]]\nenabled = false")], [["a@b", true]]);
});

test("the lock file of the skills tool says where a copy is from, without sign-ins and local paths", async () => {
  await withHome(async ({ write, list }) => {
    const hash = "3".repeat(40);
    await write(".agents/.skill-lock.json", JSON.stringify({ version: 3, skills: {
      "Web Design": { source: "acme/skills", sourceType: "github", sourceUrl: "https://me:token@github.com/acme/skills.git?key=1", skillPath: "skills/web/SKILL.md", skillFolderHash: hash, installedAt: "2026-05-16T18:17:23.906Z", updatedAt: 7 },
      mine: { source: "/Users/somebody/work", sourceType: "local", sourceUrl: "/Users/somebody/work", skillPath: "/Users/somebody/x" },
      odd: "?"
    } }));
    for (const folder of [".agents", ".claude"]) await write(`${folder}/skills/web-design/SKILL.md`, skillText("Web Design"));
    await write(".gemini/config/skills/web-design/SKILL.md", skillText("Web Design", "Written by hand"));
    for (const name of ["mine", "odd"]) await write(`.agents/skills/${name}/SKILL.md`, skillText(name));
    const answer = await list();
    const lock = {
      source: "acme/skills", source_type: "github", source_url: "https://github.com/acme/skills.git", skill_path: "skills/web/SKILL.md",
      folder_hash: hash, installed_at: "2026-05-16T18:17:23.906Z", updated_at: null
    };
    assert.deepEqual(row(answer, "web-design").copies.map(copy => copy.lock), [lock, lock, null]);
    assert.equal(row(answer, "mine").copies[0]!.lock?.source_type, "local");
    assert.equal(row(answer, "odd").copies[0]!.lock, null);
    assert.equal(/token|somebody/.test(JSON.stringify(answer)), false);
  });
});

test("settings, lock and record files that are broken or huge change nothing else", async () => {
  for (const content of ["{", "[]", "null", "{\"skills\":[],\"plugins\":5,\"version\":1}", "\0".repeat(100)]) {
    await withHome(async ({ write, list }) => {
      for (const file of [".agents/.skill-lock.json", ".claude/settings.json", ".claude/plugins/installed_plugins.json", ".codex/config.toml", ".gemini/config/config.json", `.clero/skills/places/${"0".repeat(24)}.json`, `.clero/skills/kept/${"0".repeat(24)}/note.json`]) await write(file, content);
      await write(".agents/skills/one/SKILL.md", skillText("one"));
      const answer = await list();
      assert.equal(row(answer, "one").copies[0]!.state, "ok");
      assert.equal(row(answer, "one").copies[0]!.clero, null);
      assert.equal(answer.kept_count, 0);
    });
  }
  await withHome(async ({ write, list }) => {
    await truncate(await write(".agents/.skill-lock.json", "{"), 50 * 1024 * 1024);
    await write(".agents/skills/one/SKILL.md", skillText("one"));
    assert.equal(row(await list(), "one").copies[0]!.lock, null);
  });
});

test("what Clero wrote down decides per place what it installed, and whether it was changed", async () => {
  await withHome(async ({ home, write, list }) => {
    const text = skillText("report");
    const digest = (content: string) => sha256(JSON.stringify(["SKILL.md", sha256(content), false]));
    const at = (folder: string) => path.join(home, folder, "skills/report");
    const fileOf = (place: string) => `.clero/skills/places/${sha256(`place\0${place}`).slice(0, 24)}.json`;
    const installed = (version_id: string, content: string) => ({ organization_id: 12, skill_id: "481", version_id, installed_at: "2026-12-29T09:00:00.000Z", tree: "0".repeat(64), shown: digest(content) });
    const apps = ["codex", "claude-code"];
    const agents = { version: 6, path: at(".agents"), apps, at: "2026-12-29T09:00:00.000Z", installed: installed("v2", text), change: null };
    const claude = { ...agents, path: at(".claude"), at: "2026-12-01T09:00:00.000Z", installed: installed("v1", `${text}old`), change: { operation: "operation-1", action: "update", version_id: "v2", apps: ["claude-code"], kept: null, missed: [], state: "begun", before: null, source: { skill: null, from: null, kept: null } } };
    for (const file of [agents, claude]) await write(fileOf(file.path), JSON.stringify(file));
    await write(".agents/skills/report/SKILL.md", text);
    await write(".claude/skills/report/SKILL.md", `${text}old`);
    await write(".cursor/skills/report/SKILL.md", `${text}other`);
    const clero = (version_id: string, changed: boolean) => ({ organization_id: 12, skill_id: "481", version_id, installed_at: "2026-12-29T09:00:00.000Z", changed });
    const answer = await list();
    // Each copy is compared with its own version, so an update that worked in one only makes no copy "edited".
    assert.deepEqual(row(answer, "report").copies.map(item => item.clero), [clero("v2", false), clero("v1", false), null]);
    assert.deepEqual([row(answer, "report").chosen_apps, row(answer, "report").unfinished], [apps, { action: "update", version_id: "v2", apps: ["claude-code"], operations: ["operation-1"], places: [{ folder: "claude", operation_id: "operation-1", action: "update", apps: ["claude-code"], source: { skill: null, from: null, kept: null }, kept: [] }] }]);
    await write(".claude/skills/report/SKILL.md", "Mine.\n");
    assert.deepEqual(row(await list(), "report").copies.map(item => item.clero), [clero("v2", false), clero("v1", true), null]);
    // What is broken says so, and counts as nothing only in its own place.
    for (const wrong of [{ ...agents, version: 4 }, { ...agents, change: 5 }, { ...agents, path: path.join(home, "private") }, { ...agents, path: "agents/skills/report" }, { ...agents, path: at(".claude") }, { ...agents, apps: ["other"] },
      { ...agents, installed: { ...agents.installed, tree: "x" } }, { ...agents, installed: { ...agents.installed, skill_id: 5 } }, { ...agents, change: {} }, { ...claude, change: { ...claude.change, kept: "../x" } }, []]) {
      await write(fileOf(agents.path), JSON.stringify(wrong));
      const row2 = row(await list(), "report");
      assert.deepEqual([row2.copies.map(item => item.clero?.version_id ?? null), row2.record_unreadable], [[null, "v1", null], true], JSON.stringify(wrong));
    }
  });
});

test("CLAUDE_CONFIG_DIR and CODEX_HOME move the folder for their own app; Cursor goes on reading the usual one", async () => {
  await withHome(async ({ write, list }) => {
    await write("work/claude/skills/one/SKILL.md", skillText("one"));
    await write(".claude/skills/two/SKILL.md", skillText("two"));
    await write(".codex/skills/three/SKILL.md", skillText("three"));
    const answer = await list();
    const apps = (name: string) => row(answer, name).copies[0]!.places[0]!.apps;
    assert.deepEqual([apps("one"), apps("two"), apps("three")], [["claude-code"], ["cursor"], ["codex", "cursor"]]);
  }, home => ({ CLAUDE_CONFIG_DIR: path.join(home, "work/claude/"), CODEX_HOME: "relative/codex" }));
});

test("the login shell is asked for the variables, and says nothing when it fails", { skip: isWindows }, async () => {
  await withHome(async ({ home, write }) => {
    await write(".profile", "echo noise\nexport CLAUDE_CONFIG_DIR='/tmp/with space'\nCODEX_HOME=/not/exported\n");
    const read = () => readLoginShellVariables(["CLAUDE_CONFIG_DIR", "CODEX_HOME", "bad;name"], { shell: "/bin/sh", env: { HOME: home, PATH: "/usr/bin:/bin" } });
    assert.deepEqual(await read(), { CLAUDE_CONFIG_DIR: "/tmp/with space" });
    await write(".profile", "exit 3\n");
    assert.equal(await read(), null);
  });
});

test("a linked folder is read, and says that it is one", async () => {
  await withHome(async ({ home, write, list }) => {
    await write("dotfiles/claude/skills/one/SKILL.md", skillText("one"));
    await symlink(path.join(home, "dotfiles/claude"), path.join(home, ".claude"), "junction");
    const answer = await list();
    assert.equal(answer.folders.find(folder => folder.id === "claude")?.link, true);
    assert.equal(answer.folders.find(folder => folder.id === "agents")?.link, false);
    assert.deepEqual([row(answer, "one").copies[0]!.state, row(answer, "one").copies[0]!.places[0]!.link], ["ok", false]);
  });
});

test("the folders on Windows", () => {
  const homes = skillHomes("C:\\Users\\Maya\\", { CLAUDE_CONFIG_DIR: "c:\\users\\maya\\.CLAUDE\\", CODEX_HOME: "D:\\codex", XDG_STATE_HOME: "/state" }, "win32");
  const folders = Object.fromEntries(skillFolders(homes).map(folder => [folder.id, folder]));
  assert.equal(folders.agents!.path, "C:\\Users\\Maya\\.agents\\skills");
  assert.deepEqual(folders.claude!.apps, ["claude-code", "cursor"], "the same folder in another spelling");
  assert.equal(folders["claude-home"], undefined);
  assert.equal(folders.codex!.path, "D:\\codex\\skills");
  assert.deepEqual(folders["codex-home"]!.apps, ["cursor"]);
  assert.equal(homes.lockFile, "\\state\\skills\\.skill-lock.json");
  assert.equal(skillHomes("C:\\Users\\Maya", { CLAUDE_CONFIG_DIR: "claude" }, "win32").claude, "C:\\Users\\Maya\\.claude");
  assert.equal(pluginLocations(homes).codex.settings, "D:\\codex\\config.toml");
  assert.equal(shownPath(folders.agents!.path, homes), "~\\.agents\\skills");
  assert.equal(shownPath("D:\\codex\\skills", homes), "D:\\codex\\skills");
  assert.equal(shownPath("C:\\Users\\Maya2\\x", homes), "C:\\Users\\Maya2\\x");
});

test("names that are not safe on every system are refused", () => {
  for (const name of ["weekly-report", "a", "7", "a".repeat(64), "console"]) assert.equal(isSkillFolderName(name), true, name);
  for (const name of ["", "A", "a--b", "-a", "a-", "a_b", "a.b", "a/b", "..", "con", "nul", "lpt1", "synced", "anthropic-skills", "a".repeat(65), "é", 5, null]) {
    assert.equal(isSkillFolderName(name), false, String(name));
  }
  for (const file of ["SKILL.md", "scripts/a b.py", ".env.example", "a/b/c/d/e/f/g/h", "references/é.md", "😀".repeat(63), `${"😀".repeat(50)}/${"é".repeat(127)}`]) assert.equal(isSkillFilePath(file), true, file);
  for (const file of ["", "/etc/passwd", "../x", "a/../b", "a//b", "a/", "./a", "C:/x", "a\\b", "a:b", "a.", "a ", "a /b", "nul", "docs/CON.txt", "com1 .md", "a\nb", "a\0", "a/b/c/d/e/f/g/h/i", "a".repeat(201), 5,
    "a\u200b", "a\u202eb", "a\u00a0b", "a\u2028b", "a\ufeffb", "a\ue000", "a\ud800", "a\u0378", "😀".repeat(64), "conin$", "x/CONOUT$.txt", "clock$"]) {
    assert.equal(isSkillFilePath(file), false, JSON.stringify(file));
  }
  assert.equal(hasClashingPaths(["SKILL.md", "docs/a.md", "docs/b.md"]), false);
  for (const files of [["a.md", "A.md"], ["docs", "docs/a.md"], ["docs/a.md", "docs"], ["é", "e\u0301"], ["Docs/a.md", "docs/b.md"], ["é/a", "e\u0301/b"], ["straße", "STRASSE"], ["ΟΔΟΣ", "οδος"]]) assert.equal(hasClashingPaths(files), true, files.join());
});

test("the header of SKILL.md, as people write it and as nobody should", () => {
  const header = (...lines: string[]) => readSkillHeader(`---\n${lines.join("\n")}\n---\nname: body`);
  assert.deepEqual(readSkillHeader("\ufeff---\r\nname: \"a \\\"b\\\"\"\r\ndescription: 'it''s'\r\n---\r\n"), { name: "a \"b\"", description: "it's" });
  assert.deepEqual(header("name: x # note", "description: >-", "  one", "  two", "other: 1"), { name: "x", description: "one two" });
  assert.deepEqual(header("description: one", "  goes: on", "metadata:", "  name: inner"), { name: null, description: "one goes: on" });
  assert.deepEqual(header("name: *alias", "description: [a, b]"), { name: null, description: null });
  assert.deepEqual(readSkillHeader("# no header\nname: x"), { name: null, description: null });
  assert.deepEqual(readSkillHeader("---\nname: cut"), { name: "cut", description: null });
  assert.deepEqual(readSkillHeader(""), { name: null, description: null });
  assert.equal([...header(`description: ${"😀".repeat(5000)}`).description!].length, 300);
  assert.equal(shownText("a\u0000\u001b[31m\u202eb\ud800", 50), "a [31mb\ufffd");
  assert.equal(shownText({}, 5), null);
});

test("the shortest difference gives both texts back", () => {
  let seed = 7;
  const random = (most: number) => (seed = (seed * 48271) % 2147483647) % most;
  for (let round = 0; round < 300; round += 1) {
    const [before, after] = [0, 1].map(() => Array.from({ length: random(14) }, () => "abc"[random(3)]!)) as [string[], string[]];
    const lines = differentParts(before, after).flat();
    // Nothing that differs is left out, and every number fits its text.
    const rest = (side: "before" | "after", texts: string[]) => texts.filter((_, index) => !lines.some(line => line.type !== "same" && line[side] === index + 1));
    assert.deepEqual(rest("before", before), rest("after", after));
    for (const line of lines) {
      if (line.before) assert.equal(before[line.before - 1], line.text);
      if (line.after) assert.equal(after[line.after - 1], line.text);
    }
    if (before.join() === after.join()) assert.deepEqual(lines, []);
  }
  const text = Array.from({ length: 40 }, (_, index) => `line ${index + 1}`);
  const parts = differentParts(text, text.with(4, "new").toSpliced(30, 1));
  assert.deepEqual(parts.map(part => [part[0]!.before, part.length]), [[2, 8], [28, 7]]);
  const large = Array.from({ length: 200_000 }, (_, index) => `${index}`);
  const started = Date.now();
  assert.equal(differentParts(large, large.map(line => `${line}!`)).length, 1);
  assert.ok(Date.now() - started < 5_000);
  assert.deepEqual(linesOf("a\r\nb\n"), ["a", "b"]);
});

test("two copies are compared: changed lines, names of other files, scripts first", async () => {
  await withHome(async ({ homes, write, list }) => {
    const write2 = async (file: string, one: string | Buffer | null, two: string | Buffer | null) => {
      if (one !== null) await write(`.agents/skills/x/${file}`, one);
      if (two !== null) await write(`.claude/skills/x/${file}`, two);
    };
    await write2("SKILL.md", skillText("x"), skillText("x", "New"));
    await write2("same.md", "same", "same");
    await write2("ends.md", "a\r\nb\r\n", "a\nb");
    await write2("logo.png", Buffer.from([1, 0, 2]), Buffer.from([1, 0, 3]));
    await write2("z.py", null, "print(1)\n");
    await write2("gone", "#!/bin/sh\n", null);
    await write2("big.txt", "a".repeat(COMPARE_LIMITS.textFileBytes + 1), "b");
    const places = row(await list(), "x").copies.map(copy => ({ place: copy.places[0]!.id, fingerprint: copy.fingerprint }));
    const result = await compareHarnessSkills({ before: { place: places[0]!.place }, after: { place: places[1]!.place } }, { homes });
    assert.equal(result.same, false);
    assert.deepEqual([result.before.fingerprint, result.after.fingerprint], places.map(item => item.fingerprint));
    assert.deepEqual(result.files.map(({ path: file, change, script, lines }) => [file, change, script, lines]), [
      ["gone", "removed", true, "all"], ["z.py", "added", true, "all"], ["SKILL.md", "changed", false, "all"],
      ["big.txt", "changed", false, "too_large"], ["ends.md", "changed", false, "line_ends"], ["logo.png", "changed", false, "not_text"]
    ]);
    assert.deepEqual(result.files[2]!.parts[0]!.filter(line => line.type !== "same"), [
      { type: "removed", text: "description: Does a thing", before: 3 }, { type: "added", text: "description: New", after: 3 }
    ]);
    const same = await compareHarnessSkills({ before: { place: places[0]!.place }, after: { place: places[0]!.place } }, { homes });
    assert.deepEqual([same.same, same.files], [true, []]);
  });
});

test("a copy is compared with a package: first without texts, then with those that are needed", async () => {
  await withHome(async ({ homes, write, list }) => {
    await write(".agents/skills/x/SKILL.md", skillText("x"));
    await write(".agents/skills/x/notes.md", "kept\n");
    const { places, fingerprint } = row(await list(), "x").copies[0]!;
    const before = { place: places[0]!.id };
    const file = (name: string, text: string, sent = false) => ({ path: name, size: Buffer.byteLength(text), sha256: sha256(text), ...(sent ? { text } : {}) });
    const equal = await compareHarnessSkills({ before, after: { package: { files: [file("notes.md", "kept\n"), file("SKILL.md", skillText("x")), file("docs/.DS_Store", "junk")] } } }, { homes });
    assert.deepEqual([equal.same, equal.after.fingerprint], [true, fingerprint]);
    const files = (sent: boolean) => [file("notes.md", "kept\n"), file("SKILL.md", skillText("x", "New"), sent)];
    const first = await compareHarnessSkills({ before, after: { package: { files: files(false) } } }, { homes });
    assert.deepEqual(first.files.map(item => [item.path, item.lines, item.parts]), [["SKILL.md", "text_needed", []]]);
    const second = await compareHarnessSkills({ before, after: { package: { files: files(true) } } }, { homes });
    assert.equal(second.files[0]!.lines, "all");
    assert.ok(second.files[0]!.parts[0]!.some(line => line.type === "added" && line.text === "description: New"));
  });
});

test("the answer of a comparison has a limit", async () => {
  await withHome(async ({ homes, write, list }) => {
    await write(".agents/skills/x/SKILL.md", skillText("x"));
    await write(".agents/skills/x/a.txt", `${"y".repeat(5_000)}\n`);
    await write(".agents/skills/x/b.txt", "line\n".repeat(COMPARE_LIMITS.lines * 2));
    await write(".agents/skills/x/c.txt", "after the limit\n");
    const place = row(await list(), "x").copies[0]!.places[0]!.id;
    const text = skillText("x");
    const { files } = await compareHarnessSkills({ before: { place }, after: { package: { files: [{ path: "SKILL.md", size: text.length, sha256: sha256(text) }] } } }, { homes });
    assert.deepEqual(files.map(file => [file.path, file.lines]), [["a.txt", "part"], ["b.txt", "part"], ["c.txt", "limit"]]);
    assert.equal(files.flatMap(file => file.parts.flat()).length, COMPARE_LIMITS.lines);
  });
});

test("a comparison takes ids of the list and safe packages, no paths", async () => {
  await withHome(async ({ home, homes, write, list }) => {
    await write(".agents/skills/x/SKILL.md", skillText("x"));
    await write(".agents/skills/heavy/SKILL.md", skillText("heavy"));
    await truncate(await write(".agents/skills/heavy/film.bin", ""), 6 * 1024 * 1024);
    const answer = await list();
    const id = (name: string) => row(answer, name).copies[0]!.places[0]!.id;
    const good = { path: "SKILL.md", size: 1, sha256: sha256("x") };
    const refused = async (before: unknown, after: unknown, expected: object) => {
      await assert.rejects(compareHarnessSkills({ before, after }, { homes }), (error: unknown) => {
        assert.ok(error instanceof HarnessSkillsCompareError);
        const { reason, side, state } = error;
        assert.deepEqual({ reason, side, state }, { side: undefined, state: undefined, ...expected });
        return true;
      });
    };
    const x = { place: id("x") };
    for (const wrong of [undefined, null, "x", {}, { place: path.join(home, ".agents/skills/x") }, { place: "../x" }, { ...x, package: { files: [good] } }, { package: {} }, { package: { files: [] } },
      ...[{ ...good, path: "../x" }, { ...good, size: -1 }, { ...good, size: 6 * 1024 * 1024 }, { ...good, sha256: "x" }, { ...good, text: "other" }, { ...good, size: 2, text: "x" }].map(file => ({ package: { files: [file] } })),
      { package: { files: [good, { ...good, path: "skill.md" }] } }]) {
      await refused(x, wrong, { reason: "invalid", side: "after" });
    }
    await refused({ package: { files: [good] } }, { package: { files: [good] } }, { reason: "invalid" });
    await refused({ place: "0".repeat(24) }, x, { reason: "not_found", side: "before" });
    await refused(x, { place: id("heavy") }, { reason: "not_comparable", side: "after", state: "too_large" });
  });
});

test("reading changes nothing in the folders", async () => {
  await withHome(async ({ home, homes, write, list }) => {
    await write(".agents/skills/x/SKILL.md", skillText("x"));
    await write(".agents/skills/x/run.sh", "touch ran\n");
    const state = async () => Promise.all((await readdir(home, { recursive: true })).sort().map(async file => {
      const { mtimeMs, ctimeMs, mode, size } = await stat(path.join(home, file));
      return [file, mtimeMs, ctimeMs, mode, size];
    }));
    const before = await state();
    const place = row(await list(), "x").copies[0]!.places[0]!.id;
    await compareHarnessSkills({ before: { place }, after: { place } }, { homes });
    assert.deepEqual(await state(), before);
    assert.equal(await readFile(path.join(home, ".agents/skills/x/run.sh"), "utf8"), "touch ran\n");
  });
});
