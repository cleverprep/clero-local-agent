import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import test, { after, before } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import type { HarnessSkillsOperation } from "@clero-local-agent/protocol";
import { applyHarnessSkills } from "../src/harness-skills/apply.ts";
import { DiskError, type SkillDisk } from "../src/harness-skills/disk.ts";
import { harnessSkillsKept } from "../src/harness-skills/kept.ts";
import { agreedTo, assertNoViolations, Computer, each, fail, isWindows, newProgram, PackageServer, testDisk, unflushed, withComputer, type DiskCall } from "./harness-skills-home.ts";

/*
 * The findings of the seventh review, by their numbers. Each failed before it
 * was fixed. What of them is in the program that changes the disk is tested
 * there too, by `cargo test`.
 */

const server = new PackageServer();
before(() => server.start());
after(() => server.stop());
const run = (name: string, body: (computer: Computer) => Promise<void>, skip = false) => test(name, { skip: isWindows || skip }, () => withComputer(server, body));

const [AGENTS, CLAUDE] = [".agents/skills/report", ".claude/skills/report"] as const;
const STORE = ".clero/skills";
const pack = (version: string, text = version) => server.pack(version, { "SKILL.md": text });
const page = async (computer: Computer) => (await harnessSkillsKept(undefined, { homes: computer.homes }))!;
const isInto = (part: string) => (name: DiskCall, args: unknown[]) => ["move", "exchange"].includes(name) && String(args[1]).includes(part);
const recordsIn = async (computer: Computer) => (await readdir(computer.at(`${STORE}/places`))).map(name => computer.at(`${STORE}/places/${name}`));
const textsBelow = async (folder: string) => {
  const files = (await readdir(folder, { recursive: true, withFileTypes: true })).filter(entry => entry.isFile());
  return Promise.all(files.map(file => readFile(path.join(file.parentPath, file.name), "utf8")));
};

// 1

for (const [what, theirs, wanted] of [["capitals", "Report", "report"], ["accents", "re\u0301sume\u0301", "r\u00e9sum\u00e9"]] as const) {
  run(`1: a copy that is missed under another spelling (${what}) is not cleared, and comes back`, async computer => {
    // A name with accents never comes from the catalog, only from a copy of the person's.
    let older: string | undefined;
    if (what === "accents") {
      await computer.write(`.agents/skills/${wanted}/SKILL.md`, "older");
      [older] = (await computer.remove(wanted)).kept;
    }
    await computer.write(`.agents/skills/${theirs}/SKILL.md`, "mine");
    // The page sends what the list shows: the row of the person's copy has the other spelling.
    const seen = await computer.seen(theirs);
    const request = (agreed: ReturnType<typeof agreedTo>) => older ? computer.request("put_back", { kept: [older], seen, agreed }) : computer.request("add", { name: wanted, apps: ["codex"], ...pack("v1"), seen, agreed });
    const asked = await applyHarnessSkills(7, await request([]), computer.options());
    const disk = each(computer.disk, async (name, args, call) => name === "move" && String(args[0]).includes("/new/") && String(args[1]).startsWith(computer.at(".agents/")) ? fail("EIO") : call());
    const { skills: [result] } = await applyHarnessSkills(7, await request(agreedTo(asked.skills[0]!)), computer.options({ disk }));
    assert.equal(result!.state, "unfinished", JSON.stringify(result));
    newProgram();
    const copy = (await computer.kept()).find(item => item.id !== older)!;
    assert.equal(copy.unfinished, true);
    const cleared = await computer.clear([copy.id]);
    assert.deepEqual([cleared.state, cleared.skills[0]!.code], ["refused", "kept_needed"]);
    assert.equal(await computer.read(`${STORE}/kept/${copy.id}/files/SKILL.md`), "mine");
    // What the row says is what a page sends.
    const row = (await computer.list()).skills.find(item => item.unfinished)!;
    assert.deepEqual(row.unfinished!.kept, [copy.id]);
    const back = await computer.one("put_back", { kept: [copy.id], seen: [], operations: row.unfinished!.operations });
    assert.equal(back.state, "done", JSON.stringify(back));
    assert.deepEqual(await readdir(computer.at(".agents/skills")), [theirs]);
    assert.equal(await computer.read(`.agents/skills/${theirs}/SKILL.md`), "mine");
    assert.ok(!(await computer.list()).skills.some(item => item.unfinished), "nothing waits any more");
    assert.equal((await computer.clear()).state, "done");
  });
}

