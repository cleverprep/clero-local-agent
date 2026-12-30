import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, lstat, mkdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import test, { after, before } from "node:test";
import type { HarnessSkillResult } from "@clero-local-agent/protocol";
import { applyHarnessSkills, WRITES_ON_WINDOWS } from "../src/harness-skills/apply.ts";
import { compareHarnessSkills } from "../src/harness-skills/compare.ts";
import type { SkillDisk } from "../src/harness-skills/disk.ts";
import { harnessSkillsKept } from "../src/harness-skills/kept.ts";
import { agreedTo, Computer, each, fail, isRoot, isWindows, PackageServer, sha256, withComputer, type DiskCall } from "./harness-skills-home.ts";
import type { TreePicture } from "./harness-skills-picture.ts";

/*
 * What protects the skills of a person: what is Clero's and what is not, what
 * is asked, that nothing is lost or replaced, and that an answer is true. The
 * numbers are those of the review these rules come from.
 */

const server = new PackageServer();
before(() => server.start());
after(() => server.stop());

const V1 = { "SKILL.md": "one", "scripts/run.sh": "#!/bin/sh one" };
const V2 = { "SKILL.md": "two", "docs/a.md": "two" };
const TREE1: TreePicture = { "": "755 folder", "SKILL.md": "644 one", "scripts": "755 folder", "scripts/run.sh": "755 #!/bin/sh one" };
const pack1 = (version = "v1") => server.pack(version, V1, ["scripts/run.sh"]);
const pack2 = (version = "v2") => server.pack(version, V2);
const [AGENTS, CLAUDE, CURSOR] = [".agents/skills/report", ".claude/skills/report", ".cursor/skills/report"] as const;
const mine = (text: string): TreePicture => ({ "": "755 folder", "SKILL.md": `644 ${text}` });

const run = (name: string, body: (computer: Computer) => Promise<void>, skip = false) => test(name, { skip }, () => withComputer(server, body));
/** The macOS of most people takes `Report` for `report`, and `é` for `é`; Linux does not. */
async function tellsApart(computer: Computer, one: string, other: string): Promise<boolean> {
  await computer.write(`probe/${one}`, "");
  const is = !await computer.has(`probe/${other}`);
  await rm(computer.at("probe"), { recursive: true });
  return is;
}
const runWhere = (one: string, other: string, name: string, body: (computer: Computer) => Promise<void>) =>
  test(name, async context => withComputer(server, async computer => {
    if (await tellsApart(computer, one, other)) await body(computer);
    else context.skip("this disk takes the two names for one");
  }));

async function unchanged(computer: Computer, code: string, act: () => Promise<HarnessSkillResult>, state = "refused"): Promise<HarnessSkillResult> {
  const old = computer.picture();
  const result = await act();
  assert.deepEqual([result.state, result.code, result.kept], [state, code, []]);
  assert.deepEqual(computer.picture(), old);
  computer.assertTidy();
  return result;
}

const isMoveInto = (computer: Computer, place: string) => (name: DiskCall, args: unknown[]) => name === "move" && String(args[1]) === computer.at(place);
const isMoveOutOf = (computer: Computer, place: string) => (name: DiskCall, args: unknown[]) => name === "move" && String(args[0]) === computer.at(place);
/** Does something once, right before or after a call. */
function once(disk: SkillDisk, when: (name: DiskCall, args: unknown[]) => boolean, act: () => Promise<unknown>, moment: "before" | "after" = "before"): SkillDisk {
  let isDone = false;
  return each(disk, async (name, args, call) => {
    const isNow = !isDone && when(name, args);
    if (isNow) isDone = true;
    if (isNow && moment === "before") await act();
    await call();
    if (isNow && moment === "after") await act();
  });
}

// 1: the record names the real place

