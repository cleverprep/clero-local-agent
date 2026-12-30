import assert from "node:assert/strict";
import fs from "node:fs";
import { chmod, mkdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import test, { after, before } from "node:test";
import type { JsonObject } from "@clero-local-agent/protocol";
import { applyHarnessSkills } from "../src/harness-skills/apply.ts";
import type { SkillDisk } from "../src/harness-skills/disk.ts";
import { agreedTo, Computer, each, fail, isRoot, isWindows, newProgram, PackageServer, withComputer, type DiskCall } from "./harness-skills-home.ts";

/*
 * The findings of the fourth review, by their numbers, as far as what they are
 * about is still there: that Clero acts only on the very thing it knows. Each
 * failed before it was fixed.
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
/** The program ends right after the first call that fits, or so many calls later. */
function endsAfter(disk: SkillDisk, when: When, more = 0): SkillDisk {
  let left = Infinity;
  return each(disk, async (name, args, call) => {
    if (left < 0) throw new Error("dead");
    left -= 1;
    await call();
    if (left === Infinity && when(name, args)) left = more - 1;
    if (left < 0) throw new Error("dead");
  });
}
/** Something happens right after the first call that fits. */
function then(disk: SkillDisk, when: When, act: () => Promise<unknown>): SkillDisk {
  let isDone = false;
  return each(disk, async (name, args, call) => {
    await call();
    if (isDone || !when(name, args)) return;
    isDone = true;
    await act();
  });
}
async function removes(computer: Computer, disk?: SkillDisk): Promise<JsonObject> {
  const agreed = agreedTo((await computer.apply("remove", { skills: [await computer.removal("report")] }, { mayBegin: () => false })).skills[0]!);
  const request = await computer.request("remove", { skills: [{ name: "report", seen: await computer.seen("report"), agreed }] });
  await applyHarnessSkills(7, request, computer.options(disk ? { disk } : {}));
  newProgram();
  return request;
}
const clean = async (computer: Computer) => { for (const folder of [".clero", ".agents", ".claude"]) await rm(computer.at(folder), { recursive: true, force: true }); };
const cleroOf = async (computer: Computer) => (await computer.row("report"))?.copies[0]?.clero ?? null;
const stateOf = async (computer: Computer, request: JsonObject) => (await computer.status(String(request.operation_id)))?.state;

// 4. The same files are not the same folder

/** The same files in a new folder. The first one stays elsewhere, so that the new one cannot get its number on the disk. */
async function replaceAlike(computer: Computer, place: string): Promise<void> {
  const text = await computer.read(`${place}/SKILL.md`);
  await rename(computer.at(place), computer.at(`first-${Math.random()}`));
  await computer.write(`${place}/SKILL.md`, text);
}

run("4: the same folder of another program, before it is written down: not Clero's, and no \"done\"", async computer => {
  await mkdir(computer.at(".agents/skills"), { recursive: true });
  const disk = then(computer.disk, into(computer, AGENTS), () => replaceAlike(computer, AGENTS));
  const request = await computer.request("add", { name: "report", apps: ["codex"], ...pack("v1") });
  const { state } = await applyHarnessSkills(7, request, computer.options({ disk }));
  assert.deepEqual([state, await cleroOf(computer)], ["unfinished", null]);
  await computer.starts();
  assert.deepEqual([await stateOf(computer, request), await cleroOf(computer)], ["unfinished", null]);
});

// 7. The last copy an app can use does not go

for (const what of ["a folder", "a link to nowhere", "a file nobody can read"] as const) {
  run(`7: when SKILL.md of the copy that stays is ${what}, the other one does not go for it`, async computer => {
    await computer.one("add", { name: "report", apps: ["codex", "claude-code"], ...pack("v1") });
    await rm(computer.at(`${AGENTS}/SKILL.md`));
    if (what === "a folder") await mkdir(computer.at(`${AGENTS}/SKILL.md`));
    else if (what === "a link to nowhere") await symlink("nowhere", computer.at(`${AGENTS}/SKILL.md`));
    else {
      await writeFile(computer.at(`${AGENTS}/SKILL.md`), "x");
      await chmod(computer.at(`${AGENTS}/SKILL.md`), 0);
    }
    const first = await computer.one("set_apps", { name: "report", apps: ["codex"] });
    assert.deepEqual([first.state, await computer.read(`${CLAUDE}/SKILL.md`)], ["refused", "v1"]);
    const agreed = await computer.agree("set_apps", { name: "report", apps: ["codex"] });
    if (agreed.state === "done") assert.equal(await computer.read(`${AGENTS}/SKILL.md`), "v1");
    else assert.equal(await computer.read(`${CLAUDE}/SKILL.md`), "v1");
  }, { skip: isRoot && what === "a file nobody can read" });
}

run("7: before the second of two copies is replaced, the first one has to be there", async computer => {
  let met = 0;
  for (let more = 0; more < 40; more += 1) {
    await clean(computer);
    await computer.one("add", { name: "report", apps: ["codex", "claude-code"], ...pack("v1") });
    let left = Infinity;
    let isGone = false;
    let isOver = false;
    const disk = each(computer.disk, async (name, args, call) => {
      if (outOf(computer, CLAUDE)(name, args)) isOver = true;
      if (left-- === 0 && !isOver) {
        isGone = true;
        await rm(computer.at(AGENTS), { recursive: true });
      }
      await call();
      if (into(computer, AGENTS)(name, args)) left = more;
    });
    const result = await computer.one("update", { name: "report", ...pack("v2") }, { disk });
    if (!isGone) break;
    met += 1;
    assert.notEqual(result.state, "done", `${more}`);
    assert.equal(await computer.read(`${CLAUDE}/SKILL.md`), "v1", `${more} steps after the first came`);
  }
  assert.ok(met > 8);
});

// 8. Done is told only while it is so

run("8: a removal is not done while something is in the place, whatever is among the kept copies", async computer => {
  await computer.write(`${AGENTS}/SKILL.md`, "mine");
  const request = await removes(computer);
  assert.equal(await stateOf(computer, request), "done");
  await computer.one("add", { name: "report", apps: ["codex"], ...pack("v1") });
  newProgram();
  assert.equal(await stateOf(computer, request), "unfinished");
});

run("8: nor when somebody put something there by hand", async computer => {
  await computer.write(`${AGENTS}/SKILL.md`, "mine");
  const request = await removes(computer);
  await computer.write(`${AGENTS}/SKILL.md`, "mine again");
  assert.equal(await stateOf(computer, request), "unfinished");
});

run("8: a choice of apps is not done any more when another version stands there", async computer => {
  await computer.one("add", { name: "report", apps: ["codex"], ...pack("v1", "the same") });
  const request = await computer.request("set_apps", { name: "report", apps: ["codex", "cursor"] });
  assert.equal((await applyHarnessSkills(7, request, computer.options())).state, "done");
  newProgram();
  assert.equal(await stateOf(computer, request), "done");
  await computer.one("update", { name: "report", ...pack("v2", "the same") });
  newProgram();
  assert.equal(await stateOf(computer, request), "unfinished");
});

run("8: an operation that had nothing to do is not done any more when the copy it counted on is gone", async computer => {
  await computer.write(`${AGENTS}/SKILL.md`, "mine");
  const request = await computer.request("fill_in", { name: "report", from: { place: await computer.place("report", "agents") }, apps: ["cursor"] });
  assert.equal((await applyHarnessSkills(7, request, computer.options())).state, "done");
  newProgram();
  assert.equal(await stateOf(computer, request), "done");
  await rm(computer.at(AGENTS), { recursive: true });
  newProgram();
  assert.equal(await stateOf(computer, request), "unfinished");
});

// 9. The choice of apps goes with the change

run("9: an update for one more app that was stopped right after the move keeps the old choice until the person asks for it again", async computer => {
  await computer.one("add", { name: "report", apps: ["codex"], ...pack("v1") });
  const request = await computer.request("add", { name: "report", apps: ["cursor"], ...pack("v2") });
  await applyHarnessSkills(7, request, computer.options({ disk: endsAfter(computer.disk, into(computer, AGENTS)) }));
  await computer.starts(String(request.operation_id));
  const row = (await computer.row("report"))!;
  assert.deepEqual([row.copies[0]!.clero, row.chosen_apps, row.unfinished?.action, await stateOf(computer, request)], [null, ["codex"], "add", "unfinished"]);
  // Exactly what is asked for is there already: it is only written down.
  const again = await computer.one("add", { name: "report", apps: ["codex", "cursor"], ...pack("v2") });
  const now = (await computer.row("report"))!;
  assert.deepEqual([again.folders[0]!.state, now.copies[0]!.clero!.version_id, now.chosen_apps, now.unfinished], ["unchanged", "v2", ["codex", "cursor"], undefined]);
});

run("9: an operation that says it failed did not change the choice of apps", async computer => {
  await computer.one("add", { name: "report", apps: ["codex"], ...pack("v1") });
  const disk = each(computer.disk, (name, args, call) => into(computer, CLAUDE)(name, args) ? fail("EIO") : call());
  const result = await computer.one("set_apps", { name: "report", apps: ["codex", "claude-code"] }, { disk });
  const row = (await computer.row("report"))!;
  assert.equal(result.state === "failed", row.chosen_apps!.length === 1, `${result.state}: ${row.chosen_apps}`);
  if (result.state === "partial") assert.deepEqual(row.unfinished?.apps, ["claude-code"]);
});

// 10. Clero's own folder

run("10: a setting that leads into a folder of Clero's that is not there yet is refused at once", async computer => {
  await symlink(computer.at(`${STORE}/new`), computer.at("linked"));
  const result = await computer.one("add", { name: "report", apps: ["claude-code"], seen: [], ...pack("v1") });
  assert.deepEqual([result.code, await computer.has(".clero")], ["folders_overlap", false]);
}, { variables: home => ({ CODEX_HOME: `${home}/linked` }) });

run("10: the same through a second link, and a folder above it", async computer => {
  await symlink("second", computer.at("linked"));
  await symlink(computer.at(".clero"), computer.at("second"));
  const result = await computer.one("add", { name: "report", apps: ["codex"], seen: [], ...pack("v1") });
  assert.deepEqual([result.code, await computer.has(".clero")], ["folders_overlap", false]);
}, { variables: home => ({ CLAUDE_CONFIG_DIR: `${home}/linked` }) });

run("10: asking how an operation ended makes nothing in a folder an app reads", async computer => {
  const plain = new Computer(computer.home, server);
  const request = await plain.request("add", { name: "report", apps: ["codex"], ...pack("v1") });
  await applyHarnessSkills(7, request, plain.options());
  newProgram();
  await rm(computer.at(`${STORE}/lock.sqlite`));
  const old = computer.tree(".clero");
  await computer.status(String(request.operation_id)).catch(() => undefined);
  assert.deepEqual(computer.tree(".clero"), old);
}, { variables: home => ({ CLAUDE_CONFIG_DIR: `${home}/${STORE}/kept` }) });

// 11. Asked right before, also when nothing is moved

run("11: a computer that changes hands while the choice of apps is being written keeps the old choice", async computer => {
  await computer.one("add", { name: "report", apps: ["codex"], ...pack("v1") });
  let isTheirs = true;
  const disk = each(computer.disk, async (name, args, call) => {
    await call();
    if (name === "createFile" && String(args[1]).includes('"installed"')) isTheirs = false;
  });
  const result = await computer.one("set_apps", { name: "report", apps: ["codex", "cursor"] }, { disk, mayBegin: () => isTheirs });
  assert.deepEqual([isTheirs, result.state, result.code, (await computer.row("report"))!.chosen_apps], [false, "failed", "stopped", ["codex"]]);
});

run("11: a stop during the very last look before Clero's folder is made: it is not made", async computer => {
  const real = fs.promises.lstat;
  for (let nth = 1; nth < 12; nth += 1) {
    await clean(computer);
    const stop = new AbortController();
    let count = 0;
    let wasThere: boolean | null = null;
    fs.promises.lstat = (async (location: string, ...rest: []) => {
      const result = await real(location, ...rest).then(stats => () => stats, (error: unknown) => () => { throw error; });
      if (location === computer.at(".clero") && (count += 1) === nth) {
        wasThere = fs.existsSync(location);
        stop.abort();
      }
      return result();
    }) as typeof real;
    syncBuiltinESMExports();
    try {
      await computer.one("add", { name: "report", apps: ["codex"], seen: [], ...pack("v1") }, { stop: stop.signal });
    } finally {
      fs.promises.lstat = real;
      syncBuiltinESMExports();
    }
    if (wasThere === null) break;
    if (!wasThere) assert.equal(await computer.has(".clero"), false, `look ${nth}`);
  }
});

