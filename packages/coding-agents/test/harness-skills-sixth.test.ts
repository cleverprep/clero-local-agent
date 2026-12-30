import assert from "node:assert/strict";
import fs from "node:fs";
import { chmod, mkdir, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import test, { after, before } from "node:test";
import type { HarnessSkillsOperation } from "@clero-local-agent/protocol";
import { applyHarnessSkills } from "../src/harness-skills/apply.ts";
import type { SkillDisk } from "../src/harness-skills/disk.ts";
import { harnessSkillsKept } from "../src/harness-skills/kept.ts";
import { agreedTo, Computer, each, fail, isRoot, isWindows, newProgram, PackageServer, withComputer, type DiskCall } from "./harness-skills-home.ts";

/*
 * The findings of the sixth review, by their numbers. Each failed before it was
 * fixed. What the program that changes the disk promises is tested by itself in
 * harness-skills-native.test.ts.
 */

const server = new PackageServer();
before(() => server.start());
after(() => server.stop());
const run = (name: string, body: (computer: Computer) => Promise<void>, skip = false) => test(name, { skip: isWindows || skip }, () => withComputer(server, body));

const [AGENTS, CLAUDE, CURSOR] = [".agents/skills/report", ".claude/skills/report", ".cursor/skills/report"] as const;
const STORE = ".clero/skills";
const pack = (version: string, text = version) => server.pack(version, { "SKILL.md": text });

type When = (name: DiskCall, args: unknown[]) => boolean;
const at = (computer: Computer, value: unknown, place: string) => String(value).replace(/\/$/, "") === computer.at(place);
const into = (computer: Computer, place: string): When => (name, args) => name === "move" && at(computer, args[1], place);
const outOf = (computer: Computer, place: string): When => (name, args) => name === "move" && at(computer, args[0], place);
/** Once, at the first call that fits: something before it, something after it, or the end of the program right after it. */
function when(disk: SkillDisk, fits: When, { before: early, after: late, dies }: { before?: (args: unknown[]) => Promise<unknown>; after?: (args: unknown[]) => Promise<unknown>; dies?: boolean }): SkillDisk {
  let state: "waiting" | "met" | "dead" = "waiting";
  return each(disk, async (name, args, call) => {
    if (state === "dead") throw new Error("dead");
    const isNow = state === "waiting" && fits(name, args);
    if (isNow) {
      state = "met";
      await early?.(args);
    }
    await call();
    if (isNow) await late?.(args);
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
const clean = async (computer: Computer) => { for (const folder of [".clero", ".agents", ".claude", ".cursor", "aside"]) await rm(computer.at(folder), { recursive: true, force: true }); };
const page = async (computer: Computer) => (await harnessSkillsKept(undefined, { homes: computer.homes }))!;
/** An update of one place, that ends right after the old copy left it. */
async function stopped(computer: Computer, version: string, place: string = AGENTS): Promise<HarnessSkillsOperation> {
  const wanted = { name: "report", ...pack(version) };
  const agreed = agreedTo(await computer.one("update", wanted, { mayBegin: () => false }));
  const operation = await computer.apply("update", { ...wanted, agreed }, { disk: when(computer.disk, outOf(computer, place), { dies: true }) });
  newProgram();
  return operation;
}
async function instead(name: "lstat", other: (real: typeof fs.promises.lstat) => unknown, act: () => Promise<unknown>): Promise<void> {
  const real = fs.promises[name];
  (fs.promises as unknown as Record<string, unknown>)[name] = other(real);
  syncBuiltinESMExports();
  try {
    await act();
  } finally {
    fs.promises[name] = real;
    syncBuiltinESMExports();
  }
}

run("1: a kept copy that is a single file by now replaces nothing", async computer => {
  await computer.write(`${AGENTS}/SKILL.md`, "mine");
  const { kept: [id] } = await computer.remove("report");
  await rm(computer.at(`${STORE}/kept/${id}/files`), { recursive: true });
  await computer.write(`${STORE}/kept/${id}/files`, "a file");
  const result = await computer.one("put_back", { kept: [id!], seen: [] }, { disk: when(computer.disk, into(computer, AGENTS), { before: () => writeFile(computer.at(AGENTS), "made just now") }) });
  assert.notEqual(result.state, "done");
  if (await computer.has(AGENTS)) assert.equal(await computer.read(AGENTS), "made just now");
  // Nor does it go where nothing is: it is no skill.
  await rm(computer.at(AGENTS), { force: true });
  const refused = await computer.one("put_back", { kept: [id!], seen: [] });
  assert.deepEqual([refused.state, refused.code, await computer.has(AGENTS)], ["refused", "not_copyable", false]);
});

run("2: clearing never leaves the copy, also when a folder in it becomes a link meanwhile", async computer => {
  for (const file of ["docs/a.md", "docs/b.md", "docs/c.md"]) for (const root of [AGENTS, "outside"]) await computer.write(`${root}/${file}`, "the same words");
  await computer.write(`${AGENTS}/SKILL.md`, "mine");
  const { kept: [id] } = await computer.remove("report");
  const docs = computer.at(`${STORE}/kept/${id}/files/docs`);
  let left = 0;
  const disk = when(computer.disk, (name, args) => name === "removeFile" && String(args[0]).startsWith(docs), { after: async () => {
    left = (await readdir(docs)).length;
    await rename(docs, computer.at("aside"));
    await symlink(computer.at("outside/docs"), docs);
  } });
  const answer = await computer.clear([id!], { disk });
  assert.equal(left, 2, "one of three was gone");
  assert.deepEqual([answer.skills[0]!.state, answer.skills[0]!.kept], ["unfinished", [id]]);
  assert.equal((await readdir(computer.at("outside/docs"))).length, 3);
});

run("3: once the old copy left, what was prepared stays until the person asks for it to go", async computer => {
  await computer.one("add", { name: "report", apps: ["codex"], ...pack("v1") });
  const disk = each(computer.disk, (name, args, call) => into(computer, AGENTS)(name, args) ? fail("EIO") : call());
  assert.equal((await computer.one("update", { name: "report", ...pack("v2", "the new one") }, { disk })).state, "unfinished");
  assert.ok((await texts(computer)).includes("the new one"));
  assert.equal((await page(computer)).leftovers?.count, 1);
  assert.equal((await computer.apply("clear_kept", { leftovers: true })).state, "done");
  assert.deepEqual([(await texts(computer)).includes("the new one"), await readdir(computer.at(`${STORE}/new`))], [false, []]);
});

run("3: somebody's folder in the place of what was prepared is not deleted, and no file that came first", async computer => {
  const swap = when(computer.disk, into(computer, AGENTS), { before: async args => {
    await rename(String(args[0]), computer.at("aside"));
    await computer.write(path.relative(computer.home, `${String(args[0])}/theirs.md`), "somebody's");
    throw Object.assign(new Error("invented"), { code: "EIO" });
  } });
  await computer.one("add", { name: "report", apps: ["codex"], ...pack("v1") }, { disk: swap });
  assert.ok((await texts(computer)).includes("somebody's"));

  await clean(computer);
  let count = 0;
  const first = each(computer.disk, async (name, args, call) => {
    // The third file of the operation: a record, whose name somebody took just before.
    if (name === "createFile" && String(args[0]).includes("/new/") && (count += 1) === 3) await writeFile(String(args[0]), "was here first");
    return call();
  });
  await computer.one("add", { name: "report", apps: ["codex"], ...pack("v1") }, { disk: first });
  assert.ok(count >= 3 && (await texts(computer)).includes("was here first"));
});

run("3: a mark that is not whole proves nothing", async computer => {
  await computer.one("add", { name: "report", apps: ["codex"], ...pack("v1") });
  const id = "a".repeat(24);
  await computer.write(`${STORE}/new/${id}/made.json`, "{");
  await computer.write(`${STORE}/new/${"b".repeat(24)}/made.json`, "{");
  await computer.write(`${STORE}/new/${id}/${"c".repeat(24)}/mine.md`, "somebody's");
  await computer.apply("clear_kept", { leftovers: true });
  assert.deepEqual([await computer.read(`${STORE}/new/${id}/${"c".repeat(24)}/mine.md`), await computer.read(`${STORE}/new/${"b".repeat(24)}/made.json`)], ["somebody's", "{"]);
});

run("3: a prepared copy goes only while it is what its list says: with something of somebody in it, all of it stays", async computer => {
  const disk = each(computer.disk, (name, args, call) => into(computer, AGENTS)(name, args) ? fail("EIO") : call());
  for (const change of ["more", "other words"] as const) {
    await clean(computer);
    await computer.one("add", { name: "report", apps: ["codex"], ...pack("v1") });
    await computer.one("update", { name: "report", ...pack("v2", "the new one") }, { disk });
    const file = (await readdir(computer.at(`${STORE}/new`), { recursive: true })).find(name => name.endsWith("/SKILL.md"))!;
    const theirs = change === "more" ? path.join(path.dirname(file), "mine.md") : file;
    await computer.write(`${STORE}/new/${theirs}`, "somebody's");
    const answer = await computer.apply("clear_kept", { leftovers: true });
    assert.deepEqual([answer.state, answer.skills[0]!.id, await computer.read(`${STORE}/new/${theirs}`)], ["unfinished", "leftovers", "somebody's"], change);
  }
});

run("3: what was emptied because it could not be written whole goes with the rest", async computer => {
  await computer.write(`${AGENTS}/SKILL.md`, "mine");
  const { kept: [id] } = await computer.remove("report");
  // Somebody writes into the kept copy just while it is copied, and the program ends.
  const disk = when(computer.disk, name => name === "copyFile", { before: () => writeFile(computer.at(`${STORE}/kept/${id}/files/SKILL.md`), "written meanwhile") });
  let isOver = false;
  await computer.one("put_back", { kept: [id!] }, { disk: each(disk, async (name, _, call) => {
    if (isOver) throw new Error("dead");
    await call().finally(() => { isOver ||= name === "copyFile"; });
  }) });
  assert.equal((await page(computer)).leftovers?.count, 1);
  assert.equal((await computer.apply("clear_kept", { leftovers: true })).state, "done");
  assert.deepEqual([await readdir(computer.at(`${STORE}/new`)), await computer.read(`${STORE}/kept/${id}/files/SKILL.md`)], [[], "written meanwhile"]);
});

run("4: through a second interruption the place still knows the copy that left it first", async computer => {
  await computer.one("add", { name: "report", apps: ["codex", "claude-code"], ...pack("v1") });
  await computer.write(`${AGENTS}/SKILL.md`, "edited");
  const first = await stopped(computer, "v2");
  const [mine] = first.skills[0]!.kept;
  // Asked again, and it ends again, before the new copy came.
  const wanted = { name: "report", ...pack("v2") };
  await computer.apply("update", wanted, { disk: when(computer.disk, (name, args) => name === "move" && String(args[0]).includes("/new/") && at(computer, args[1], AGENTS), { before: async () => { throw new Error("dead"); } }) });
  newProgram();
  const again = await computer.request("update", wanted);
  await applyHarnessSkills(7, again, computer.options({ disk: when(computer.disk, name => name === "makeFolder", { dies: true }) }));
  newProgram();
  const row = (await computer.row("report"))!;
  assert.ok(row.unfinished?.kept?.includes(mine!), JSON.stringify(row.unfinished));
  assert.equal((await page(computer)).kept.find(copy => copy.id === mine)!.unfinished, true);
  assert.equal((await computer.one("put_back", { kept: [mine!] })).state, "done");
  assert.deepEqual([await computer.read(`${AGENTS}/SKILL.md`), await computer.read(`${CLAUDE}/SKILL.md`)], ["edited", "v2"], "it returns to its own place, and only there");
});

run("4: the same when the second one took another copy away", async computer => {
  await computer.one("add", { name: "report", apps: ["codex", "claude-code"], ...pack("v1") });
  await computer.write(`${AGENTS}/SKILL.md`, "edited");
  const [mine] = (await stopped(computer, "v2")).skills[0]!.kept;
  await computer.write(`${AGENTS}/SKILL.md`, "written since");
  const [second] = (await stopped(computer, "v3")).skills[0]!.kept;
  assert.deepEqual((await computer.row("report"))!.unfinished!.kept, [mine, second]);
  assert.equal((await computer.one("put_back", { kept: [mine!] })).state, "done");
  assert.deepEqual([await computer.read(`${AGENTS}/SKILL.md`), (await computer.row("report"))!.unfinished], ["edited", undefined]);
});

run("5: a removal is told as done only while nothing is there, by the same program too", async computer => {
  await computer.one("add", { name: "report", apps: ["codex"], ...pack("v1") });
  const request = await computer.request("remove", { skills: [await computer.removal("report")] });
  assert.equal((await applyHarnessSkills(7, request, computer.options())).state, "done");
  await computer.write(`${AGENTS}/SKILL.md`, "made again");
  assert.equal((await computer.status(String(request.operation_id)))!.state, "unfinished");
  assert.equal((await applyHarnessSkills(7, request, computer.options())).state, "unfinished");
});

run("5: a removal of what an interrupted operation took away already holds to that too", async computer => {
  for (const moment of ["meanwhile", "later"] as const) {
    await clean(computer);
    await computer.one("add", { name: "report", apps: ["codex"], ...pack("v1") });
    await stopped(computer, "v2");
    const request = await computer.request("remove", { skills: [await computer.removal("report")] });
    const again = () => computer.write(`${AGENTS}/SKILL.md`, "made again");
    const disk = when(computer.disk, (name, args) => ["removeFile", "exchange"].includes(name) && String(args.at(name === "removeFile" ? 0 : 1)).includes("/places/"), { before: again });
    const answer = await applyHarnessSkills(7, request, computer.options(moment === "meanwhile" ? { disk } : {}));
    if (moment === "later") {
      assert.equal(answer.state, "done");
      await again();
    } else assert.notEqual(answer.state, "done");
    newProgram();
    assert.notEqual((await computer.status(String(request.operation_id)))!.state, "done", moment);
  }
});

run("6: a link that is to stay counts only while an app can use what it leads to", async computer => {
  await computer.write("work/report/SKILL.md", "the one I want");
  await computer.link("../../work/report", CLAUDE);
  await computer.write(`${CURSOR}/SKILL.md`, "the one I want");
  await computer.write(`${AGENTS}/SKILL.md`, "of Codex");
  const wanted = { name: "report", from: { place: await computer.place("report", "cursor") }, apps: ["codex", "claude-code"] };
  const agreed = agreedTo(await computer.one("fill_in", wanted));
  const act = { before: () => rm(computer.at("work/report/SKILL.md")) };
  const early = await computer.one("fill_in", { ...wanted, agreed }, { disk: when(computer.disk, (name, args) => name === "makeFolder" && String(args[0]).includes("/kept/"), act) });
  assert.deepEqual([early.state === "done", await computer.read(`${AGENTS}/SKILL.md`)], [false, "of Codex"], "nothing leaves for it");
  await computer.write("work/report/SKILL.md", "the one I want");
  const late = await computer.one("fill_in", { ...wanted, agreed }, { disk: when(computer.disk, into(computer, AGENTS), act) });
  assert.notEqual(late.state, "done", "and at the end it has to be there");
});

run("7: a note of a kept copy that cannot be read for a moment ends nothing", async computer => {
  await computer.one("add", { name: "report", apps: ["codex", "claude-code"], ...pack("v1") });
  await computer.write(`${AGENTS}/SKILL.md`, "edited");
  const [mine] = (await stopped(computer, "v2")).skills[0]!.kept;
  const note = computer.at(`${STORE}/kept/${mine}/note.json`);
  await chmod(note, 0);
  // Another operation, which says nothing of that place.
  assert.equal((await computer.one("set_apps", { name: "report", apps: ["claude-code"], ...pack("v3") })).state, "done");
  await chmod(note, 0o600);
  assert.deepEqual((await computer.row("report"))!.unfinished?.kept, [mine]);
}, isRoot);

run("7: a copy is told as cleared only when its files are surely gone", async computer => {
  await computer.write(`${AGENTS}/SKILL.md`, "mine");
  const { kept: [id] } = await computer.remove("report");
  const request = await computer.request("clear_kept", { kept: (await computer.kept()).map(({ id: copy, tree }) => ({ id: copy, tree })) });
  await applyHarnessSkills(7, request, computer.options({ disk: each(computer.disk, (name, _, call) => name === "removeFile" ? Promise.reject(new Error("dead")) : call()) }));
  newProgram();
  await chmod(computer.at(`${STORE}/kept/${id}/note.json`), 0);
  assert.notEqual((await computer.status(String(request.operation_id)))?.state, "done");
}, isRoot);

run("8: a kept copy is not cleared while nobody can read what its place says about it", async computer => {
  await computer.one("add", { name: "report", apps: ["codex"], ...pack("v1") });
  await computer.write(`${AGENTS}/SKILL.md`, "edited");
  const [mine] = (await stopped(computer, "v2")).skills[0]!.kept;
  const [record] = (await readdir(computer.at(`${STORE}/places`))).map(name => computer.at(`${STORE}/places/${name}`));
  await chmod(record!, 0);
  const refused = (await computer.clear([mine!])).skills[0]!;
  await chmod(record!, 0o600);
  assert.deepEqual([refused.state, refused.code, (await computer.kept()).length], ["refused", "record_unreadable", 1]);
  // And with it: it says that the person may miss this one.
  assert.deepEqual((await computer.clear([mine!])).skills.map(({ state, code }) => [state, code]), [["refused", "kept_needed"]]);
  await computer.one("keep_as_is", { name: "report" });
  assert.equal((await computer.clear([mine!])).state, "done");
}, isRoot);

run("8: whose the computer is, is asked before each single deletion, and a part that is left is told with its id", async computer => {
  for (const file of ["SKILL.md", "a.md", "b.md"]) await computer.write(`${AGENTS}/${file}`, `mine ${file}`);
  const { kept: [id] } = await computer.remove("report");
  const isKeptFile: When = (name, args) => name === "removeFile" && String(args[0]).includes("/files/");
  let isTheirs = true;
  const disk = when(computer.disk, isKeptFile, { after: async () => { isTheirs = false; } });
  const one = (await computer.clear([id!], { disk, mayBegin: () => isTheirs })).skills[0]!;
  assert.deepEqual([one.state, one.code, one.kept, Object.keys(computer.tree(`${STORE}/kept/${id}/files`)!).length], ["unfinished", "stopped", [id], 3]);
  // Before the first one: then nothing goes at all.
  const none = (await computer.clear([id!], { mayBegin: () => false })).skills[0]!;
  assert.deepEqual([none.state, none.code, Object.keys(computer.tree(`${STORE}/kept/${id}/files`)!).length], ["failed", "stopped", 3]);
  const stop = new AbortController();
  const two = (await computer.clear([id!], { stop: stop.signal, disk: when(computer.disk, isKeptFile, { after: async () => { stop.abort(); } }) })).skills[0]!;
  assert.deepEqual([two.state, two.kept], ["unfinished", [id]]);
});

run("9: a decision about one interruption is not taken for another one", async computer => {
  await computer.one("add", { name: "report", apps: ["codex"], ...pack("v1") });
  await stopped(computer, "v2");
  const shown = (await computer.row("report"))!.unfinished!;
  assert.equal(shown.operations?.length, 1);
  await computer.write(`${AGENTS}/SKILL.md`, "written since");
  await stopped(computer, "v3");
  const seen = await computer.seen("report");
  const stale = await computer.one("keep_as_is", { name: "report", operations: shown.operations, seen });
  assert.deepEqual([stale.state, stale.code, (await computer.row("report"))!.unfinished !== undefined], ["refused", "changed_meanwhile", true]);
  await assert.rejects(computer.apply("keep_as_is", { name: "report", operations: undefined, seen }), "without saying which it is about it is no request");
});

run("9: a kept copy goes back only as the person saw it", async computer => {
  await computer.write(`${AGENTS}/SKILL.md`, "mine");
  const { kept: [id] } = await computer.remove("report");
  const [shown] = await computer.kept();
  await computer.write(`${STORE}/kept/${id}/files/SKILL.md`, "written since");
  const stale = await computer.one("put_back", { kept: [{ id, tree: shown!.tree }], seen: [] });
  assert.deepEqual([stale.state, stale.code, await computer.has(AGENTS)], ["refused", "changed_meanwhile", false]);
  assert.equal((await computer.one("put_back", { kept: [id!] })).state, "done");
});

run("9: after a new start the list has all that is needed to ask again", async computer => {
  await computer.one("add", { name: "report", apps: ["codex"], ...pack("v1") });
  const { operation_id } = await stopped(computer, "v2");
  const [place] = (await computer.row("report"))!.unfinished!.places;
  const [kept] = await computer.kept();
  assert.deepEqual(place, { folder: "agents", operation_id, action: "update", apps: ["codex"], source: { skill: { organization_id: 12, skill_id: "481", version_id: "v2" }, from: null, kept: null }, kept: [kept!.id] });
});

run("10: what is done and could not be noted stays open in the list, and its copy is not cleared", async computer => {
  await computer.one("add", { name: "report", apps: ["codex"], ...pack("v1") });
  let isIn = false;
  const disk = each(computer.disk, async (name, args, call) => {
    if (isIn && String(args[1]).includes("/operations/")) return fail("EIO");
    await call();
    if (into(computer, AGENTS)(name, args)) isIn = true;
  });
  const operation = await computer.apply("update", { name: "report", ...pack("v2") }, { disk });
  newProgram();
  const [row, [kept]] = [(await computer.row("report"))!, await computer.kept()];
  assert.deepEqual([operation.state, row.unfinished?.action, row.unfinished?.kept, kept!.unfinished], ["unfinished", "update", [kept!.id], true]);
  assert.equal((await computer.clear([kept!.id])).skills[0]!.code, "kept_needed");
});

run("10: the same for a removal that ends right after its record went", async computer => {
  await computer.one("add", { name: "report", apps: ["codex"], ...pack("v1") });
  let isOut = false;
  let isOver = false;
  const disk = each(computer.disk, async (name, args, call) => {
    if (isOver) throw new Error("dead");
    await call();
    if (outOf(computer, AGENTS)(name, args)) isOut = true;
    // The last thing that is written about the place before the note of the operation.
    else if (isOut && (name === "exchange" || name === "removeFile") && String(name === "exchange" ? args[1] : args[0]).includes("/places/") && (await readFile(computer.at(`${STORE}/places/${(await readdir(computer.at(`${STORE}/places`)))[0] ?? ""}`), "utf8").catch(() => "")).includes('"state":"begun"') === false) isOver = true;
  });
  const operation = await computer.apply("remove", { skills: [await computer.removal("report")] }, { disk });
  newProgram();
  assert.notEqual(operation.state, "done");
  assert.equal((await computer.row("report"))?.unfinished?.action, "remove");
});

run("11: what one skill of several comes to takes nothing from the others", async computer => {
  await computer.write(".agents/skills/hand/SKILL.md", "by hand");
  await computer.link("../../.agents/skills/hand", ".claude/skills/short");
  const asked = await computer.apply("remove", { skills: [await computer.removal("short"), await computer.removal("hand")] });
  const skills = [await computer.removal("short", agreedTo(asked.skills[0]!)), await computer.removal("hand", agreedTo(asked.skills[1]!))];
  let isGone = false;
  const disk = when(computer.disk, (name, args) => String(args[0]) === computer.at(".claude/skills/short"), { after: async () => { isGone = true; } });
  let answer!: HarnessSkillsOperation;
  await instead("lstat", real => async (location: string, ...rest: []) => {
    if (isGone && String(location) === computer.at(".claude/skills/short")) throw Object.assign(new Error("invented"), { code: "EIO" });
    return real(location, ...rest);
  }, async () => { answer = await computer.apply("remove", { skills }, { disk }); });
  assert.deepEqual([answer.skills[0]!.state, answer.skills[1]!.state], ["done", "failed"]);
  assert.deepEqual([await computer.has(".claude/skills/short"), await computer.has(".agents/skills/hand")], [false, true]);
});

run("12: room among the kept copies is counted by what takes it up, and can be made when no list shows a copy", async computer => {
  await computer.one("add", { name: "report", apps: ["codex"], ...pack("v1") });
  for (let index = 0; index < 5_000; index += 1) fs.mkdirSync(computer.at(`${STORE}/kept/${index.toString(16).padStart(24, "0")}`));
  const refused = (await computer.apply("remove", { skills: [await computer.removal("report")] })).skills[0]!;
  const list = await computer.list();
  assert.deepEqual([refused.code, list.kept_count, list.kept_slots], ["kept_full", 0, { used: 5_000, limit: 5_000 }]);
  assert.equal((await page(computer)).leftovers?.count, 5_000);
  assert.equal((await computer.apply("clear_kept", { leftovers: true })).state, "done");
  assert.equal((await computer.remove("report")).state, "done");
});

run("13: a list that did not read all that Clero wrote down says so", async computer => {
  await computer.one("add", { name: "report", apps: ["codex"], ...pack("v1") });
  assert.equal((await computer.list()).complete, true);
  for (let index = 0; index < 5_001; index += 1) fs.writeFileSync(computer.at(`${STORE}/places/${index.toString(16).padStart(24, "0")}.json`), "{}");
  assert.equal((await computer.list()).complete, false);
});

for (const how of ["replaced", "written into"]) {
  run(`14: a record that somebody else ${how === "replaced" ? "replaced" : "wrote into"} meanwhile is not replaced`, async computer => {
    await computer.one("add", { name: "report", apps: ["codex"], ...pack("v1") });
    const [name] = await readdir(computer.at(`${STORE}/places`));
    const record = computer.at(`${STORE}/places/${name}`);
    const theirs = (await readFile(record, "utf8")).replace("codex", "cursor");
    const disk = when(computer.disk, (call, args) => ["move", "exchange"].includes(call) && args[1] === record, { before: async () => {
      if (how === "replaced") {
        await rm(record);
        await mkdir(computer.at("between"));
      }
      await writeFile(record, theirs);
    } });
    const result = await computer.one("update", { name: "report", ...pack("v2") }, { disk });
    assert.deepEqual([result.state === "done", await readFile(record, "utf8"), await computer.read(`${AGENTS}/SKILL.md`)], [false, theirs, "v1"]);
    await computer.apply("clear_kept", { kept: [], leftovers: true });
    assert.equal(await readFile(record, "utf8"), theirs);
  });
}