run("1: after CLAUDE_CONFIG_DIR leads elsewhere, a skill of the same name there is not Clero's", async computer => {
  await computer.one("add", { name: "report", apps: ["claude-code"], ...pack1() });
  const moved = new Computer(computer.home, server, { CLAUDE_CONFIG_DIR: path.join(computer.home, "work/claude") });
  await moved.write("work/claude/skills/report/SKILL.md", "of somebody else");
  const copies = (await moved.row("report"))!.copies;
  assert.deepEqual(copies.map(copy => [copy.places[0]!.folder, copy.clero?.version_id ?? null]).sort(), [["claude", null], ["claude-home", "v1"]]);
  // To remove it needs a yes; the copy of Clero, where it is, does not.
  const refused = (await moved.apply("remove", { skills: [await moved.removal("report")] })).skills[0]!;
  assert.deepEqual([refused.state, refused.left.map(copy => copy.folder)], ["done", ["claude"]]);
  assert.deepEqual(moved.tree("work/claude/skills/report"), mine("of somebody else"));
  // And back: what is written down for a folder that is not used stays written down.
  await computer.one("add", { name: "other", apps: ["claude-code"], ...pack1() });
  await moved.one("add", { name: "other", apps: ["claude-code"], ...pack2() });
  const versions = async (which: Computer) => (await which.row("other"))!.copies.map(copy => [copy.places[0]!.folder, copy.clero?.version_id]).sort();
  assert.deepEqual([await versions(computer), await versions(moved)], [[["claude", "v1"]], [["claude", "v2"], ["claude-home", "v1"]]]);
  const elsewhere = new Computer(computer.home, server, { CLAUDE_CONFIG_DIR: path.join(computer.home, "third") });
  await elsewhere.one("add", { name: "other", apps: ["claude-code"], ...pack1("v3") });
  assert.deepEqual(await versions(moved), [["claude", "v2"], ["claude-home", "v1"]]);
});

run("1: a kept copy returns only to the place it was in; when no app uses that any more, the person chooses", async computer => {
  const moved = new Computer(computer.home, server, { CLAUDE_CONFIG_DIR: path.join(computer.home, "work/claude") });
  await moved.write("work/claude/skills/report/SKILL.md", "mine");
  const { kept } = await moved.remove("report");
  await unchanged(computer, "place_gone", () => computer.one("put_back", { kept }));
  assert.equal((await computer.one("put_back", { kept, apps: ["claude-code"] })).state, "done");
  assert.deepEqual(computer.picture().places, { [CLAUDE]: mine("mine") });
});

run("1: a skill that was moved together with its folder, behind a link, is not taken for Clero's", async computer => {
  await computer.one("add", { name: "report", apps: ["claude-code"], ...pack1() });
  await mkdir(computer.at("dotfiles"));
  await rename(computer.at(".claude"), computer.at("dotfiles/claude"));
  await symlink("dotfiles/claude", computer.at(".claude"));
  assert.equal((await computer.row("report"))!.copies[0]!.clero, null);
}, isWindows);

// 2 and 12: names some system takes for one

runWhere("report", "Report", "2: report and Report in one folder are two skills, one of them Clero's, and neither is changed", async computer => {
  await computer.one("add", { name: "report", apps: ["codex"], ...pack1() });
  await computer.write(".agents/skills/Report/SKILL.md", "by hand");
  const row = (await computer.list()).skills.find(item => item.name.toLowerCase() === "report")!;
  assert.deepEqual([row.ambiguous, row.copies.filter(copy => copy.clero).length], [true, 1]);
  const seen = row.copies.flatMap(copy => copy.places.map(place => ({ place: place.id, fingerprint: copy.fingerprint, skill_md_hash: copy.skill_md_hash })));
  for (const [action, args] of [["update", pack2()], ["add", { ...pack2(), apps: ["codex"] }], ["set_apps", { apps: ["claude-code"] }], ["adopt", pack2()], ["fill_in", { from: { place: seen[0]!.place }, apps: ["claude-code"] }]] as const) {
    const refused = await unchanged(computer, "ambiguous_name", () => computer.one(action, { name: "report", seen, ...args }));
    assert.deepEqual(refused.details!.copies!.map(copy => [copy.name, copy.clero]).sort(), [["Report", false], ["report", true]]);
  }
  await unchanged(computer, "ambiguous_name", async () => (await computer.apply("remove", { skills: [{ name: "report", seen }] })).skills[0]!);
  // Also one that is no skill.
  await rm(computer.at(".agents/skills/Report"), { recursive: true });
  await computer.write(".agents/skills/REPORT", "a file");
  await unchanged(computer, "ambiguous_name", () => computer.one("update", { name: "report", ...pack2() }));
});