// 2

/** At the moment of the n-th change of the record, and not before. */
const atRecord = (computer: Computer, turn: number, act: (record: string) => Promise<unknown>, isAfter = false): SkillDisk => {
  let count = 0;
  return each(computer.disk, async (name, args, call) => {
    const isNow = name === "exchange" && isInto("/places/")(name, args) && ++count === turn;
    if (isNow && !isAfter) await act(String(args[1]));
    await call();
    if (isNow && isAfter) await act(String(args[0]));
  });
};

for (let turn = 1; turn <= 4; turn += 1) {
  for (const when of ["before", "after"] as const) {
    run(`2: what somebody writes into the record right ${when} its exchange number ${turn} is not lost, and is told`, async computer => {
      await computer.one("add", { name: "report", apps: ["codex"], ...pack("v1") });
      let theirs: string | null = null;
      const disk = atRecord(computer, turn, async record => {
        // Into the same file, so that it stays the same one.
        theirs = `${(await readFile(record, "utf8")).trimEnd().replace(/\}$/, "")},"somebody":"wrote this"}\n`;
        await writeFile(record, theirs);
      }, when === "after");
      const result = await computer.one("update", { name: "report", ...pack("v2") }, { disk });
      if (theirs === null) return assert.ok(turn > 2, "there are fewer exchanges than that");
      assert.notEqual(result.state, "done", JSON.stringify(result));
      newProgram();
      const left = await computer.apply("clear_kept", { kept: [], leftovers: true });
      assert.ok((await textsBelow(computer.at(STORE))).includes(theirs), `${left.state}: their words are gone`);
    });
  }
}

run("2: a copy of an older record among what was prepared is not taken for something of Clero's", async computer => {
  await computer.one("add", { name: "report", apps: ["codex"], ...pack("v1") });
  const [record] = await recordsIn(computer);
  // An interrupted operation, and in its folder a record that is valid, but not the one its name says.
  const dead = each(computer.disk, async (name, args, call) => { await call(); if (isInto("/places/")(name, args)) throw new Error("dead"); });
  const isDead = { now: false };
  await computer.apply("update", { name: "report", ...pack("v2") }, { disk: each(dead, async (_, __, call) => { if (isDead.now) throw new Error("dead"); await call().catch(error => { isDead.now = true; throw error; }); }) });
  newProgram();
  const [folder] = await readdir(computer.at(`${STORE}/new`));
  const file = computer.at(`${STORE}/new/${folder}/${"a".repeat(24)}.${"b".repeat(24)}.json`);
  await writeFile(file, await readFile(record!, "utf8"), { mode: 0o600 });
  assert.equal((await computer.apply("clear_kept", { kept: [], leftovers: true })).state, "unfinished");
  assert.ok(fs.existsSync(file));
});

run("2: what an interruption leaves between the exchange and the end of the old record is proven by its name, and goes", async computer => {
  await computer.one("add", { name: "report", apps: ["codex"], ...pack("v1") });
  let isDead = false;
  await computer.apply("update", { name: "report", ...pack("v2") }, { disk: each(computer.disk, async (name, args, call) => {
    if (isDead) throw new Error("dead");
    await call();
    if (name === "exchange" && isInto("/places/")(name, args)) isDead = true;
  }) });
  newProgram();
  assert.equal((await page(computer)).leftovers!.count > 0, true);
  assert.equal((await computer.apply("clear_kept", { kept: [], leftovers: true })).state, "done");
  assert.equal((await page(computer)).leftovers, undefined);
});

// 3

/** The change takes place, and what comes back is that it could not be flushed. */
const unsure = (disk: SkillDisk, fits: (name: DiskCall, args: unknown[]) => boolean, isFolderBroken: boolean) => {
  const seen = { times: 0 };
  return { seen, disk: each(disk, async (name, args, call) => {
    if (isFolderBroken && name === "flushFolder" && seen.times > 0) return Promise.reject(new DiskError("EIO"));
    await call();
    if (["move", "exchange"].includes(name) && fits(name, args)) {
      seen.times += 1;
      throw new DiskError("EIO", (args[2] as { id: string }).id);
    }
  }) };
};

