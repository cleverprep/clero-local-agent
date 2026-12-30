import assert from "node:assert/strict";
import { mkdir, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import test, { after, before } from "node:test";
import type { JsonObject } from "@clero-local-agent/protocol";
import { applyHarnessSkills } from "../src/harness-skills/apply.ts";
import type { SkillDisk } from "../src/harness-skills/disk.ts";
import { Computer, each, fail, isWindows, newProgram, PackageServer, withComputer, type DiskCall } from "./harness-skills-home.ts";

/*
 * The cases of the second review, by its letters. They use only what the
 * daemon uses and look only at the folders, so they can be run against an
 * older installer as well: each of them failed there, or says why not.
 */

const server = new PackageServer();
before(() => server.start());
after(() => server.stop());
const run = (name: string, body: (computer: Computer) => Promise<void>, skip = false) => test(name, { skip: isWindows || skip }, () => withComputer(server, body));

const [AGENTS, CLAUDE, CURSOR] = [".agents/skills/report", ".claude/skills/report", ".cursor/skills/report"] as const;
const pack = (version: string, text = version, skill = "481") => {
  const packed = server.pack(version, { "SKILL.md": text });
  return { ...packed, skill: { ...packed.skill, skill_id: skill } };
};
/** Of every file below the home folder. */
async function texts(computer: Computer, below = "."): Promise<string[]> {
  const files = (await readdir(computer.at(below), { recursive: true, withFileTypes: true })).filter(entry => entry.isFile());
  return Promise.all(files.map(file => readFile(path.join(file.parentPath, file.name), "utf8")));
}
const isKept = async (computer: Computer, text: string) => (await texts(computer)).includes(text);

type When = (name: DiskCall, args: unknown[]) => boolean;
const into = (computer: Computer, place: string): When => (name, args) => name === "move" && String(args[1]) === computer.at(place);
const outOf = (computer: Computer, place: string): When => (name, args) => name === "move" && String(args[0]) === computer.at(place);
/** Something happens once, before or after a call; and `die`: every call after so many more fails. */
function disturbed(disk: SkillDisk, when: When, { before: early, after: late, die }: { before?: () => Promise<unknown>; after?: () => Promise<unknown>; die?: number }): SkillDisk {
  let left = Infinity;
  let isDone = false;
  return each(disk, async (name, args, call) => {
    if (left <= 0) throw new Error("dead");
    left -= 1;
    const isNow = !isDone && when(name, args);
    if (isNow) {
      isDone = true;
      await early?.();
    }
    await call();
    if (isNow) {
      await late?.();
      left = die ?? Infinity;
    }
  });
}
run("b: an update fails at the record while an editor saves in the new folder: what was saved stays where it is, whole", async computer => {
  for (const isStopped of [false, true]) {
    await computer.agree("add", { name: "report", apps: ["codex"], ...pack("v1") });
    let isIn = false;
    const disk = each(computer.disk, async (name, args, call) => {
      if (isIn && (isStopped || name === "createFile")) return fail("ENOSPC");
      await call();
      if (into(computer, AGENTS)(name, args)) isIn = true;
    });
    const editing = each(disk, async (name, args, call) => {
      if (isIn && name === "createFile") await writeFile(computer.at(`${AGENTS}/SKILL.md`), "saved meanwhile").catch(() => undefined);
      return call();
    });
    const result = await computer.one("update", { name: "report", ...pack("v2") }, { disk: editing });
    assert.notEqual(result.state, "done");
    await computer.starts();
    assert.equal(await computer.read(`${AGENTS}/SKILL.md`), "saved meanwhile");
    assert.equal((await computer.row("report"))!.copies[0]!.clero, null, "it is the person's");
  }
});

run("c: a personal copy that is put back in a place Clero has a record of is not Clero's", async computer => {
  await computer.write(`${AGENTS}/SKILL.md`, "mine");
  const { kept } = await computer.remove("report");
  await computer.one("add", { name: "report", apps: ["codex"], ...pack("v1") });
  await rm(computer.at(AGENTS), { recursive: true });
  assert.equal((await computer.one("put_back", { kept })).state, "done");
  assert.equal((await computer.row("report"))!.copies[0]!.clero, null);
  assert.equal((await computer.one("update", { name: "report", ...pack("v2") })).code, "not_from_clero");
  assert.equal(await computer.read(`${AGENTS}/SKILL.md`), "mine");
});

run("d: a note, record or id that was altered leads nowhere else, by any way in", async computer => {
  const evil = ["../../../private", "/private", "..", "", "0".repeat(24), { x: 1 }, null];
  await computer.write("private/SKILL.md", "PRIVATE");
  await computer.write("private/note.json", "PRIVATE");
  await computer.write(`${CLAUDE}/SKILL.md`, "mine");
  await computer.agree("add", { name: "report", apps: ["codex", "claude-code"], ...pack("v1") });
  const request = await computer.request("update", { name: "report", ...pack("v2") });
  await applyHarnessSkills(7, request, computer.options({ disk: disturbed(computer.disk, outOf(computer, CLAUDE), { die: 0 }) }));
  const id = String(request.operation_id);
  const store = computer.at(".clero/skills");
  const files = (await readdir(store, { recursive: true, withFileTypes: true })).filter(entry => entry.isFile() && entry.name.endsWith(".json")).map(entry => path.join(entry.parentPath, entry.name));
  const old = new Map(await Promise.all(files.map(async file => [file, await readFile(file, "utf8")] as const)));
  assert.ok(files.length >= 5);
  const outside = () => JSON.stringify([computer.tree("private"), Object.keys(computer.tree(".")!).filter(name => !/^(\.clero|\.agents|\.claude|\.cursor)(\/|$)/.test(name))]);
  const before = outside();
  const looks = async (what: string) => {
    newProgram();
    const answers = [await computer.list(), await computer.kept().catch(() => []), await computer.status(id).catch(() => null)];
    await computer.starts().catch(() => undefined);
    answers.push(await computer.status(id).catch(() => null), await computer.kept().catch(() => []));
    assert.equal(JSON.stringify(answers).includes("PRIVATE"), false, what);
    // Ids of the server and titles are only shown, whatever stands in them.
    const free = new Set(["skill_id", "version_id", "installed_at", "title", "description", "group", "fingerprint"]);
    const told = JSON.stringify(answers, (key, value: unknown) => free.has(key) ? undefined : value);
    assert.equal(/private/.test(told), false, `${what}: no name that nobody checked is told: ${told}`);
    assert.equal(outside(), before, what);
    assert.ok(await isKept(computer, "mine"), `${what}: nothing is lost`);
  };
  for (const [file, text] of old) {
    const leaves: (string | number)[][] = [];
    const walk = (value: unknown, at: (string | number)[]) => {
      if (value !== null && typeof value === "object") for (const [key, inner] of Object.entries(value)) walk(inner, [...at, key]);
      else if (typeof value === "string" || value === null) leaves.push(at);
    };
    walk(JSON.parse(text), []);
    for (const leaf of leaves) {
      for (const value of evil) {
        const copy = JSON.parse(text);
        const last = leaf.at(-1)!;
        leaf.slice(0, -1).reduce((inner, key) => inner[key], copy)[last] = value;
        await writeFile(file, JSON.stringify(copy)).catch(() => undefined);
        await looks(`${path.relative(store, file)}: ${leaf.join(".")} = ${JSON.stringify(value)}`);
      }
      // As it was, for the next one.
      for (const [other, content] of old) await mkdir(path.dirname(other), { recursive: true }).then(() => writeFile(other, content));
    }
    await writeFile(file, "{");
    await looks(`${path.relative(store, file)} is broken`);
  }
  // Links in the place of Clero's own folders are not gone through either.
  for (const name of await readdir(store)) {
    if (name.endsWith(".sqlite")) continue;
    await rename(path.join(store, name), computer.at(`aside-${name}`));
    await symlink(computer.at("private"), path.join(store, name));
    newProgram();
    await computer.list();
    await computer.status(id).catch(() => null);
    await computer.starts().catch(() => undefined);
    assert.equal(JSON.stringify(await computer.kept().catch(() => [])).includes("PRIVATE"), false);
    assert.deepEqual(Object.keys(computer.tree("private")!), ["", "SKILL.md", "note.json"], name);
    await rm(path.join(store, name));
    await rename(computer.at(`aside-${name}`), path.join(store, name));
  }
  for (const wrong of ["../x", "a/b-c-d-e", "..", "x".repeat(65)]) await assert.rejects(computer.status(wrong));
});

run("f: when the computer changes hands between two places, the second is not touched", async computer => {
  let isTheirs = true;
  const disk = disturbed(computer.disk, into(computer, AGENTS), { after: async () => { isTheirs = false; } });
  const more = { disk, mayBegin: () => isTheirs, owner: () => isTheirs ? 7 : 8 };
  await computer.apply("add", { name: "report", apps: ["codex", "claude-code"], ...pack("v1") }, more).catch(() => undefined);
  assert.deepEqual([await computer.has(AGENTS), await computer.has(CLAUDE)], [true, false]);
});

run("f: nothing at all happens between the question whose it is and the first change of a place", async computer => {
  await computer.write(`${AGENTS}/SKILL.md`, "mine");
  await computer.agree("add", { name: "report", apps: ["codex", "claude-code"], ...pack("v1") });
  const wasAsked: boolean[] = [];
  let isAsked = false;
  // True for the rest of this very turn; the next microtask takes it away again.
  const ask = () => { isAsked = true; queueMicrotask(() => { isAsked = false; }); return true; };
  const disk = each(computer.disk, (name, args, call) => {
    if ([AGENTS, CLAUDE].some(place => outOf(computer, place)(name, args))) wasAsked.push(isAsked);
    return call();
  });
  await computer.one("update", { name: "report", ...pack("v2") }, { disk, mayBegin: ask });
  assert.deepEqual(wasAsked, [true, true]);
});

run("g: another skill of the catalog under the same name asks, also for a copy in a place nobody named, and keeps it", async computer => {
  await computer.one("add", { name: "report", apps: ["codex"], ...pack("v1", "A", "skill-a") });
  const wanted = pack("v1", "B", "skill-b");
  const asked = await computer.one("add", { name: "report", apps: ["cursor"], ...wanted });
  assert.deepEqual([asked.state, asked.code, asked.details!.copies!.map(copy => [copy.folder, copy.clero]), asked.details!.apps], ["refused", "other_apps_use_it", [["agents", true]], ["codex", "antigravity"]]);
  assert.equal(await computer.read(`${AGENTS}/SKILL.md`), "A", "Codex did not lose it");
  const all = { name: "report", apps: ["codex", "cursor", "antigravity"], ...wanted };
  assert.deepEqual([(await computer.one("add", all)).code, await computer.read(`${AGENTS}/SKILL.md`)], ["name_in_use", "A"]);
  assert.equal((await computer.agree("add", all)).state, "done");
  assert.deepEqual([await computer.read(`${AGENTS}/SKILL.md`), await isKept(computer, "A")], ["B", true]);
});

run("g: the same skill for one more app stays with the apps that have it", async computer => {
  await computer.one("add", { name: "report", apps: ["codex"], ...pack("v1") });
  assert.equal((await computer.one("add", { name: "report", apps: ["cursor"], ...pack("v2") })).state, "done");
  assert.deepEqual([await computer.read(`${AGENTS}/SKILL.md`), await computer.has(CURSOR), (await computer.row("report"))!.chosen_apps], ["v2", false, ["codex", "cursor"]]);
});

run("h: another program replaces the new folder right before it is written down: not Clero's, and no \"done\"", async computer => {
  let isIn = false;
  let isReplaced = false;
  const disk = each(computer.disk, async (name, args, call) => {
    if (isIn && !isReplaced && name === "createFile") {
      isReplaced = true;
      await rm(computer.at(AGENTS), { recursive: true });
      await computer.write(`${AGENTS}/SKILL.md`, "of another program");
    }
    await call();
    if (into(computer, AGENTS)(name, args)) isIn = true;
  });
  const result = await computer.one("add", { name: "report", apps: ["codex"], ...pack("v1") }, { disk });
  assert.deepEqual([isReplaced, result.state, result.code], [true, "unfinished", "changed_meanwhile"]);
  assert.deepEqual([(await computer.row("report"))!.copies[0]!.clero, await computer.read(`${AGENTS}/SKILL.md`)], [null, "of another program"]);
  await computer.starts();
  assert.deepEqual([(await computer.row("report"))!.copies[0]!.clero, await computer.read(`${AGENTS}/SKILL.md`)], [null, "of another program"]);
});

run("what could not be put back exactly is refused before it moves: also a link whose target is no text", async computer => {
  await computer.write(`${AGENTS}/SKILL.md`, "mine");
  await symlink(Buffer.from([0x2e, 0x2f, 0xff, 0xfe]), computer.at(`${AGENTS}/odd`));
  const result = await computer.one("add", { name: "report", apps: ["codex"], agreed: [{ place: await computer.place("report", "agents"), tree: "0".repeat(64) }], ...pack("v1") } as JsonObject);
  assert.deepEqual([result.state, result.code, await computer.read(`${AGENTS}/SKILL.md`)], ["refused", "not_keepable", "mine"]);
});