run("2: a name in other capital letters is the same skill, wherever the disk stands", async computer => {
  await computer.write(".agents/skills/Report/SKILL.md", "mine");
  const seen = await computer.seen("Report");
  const wanted = { name: "report", apps: ["codex"], seen, ...pack1() };
  await unchanged(computer, "name_in_use", () => computer.one("add", wanted));
  assert.equal((await computer.agree("add", wanted)).state, "done");
  assert.deepEqual(computer.picture(), { places: { [AGENTS]: TREE1 }, kept: [[".agents/skills/Report", mine("mine")]], record: { [AGENTS]: "v1" } });
});

runWhere("é", "é", "2 and 12: two files with one name in two forms of Unicode are never taken for one", async computer => {
  await computer.one("add", { name: "report", apps: ["codex"], ...server.pack("v1", { ...V1, "é.md": "one" }) });
  await computer.write(`${AGENTS}/é.md`, "one");
  const [copy] = (await computer.row("report"))!.copies;
  assert.deepEqual([copy!.state, copy!.fingerprint, copy!.clero!.changed], ["clashing_names", null, null]);
  await assert.rejects(compareHarnessSkills({ before: { place: copy!.places[0]!.id }, after: { package: { files: [{ path: "SKILL.md", size: 1, sha256: sha256("x") }] } } }, { homes: computer.homes }), (error: any) => error.state === "clashing_names");
  await unchanged(computer, "edited", () => computer.one("update", { name: "report", ...pack2() }));
  await computer.agree("update", { name: "report", ...pack2() });
  assert.deepEqual(Object.keys(computer.picture().kept[0]![1]).filter(name => name.endsWith(".md")).length, 3, "both are kept");
});

// 4: nothing is replaced

for (const [what, make, there] of [
  ["a skill", (c: Computer) => c.write(`${AGENTS}/SKILL.md`, "faster"), mine("faster")],
  ["a file", (c: Computer) => c.write(AGENTS, "faster"), { "": "644 faster" }],
  ["a link", (c: Computer) => c.link("../nowhere", AGENTS), { "": "-> ../nowhere" }]
] as const) {
  for (const isReplaced of [false, true]) {
    run(`4: ${what} that somebody makes in the place right before the move stays${isReplaced ? ", and the old copy is kept" : ""}`, async computer => {
      if (isReplaced) await computer.write(`${AGENTS}/SKILL.md`, "old");
      let inode = 0;
      const disk = once(computer.disk, isMoveInto(computer, AGENTS), async () => {
        await mkdir(computer.at(".agents/skills"), { recursive: true });
        await make(computer);
        inode = (await lstat(computer.at(AGENTS))).ino;
      });
      const result = await computer.agree("add", { name: "report", apps: ["codex"], ...pack1() }, { disk });
      assert.deepEqual([result.state, result.code], [isReplaced ? "unfinished" : "failed", "changed_meanwhile"]);
      assert.deepEqual(computer.picture(), { places: { [AGENTS]: there }, kept: isReplaced ? [[AGENTS, mine("old")]] : [], record: {} });
      assert.equal((await lstat(computer.at(AGENTS))).ino, inode, "the very same");
    }, isWindows);
  }
}

run("4: an empty folder made in the place in that moment stays, like everything else", async computer => {
  const disk = once(computer.disk, isMoveInto(computer, AGENTS), () => mkdir(computer.at(AGENTS)));
  const result = await computer.one("add", { name: "report", apps: ["codex"], ...pack1() }, { disk });
  assert.deepEqual([result.state, result.code, computer.picture()], ["failed", "changed_meanwhile", { places: { [AGENTS]: { "": "755 folder" } }, kept: [], record: {} }]);
});