const PLACES: Record<string, (name: DiskCall, args: unknown[]) => boolean> = {
  "a record": isInto("/places/"),
  "the note of the operation": (name, args) => name === "exchange" && isInto("/operations/")(name, args),
  "what leaves": isInto("/kept/"),
  "what comes": isInto("/.agents/skills/")
};
for (const [what, fits] of Object.entries(PLACES)) {
  run(`3: ${what} that is there, but cannot be flushed, is not told as done`, async computer => {
    await computer.one("add", { name: "report", apps: ["codex"], ...pack("v1") });
    const { disk, seen } = unsure(computer.disk, fits, true);
    const result = await computer.one("update", { name: "report", ...pack("v2") }, { disk });
    assert.ok(seen.times > 0);
    assert.notEqual(result.state, "done", JSON.stringify(result));
    // And what was not begun is not told as such while something of it stands there.
    if (result.state === "failed") assert.equal((await computer.row("report"))!.unfinished, undefined);
  });
  run(`3: ${what} is flushed once more when that failed, and then it is done`, async computer => {
    await computer.one("add", { name: "report", apps: ["codex"], ...pack("v1") });
    const flushed: string[] = [];
    const { disk, seen } = unsure(computer.disk, fits, false);
    const watched = each(disk, async (name, args, call) => { await call(); if (name === "flushFolder") flushed.push(String(args[0])); });
    const result = await computer.one("update", { name: "report", ...pack("v2") }, { disk: watched });
    assert.equal(result.state, "done", JSON.stringify(result));
    const folder = { "a record": "/places", "the note of the operation": "/operations", "what leaves": "/kept/", "what comes": "/.agents/skills" }[what]!;
    assert.ok(seen.times > 0 && flushed.some(item => item.includes(folder)), flushed.join("\n"));
  });
}

run("3: that nothing waits any more is not told as done when its record could come back", async computer => {
  await computer.one("add", { name: "report", apps: ["codex"], ...pack("v1") });
  const isOut = (name: DiskCall, args: unknown[]) => name === "move" && String(args[0]) === computer.at(AGENTS);
  await computer.apply("remove", { skills: [await computer.removal("report")] }, { disk: ends(computer.disk, isOut, true) });
  newProgram();
  const { disk: broken } = unsure(computer.disk, PLACES["a record"]!, true);
  assert.equal((await computer.one("keep_as_is", { name: "report" }, { disk: broken })).state, "unfinished");
});

run("3: a record that comes back after its operation was done opens nothing", async computer => {
  await computer.one("add", { name: "report", apps: ["codex"], ...pack("v1") });
  let last = "";
  const disk = each(computer.disk, async (name, args, call) => { if (name === "removeFile" && String(args[0]).includes("/places/")) last = fs.readFileSync(String(args[0]), "utf8"); await call(); });
  const [record] = await recordsIn(computer);
  assert.equal((await computer.apply("remove", { skills: [await computer.removal("report")] }, { disk })).state, "done");
  await writeFile(record!, last, { mode: 0o600 });
  newProgram();
  assert.equal(await computer.row("report"), undefined);
});

test("3: the program of the app always flushes, and one that does not is refused", { skip: isWindows }, async () => {
  await withComputer(server, async computer => {
    const real = testDisk(computer.home, true, computer.homes);
    await real.ready();
    assert.equal((await computer.one("add", { name: "report", apps: ["codex"], ...pack("v1") }, { disk: real })).state, "done");
    // Neither is taken for the other one, whoever mixes them up.
    await assert.rejects(testDisk(computer.home, false, computer.homes, { unflushed: process.env.CLERO_SKILLS_DISK_BIN! }).ready(), { code: "HELPER" });
    const known = process.env.CLERO_SKILLS_DISK_BIN;
    process.env.CLERO_SKILLS_DISK_BIN = unflushed;
    try {
      await assert.rejects(testDisk(computer.home, true, computer.homes).ready(), { code: "HELPER" });
    } finally {
      process.env.CLERO_SKILLS_DISK_BIN = known;
    }
    assert.ok(!fs.readFileSync(known!).includes("without flushing"));
  });
  assertNoViolations();
});

