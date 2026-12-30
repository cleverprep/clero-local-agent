import assert from "node:assert/strict";
import fs from "node:fs";
import { chmod, link, lstat, mkdir, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import test, { after, before } from "node:test";
import { applyHarnessSkills } from "../src/harness-skills/apply.ts";
import type { SkillDisk } from "../src/harness-skills/disk.ts";
import { harnessSkillsKept } from "../src/harness-skills/kept.ts";
import { agreedTo, Computer, each, fail, isRoot, isWindows, openOf, newProgram, PackageServer, withComputer, type DiskCall } from "./harness-skills-home.ts";

/*
 * That nothing happens without somebody asking for it: after a stop, and to the
 * kept copies. And the findings of the fifth review, by their numbers. Each of
 * those failed before it was fixed.
 */

const server = new PackageServer();
before(() => server.start());
after(() => server.stop());
const run = (name: string, body: (computer: Computer) => Promise<void>, options: { skip?: boolean; variables?: (home: string) => Record<string, string> } = {}) =>
  test(name, { skip: isWindows || options.skip }, () => withComputer(server, body, options.variables));

const [AGENTS, CLAUDE] = [".agents/skills/report", ".claude/skills/report"] as const;
const STORE = ".clero/skills";
const DAY = 24 * 60 * 60 * 1_000;
const pack = (version: string, text = version) => server.pack(version, { "SKILL.md": text });

type When = (name: DiskCall, args: unknown[]) => boolean;
const at = (computer: Computer, value: unknown, place: string) => String(value).replace(/\/$/, "") === computer.at(place);
const into = (computer: Computer, place: string): When => (name, args) => name === "move" && at(computer, args[1], place);
const outOf = (computer: Computer, place: string): When => (name, args) => name === "move" && at(computer, args[0], place);
/** Once, at the first call that fits: something before it, something after it, or the end of the program right after it. */
function when(disk: SkillDisk, fits: When, { before: early, after: late, dies }: { before?: (args: unknown[]) => Promise<unknown>; after?: () => Promise<unknown>; dies?: boolean }): SkillDisk {
  let state: "waiting" | "met" | "dead" = "waiting";
  return each(disk, async (name, args, call) => {
    if (state === "dead") throw new Error("dead");
    const isNow = state === "waiting" && fits(name, args);
    if (isNow) {
      state = "met";
      await early?.(args);
    }
    await call();
    if (isNow) await late?.();
    if (isNow && dies) {
      state = "dead";
      throw new Error("dead");
    }
  });
}
async function texts(computer: Computer): Promise<string[]> {
  const files = (await readdir(computer.home, { recursive: true, withFileTypes: true })).filter(entry => entry.isFile());
  return Promise.all(files.map(file => readFile(path.join(file.parentPath, file.name), "utf8").catch(() => "")));
}
const clean = async (computer: Computer) => { for (const folder of [".clero", ".agents", ".claude", ".cursor"]) await rm(computer.at(folder), { recursive: true, force: true }); };
const records = async (computer: Computer) => (await readdir(computer.at(`${STORE}/places`))).map(name => computer.at(`${STORE}/places/${name}`));
/** One function of node:fs/promises is another one for a while. */
async function instead<Name extends "lstat" | "stat">(name: Name, other: (real: (typeof fs.promises)[Name]) => unknown, act: () => Promise<unknown>): Promise<void> {
  const real = fs.promises[name];
  (fs.promises as Record<string, unknown>)[name] = other(real);
  syncBuiltinESMExports();
  try {
    await act();
  } finally {
    fs.promises[name] = real;
    syncBuiltinESMExports();
  }
}

// After a stop

run("after a stop nothing changes until the person decides: put back, ask again, remove, or keep as it is", async computer => {
  const stopped = async () => {
    await clean(computer);
    await computer.agree("add", { name: "report", apps: ["codex"], ...pack("v1") });
    await computer.write(`${AGENTS}/SKILL.md`, "edited");
    const asked = await computer.one("update", { name: "report", ...pack("v2") });
    const request = await computer.request("update", { name: "report", ...pack("v2"), agreed: agreedTo(asked) });
    await applyHarnessSkills(7, request, computer.options({ disk: when(computer.disk, outOf(computer, AGENTS), { dies: true }) }));
    await computer.starts(String(request.operation_id));
    const [skill] = (await computer.status(String(request.operation_id)))!.skills;
    assert.deepEqual([skill!.state, skill!.folders, skill!.kept.length], ["unfinished", [{ folder: "agents", apps: ["codex", "cursor", "antigravity"], state: "failed", code: "stopped", now: "nothing" }], 1]);
    // The list has it, although there is no copy of it at all.
    const row = (await computer.row("report"))!;
    assert.deepEqual([row.copies, row.chosen_apps, openOf(row)], [[], ["codex"], { action: "update", version_id: "v2", apps: ["codex"], kept: skill!.kept }]);
    assert.deepEqual((await computer.kept()).map(copy => [copy.id, copy.unfinished]), [[skill!.kept[0], true]]);
    return skill!.kept;
  };
  const now = async () => [computer.tree(AGENTS)?.["SKILL.md"] ?? null, (await computer.row("report"))?.unfinished ?? null];

  assert.equal((await computer.one("put_back", { kept: await stopped() })).state, "done");
  assert.deepEqual(await now(), ["644 edited", null]);
  await stopped();
  assert.equal((await computer.one("update", { name: "report", ...pack("v2") })).state, "done");
  assert.deepEqual(await now(), ["644 v2", null]);
  await stopped();
  assert.equal((await computer.remove("report")).state, "done");
  assert.deepEqual([await now(), await computer.row("report")], [[null, null], undefined]);
  const kept = await stopped();
  assert.equal((await computer.one("keep_as_is", { name: "report" })).state, "done");
  assert.deepEqual([await now(), (await computer.kept()).map(copy => [copy.id, copy.unfinished])], [[null, null], [[kept[0], undefined]]]);
  assert.equal((await computer.one("keep_as_is", { name: "report" })).code, "changed_meanwhile", "there is nothing to decide any more");
});

run("after a stop the old copy returns to its own place, also when another app still has the skill", async computer => {
  await computer.one("add", { name: "report", apps: ["codex", "claude-code"], ...pack("v1") });
  await computer.write(`${CLAUDE}/SKILL.md`, "edited");
  const request = await computer.request("update", { name: "report", ...pack("v2"), agreed: agreedTo(await computer.one("update", { name: "report", ...pack("v2") })) });
  await applyHarnessSkills(7, request, computer.options({ disk: when(computer.disk, outOf(computer, CLAUDE), { dies: true }) }));
  newProgram();
  const [skill] = (await computer.status(String(request.operation_id)))!.skills;
  assert.deepEqual(skill!.folders.map(({ folder, state, now }) => [folder, state, now]), [["agents", "written", undefined], ["claude", "failed", "nothing"]]);
  // An operation that says nothing of that place does not hide that its copy is missing.
  assert.equal((await computer.one("set_apps", { name: "report", apps: ["codex"], ...pack("v3") })).state, "done");
  assert.deepEqual((await computer.row("report"))!.unfinished?.kept, skill!.kept);
  assert.equal((await computer.one("put_back", { kept: skill!.kept })).state, "done");
  assert.deepEqual([computer.tree(AGENTS)!["SKILL.md"], computer.tree(CLAUDE)!["SKILL.md"], (await computer.row("report"))!.unfinished], ["644 v3", "644 edited", undefined]);
});

run("a place whose copy never left, and that the person emptied later, misses nothing", async computer => {
  await computer.one("add", { name: "report", apps: ["codex", "claude-code"], ...pack("v1") });
  // The program ends when everything is written down, and nothing was moved yet.
  let isOpen = false;
  const disk = each(computer.disk, async (name, args, call) => {
    if (isOpen) throw new Error("dead");
    await call();
    if (["move", "exchange"].includes(name) && String(args[1]).includes("/places/") && fs.readFileSync(String(args[1]), "utf8").includes('"state":"begun"')) isOpen = true;
  });
  await computer.one("update", { name: "report", ...pack("v2") }, { disk });
  newProgram();
  assert.equal((await computer.row("report"))!.unfinished!.kept, undefined, "no copy left its place");
  await rm(computer.at(AGENTS), { recursive: true });
  assert.equal((await computer.one("set_apps", { name: "report", apps: ["claude-code"] })).state, "done");
  assert.equal((await computer.row("report"))!.unfinished, undefined);
});

run("a kept version goes to its place and wherever something still waits, also when nobody has the skill any more", async computer => {
  await computer.write(`${AGENTS}/SKILL.md`, "an older one of mine");
  const { kept } = await computer.remove("report");
  await computer.one("add", { name: "report", apps: ["claude-code"], ...pack("v1") });
  await computer.one("update", { name: "report", ...pack("v2") }, { disk: when(computer.disk, outOf(computer, CLAUDE), { dies: true }) });
  newProgram();
  assert.deepEqual((await computer.row("report"))!.copies, []);
  assert.equal((await computer.one("put_back", { kept })).state, "done");
  assert.deepEqual([await computer.read(`${AGENTS}/SKILL.md`), await computer.read(`${CLAUDE}/SKILL.md`), (await computer.row("report"))!.unfinished], ["an older one of mine", "an older one of mine", undefined]);
});

run("an app whose copy the person deleted by hand does not get the skill back with another app", async computer => {
  await computer.one("add", { name: "report", apps: ["codex", "claude-code"], ...pack("v1") });
  await rm(computer.at(AGENTS), { recursive: true });
  newProgram();
  assert.equal((await computer.one("add", { name: "report", apps: ["claude-code"], ...pack("v2") })).state, "done");
  assert.deepEqual([await computer.has(AGENTS), await computer.read(`${CLAUDE}/SKILL.md`)], [false, "v2"]);
  await rm(computer.at(CLAUDE), { recursive: true });
  assert.equal((await computer.one("add", { name: "report", apps: ["antigravity"], ...pack("v3") })).state, "done");
  assert.deepEqual([await computer.has(AGENTS), await computer.has(CLAUDE), (await computer.row("report"))!.chosen_apps], [false, false, ["antigravity"]]);
});

run("4: whatever is in the place of a kept copy after a stop, nothing goes back by itself", async computer => {
  await computer.write(`${AGENTS}/SKILL.md`, "mine");
  const agreed = agreedTo((await computer.apply("remove", { skills: [await computer.removal("report")] })).skills[0]!);
  const request = await computer.request("remove", { skills: [await computer.removal("report", agreed)] });
  await applyHarnessSkills(7, request, computer.options({ disk: when(computer.disk, outOf(computer, AGENTS), { dies: true }) }));
  const [copy] = await computer.kept();
  const files = computer.at(`${STORE}/kept/${copy!.id}/files`);
  await rename(files, computer.at("aside"));
  await computer.write(`${STORE}/kept/${copy!.id}/files/SKILL.md`, "of another");
  await computer.starts(String(request.operation_id));
  assert.equal(await computer.has(AGENTS), false);
});

// Kept copies stay until the person clears them

run("kept copies stay however old they are, whatever is done, and go only when the person clears exactly them", async computer => {
  const old = (days: number) => ({ now: () => Date.now() - days * DAY });
  await computer.write(`${AGENTS}/SKILL.md`, "mine");
  await computer.remove("report", old(400));
  for (const [index, version] of ["v1", "v2", "v3"].entries()) await computer.one("add", { name: "report", apps: ["codex"], ...pack(version) }, old(300 - index));
  await computer.starts();
  await computer.one("update", { name: "report", ...pack("v4") });
  const kept = await computer.kept();
  assert.deepEqual(kept.map(copy => [copy.clero?.version_id ?? null, copy.until]), [["v3", null], ["v2", null], ["v1", null], [null, null]]);

  const [mine, first] = [kept[3]!, kept[2]!];
  const clear = (copies: { id: string; tree: string | null }[], more = {}) => computer.apply("clear_kept", { kept: copies.map(({ id, tree }) => ({ id, tree })), ...more });
  // One that is another one than the list showed stays; the others go.
  await writeFile(computer.at(`${STORE}/kept/${mine.id}/files/SKILL.md`), "written meanwhile");
  const answer = await clear([mine, first, { id: "0".repeat(24), tree: mine.tree }]);
  assert.deepEqual([answer.state, answer.skills.map(({ name, state, code, kept: left }) => [name, state, code, left])], ["partial", [["report", "refused", "changed_meanwhile", []], ["report", "done", null, []], ["", "refused", "kept_gone", []]]]);
  assert.deepEqual((await computer.kept()).map(copy => copy.id), [kept[0]!.id, kept[1]!.id, mine.id]);
  assert.equal(await computer.has(`${STORE}/kept/${first.id}`), false);
  newProgram();
  assert.deepEqual((await computer.status(answer.operation_id))!.skills.map(({ state, code }) => [state, code]), [["refused", "changed_meanwhile"], ["done", null], ["refused", "kept_gone"]]);
  // As the list shows it now.
  assert.equal((await computer.clear([mine.id])).state, "done");
  assert.equal((await texts(computer)).includes("written meanwhile"), false);
  for (const wrong of [{}, { kept: [] }, { kept: [mine.id] }, { kept: [{ id: mine.id }] }, { kept: [{ id: "../x", tree: mine.tree }] }, { kept: Array.from({ length: 201 }, () => ({ id: mine.id, tree: mine.tree })) }]) await assert.rejects(computer.apply("clear_kept", wrong));
});

run("clearing deletes nothing that somebody writes meanwhile, and nothing for a computer that is not theirs", async computer => {
  for (const file of ["SKILL.md", "a.md", "b.md"]) await computer.write(`${AGENTS}/${file}`, `mine ${file}`);
  const { kept: [id] } = await computer.remove("report");
  const files = `${STORE}/kept/${id}/files`;
  assert.equal((await computer.clear([id!], { mayBegin: () => false })).skills[0]!.code, "stopped");
  assert.equal(Object.keys(computer.tree(files)!).length, 4);
  let written = "";
  const disk = each(computer.disk, async (name, args, call) => {
    if (name === "removeFile" && String(args[0]).includes("/files/") && !written) {
      written = ["SKILL.md", "a.md", "b.md"].find(file => !String(args[0]).endsWith(file) && fs.existsSync(computer.at(`${files}/${file}`)))!;
      await writeFile(computer.at(`${files}/${written}`), "just now");
      await writeFile(computer.at(`${files}/new.md`), "new");
    }
    return call();
  });
  const answer = await computer.clear([id!], { disk });
  assert.deepEqual([answer.skills[0]!.state, answer.skills[0]!.kept], ["unfinished", [id]]);
  assert.deepEqual([await computer.read(`${files}/${written}`), await computer.read(`${files}/new.md`)], ["just now", "new"]);
  // What is left is in the list, and can be cleared like all others.
  assert.equal((await computer.clear([id!])).state, "done");
  assert.deepEqual([await computer.kept(), await computer.has(`${STORE}/kept/${id}`)], [[], false]);
});

run("a clearing that is stopped after any step says so, and the rest can be cleared", async computer => {
  for (let n = 1, isOver = false; !isOver; n += 1) {
    await clean(computer);
    await computer.write(`${AGENTS}/SKILL.md`, "mine");
    await computer.write(`${AGENTS}/docs/a.md`, "mine too");
    await computer.remove("report");
    const request = await computer.request("clear_kept", { kept: (await computer.kept()).map(({ id, tree }) => ({ id, tree })) });
    let step = 0;
    const disk = each(computer.disk, async (_, __, call) => { if ((step += 1) > n) throw new Error("dead"); return call(); });
    await applyHarnessSkills(7, request, computer.options({ disk }));
    isOver = step <= n;
    await computer.starts(String(request.operation_id));
    const status = await computer.status(String(request.operation_id));
    const left = await computer.kept();
    assert.equal(status?.state === "done", status !== null && left.length === 0 && !await computer.has(`${STORE}/kept/${status.skills[0]!.kept[0]}`), `stopped after ${n}: ${JSON.stringify(status)}`);
    if (left.length > 0) assert.equal((await computer.clear()).state, "done", `after ${n}`);
    assert.deepEqual(await computer.kept(), []);
  }
});

run("what an interrupted operation prepared is counted, and goes only when the person asks", async computer => {
  await computer.write(`${AGENTS}/SKILL.md`, "mine");
  const wanted = { name: "report", apps: ["codex"], ...pack("v1") };
  const agreed = agreedTo(await computer.one("add", wanted));
  await applyHarnessSkills(7, await computer.request("add", { ...wanted, agreed }), computer.options({ disk: when(computer.disk, name => name === "flushFolder" && fs.existsSync(computer.at(`${STORE}/kept`)) && fs.readdirSync(computer.at(`${STORE}/kept`)).some(id => fs.existsSync(computer.at(`${STORE}/kept/${id}/note.json`))), { dies: true }) }));
  await computer.starts();
  const page = async () => (await harnessSkillsKept(undefined, { homes: computer.homes }))!;
  assert.deepEqual([(await page()).kept, (await page()).leftovers?.count], [[], 2], "a new copy, and a note whose copy never came");
  // Things that only look like Clero's.
  await computer.write(`${STORE}/new/${"a".repeat(24)}/${"b".repeat(24)}/SKILL.md`, "not Clero's");
  await computer.write(`${STORE}/kept/${"c".repeat(24)}/note.json`, "{}");
  assert.equal((await computer.one("add", { name: "other", apps: ["codex"], ...pack("v1") })).state, "done");
  assert.equal((await page()).leftovers?.count, 2, "another operation leaves them alone");
  assert.equal((await computer.apply("clear_kept", { leftovers: true })).state, "done");
  assert.deepEqual([(await page()).leftovers, await readdir(computer.at(`${STORE}/new`)), await readdir(computer.at(`${STORE}/kept`)), await computer.read(`${AGENTS}/SKILL.md`)], [undefined, ["a".repeat(24)], ["c".repeat(24)], "mine"]);
});

// The findings of the fifth review

run("1: a file in the place and another one where the old copy goes, right before the move: both stay", async computer => {
  await computer.one("add", { name: "report", apps: ["codex"], ...pack("v1") });
  const disk = when(computer.disk, outOf(computer, AGENTS), { before: async args => {
    await rename(computer.at(AGENTS), computer.at("aside"));
    await writeFile(computer.at(AGENTS), "a file in the place");
    await writeFile(String(args[1]).replace(/\/$/, ""), "a file in the way");
  } });
  const result = await computer.one("update", { name: "report", ...pack("v2") }, { disk });
  assert.notEqual(result.state, "done");
  const all = await texts(computer);
  for (const text of ["a file in the place", "a file in the way"]) assert.ok(all.includes(text), text);
});

run("2: a record that cannot be read is not the same as none: nothing is done in its place until it can be", async computer => {
  for (const how of ["no rights", "broken"] as const) {
    await clean(computer);
    await computer.one("add", { name: "report", apps: ["codex"], ...pack("v1") });
    await computer.write(`${AGENTS}/SKILL.md`, "edited");
    const wanted = { name: "report", ...pack("v2") };
    const agreed = agreedTo(await computer.one("update", wanted));
    await applyHarnessSkills(7, await computer.request("update", { ...wanted, agreed }), computer.options({ disk: when(computer.disk, outOf(computer, AGENTS), { dies: true }) }));
    newProgram();
    const [file] = await records(computer);
    const text = await readFile(file!, "utf8");
    if (how === "broken") await writeFile(file!, text.slice(0, -5));
    else await chmod(file!, 0);
    const add = { name: "report", apps: ["codex"], ...pack("v3"), seen: [] };
    const refused = await computer.one("add", add);
    assert.deepEqual([refused.state, refused.code, await computer.has(AGENTS)], ["refused", "record_unreadable", false], how);
    assert.equal((await computer.one("add", { ...add, name: "other" })).state, "done", "it holds up nothing else");
    await chmod(file!, 0o600);
    await writeFile(file!, text);
    const row = (await computer.row("report"))!;
    assert.equal((await computer.one("put_back", { kept: row.unfinished!.kept })).state, "done");
    assert.equal(await computer.read(`${AGENTS}/SKILL.md`), "edited");
  }
}, { skip: isRoot });

run("2: the list says that something of a skill cannot be read", async computer => {
  await computer.one("add", { name: "report", apps: ["codex"], ...pack("v1") });
  const [file] = await records(computer);
  await writeFile(file!, "{");
  const row = (await computer.row("report"))!;
  assert.deepEqual([row.record_unreadable, row.copies[0]!.clero], [true, null]);
  assert.deepEqual((await computer.apply("remove", { skills: [await computer.removal("report")] })).skills.map(({ state, code }) => [state, code]), [["refused", "record_unreadable"]]);
});

run("3: files that only have the names of Clero's are never taken away, by nothing", async computer => {
  await computer.one("add", { name: "report", apps: ["codex"], ...pack("v1") });
  const mine = `${STORE}/kept/${"d".repeat(24)}`;
  for (const file of ["note.json", "going.json"]) await computer.write(`${mine}/${file}`, `my ${file}`);
  await computer.one("update", { name: "report", ...pack("v2") });
  newProgram();
  await computer.one("update", { name: "report", ...pack("v3") });
  await computer.apply("clear_kept", { leftovers: true }).catch(() => undefined);
  assert.deepEqual([await computer.read(`${mine}/note.json`), await computer.read(`${mine}/going.json`)], ["my note.json", "my going.json"]);
});

run("3: a second name of a kept file is somebody's, and stays", async computer => {
  await computer.write(`${AGENTS}/SKILL.md`, "mine");
  const { kept: [id] } = await computer.remove("report");
  const [files, going] = ["files", "going"].map(name => computer.at(`${STORE}/kept/${id}/${name}`)) as [string, string];
  await rm(files, { recursive: true });
  await writeFile(files, "one file, two names");
  await link(files, going);
  await computer.one("put_back", { kept: [id!], seen: [] });
  assert.equal(await readFile(going, "utf8"), "one file, two names");
});

run("4: a prepared copy that is exchanged right before it goes in is not Clero's, and nothing is told as done", async computer => {
  const disk = when(computer.disk, into(computer, AGENTS), { before: async args => {
    await rename(String(args[0]), computer.at("aside"));
    await mkdir(String(args[0]));
    await writeFile(path.join(String(args[0]), "SKILL.md"), "v1");
  } });
  const result = await computer.one("add", { name: "report", apps: ["codex"], ...pack("v1") }, { disk });
  assert.deepEqual([result.state, (await computer.row("report"))?.copies[0]?.clero ?? null], ["unfinished", null]);
});

run("4: another program's folder with the same files stays where it is, also when it comes in the very instant of the move", async computer => {
  const exchange = async () => {
    await rename(computer.at(AGENTS), computer.at("aside"));
    await computer.write(`${AGENTS}/SKILL.md`, "v1");
  };
  const inode = async () => (await lstat(computer.at(AGENTS))).ino;
  for (const moment of ["while it is prepared", "at the move"] as const) {
    await clean(computer);
    await rm(computer.at("aside"), { recursive: true, force: true });
    await computer.one("add", { name: "report", apps: ["codex"], ...pack("v1") });
    let theirs = 0;
    const act = { before: async () => { await exchange(); theirs = await inode(); } };
    const result = await computer.one("update", { name: "report", ...pack("v2") }, { disk: when(computer.disk, moment === "at the move" ? outOf(computer, AGENTS) : (name, args) => name === "makeFolder" && String(args[0]).includes("/kept/"), act) });
    assert.deepEqual([result.state, result.code], ["unfinished", "changed_meanwhile"], moment);
    assert.deepEqual([await inode(), result.kept, (await computer.row("report"))!.copies[0]!.clero], [theirs, [], null], "the very folder of the other program is still there, and is theirs");
  }
});

run("4: a folder on the way that becomes a link right before the move: nothing is moved through it", async computer => {
  await computer.one("add", { name: "report", apps: ["codex"], ...pack("v1") });
  let isLinked = false;
  await instead("lstat", real => async (location: string, ...rest: []) => {
    // The last look at the old copy: its note is written by now.
    if (!isLinked && String(location) === computer.at(`${AGENTS}/SKILL.md`) && fs.readdirSync(computer.at(`${STORE}/kept`)).length > 0) {
      isLinked = true;
      fs.renameSync(computer.at(".agents/skills"), computer.at("aside"));
      fs.symlinkSync(computer.at("aside"), computer.at(".agents/skills"));
    }
    return real(location, ...rest);
  }, async () => {
    const result = await computer.one("update", { name: "report", ...pack("v2") });
    assert.deepEqual([isLinked, result.state, result.code], [true, "failed", "folder_is_link"]);
  });
  assert.deepEqual(computer.tree("aside/report"), { "": "755 folder", "SKILL.md": "644 v1" });
});

run("5: a copy that is exchanged while its record is written never becomes Clero's again by an error", async computer => {
  for (let nth = 1; nth < 12; nth += 1) {
    await clean(computer);
    await computer.one("add", { name: "report", apps: ["codex"], ...pack("v1") });
    let count = 0;
    const disk = each(computer.disk, async (name, _, call) => {
      if (name === "createFile" && (count += 1) === nth) {
        await rm(computer.at(AGENTS), { recursive: true });
        // Somebody keeps the number of the old folder in use, or it could be given out again.
        await mkdir(computer.at("between"), { recursive: true });
        await computer.write(`${AGENTS}/SKILL.md`, "v1");
        await chmod(computer.at(`${AGENTS}/SKILL.md`), 0o644);
      }
      return call();
    });
    const inode = async () => (await lstat(computer.at(AGENTS))).ino;
    const was = await inode();
    const result = await computer.one("add", { name: "report", apps: ["cursor"], ...pack("v1") }, { disk });
    if (count < nth) break;
    if (await inode() === was || result.state === "done") continue;
    assert.equal(result.state, "unfinished", `exchanged at write ${nth}`);
    const asked = (await computer.apply("remove", { skills: [await computer.removal("report")] })).skills[0]!;
    assert.deepEqual([asked.state, asked.code], ["refused", "not_from_clero"], `exchanged at write ${nth}: nobody takes it away without a question`);
  }
});

run("6: a link whose skill cannot be used any more is no copy that stays", async computer => {
  await computer.write("work/report/SKILL.md", "from my work");
  await computer.link("../../work/report", CLAUDE);
  await computer.write(`${AGENTS}/SKILL.md`, "of Codex");
  const wanted = { name: "report", from: { place: await computer.place("report", "claude") }, apps: ["codex"] };
  const agreed = agreedTo(await computer.one("fill_in", wanted));
  const disk = when(computer.disk, (name, args) => name === "makeFolder" && String(args[0]).includes("/kept/"), { before: () => rm(computer.at("work/report/SKILL.md")) });
  const result = await computer.one("fill_in", { ...wanted, agreed }, { disk });
  assert.deepEqual([result.state, computer.tree(AGENTS)], ["failed", { "": "755 folder", "SKILL.md": "644 of Codex" }]);
});

run("6: nothing to do is not done when the only copy cannot be used", async computer => {
  await computer.write("work/report/SKILL.md", "from my work");
  await computer.link("../../work/report", CLAUDE);
  const wanted = { name: "report", from: { place: await computer.place("report", "claude") }, apps: ["claude-code"] };
  // While the note of the operation is written.
  let count = 0;
  const disk = each(computer.disk, async (name, _, call) => {
    if (name === "createFile" && (count += 1) === 3) await rm(computer.at("work/report/SKILL.md"));
    return call();
  });
  const result = await computer.one("fill_in", wanted, { disk });
  assert.ok(count >= 3);
  assert.notEqual(result.state, "done");
});

run("6: what no app can use does not take the place of a skill that works", async computer => {
  await computer.write(`${AGENTS}/notes.txt`, "only notes");
  const asked = await computer.one("add", { name: "report", apps: ["codex"], ...pack("v1") });
  const { kept } = await computer.one("add", { name: "report", apps: ["codex"], ...pack("v1"), agreed: agreedTo(asked) });
  const refused = await computer.agree("put_back", { kept });
  assert.deepEqual([refused.state, refused.code, await computer.read(`${AGENTS}/SKILL.md`)], ["refused", "not_copyable", "v1"]);
  await computer.remove("report");
  assert.equal((await computer.one("put_back", { kept })).state, "done", "where nothing is lost it returns");
});

run("7: a file that cannot be read for a moment is neither the same nor another one", async computer => {
  const close = () => chmod(computer.at(`${AGENTS}/SKILL.md`), 0);
  const open = () => chmod(computer.at(`${AGENTS}/SKILL.md`), 0o644);
  // The new copy came, and nobody can look at it: then it is only not told as done.
  const first = await computer.one("add", { name: "report", apps: ["codex"], ...pack("v1") }, { disk: when(computer.disk, into(computer, AGENTS), { after: close }) });
  assert.deepEqual([first.state, first.code, first.folders[0]!.now], ["unfinished", "write_failed", "unknown"]);
  await open();
  const again = await computer.one("add", { name: "report", apps: ["codex"], ...pack("v1") });
  assert.deepEqual([again.state, again.folders[0]!.state, (await computer.versions("report")).agents], ["done", "unchanged", "v1"], "without a question: it is just what was asked for");
  // And one that is Clero's stays Clero's, whatever moment it is.
  for (let nth = 1; nth < 12; nth += 1) {
    let count = 0;
    const disk = each(computer.disk, async (name, _, call) => {
      await call();
      if (name === "createFile" && (count += 1) === nth) await close();
    });
    const result = await computer.one("set_apps", { name: "report", apps: nth % 2 ? ["codex", "cursor"] : ["codex"] }, { disk });
    await open();
    assert.equal((await computer.versions("report")).agents, "v1", `closed at write ${nth}: ${JSON.stringify(result)}`);
    assert.equal((await computer.remove("report", { mayBegin: () => false })).code, "stopped", "nothing is asked");
    if (count < nth) break;
  }
}, { skip: isRoot });

run("9: what is told as done is what stands there for whoever asks later, whatever becomes of the note meanwhile", async computer => {
  for (let nth = 1; nth < 40; nth += 1) {
    await clean(computer);
    const request = await computer.request("add", { name: "report", apps: ["codex", "claude-code"], ...pack("v1") });
    let step = 0;
    const disk = each(computer.disk, async (_, __, call) => {
      if ((step += 1) === nth) for (const name of await readdir(computer.at(`${STORE}/operations`)).catch(() => [])) await rm(computer.at(`${STORE}/operations/${name}`));
      return call();
    });
    const answer = await applyHarnessSkills(7, request, computer.options({ disk }));
    if (step < nth) break;
    await computer.starts();
    const later = await computer.status(String(request.operation_id));
    if (later || !["failed", "refused"].includes(answer.state)) assert.equal(later?.state, answer.state, `the note was gone at step ${nth}`);
  }
  // And when it cannot be written any more, it is not told as done.
  await clean(computer);
  let isIn = false;
  const disk = each(computer.disk, async (name, args, call) => {
    if (isIn && String(args[1]).includes("/operations/")) return fail("EIO");
    await call();
    if (into(computer, AGENTS)(name, args)) isIn = true;
  });
  const result = await computer.one("add", { name: "report", apps: ["codex"], ...pack("v1") }, { disk });
  assert.deepEqual([result.state, result.folders[0]!.now, (await computer.row("report"))!.copies[0]!.clero?.changed], ["unfinished", "new", false]);
});

run("10: apps that were only wanted are no choice, in the list and for what comes next", async computer => {
  for (const [die, before] of [[false, true], [true, true], [false, false], [true, false]] as const) {
    await clean(computer);
    if (before) await computer.one("add", { name: "report", apps: ["codex"], ...pack("v1") });
    const change = before ? ["set_apps", { name: "report", apps: ["claude-code"], ...pack("v2") }] as const : ["add", { name: "report", apps: ["claude-code"], ...pack("v2") }] as const;
    const disk = die ? when(computer.disk, (name, args) => name === "makeFolder" && at(computer, args[0], ".claude/skills"), { dies: true })
      : each(computer.disk, (name, args, call) => into(computer, CLAUDE)(name, args) ? fail("EIO") : call());
    const result = await computer.one(change[0], change[1], { disk });
    assert.equal(result.state, die ? "unfinished" : "failed");
    newProgram();
    const row = await computer.row("report");
    assert.deepEqual(row?.chosen_apps, before ? ["codex"] : undefined, JSON.stringify({ die, before }));
    assert.equal(row?.unfinished !== undefined, die);
    if (!before) continue;
    // One more app: the choice is the old one and this, and not Claude Code.
    await computer.agree("add", { name: "report", apps: ["cursor"], ...pack("v3") });
    assert.deepEqual((await computer.row("report"))!.chosen_apps, ["codex", "cursor"]);
  }
});

run("11: a removal is not done while something is in the place again", async computer => {
  await computer.one("add", { name: "report", apps: ["codex"], ...pack("v1") });
  const disk = when(computer.disk, outOf(computer, AGENTS), { after: () => computer.write(`${AGENTS}/SKILL.md`, "made again") });
  const request = await computer.request("remove", { skills: [await computer.removal("report")] });
  const answer = await applyHarnessSkills(7, request, computer.options({ disk }));
  assert.deepEqual([answer.state, answer.skills[0]!.folders[0]!.now], ["unfinished", "other"]);
  newProgram();
  assert.equal((await computer.status(String(request.operation_id)))!.state, "unfinished");
  assert.deepEqual([await computer.read(`${AGENTS}/SKILL.md`), (await computer.row("report"))!.copies[0]!.clero], ["made again", null]);
});

run("12: a setting that cannot be looked at now could lead into Clero's folder: nothing is opened or written", async computer => {
  await mkdir(computer.at(STORE), { recursive: true });
  await symlink(computer.at(`${STORE}/kept`), computer.at("linked"));
  const old = computer.tree(".");
  await instead("lstat", real => async (location: string, ...rest: []) => {
    if (String(location) === computer.at("linked")) throw Object.assign(new Error("invented"), { code: "EIO" });
    return real(location, ...rest);
  }, async () => {
    const result = await computer.one("add", { name: "report", apps: ["claude-code"], seen: [], ...pack("v1") });
    assert.deepEqual([result.state, result.code], ["failed", "write_failed"]);
  });
  assert.deepEqual(computer.tree("."), old);
}, { variables: home => ({ CODEX_HOME: path.join(home, "linked") }) });