for (const where of [AGENTS, ".agents/skills", ".agents"]) {
  for (const moment of ["out", "in"] as const) {
    run(`4: a link put in the place of ${where} right before the skill goes ${moment} gets nothing`, async computer => {
      await computer.write(`${AGENTS}/SKILL.md`, "of the person");
      await computer.write("private/skills/report/SKILL.md", "private");
      await computer.write("private/report/SKILL.md", "private");
      const old = computer.tree("private");
      const swap = async () => {
        if (await computer.has(where)) await rename(computer.at(where), computer.at("moved-away"));
        await symlink(computer.at(where === ".agents/skills" ? "private" : where === ".agents" ? "private" : "private/report"), computer.at(where), "junction");
      };
      const disk = once(computer.disk, moment === "out" ? isMoveOutOf(computer, AGENTS) : isMoveInto(computer, AGENTS), swap);
      const result = await computer.agree("add", { name: "report", apps: ["codex"], ...pack2() }, { disk });
      assert.notEqual(result.state, "done");
      const all = Object.entries(computer.tree(".")!);
      // The one thing the system can be made to do in that instant: to move the other folder. Then it is whole among the kept copies, and told.
      if (!result.kept.some(id => computer.tree(`.clero/skills/kept/${id}/files`)?.["SKILL.md"] === "644 private")) assert.deepEqual(computer.tree("private"), old, "nothing was written through the link, and nothing taken");
      else assert.equal(moment, "out");
      assert.equal(all.filter(([, value]) => value === "644 private").length, Object.values(old!).filter(value => value === "644 private").length, "nothing of it is gone");
      assert.ok(all.some(([name, value]) => name.endsWith("SKILL.md") && value === "644 of the person"), "the old copy is where it was moved to, or kept");
    }, isWindows);
  }
}

run("4: a link that is put back replaces nothing either; a single file is not moved at all", async computer => {
  await computer.link("../nowhere", CLAUDE);
  const { kept } = await computer.remove("report");
  const disk = once(computer.disk, (name, args) => name === "move" && args[1] === computer.at(CLAUDE), () => computer.write(`${CLAUDE}/x`, "faster"));
  const put = await computer.one("put_back", { kept }, { disk });
  assert.deepEqual([put.state, computer.tree(CLAUDE)], ["failed", { "": "755 folder", "x": "644 faster" }]);
  await rm(computer.at(CLAUDE), { recursive: true });
  assert.equal((await computer.one("put_back", { kept })).state, "done");
  assert.deepEqual(computer.tree(CLAUDE), { "": "-> ../nowhere" });
  // The system could replace another file with it.
  await rm(computer.at(CLAUDE));
  await computer.write(CLAUDE, "a file of mine");
  await unchanged(computer, "not_keepable", () => computer.agree("add", { name: "report", apps: ["claude-code"], ...pack1() }));
}, isWindows);

// 5: exactly what Clero wrote, or kept whole

run("5: any one thing more, less or other in a copy of Clero makes it the person's: asked, and kept whole", async computer => {
  const cases: Record<string, [() => Promise<unknown>, TreePicture]> = {
    "desktop.ini": [() => computer.write(`${AGENTS}/desktop.ini`, "icon"), { "desktop.ini": "644 icon" }],
    "Thumbs.db": [() => computer.write(`${AGENTS}/Thumbs.db`, "x"), { "Thumbs.db": "644 x" }],
    ".DS_Store": [() => computer.write(`${AGENTS}/.DS_Store`, "x"), { ".DS_Store": "644 x" }],
    "a .pyc": [() => computer.write(`${AGENTS}/scripts/__pycache__/a.pyc`, "x"), { "scripts/__pycache__": "755 folder", "scripts/__pycache__/a.pyc": "644 x" }],
    "a .git": [() => computer.write(`${AGENTS}/.git/HEAD`, "x"), { ".git": "755 folder", ".git/HEAD": "644 x" }],
    "an empty folder": [() => mkdir(computer.at(`${AGENTS}/plans`)), { plans: "755 folder" }],
    "a link": [() => computer.link("SKILL.md", `${AGENTS}/link`), { link: "-> SKILL.md" }],
    "other rights": [() => chmod(computer.at(`${AGENTS}/SKILL.md`), 0o600), { "SKILL.md": "600 one" }],
    "one that may not run any more": [() => chmod(computer.at(`${AGENTS}/scripts/run.sh`), 0o644), { "scripts/run.sh": "644 #!/bin/sh one" }],
    "other rights of a folder": [() => chmod(computer.at(`${AGENTS}/scripts`), 0o700), { scripts: "700 folder" }]
  };
  for (const [name, [change, difference]] of Object.entries(cases)) {
    await computer.one("add", { name: "report", apps: ["codex"], ...pack1() });
    await change();
    await unchanged(computer, "edited", () => computer.one("update", { name: "report", ...pack2() }));
    await unchanged(computer, "edited", async () => (await computer.apply("remove", { skills: [await computer.removal("report")] })).skills[0]!);
    const { kept } = await computer.agree("update", { name: "report", ...pack2() });
    assert.deepEqual(computer.picture().kept, [[AGENTS, { ...TREE1, ...difference }]], name);
    assert.equal((await computer.one("put_back", { kept })).state, "done");
    assert.deepEqual(computer.tree(AGENTS), { ...TREE1, ...difference }, `${name} comes back`);
    await computer.remove("report");
    for (const copy of await computer.kept()) await rm(computer.at(`.clero/skills/kept/${copy.id}`), { recursive: true });
  }
}, isWindows);