// 4

const BOTH = { name: "report", apps: ["codex", "claude-code"] } as const;
/** The program ends right before the call that `fits`, or right after it. */
const ends = (disk: SkillDisk, fits: (name: DiskCall, args: unknown[]) => boolean, isAfter = false): SkillDisk => {
  let isDead = false;
  return each(disk, async (name, args, call) => {
    if (isDead) throw new Error("dead");
    const isNow = fits(name, args);
    if (isNow && !isAfter) { isDead = true; throw new Error("dead"); }
    await call();
    if (isNow) { isDead = true; throw new Error("dead"); }
  });
};

run("4: wherever an install in two folders ends, the list has all that is missing, and asking for just that brings it", async computer => {
  const seen = new Set<string>();
  for (let step = 1; ; step += 1) {
    await rm(computer.home, { recursive: true });
    await mkdir(computer.home);
    let count = 0;
    let isReached = false;
    const request = await computer.request("add", { ...BOTH, ...pack("v1") });
    const first = await applyHarnessSkills(7, request, computer.options({ disk: ends(computer.disk, () => { isReached = ++count >= step; return isReached; }) }));
    if (!isReached) break;
    newProgram();
    const status = (await computer.status(String(request.operation_id)))?.skills[0];
    const row = await computer.row("report");
    const has = async (place: string) => await computer.has(`${place}/SKILL.md`);
    const [codex, claude] = [await has(AGENTS), await has(CLAUDE)];
    seen.add(`${codex} ${claude}`);
    const told = `step ${step}: ${codex} ${claude} ${first.state} ${JSON.stringify(status)} ${JSON.stringify(row?.unfinished)}`;
    if (!codex && !claude && !row?.unfinished) continue;
    if (codex && claude && !row!.unfinished) continue;
    assert.ok(row?.unfinished, told);
    if (!codex) assert.ok(row.unfinished.apps.includes("codex"), told);
    if (!claude) assert.ok(row.unfinished.apps.includes("claude-code"), told);
    for (const place of row.unfinished.places) assert.deepEqual([place.source.skill?.version_id, place.action], ["v1", "add"], told);
    if (status && !(codex && claude)) assert.ok(["partial", "unfinished"].includes(status.state), told);
    // Only what the list says, and nothing the page would have to remember.
    const again = await computer.one("add", { name: "report", apps: row.unfinished.apps, ...pack("v1") });
    assert.equal(again.state, "done", told);
    assert.deepEqual([await has(AGENTS), await has(CLAUDE), (await computer.row("report"))!.unfinished], [true, true, undefined], told);
  }
  assert.deepEqual([...seen].sort(), ["false false", "true false", "true true"]);
});

run("4: what waits is written down before the first place is changed, and no later word is needed for it", async computer => {
  let isMoved = false;
  // The first place works out, the second one does not, and from the first move on no record of the second one can be written.
  const disk = each(computer.disk, async (name, args, call) => {
    if (isInto("/.claude/skills/")(name, args)) return fail("EACCES");
    if (isInto("/.agents/skills/")(name, args)) isMoved = true;
    const record = isInto("/places/")(name, args) && fs.readFileSync(String(args[0]), "utf8").includes("/.claude/");
    return isMoved && record ? fail("ENOSPC") : call();
  });
  const operation = await computer.apply("add", { ...BOTH, ...pack("v1") }, { disk });
  assert.ok(["partial", "unfinished"].includes(operation.state), JSON.stringify(operation));
  newProgram();
  const { unfinished } = (await computer.row("report"))!;
  assert.deepEqual([unfinished!.apps, unfinished!.places.map(place => place.folder), unfinished!.places[0]!.source.skill?.version_id], [["claude-code"], ["claude"], "v1"]);
});

