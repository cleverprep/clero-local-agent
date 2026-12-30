import assert from "node:assert/strict";
import fs from "node:fs";
import { chmod, mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import test, { after, before } from "node:test";
import { applyHarnessSkills, harnessSkillsStatus } from "../src/harness-skills/apply.ts";
import type { SkillDisk } from "../src/harness-skills/disk.ts";
import { KEPT_LIMITS } from "../src/harness-skills/kept.ts";
import { agreedTo, Computer, each, fail, isRoot, isWindows, newProgram, PackageServer, withComputer, type DiskCall } from "./harness-skills-home.ts";

/*
 * The findings of the third review, by their numbers, as far as what they are
 * about is still there: what is written down and answered after something went
 * wrong. Each failed before it was fixed.
 */

const server = new PackageServer();
before(() => server.start());
after(() => server.stop());
const run = (name: string, body: (computer: Computer) => Promise<void>, options: { skip?: boolean; variables?: (home: string) => Record<string, string> } = {}) =>
  test(name, { skip: isWindows || options.skip }, () => withComputer(server, body, options.variables));

const [AGENTS, CLAUDE] = [".agents/skills/report", ".claude/skills/report"] as const;
const STORE = ".clero/skills";
const pack = (version: string, text = version) => server.pack(version, { "SKILL.md": text });

type When = (name: DiskCall, args: unknown[]) => boolean;
const into = (computer: Computer, place: string): When => (name, args) => name === "move" && String(args[1]) === computer.at(place);
const outOf = (computer: Computer, place: string): When => (name, args) => name === "move" && String(args[0]) === computer.at(place);
/** Something happens before the n-th call, once. */
function at(disk: SkillDisk, n: number, act: () => Promise<unknown>): SkillDisk & { count: () => number } {
  let count = 0;
  return { ...each(disk, async (_, __, call) => { if (count++ === n) await act(); return call(); }), count: () => count };
}
const jsonIn = async (computer: Computer, folder: string) => {
  const files = (await readdir(computer.at(`${STORE}/${folder}`), { recursive: true })).filter(name => name.endsWith(".json"));
  return Promise.all(files.map(async name => ({ file: computer.at(`${STORE}/${folder}/${name}`), value: JSON.parse(await computer.read(`${STORE}/${folder}/${name}`)) })));
};
const keptIds = async (computer: Computer) => (await readdir(computer.at(`${STORE}/kept`))).filter(name => /^[0-9a-f]{24}$/.test(name));
async function texts(computer: Computer): Promise<string[]> {
  const files = (await readdir(computer.home, { recursive: true, withFileTypes: true })).filter(entry => entry.isFile());
  return Promise.all(files.map(file => readFile(path.join(file.parentPath, file.name), "utf8").catch(() => "")));
}

// 2. An app's folder is never Clero's own

for (const [what, variables, skill] of [
  ["CLAUDE_CONFIG_DIR in the folder for new copies", (home: string) => ({ CLAUDE_CONFIG_DIR: `${home}/${STORE}/new` }), `${STORE}/new/skills/mine/SKILL.md`],
  ["CODEX_HOME in the folder for new copies", (home: string) => ({ CODEX_HOME: `${home}/${STORE}/new` }), `${STORE}/new/skills/mine/SKILL.md`],
  ["CLAUDE_CONFIG_DIR among the kept copies", (home: string) => ({ CLAUDE_CONFIG_DIR: `${home}/${STORE}/kept` }), `${STORE}/kept/skills/mine/SKILL.md`],
  ["CLAUDE_CONFIG_DIR whose skills are Clero's whole folder", (home: string) => ({ CLAUDE_CONFIG_DIR: `${home}/.clero` }), `${STORE}/mine/SKILL.md`],
  ["CODEX_HOME through a link", (home: string) => ({ CODEX_HOME: `${home}/linked` }), `${STORE}/new/skills/mine/SKILL.md`],
  ["an app's folder that is around Clero's", () => ({}), "mine/SKILL.md"]
] as const) {
  run(`2: ${what}: nothing is opened, cleaned or written`, async computer => {
    await computer.write(skill, "mine");
    if (what.includes("through a link")) await symlink(computer.at(`${STORE}/new`), computer.at("linked"));
    if (what.includes("around")) {
      await mkdir(computer.at(".agents"));
      await symlink(computer.home, computer.at(".agents/skills"));
      await computer.write(`${STORE}/new/${"a".repeat(24)}/SKILL.md`, "mine too");
    }
    const old = computer.tree(".");
    await computer.starts().catch(() => undefined);
    const result = await computer.apply("add", { name: "report", apps: ["claude-code"], seen: [], ...pack("v1") });
    assert.deepEqual([result.state, result.skills[0]!.code], ["refused", "folders_overlap"]);
    assert.deepEqual(computer.tree("."), old);
  }, { variables });
}

// 4. What is written down is compared again

run("4: an editor saves while the record is written the second time: no \"done\", and not Clero's", async computer => {
  for (const moment of ["before", "after"] as const) {
    for (const nth of [2, 3, 4]) {
      await rm(computer.at(".clero"), { recursive: true, force: true });
      await rm(computer.at(".agents"), { recursive: true, force: true });
      await computer.one("add", { name: "report", apps: ["codex"], ...pack("v1") });
      let isIn = false;
      let records = 0;
      const save = () => writeFile(computer.at(`${AGENTS}/SKILL.md`), "saved meanwhile");
      const disk = each(computer.disk, async (name, args, call) => {
        if (isIn && name === "createFile") {
          records += 1;
          if (records === 1) return fail("EIO");
          if (records === nth && moment === "before") await save();
        }
        await call();
        if (isIn && name === "createFile" && records === nth && moment === "after") await save();
        if (into(computer, AGENTS)(name, args)) isIn = true;
      });
      const result = await computer.one("update", { name: "report", ...pack("v2") }, { disk });
      const isSaved = await computer.read(`${AGENTS}/SKILL.md`) === "saved meanwhile";
      if (records < nth) continue;
      assert.ok(isSaved);
      // From the third on it can come after everything was looked at: then it is an edit like any other.
      if (nth === 2) assert.notEqual(result.state, "done", moment);
      newProgram();
      await computer.starts();
      assert.notEqual((await computer.row("report"))!.copies[0]!.clero?.changed, false);
    }
  }
});

// 6. An answer after a stop needs evidence

run("6: an update that changes only the version, stopped before it is written down, is not done", async computer => {
  for (let stop = 1, isOver = false; !isOver; stop += 1) {
    await rm(computer.at(".clero"), { recursive: true, force: true });
    await rm(computer.at(".agents"), { recursive: true, force: true });
    await computer.one("add", { name: "report", apps: ["codex"], ...pack("v1", "the same") });
    const request = await computer.request("update", { name: "report", ...pack("v2", "the same") });
    let step = 0;
    await applyHarnessSkills(7, request, computer.options({ disk: each(computer.disk, async (_, __, call) => { if ((step += 1) > stop) throw new Error("dead"); return call(); }) })).catch(() => undefined);
    isOver = step <= stop;
    newProgram();
    await computer.starts();
    const status = await computer.status(String(request.operation_id));
    const version = (await computer.versions("report")).agents;
    if (status?.state === "done") assert.equal(version, "v2", `stopped after ${stop}`);
    // Between the two last things that are written it is done, and nobody can prove it.
    else if (version === "v2") assert.equal(status?.state, "unfinished", `stopped after ${stop}`);
  }
});

run("6: an operation that only kept a place is not called done when nothing is there any more, or another choice stands there", async computer => {
  let added = "";
  const add = async () => {
    const request = await computer.request("add", { name: "report", apps: ["codex"], ...pack("v1") });
    await applyHarnessSkills(7, request, computer.options());
    added = String(request.operation_id);
  };
  const keeps = async (apps: string[]) => {
    const request = await computer.request("set_apps", { name: "report", apps });
    assert.equal((await applyHarnessSkills(7, request, computer.options())).state, "done");
    return String(request.operation_id);
  };
  await add();
  newProgram();
  assert.equal((await computer.status(added))!.state, "done");
  const first = await keeps(["codex", "cursor"]);
  newProgram();
  assert.equal((await computer.status(added))!.state, "unfinished", "the same files and version, but for other apps by now");
  await keeps(["codex", "antigravity"]);
  newProgram();
  assert.equal((await computer.status(first))!.state, "unfinished", "other apps were chosen since");
  const last = await keeps(["codex"]);
  newProgram();
  assert.equal((await computer.status(last))!.state, "done");
  await rm(computer.at(AGENTS), { recursive: true });
  newProgram();
  assert.equal((await computer.status(last))!.state, "unfinished");
  // The same files of another version, put there by hand or by a newer operation.
  await add();
  const again = await computer.request("update", { name: "report", ...pack("v2", "v1") });
  await applyHarnessSkills(7, again, computer.options());
  await computer.one("update", { name: "report", ...pack("v3", "v1") });
  newProgram();
  assert.equal((await computer.status(String(again.operation_id)))!.state, "unfinished");
});

run("6: an operation with nothing to do says the same afterwards, whatever went wrong with its note", async computer => {
  await computer.write(`${AGENTS}/SKILL.md`, "mine");
  for (let n = 0, isOver = false; !isOver; n += 1) {
    const request = await computer.request("fill_in", { name: "report", from: { place: await computer.place("report", "agents") }, apps: ["cursor"] });
    let step = 0;
    const { state } = await applyHarnessSkills(7, request, computer.options({ disk: each(computer.disk, async (_, __, call) => { if (step++ === n) return fail("EIO"); return call(); }) }));
    isOver = step <= n;
    newProgram();
    const later = await computer.status(String(request.operation_id));
    assert.equal(later?.state === "done", state === "done", `error at ${n}: ${state}, then ${later?.state}`);
    if (isOver) assert.equal(state, "done");
  }
});

run("6: what another program finished while this one waited for its turn is read anew", async computer => {
  const request = await computer.request("add", { name: "report", apps: ["codex"], ...pack("v1") });
  await applyHarnessSkills(7, request, computer.options());
  newProgram();
  const [operation] = await jsonIn(computer, "operations");
  const over = JSON.stringify(operation!.value);
  const begun = JSON.stringify({ ...operation!.value, skills: [{ name: "report", code: "stopped", steps: [], stays: [], left: [], idle: null, isAnnounced: false }] });
  // The other program writes its last word at each moment at which this one asks where its files are.
  for (let moment = 1; moment < 200; moment += 1) {
    fs.writeFileSync(operation!.file, begun);
    let asked = 0;
    let isWritten = false;
    const homes = new Proxy(computer.homes, { get: (target, key) => {
      if (key === "home" && (asked += 1) === moment) { fs.writeFileSync(operation!.file, over); isWritten = true; }
      return target[key as keyof typeof target];
    } });
    const { state } = (await harnessSkillsStatus(7, { operation_id: request.operation_id! }, { ...computer.options(), homes }))!;
    // Once it had the lock nothing changes any more. Before that it must not answer from what it read.
    if (!isWritten) break;
    if (state !== "done") {
      // Then it was read after the lock: with the lock held nobody else writes, so that moment does not exist.
      const later = moment;
      assert.ok(later > 6, `moment ${moment}: ${state}`);
      break;
    }
  }
});

// 7. What is kept is really there, and whose it is, is said

run("7: a copy that was to stay and disappears: then the other one does not go", async computer => {
  let last = Infinity;
  for (let n = 0; n < last; n += 1) {
    for (const folder of [".clero", ".agents", ".claude"]) await rm(computer.at(folder), { recursive: true, force: true });
    await computer.one("add", { name: "report", apps: ["codex", "claude-code"], ...pack("v1") });
    let isGone = false;
    let count = 0;
    let movedAt = Infinity;
    const disk = each(computer.disk, async (name, args, call) => {
      if (outOf(computer, CLAUDE)(name, args)) movedAt = count;
      if (count++ === n && movedAt === Infinity) {
        isGone = true;
        await rm(computer.at(AGENTS), { recursive: true, force: true });
      }
      return call();
    });
    const result = await computer.one("set_apps", { name: "report", apps: ["codex"] }, { disk });
    if (movedAt !== Infinity && !isGone) { last = n; continue; }
    assert.notEqual(result.state, "done", `before step ${n}`);
    assert.equal(await computer.has(CLAUDE), true, `before step ${n}: one of the two still has it`);
  }
  assert.ok(last > 3 && last < 100);
});

run("7: a folder that lost its SKILL.md is no copy an app could read: it is asked for, and replaced", async computer => {
  await computer.one("add", { name: "report", apps: ["codex", "claude-code"], ...pack("v1") });
  await rm(computer.at(`${CLAUDE}/SKILL.md`));
  await computer.write(`${CLAUDE}/notes.md`, "mine");
  const wanted = { name: "report", apps: ["codex", "claude-code"] };
  assert.equal((await computer.one("set_apps", wanted)).code, "edited");
  assert.equal((await computer.agree("set_apps", wanted)).state, "done");
  assert.equal(await computer.read(`${CLAUDE}/SKILL.md`), "v1");
  assert.ok((await texts(computer)).includes("mine"));
});

run("7: a copy of the person, put back where Clero has the same files, is the person's", async computer => {
  await computer.write(`${AGENTS}/SKILL.md`, "v1");
  const { kept } = await computer.remove("report");
  await computer.one("add", { name: "report", apps: ["codex"], ...pack("v1") });
  assert.equal((await computer.row("report"))!.copies[0]!.clero!.changed, false);
  assert.equal((await computer.one("put_back", { kept })).state, "done");
  assert.equal((await computer.row("report"))!.copies[0]!.clero, null);
  assert.equal((await computer.one("update", { name: "report", ...pack("v2") })).code, "not_from_clero");
});

// 8. The way is checked right before each move

run("8: a link that comes in the way while the copy is prepared gets no folder", async computer => {
  await mkdir(computer.at("private"));
  for (let n = 0; n < 40; n += 1) {
    await rm(computer.at(".agents"), { recursive: true, force: true });
    const disk = at(computer.disk, n, async () => { if (!await computer.has(".agents")) await symlink(computer.at("private"), computer.at(".agents")); });
    await computer.one("add", { name: "report", apps: ["codex"], seen: [], ...pack("v1") }, { disk });
    assert.deepEqual(computer.tree("private"), { "": "755 folder" }, `before step ${n}`);
    await rm(computer.at(".clero"), { recursive: true, force: true });
  }
});

// 9. Limits that hold, and one bad entry that holds up nothing else

run("9: a place among the kept copies is reserved for each copy that leaves, also for Clero's own", async computer => {
  const limits = { ...KEPT_LIMITS, keptCopies: 3 };
  await computer.one("add", { name: "report", apps: ["codex"], ...pack("v1") });
  for (const version of ["v2", "v3"]) assert.equal((await computer.one("update", { name: "report", ...pack(version) }, { limits })).state, "done");
  for (const name of ["one", "two"]) await computer.write(`.agents/skills/${name}/SKILL.md`, name);
  const skills = async (agreed: ReturnType<typeof agreedTo>[] = [[], []]) => ({ skills: [await computer.removal("one", agreed[0]), await computer.removal("two", agreed[1])] });
  const asked = await computer.apply("remove", await skills(), { limits });
  const both = await computer.apply("remove", await skills(asked.skills.map(agreedTo)), { limits });
  assert.deepEqual(both.skills.map(skill => [skill.state, skill.code]), [["done", null], ["refused", "kept_full"]]);
  assert.equal((await computer.one("update", { name: "report", ...pack("v4") }, { limits })).code, "kept_full");
  assert.equal((await keptIds(computer)).length, 3);
  assert.equal((await computer.one("add", { name: "fresh", apps: ["codex"], ...pack("v1") }, { limits })).state, "done", "what takes nothing away needs no room");
});

run("9: one kept copy nobody can look into holds up nothing that does not need it", async computer => {
  await computer.write(".agents/skills/one/SKILL.md", "one");
  const { kept: [id] } = await computer.remove("one");
  await computer.write(".agents/skills/two/SKILL.md", "two");
  await computer.remove("two");
  await chmod(computer.at(`${STORE}/kept/${id}`), 0);
  try {
    newProgram();
    await computer.starts();
    assert.equal((await computer.one("add", { name: "report", apps: ["codex"], ...pack("v1") })).state, "done");
    assert.equal((await computer.one("update", { name: "report", ...pack("v2") })).state, "done");
    assert.deepEqual([(await computer.kept()).filter(copy => copy.name === "two").length, (await computer.list()).skills.length], [1, 1]);
    await computer.write(".agents/skills/three/SKILL.md", "three");
    assert.equal((await computer.remove("three")).state, "done");
  } finally {
    await chmod(computer.at(`${STORE}/kept/${id}`), 0o700);
  }
}, { skip: isRoot });

run("9: a program that is stopped already makes no folder", async computer => {
  const stop = new AbortController();
  stop.abort();
  const result = await computer.one("add", { name: "report", apps: ["codex"], ...pack("v1") }, { stop: stop.signal });
  assert.deepEqual([result.state, result.code, await computer.has(".clero")], ["failed", "stopped", false]);
  await mkdir(computer.at(STORE), { recursive: true });
  await computer.starts().catch(() => undefined);
  await harnessSkillsStatus(7, { operation_id: "operation-x" }, computer.options({ stop: stop.signal })).catch(() => undefined);
  assert.deepEqual(await readdir(computer.at(STORE)), []);
});

run("9: a stop ends looking through the folders, too", async computer => {
  for (let index = 0; index < 40; index += 1) await computer.write(`.agents/skills/s${index}/SKILL.md`, "x");
  const stop = new AbortController();
  // The last thing before the folders are looked through is the note of the operation.
  const disk = each(computer.disk, async (_, args, call) => { await call(); if (String(args[1]).includes("/operations/")) stop.abort(); });
  const result = await computer.one("add", { name: "s1", apps: ["codex"], ...pack("v1") }, { stop: stop.signal, disk });
  assert.deepEqual([result.state, result.code], ["failed", "stopped"], "and not a question");
});

// 10. Rights from the first moment

test("10: a folder has its rights from the first moment, whatever mask this program was started with", { skip: isWindows }, () => withComputer(server, async computer => {
  await computer.one("add", { name: "report", apps: ["codex"], ...pack("v1") });
  const rights = (file: string) => (fs.lstatSync(computer.at(file)).mode & 0o777).toString(8);
  assert.deepEqual([rights(".clero/skills"), rights(".clero/skills/kept"), rights(".clero/skills/operations"), rights(".agents/skills"), rights(`${AGENTS}/SKILL.md`)], ["700", "700", "700", "755", "644"]);
}));