// 6: what could not come back does not go

run("6: what nobody could make again is refused before it leaves its place", async computer => {
  const cases: Record<string, () => Promise<unknown>> = {
    pipe: async () => execFileSync("mkfifo", [computer.at(`${AGENTS}/pipe`)]),
    sticky: () => chmod(computer.at(`${AGENTS}/run`), 0o4755),
    "sticky folder": () => chmod(computer.at(`${AGENTS}/sub`), 0o1755),
    ...(isRoot ? {} : { closed: () => chmod(computer.at(`${AGENTS}/run`), 0o200), "a folder that cannot be moved": () => chmod(computer.at(AGENTS), 0o555) })
  };
  for (const [name, change] of Object.entries(cases)) {
    await computer.write(`${AGENTS}/SKILL.md`, "mine");
    await computer.write(`${AGENTS}/run`, "x");
    await mkdir(computer.at(`${AGENTS}/sub`));
    await change();
    // Also with a yes, whatever it is to.
    const place = await computer.place("report", "agents");
    const act = (agreed: { place: string; tree: string }[]) => async () => (await computer.apply("remove", { skills: [await computer.removal("report", agreed)] })).skills[0]!;
    const asked = await unchanged(computer, "not_from_clero", act([]));
    const [copy] = asked.details!.copies!;
    await unchanged(computer, "not_keepable", act([{ place, tree: copy!.tree ?? "0".repeat(64) }]));
    await unchanged(computer, "not_keepable", () => computer.agree("add", { name: "report", apps: ["codex"], agreed: [{ place, tree: "0".repeat(64) }], ...pack1() }));
    await chmod(computer.at(AGENTS), 0o755);
    await rm(computer.at(AGENTS), { recursive: true });
    assert.ok(name);
  }
}, isWindows);

// 8: a yes to exactly what is there

run("8: what the list does not show needs a yes too: a folder without a SKILL.md, also a second one, a link to nowhere", async computer => {
  await computer.write(`${AGENTS}/notes.txt`, "mine");
  await computer.write(`${CLAUDE}/x`, "a folder");
  await computer.link("../nowhere", CURSOR);
  assert.equal((await computer.seen("report")).length, 1, "only the link is in the list");
  const wanted = { name: "report", apps: ["codex", "claude-code", "cursor"], ...pack1() };
  const refused = await unchanged(computer, "name_in_use", () => computer.one("add", wanted));
  assert.equal(refused.details!.copies!.length, 3);
  const agreed = agreedTo(refused);
  // Not all of them; and one that is another one by now.
  await unchanged(computer, "name_in_use", () => computer.one("add", { ...wanted, agreed: agreed.slice(1) }));
  await computer.write(`${AGENTS}/notes.txt`, "changed");
  const again = await unchanged(computer, "changed_meanwhile", () => computer.one("add", { ...wanted, agreed }));
  assert.equal(again.details!.copies!.length, 1, "what the new yes needs");
  await computer.agree("add", wanted);
  assert.deepEqual(computer.picture(), {
    places: { [AGENTS]: TREE1, [CLAUDE]: TREE1 }, record: { [AGENTS]: "v1", [CLAUDE]: "v1" },
    kept: [[AGENTS, { "": "755 folder", "notes.txt": "644 changed" }], [CLAUDE, { "": "755 folder", "x": "644 a folder" }], [CURSOR, { "": "-> ../nowhere" }]]
  });
}, isWindows);

run("8: notes that are no skill hide nothing, so they are left alone where nothing is written", async computer => {
  await computer.write(`${CURSOR}/notes.txt`, "mine");
  assert.equal((await computer.one("add", { name: "report", apps: ["codex", "cursor"], ...pack1() })).state, "done");
  assert.deepEqual(computer.picture().places, { [AGENTS]: TREE1, [CURSOR]: { "": "755 folder", "notes.txt": "644 mine" } });
});