run("4: when nothing was changed nothing waits, and what was open before still is", async computer => {
  await computer.write(`${AGENTS}/SKILL.md`, "mine");
  const asked = await computer.one("add", { ...BOTH, ...pack("v1") });
  const isOut = (name: DiskCall, args: unknown[]) => name === "move" && String(args[0]) === computer.at(AGENTS);
  await computer.apply("add", { ...BOTH, ...pack("v1"), agreed: agreedTo(asked) }, { disk: ends(computer.disk, isOut, true) });
  newProgram();
  const before = (await computer.row("report"))!.unfinished!;
  assert.equal(before.kept?.length, 1);
  assert.deepEqual([...before.apps].sort(), ["claude-code", "codex"]);
  // Another one is written down for both places, and ends before it moved anything: once by itself, once by the end of the program before the second one was written.
  for (const disk of [each(computer.disk, async (name, args, call) => isInto("/.agents/skills/")(name, args) ? fail("EACCES") : call()), ends(computer.disk, (name, args) => name === "createFile" && String(args[1]).includes('"v2"') && String(args[1]).includes('"state":"waiting"') && String(args[1]).includes("/.claude/"))]) {
    const result = await computer.one("add", { ...BOTH, ...pack("v2") }, { disk });
    newProgram();
    assert.equal(result.state, "failed", JSON.stringify(result));
    assert.deepEqual((await computer.row("report"))!.unfinished, before);
    assert.equal((await computer.clear()).skills[0]!.code, "kept_needed");
  }
});

run("4: when it cannot be written down any more that nothing was changed, that is told, and not that all is as before", async computer => {
  const steps = { all: 0 };
  await computer.one("add", { ...BOTH, ...pack("v1") }, { disk: each(computer.disk, async (_, __, call) => { steps.all += 1; await call(); }) });
  for (let step = 1; step <= steps.all; step += 1) {
    await rm(computer.home, { recursive: true });
    await mkdir(computer.home);
    let count = 0;
    // From this step on everything fails, but the program goes on. Right after the change, too.
    const isAfter = step % 2 === 0;
    const { state } = await computer.one("add", { ...BOTH, ...pack("v1") }, { disk: each(computer.disk, async (_, __, call) => { count += 1; if (count > step || (count === step && !isAfter)) return fail("EIO"); await call(); if (count === step) await fail("EIO"); }) });
    newProgram();
    const { unfinished } = await computer.row("report") ?? {};
    if (state === "failed") assert.equal(unfinished, undefined, `step ${step}`);
  }
});

// 5

const short = (operation: HarnessSkillsOperation) => [operation.state, operation.skills.map(({ id, code }) => [id, code])];
run("5: however early clearing ends, each thing that was asked for has its own answer, in order", async computer => {
  for (const name of ["one", "two"]) {
    await computer.write(`.agents/skills/${name}/SKILL.md`, name);
    await computer.remove(name);
  }
  const kept = (await computer.kept()).map(({ id, tree }) => ({ id, tree }));
  const wanted = { kept, leftovers: true };
  const all = (code: string) => [...kept.map(({ id }) => [id, code]), ["leftovers", code]];
  const known = process.env.CLERO_SKILLS_DISK_BIN;
  process.env.CLERO_SKILLS_DISK_BIN = computer.at("nowhere");
  try {
    assert.deepEqual(short(await computer.apply("clear_kept", wanted, { disk: undefined })), ["failed", all("helper_missing")]);
  } finally {
    process.env.CLERO_SKILLS_DISK_BIN = known;
  }
  assert.deepEqual(short(await computer.apply("clear_kept", wanted, { platform: "win32" })), ["refused", all("not_on_windows_yet")]);
  assert.deepEqual(short(await computer.apply("clear_kept", { kept, leftovers: false }, { platform: "win32" }))[1], all("not_on_windows_yet").slice(0, 2));
  assert.deepEqual(short(await computer.apply("clear_kept", wanted, { disk: each(computer.disk, async (name, args, call) => name === "createFile" && String(args[1]).includes("clear_kept") ? fail("ENOSPC") : call()) })), ["failed", all("disk_full")]);
  // One whose note cannot be read any more.
  const request = await computer.request("clear_kept", wanted);
  const before = await readdir(computer.at(`${STORE}/operations`));
  await applyHarnessSkills(7, request, computer.options({ mayBegin: () => false }));
  newProgram();
  const [note] = (await readdir(computer.at(`${STORE}/operations`))).filter(name => !before.includes(name));
  await writeFile(computer.at(`${STORE}/operations/${note}`), "{");
  assert.deepEqual(short(await applyHarnessSkills(7, request, computer.options())), ["unfinished", all("record_unreadable")]);
  assert.equal((await computer.kept()).length, 2);
});