run("8: a change anywhere in a skill too large to read makes another yes necessary", async computer => {
  await computer.write(`${AGENTS}/SKILL.md`, "mine");
  await computer.write(`${AGENTS}/film.bin`, Buffer.alloc(6 * 1024 * 1024, 1));
  const asked = (await computer.apply("remove", { skills: [await computer.removal("report")] })).skills[0]!;
  await writeFile(computer.at(`${AGENTS}/film.bin`), Buffer.alloc(6 * 1024 * 1024, 2));
  await unchanged(computer, "changed_meanwhile", async () => (await computer.apply("remove", { skills: [await computer.removal("report", agreedTo(asked))] })).skills[0]!);
  assert.equal((await computer.remove("report")).state, "done");
});

run("8: put_back asks like every other action", async computer => {
  await computer.write(`${AGENTS}/SKILL.md`, "one");
  const { kept } = await computer.remove("report");
  await computer.write(`${CURSOR}/SKILL.md`, "another");
  await unchanged(computer, "name_in_use", () => computer.one("put_back", { kept, apps: ["cursor"] }));
  await unchanged(computer, "name_in_use", () => computer.one("put_back", { kept }));
  assert.equal((await computer.agree("put_back", { kept })).state, "done");
  assert.deepEqual(computer.picture(), { places: { [CURSOR]: mine("one") }, kept: [[AGENTS, mine("one")], [CURSOR, mine("another")]], record: {} });
});

run("8: a change between the check and the move is seen: nothing comes in its place, and it is whole among the kept copies", async computer => {
  await computer.one("add", { name: "report", apps: ["codex"], ...pack1() });
  const disk = once(computer.disk, isMoveOutOf(computer, AGENTS), () => computer.write(`${AGENTS}/SKILL.md`, "saved just now"));
  const result = await computer.one("update", { name: "report", ...pack2() }, { disk });
  assert.deepEqual([result.state, result.code, result.kept.length, result.folders.map(folder => folder.now)], ["unfinished", "changed_meanwhile", 1, ["nothing"]]);
  assert.deepEqual(computer.picture(), { places: {}, kept: [[AGENTS, { ...TREE1, "SKILL.md": "644 saved just now" }]], record: {} });
  assert.equal((await computer.one("put_back", { kept: result.kept })).state, "done");
  assert.deepEqual([computer.tree(AGENTS), (await computer.row("report"))!.unfinished], [{ ...TREE1, "SKILL.md": "644 saved just now" }, undefined]);
});

// 10 and 11: sizes and numbers

run("10: the largest package there can be is written, updated, kept and put back", async computer => {
  // 300 files with names of 200 letters, three bytes each, eight folders deep.
  const name = (index: number) => `${String(index).padStart(3, "0")}/${Array.from({ length: 6 }, () => "一".repeat(27)).join("/")}/${"一".repeat(28)}`;
  const files = Object.fromEntries([["SKILL.md", "x"], ...Array.from({ length: 299 }, (_, index) => [name(index), "一".repeat(5_000)])]);
  assert.equal([...name(0)].length, 200);
  assert.equal((await computer.one("add", { name: "report", apps: ["codex", "claude-code"], ...server.pack("v1", files) })).state, "done");
  assert.deepEqual((await computer.row("report"))!.copies.map(copy => copy.clero?.changed), [false, false], "Clero can read what it wrote down");
  await computer.write(`${AGENTS}/SKILL.md`, "edited");
  const { kept } = await computer.agree("update", { name: "report", ...pack2() });
  assert.equal((await computer.one("put_back", { kept })).state, "done");
  assert.equal((await computer.row("report"))!.copies[0]!.files, 300);
  computer.assertTidy();
});

// Ten thousand files would hold up the tests of file watching beside this; see harness-skills-crash.test.ts.
run("10: the largest folder that may be kept is kept and comes back; one entry more is refused", async computer => {
  await Promise.all(Array.from({ length: 100 }, (_, index) => mkdir(computer.at(`${AGENTS}/${index}`), { recursive: true })));
  // With the folder itself, its 100 folders and SKILL.md: 10,000. Together 200 MB.
  for (let index = 0; index < 9_898; index += 1) await writeFile(computer.at(`${AGENTS}/${index % 100}/${index}`), "");
  await computer.write(`${AGENTS}/SKILL.md`, Buffer.alloc(200 * 1024 * 1024, "x"));
  const { state, kept } = await computer.remove("report");
  assert.equal(state, "done");
  assert.equal((await computer.one("put_back", { kept })).state, "done");
  assert.equal(Object.keys(computer.tree(AGENTS)!).length, 10_000);
  await writeFile(computer.at(`${AGENTS}/one-more`), "");
  assert.equal((await computer.remove("report")).code, "not_from_clero", "nobody can agree to it");
  computer.assertTidy();
}, !process.env.CLERO_SKILLS_ALL_CRASHES);

run("11: every kept copy is on some page, each once, also with names no list can show", async computer => {
  const long = "n".repeat(200);
  await computer.write(`.agents/skills/${long}/SKILL.md`, "mine");
  const row = (await computer.list()).skills[0]!;
  assert.equal([...row.name].length, 100);
  const asked = (await computer.apply("remove", { skills: [await computer.removal(row.name)] })).skills[0]!;
  assert.equal((await computer.apply("remove", { skills: [await computer.removal(row.name, agreedTo(asked))] })).state, "done");
  const [kept] = await computer.kept();
  const about = JSON.parse(await computer.read(`.clero/skills/kept/${kept!.id}/note.json`));
  for (let index = 0; index < 250; index += 1) {
    const id = index.toString(16).padStart(24, "0");
    // Many at the same moment, as an operation makes them.
    await computer.write(`.clero/skills/kept/${id}/note.json`, JSON.stringify({ ...about, id, kept_at: new Date(Date.parse(about.kept_at) - Math.floor(index / 120) * 1_000).toISOString() }));
    await computer.write(`.clero/skills/kept/${id}/files/SKILL.md`, "x");
  }
  const first = (await harnessSkillsKept(undefined, { homes: computer.homes }))!;
  assert.deepEqual([first.kept.length, first.next !== null, (await computer.list()).kept_count], [100, true, 251]);
  // The last one of a page can be gone when the next is asked for.
  await rm(computer.at(`.clero/skills/kept/${first.kept.at(-1)!.id}`), { recursive: true });
  const rest = (await harnessSkillsKept(first.next!, { homes: computer.homes }))!;
  assert.equal(new Set([...first.kept, ...rest.kept].map(copy => copy.id)).size, 200);
  assert.deepEqual((await computer.kept()).map(copy => copy.kept_at), (await computer.kept()).map(copy => copy.kept_at).sort().reverse());
  for (const wrong of ["", "x", 5, "../x", `${first.next}x`]) assert.equal(await harnessSkillsKept(wrong, { homes: computer.homes }), null);
  assert.equal((await computer.one("put_back", { kept: [kept!.id], seen: [] })).state, "done");
  assert.equal(await computer.read(`.agents/skills/${long}/SKILL.md`), "mine");
});

// 13

run("13: a version that only lets a file run is another version", async computer => {
  await computer.one("add", { name: "report", apps: ["codex"], ...server.pack("v1", V1) });
  assert.equal(computer.tree(AGENTS)!["scripts/run.sh"], "644 #!/bin/sh one");
  const result = await computer.one("update", { name: "report", ...pack1("v2") });
  assert.deepEqual([result.folders[0]!.state, computer.picture()], ["written", { places: { [AGENTS]: TREE1 }, kept: [], record: { [AGENTS]: "v2" } }]);
  assert.equal((await computer.row("report"))!.copies[0]!.clero!.changed, false);
  await chmod(computer.at(`${AGENTS}/scripts/run.sh`), 0o644);
  assert.equal((await computer.row("report"))!.copies[0]!.clero!.changed, true, "the list sees it too");
}, isWindows);

// 14: flushing, and an end