run("5: a program that ends before the first deletion leaves the same answers", async computer => {
  await computer.write(`${AGENTS}/SKILL.md`, "mine");
  const { kept: [id] } = await computer.remove("report");
  const request = await computer.request("clear_kept", { kept: (await computer.kept()).map(copy => ({ id: copy.id, tree: copy.tree })), leftovers: true });
  await applyHarnessSkills(7, request, computer.options({ disk: ends(computer.disk, isInto("/operations/"), true) }));
  newProgram();
  assert.deepEqual((await computer.status(String(request.operation_id)))?.skills.map(skill => skill.id), [id, "leftovers"]);
  assert.ok(await computer.has(`${STORE}/kept/${id}/files/SKILL.md`));
});

// 6

run("6: a disk that is full while a note is written costs no place for a kept copy", async computer => {
  await computer.write(`${AGENTS}/SKILL.md`, "mine");
  const full = (dies: boolean) => {
    let isDead = false;
    return each(computer.disk, async (name, args, call) => {
      if (isDead) throw new Error("dead");
      if (name !== "createFile" || !String(args[0]).endsWith("/note.json")) return call();
      // As the program does it: what is there of it is empty, and is told.
      fs.writeFileSync(String(args[0]), "", { mode: 0o600 });
      const { dev, ino } = fs.lstatSync(String(args[0]), { bigint: true });
      isDead = dies;
      throw new DiskError("ENOSPC", `file:${dev}:${ino}`);
    });
  };
  const remove = async (disk: SkillDisk) => {
    const asked = await computer.apply("remove", { skills: [await computer.removal("report")] });
    return computer.apply("remove", { skills: [await computer.removal("report", agreedTo(asked.skills[0]!))] }, { disk });
  };
  const result = await remove(full(false));
  assert.deepEqual([result.state, result.skills[0]!.code], ["failed", "disk_full"]);
  assert.deepEqual([await readdir(computer.at(`${STORE}/kept`)), (await page(computer)).slots.used], [[], 0]);
  assert.equal(await computer.read(`${AGENTS}/SKILL.md`), "mine");
  // The same when nobody could clear up: it is counted, and goes when the person asks for it.
  await remove(full(true));
  newProgram();
  const { slots, leftovers } = await page(computer);
  assert.deepEqual([slots.used, slots.unreadable, (leftovers?.count ?? 0) > 0], [1, 0, true]);
  assert.equal((await computer.apply("clear_kept", { kept: [], leftovers: true })).state, "done");
  const now = await page(computer);
  assert.deepEqual([now.slots.used, now.leftovers], [0, undefined]);
});

run("6: whatever takes a place and is no copy is told, and clearing does not say that it went", async computer => {
  await computer.one("add", { name: "report", apps: ["codex"], ...pack("v1") });
  const strange = computer.at(`${STORE}/kept/${"c".repeat(24)}`);
  await mkdir(strange, { recursive: true });
  await writeFile(path.join(strange, "note.json"), "{ half");
  assert.deepEqual((await page(computer)).slots, { used: 1, limit: 5_000, unreadable: 1 });
  await computer.apply("clear_kept", { kept: [], leftovers: true });
  assert.equal(await readFile(path.join(strange, "note.json"), "utf8"), "{ half");
  assert.deepEqual((await page(computer)).slots, { used: 1, limit: 5_000, unreadable: 1 });
});

// 7

/** A program between Clero and the real one: it writes down each start, and answers nothing any more from the first request on that has the text. */
async function stalling(computer: Computer, text: string): Promise<{ program: string; starts: () => number; stuck: () => Promise<void> }> {
  const [program, log] = [computer.at("between.mjs"), computer.at("between.log")];
  await writeFile(program, `#!${process.execPath}
import { spawn } from "node:child_process"; import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(log)}, "start\\n");
const real = spawn(${JSON.stringify(unflushed)}, [], { stdio: ["pipe", "pipe", "ignore"] });
let isStuck = false;
process.stdin.on("data", part => { isStuck ||= ${JSON.stringify(text)} !== "" && part.includes(${JSON.stringify(text)}); if (isStuck) appendFileSync(${JSON.stringify(log)}, "stuck\\n"); else real.stdin.write(part); });
process.stdin.on("end", () => { real.kill(); process.exit(); });
real.stdout.on("data", part => process.stdout.write(part));
setInterval(() => {}, 1000);
`, { mode: 0o755 });
  return { program, starts: () => fs.readFileSync(log, "utf8").split("start\n").length - 1, stuck: async () => { while (!fs.existsSync(log) || !fs.readFileSync(log, "utf8").includes("stuck")) await wait(20); } };
}