run("14: each new folder and file is on the disk before a move depends on it", async computer => {
  await computer.write(`${CLAUDE}/SKILL.md`, "mine");
  const open = new Set<string>();
  const wrong: string[] = [];
  const disk = each(computer.disk, async (name, args, call) => {
    await call();
    if (["makeFolder", "createFile", "copyFile", "makeLink"].includes(name)) open.add(String(args[name === "createFile" || name === "makeFolder" ? 0 : 1]));
    if (name === "removeFile" || name === "removeFolder") open.delete(String(args[0]));
    // A move and an exchange flush both folders themselves.
    if (name === "move" || name === "exchange") for (const item of open) if ([args[0], args[1]].some(place => path.dirname(item) === path.dirname(String(place)))) open.delete(item);
    if (name === "flushFolder") for (const item of open) if (path.dirname(item) === args[0]) open.delete(item);
    // Only the empty folder that holds a place may still be open: it is replaced at once.
    if (name === "move" && !String(args[1]).endsWith(".json")) for (const item of open) if (!item.endsWith(".json")) wrong.push(`${path.basename(item)} before ${String(args[1])}`);
  });
  await computer.agree("add", { name: "report", apps: ["codex", "claude-code"], ...pack1() }, { disk });
  await computer.remove("report", { disk });
  assert.deepEqual([wrong, [...open]], [[], []]);
});

run("14: a write that is under way when the program stops ends within its time, or is told as unfinished", async computer => {
  await computer.write(`${AGENTS}/SKILL.md`, "mine");
  await computer.write(`${AGENTS}/film.bin`, Buffer.alloc(30 * 1024 * 1024, 1));
  for (const graceMs of [5_000, 0]) {
    const stop = new AbortController();
    const disk = once(computer.disk, isMoveOutOf(computer, AGENTS), async () => {
      stop.abort();
      if (graceMs === 0) await new Promise(resolve => { setTimeout(resolve, 20); });
    });
    const request = await computer.request("remove", { skills: [await computer.removal("report", agreedTo((await computer.apply("remove", { skills: [await computer.removal("report")] })).skills[0]!))] });
    const started = Date.now();
    const result = await applyHarnessSkills(7, request, computer.options({ disk, stop: stop.signal, graceMs }));
    assert.ok(Date.now() - started < 5_000);
    assert.equal(result.state, graceMs ? "done" : "unfinished");
    if (graceMs) await computer.one("put_back", { kept: result.skills[0]!.kept });
    else {
      const [skill] = (await computer.status(String(request.operation_id)))!.skills;
      assert.deepEqual([skill!.state, skill!.kept.length], ["unfinished", 1]);
      assert.equal((await computer.one("put_back", { kept: skill!.kept })).state, "done");
      assert.equal(await computer.read(`${AGENTS}/SKILL.md`), "mine");
    }
  }
});

// The disk, and Windows

run("another disk: refused before, and also when only the move finds out, and nothing is changed", async computer => {
  await computer.one("add", { name: "report", apps: ["codex"], ...pack1() });
  const disk = each(computer.disk, (name, args, call) => name === "move" && [args[0], args[1]].some(place => String(place) === computer.at(AGENTS)) ? fail("EXDEV") : call());
  await unchanged(computer, "other_disk", () => computer.one("update", { name: "report", ...pack2() }, { disk }), "failed");
});

run("nothing is written on Windows yet; reading goes on", async computer => {
  assert.equal(WRITES_ON_WINDOWS, false);
  await computer.write(".clero/skills/new/x", "left");
  const old = computer.tree(".");
  const result = await applyHarnessSkills(7, await computer.request("add", { name: "report", apps: ["codex"], ...pack1() }), computer.options({ platform: "win32" }));
  assert.deepEqual([result.state, result.skills[0]!.code], ["refused", "not_on_windows_yet"]);
  await computer.starts();
  assert.deepEqual(computer.tree("."), old);
});

run("a link in the place of Clero's own folder is refused, and nothing is remembered in it", async computer => {
  await mkdir(computer.at("elsewhere"));
  await symlink(computer.at("elsewhere"), computer.at(".clero"), "junction");
  const add = () => computer.one("add", { name: "report", apps: ["codex"], ...pack1() }).then(({ state, code }) => [state, code]);
  assert.deepEqual(await add(), ["refused", "folder_is_link"]);
  await rm(computer.at(".clero"));
  await computer.write(".clero/skills/x", "");
  await symlink(computer.at("elsewhere"), computer.at(".clero/skills/kept"), "junction");
  assert.deepEqual(await add(), ["refused", "folder_is_link"]);
  assert.deepEqual([Object.keys(computer.tree("elsewhere")!), await computer.has(".agents")], [[""], false]);
});