run("7: a request that never comes back ends the operation, with what became of it, and the next one can write", async computer => {
  await computer.one("add", { name: "report", apps: ["codex"], ...pack("v1") });
  const { program } = await stalling(computer, "/new/");
  const disk = testDisk(computer.home, false, computer.homes, { unflushed: program, limits: { requestMs: 400, helloMs: 5_000 } });
  const start = Date.now();
  const result = await computer.one("update", { name: "report", ...pack("v2") }, { disk });
  assert.ok(Date.now() - start < 5_000);
  assert.deepEqual([result.state, result.code], ["failed", "write_failed"], "it was ended, and nothing was changed");
  assert.equal((await computer.one("update", { name: "report", ...pack("v2") })).state, "done");
});

run("7: one that stops in the middle of a move is unfinished, and nobody writes before it is surely over", async computer => {
  await computer.one("add", { name: "report", apps: ["codex"], ...pack("v1") });
  const { program } = await stalling(computer, "/files");
  // As when the system does not end it at once.
  const disk = testDisk(computer.home, false, computer.homes, { unflushed: program, limits: { requestMs: 400, exitMs: 0 } });
  let isOver = false;
  const { settled } = disk;
  let over = () => {};
  const gone = new Promise<void>(resolve => { over = () => { isOver = true; resolve(); }; });
  disk.settled = () => settled() || !isOver ? gone : null;
  const request = await computer.request("update", { name: "report", ...pack("v2") });
  const operation = await applyHarnessSkills(7, request, computer.options({ disk }));
  assert.equal(operation.state, "unfinished", JSON.stringify(operation));
  assert.equal((await computer.one("update", { name: "report", ...pack("v2") }, { lockWaitMs: 300 })).code, "busy");
  over();
  await gone;
  newProgram();
  assert.equal((await computer.status(String(request.operation_id)))!.state, "unfinished");
  assert.equal((await computer.one("update", { name: "report", ...pack("v2") })).state, "done");
});

run("7: whoever stops the operation does not wait for a request that never comes back", async computer => {
  await computer.one("add", { name: "report", apps: ["codex"], ...pack("v1") });
  const { program, stuck } = await stalling(computer, "/files");
  const stop = new AbortController();
  let start = 0;
  void stuck().then(() => { start = Date.now(); stop.abort(); });
  const disk = testDisk(computer.home, false, computer.homes, { unflushed: program, limits: { requestMs: 60_000, lateMs: 200 } });
  const result = await computer.one("update", { name: "report", ...pack("v2") }, { disk, stop: stop.signal, graceMs: 200 });
  assert.ok(start > 0 && Date.now() - start < 10_000);
  // It was ended before it handed the request on, so what was there still is. But without it nobody could write that down any more.
  assert.deepEqual([result.state, await computer.read(`${AGENTS}/SKILL.md`), (await computer.row("report"))!.unfinished?.action], ["unfinished", "v1", "update"]);
});

run("7: two that begin at the same time share one program, and a failed start is not kept", async computer => {
  const { program, starts } = await stalling(computer, "");
  const disks = [1, 2, 3].map(() => testDisk(computer.home, false, computer.homes, { unflushed: program }));
  await Promise.all(disks.map(disk => disk.ready()));
  assert.equal(starts(), 1);
  const late = computer.at("late");
  const disk = testDisk(computer.home, false, computer.homes, { unflushed: late });
  assert.deepEqual((await Promise.allSettled([disk.ready(), disk.ready()])).map(({ status }) => status), ["rejected", "rejected"]);
  fs.copyFileSync(unflushed, late);
  await disk.ready();
});
