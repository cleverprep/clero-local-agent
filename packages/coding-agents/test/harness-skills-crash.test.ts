import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdir, open, readFile, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import test, { after, before } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { HarnessSkillsOperation, JsonObject } from "@clero-local-agent/protocol";
import { applyHarnessSkills } from "../src/harness-skills/apply.ts";
import type { SkillDisk } from "../src/harness-skills/disk.ts";
import { skillHomes } from "../src/harness-skills/folders.ts";
import { identityNow } from "../src/harness-skills/tree.ts";
import {
  agreedTo, assertNoViolations, assertTemporary, Computer, each, fail, isWindows, openOf, newProgram, PackageServer, temporaryHome, testDisk, violations, withComputer, withEnvironment
} from "./harness-skills-home.ts";
import { sorted, treePicture, type Picture, type TreePicture } from "./harness-skills-picture.ts";

/*
 * Every action is stopped after every single step on the disk, flushes
 * included, in invented home folders. The next program changes nothing by
 * itself; every place is as it was, as it was asked for, or empty with the old
 * copy among the kept ones; and what the answer says is so. Then the person asks
 * for the same again. How the disk looks before and after is written down here
 * by hand, for each action: nothing of it is taken from what the program did.
 *
 * This file is also the program that is killed: see `asChild`.
 *
 * With CLERO_SKILLS_ALL_CRASHES=1 every combination of stops is tried, which
 * takes some minutes. Without it a stop after each step is, and of the rest a
 * part, one at a time: thousands of changed files hold up macOS's news about
 * files, and with it the tests of file watching beside this.
 */
const EVERYTHING = Boolean(process.env.CLERO_SKILLS_ALL_CRASHES);
const EVERY = ["claude-code", "codex", "cursor", "antigravity"] as const;
const server = new PackageServer();

// The skills in the pictures

const V1: TreePicture = { "": "755 folder", "SKILL.md": "644 one", "run.sh": "755 #!/bin/sh one" };
const V2: TreePicture = { "": "755 folder", "SKILL.md": "644 two", "docs": "755 folder", "docs/a.md": "644 two" };
/** Somebody's own, with everything a program could lose. */
const MINE: TreePicture = {
  "": "755 folder", "SKILL.md": "640 mine", ".git": "755 folder", ".git/HEAD": "444 history", ".DS_Store": "644 x", "empty": "700 folder",
  "link": "-> ../nowhere", "locked": "555 folder", "locked/inner.sh": "750 #!/bin/sh"
};
/** Clero's first version, edited. */
const EDITED: TreePicture = { ...V1, "SKILL.md": "644 edited", "notes.txt": "600 mine" };
const WANTED: TreePicture = { "": "755 folder", "SKILL.md": "644 the one I want" };
const [A, C, U, G] = [".agents/skills/report", ".claude/skills/report", ".cursor/skills/report", ".gemini/config/skills/report"] as const;
const [HAND, SHORT] = [".agents/skills/hand", ".claude/skills/short"] as const;
const link = (target: string): TreePicture => ({ "": `-> ${target}` });
const TO_HAND = link("../../.agents/skills/hand");
const DOTFILES = link("../../dotfiles");

const pack1 = () => server.pack("v1", { "SKILL.md": "one", "run.sh": "#!/bin/sh one" }, ["run.sh"]);
const pack2 = () => server.pack("v2", { "SKILL.md": "two", "docs/a.md": "two" });

/** `kept`: the person's copies. `own`: Clero's own unchanged ones, which are kept too. */
type Disk = Picture & { own: Picture["kept"] };
type End = { answer: "done" | "partial" | "failed" | "refused"; onlyAfterErrors?: true } & Disk;
type Scenario = {
  /** What of `before` was not made by hand but by Clero. */
  installed?: (computer: Computer) => Promise<unknown>;
  before: Disk;
  request: (computer: Computer) => Promise<[string, Record<string, unknown>]>;
  /** The same after a stop, when the first request cannot be made any more. */
  again?: (computer: Computer) => Promise<[string, Record<string, unknown>]>;
  /** When nothing but whole places counts: in the order in which the operation comes by them. `before` is always one too, answered with `failed`. */
  ends: End[];
};
const addV1 = (apps: readonly string[]) => (computer: Computer) => computer.one("add", { name: "report", apps, ...pack1() });
const none: Disk = { places: {}, kept: [], own: [], record: {} };

const SCENARIOS: Record<string, Scenario> = {
  "add": {
    before: none,
    request: async () => ["add", { name: "report", apps: EVERY, ...pack1() }],
    ends: [
      { ...none, answer: "partial", places: { [A]: V1 }, record: { [A]: "v1" } },
      { ...none, answer: "done", places: { [A]: V1, [C]: V1 }, record: { [A]: "v1", [C]: "v1" } }
    ]
  },
  "add in place of others": {
    before: { ...none, places: { [A]: MINE, [C]: DOTFILES, [U]: WANTED } },
    request: async () => ["add", { name: "report", apps: EVERY, ...pack1() }],
    ends: [
      { ...none, answer: "partial", places: { [A]: V1, [C]: DOTFILES, [U]: WANTED }, kept: [[A, MINE]], record: { [A]: "v1" } },
      { ...none, answer: "partial", places: { [A]: V1, [C]: V1, [U]: WANTED }, kept: [[A, MINE], [C, DOTFILES]], record: { [A]: "v1", [C]: "v1" } },
      { ...none, answer: "done", places: { [A]: V1, [C]: V1 }, kept: [[A, MINE], [C, DOTFILES], [U, WANTED]], record: { [A]: "v1", [C]: "v1" } }
    ]
  },
  "update": {
    installed: addV1(EVERY),
    before: { ...none, places: { [A]: V1, [C]: V1 }, record: { [A]: "v1", [C]: "v1" } },
    request: async () => ["update", { name: "report", ...pack2() }],
    ends: [
      { ...none, answer: "partial", places: { [A]: V2, [C]: V1 }, own: [[A, V1]], record: { [A]: "v2", [C]: "v1" } },
      { ...none, answer: "done", places: { [A]: V2, [C]: V2 }, own: [[A, V1], [C, V1]], record: { [A]: "v2", [C]: "v2" } }
    ]
  },
  "update of an edited skill": {
    installed: addV1(EVERY),
    before: { ...none, places: { [A]: V1, [C]: EDITED }, record: { [A]: "v1", [C]: "v1" } },
    request: async () => ["update", { name: "report", ...pack2() }],
    ends: [
      { ...none, answer: "partial", places: { [A]: V2, [C]: EDITED }, own: [[A, V1]], record: { [A]: "v2", [C]: "v1" } },
      { answer: "done", places: { [A]: V2, [C]: V2 }, own: [[A, V1]], kept: [[C, EDITED]], record: { [A]: "v2", [C]: "v2" } }
    ]
  },
  "set_apps": {
    installed: addV1(["codex", "claude-code"]),
    before: { ...none, places: { [A]: V1, [C]: EDITED }, record: { [A]: "v1", [C]: "v1" } },
    request: async () => ["set_apps", { name: "report", apps: ["cursor", "antigravity"] }],
    ends: [
      { ...none, answer: "partial", places: { [A]: V1, [C]: EDITED, [U]: V1 }, record: { [A]: "v1", [C]: "v1", [U]: "v1" } },
      { ...none, answer: "partial", places: { [A]: V1, [C]: EDITED, [U]: V1, [G]: V1 }, record: { [A]: "v1", [C]: "v1", [U]: "v1", [G]: "v1" } },
      { ...none, answer: "partial", places: { [C]: EDITED, [U]: V1, [G]: V1 }, own: [[A, V1]], record: { [C]: "v1", [U]: "v1", [G]: "v1" } },
      { answer: "done", places: { [U]: V1, [G]: V1 }, own: [[A, V1]], kept: [[C, EDITED]], record: { [U]: "v1", [G]: "v1" } }
    ]
  },
  "fill_in everywhere": {
    installed: addV1(EVERY),
    before: { ...none, places: { [A]: V1, [C]: EDITED, [U]: WANTED }, record: { [A]: "v1", [C]: "v1" } },
    request: async computer => ["fill_in", { name: "report", from: { place: await computer.place("report", "cursor") }, apps: EVERY }],
    ends: [
      { ...none, answer: "partial", places: { [A]: WANTED, [C]: EDITED, [U]: WANTED }, own: [[A, V1]], record: { [C]: "v1" } },
      { answer: "done", places: { [A]: WANTED, [C]: WANTED, [U]: WANTED }, own: [[A, V1]], kept: [[C, EDITED]], record: {} }
    ]
  },
  "adopt": {
    before: { ...none, places: { [A]: V1, [C]: link("../../.agents/skills/report"), [U]: MINE } },
    request: async () => ["adopt", { name: "report", ...pack1() }],
    ends: [
      { ...none, answer: "partial", places: { [A]: V1, [C]: link("../../.agents/skills/report"), [U]: MINE }, record: { [A]: "v1" } },
      { ...none, answer: "partial", places: { [A]: V1, [C]: V1, [U]: MINE }, kept: [[C, link("../../.agents/skills/report")]], record: { [A]: "v1", [C]: "v1" } },
      { ...none, answer: "done", places: { [A]: V1, [C]: V1, [U]: V1 }, kept: [[C, link("../../.agents/skills/report")], [U, MINE]], record: { [A]: "v1", [C]: "v1", [U]: "v1" } }
    ]
  },
  "adopt without touching files": {
    before: { ...none, places: { [A]: V1 } },
    request: async () => ["adopt", { name: "report", ...pack1() }],
    ends: [{ ...none, answer: "done", places: { [A]: V1 }, record: { [A]: "v1" } }]
  },
  "remove several": {
    installed: addV1(EVERY),
    before: { ...none, places: { [A]: V1, [C]: EDITED, [HAND]: MINE, [SHORT]: TO_HAND }, record: { [A]: "v1", [C]: "v1" } },
    request: async computer => ["remove", { skills: await Promise.all(["hand", "report", "short"].map(name => computer.removal(name))) }],
    // The skill the link leads to goes last.
    ends: [
      { ...none, answer: "partial", places: { [C]: EDITED, [HAND]: MINE, [SHORT]: TO_HAND }, own: [[A, V1]], record: { [C]: "v1" } },
      { ...none, answer: "partial", places: { [HAND]: MINE, [SHORT]: TO_HAND }, own: [[A, V1]], kept: [[C, EDITED]] },
      { ...none, answer: "partial", places: { [HAND]: MINE }, own: [[A, V1]], kept: [[C, EDITED], [SHORT, TO_HAND]] },
      { ...none, answer: "done", own: [[A, V1]], kept: [[HAND, MINE], [C, EDITED], [SHORT, TO_HAND]] },
      // One that does not work holds up no other.
      { ...none, answer: "partial", onlyAfterErrors: true, places: { [A]: V1, [C]: EDITED }, kept: [[HAND, MINE], [SHORT, TO_HAND]], record: { [A]: "v1", [C]: "v1" } },
      { ...none, answer: "partial", onlyAfterErrors: true, places: { [C]: EDITED }, own: [[A, V1]], kept: [[HAND, MINE], [SHORT, TO_HAND]], record: { [C]: "v1" } }
    ]
  },
  "put_back over other versions": {
    installed: async computer => {
      await addV1(EVERY)(computer);
      await make(computer, A, EDITED);
      await computer.agree("update", { name: "report", ...pack2() });
    },
    before: { places: { [A]: V2, [C]: WANTED }, own: [[C, V1]], kept: [[A, EDITED]], record: { [A]: "v2", [C]: "v2" } },
    request: async computer => ["put_back", { kept: (await computer.kept()).filter(copy => copy.clero!.changed).map(copy => copy.id) }],
    again: async computer => ["put_back", { kept: (await computer.kept()).filter(copy => isSame(computer.tree(`.clero/skills/kept/${copy.id}/files`), EDITED)).map(copy => copy.id).slice(-1) }],
    // What was put back stays among the kept ones as well.
    ends: [
      { answer: "partial", places: { [A]: EDITED, [C]: WANTED }, own: [[A, V2], [C, V1]], kept: [[A, EDITED]], record: { [C]: "v2" } },
      { answer: "done", places: { [A]: EDITED, [C]: EDITED }, own: [[A, V2], [C, V1]], kept: [[A, EDITED], [C, WANTED]], record: {} }
    ]
  },
  "put_back what nobody has": {
    installed: async computer => {
      await make(computer, HAND, MINE);
      await make(computer, ".claude/skills/hand", TO_HAND);
      await computer.remove("hand");
    },
    before: { ...none, kept: [[HAND, MINE], [".claude/skills/hand", TO_HAND]] },
    request: async computer => ["put_back", { kept: (await computer.kept()).toSorted((one, two) => Number(one.link) - Number(two.link)).map(copy => copy.id) }],
    again: async computer => {
      const missing = (await computer.kept()).filter(copy => copy.name === "hand" && computer.tree(copy.path.slice(2)) === null);
      return ["put_back", { kept: missing.toSorted((one, two) => Number(one.link) - Number(two.link)).map(copy => copy.id) }];
    },
    ends: [
      { ...none, answer: "partial", places: { [HAND]: MINE }, kept: [[HAND, MINE], [".claude/skills/hand", TO_HAND]] },
      { ...none, answer: "done", places: { [HAND]: MINE, ".claude/skills/hand": TO_HAND }, kept: [[HAND, MINE], [".claude/skills/hand", TO_HAND]] }
    ]
  }
};

/** Puts on the disk what a picture says. */
async function make(computer: Computer, place: string, tree: TreePicture): Promise<void> {
  await rm(computer.at(place), { recursive: true, force: true });
  await mkdir(path.dirname(computer.at(place)), { recursive: true });
  const rights: [string, number][] = [];
  for (const [name, value] of Object.entries(tree).sort(([one], [two]) => one.length - two.length)) {
    const at = name ? path.join(computer.at(place), name) : computer.at(place);
    const [mode, what] = [value.slice(0, 3), value.slice(4)];
    if (value.startsWith("-> ")) await symlink(value.slice(3), at);
    else {
      if (what === "folder") await mkdir(at);
      else await writeFile(at, what);
      rights.unshift([at, Number.parseInt(mode, 8)]);
    }
  }
  for (const [at, mode] of rights) await chmod(at, mode);
}

const inOrder = ({ places, kept, own, record }: Disk): Disk => ({ places, record, kept: sorted(kept), own: sorted(own) });
const diskOf = (computer: Computer): Disk => ({ ...computer.picture(), own: computer.own() });
const isSame = (one: unknown, two: unknown): boolean => {
  try {
    assert.deepEqual(one, two);
    return true;
  } catch {
    return false;
  }
};
const isDisk = (one: Disk, two: Disk) => isSame(inOrder(one), inOrder(two));

type Dying = { disk: SkillDisk; steps: () => number; isDead: () => boolean };
/**
 * Dies with the n-th step: from then on every call fails, so that nothing can
 * be cleared up. `half`: in the middle of writing a file, else after the step.
 * `meanwhile`: what another program does right before the end.
 */
function dyingDisk(disk: SkillDisk, n: number, when: "half" | "after" = "after", meanwhile = async () => {}): Dying {
  let steps = 0;
  let isDead = false;
  return {
    steps: () => steps,
    isDead: () => isDead,
    disk: each(disk, async (name, args, call) => {
      if (isDead) throw new Error("dead");
      steps += 1;
      if (steps !== n) return call();
      if (when === "half" && (name === "createFile" || name === "copyFile")) {
        const content = name === "createFile" ? Buffer.from(args[1] as string) : await readFile(args[0] as string);
        await writeFile(args[name === "createFile" ? 0 : 1] as string, content.subarray(0, content.length >> 1));
      } else await call().catch(() => undefined);
      await meanwhile();
      isDead = true;
      throw new Error("dead");
    })
  };
}

/**
 * Watches the rules that hold at every moment, not only at the end: in the
 * apps' folders nothing but whole moves, links and new empty folders; nothing
 * is deleted among the kept copies; and never less than a whole skill in a
 * place. What it sees is written down, for whoever is watched catches errors.
 */
function watched(computer: Computer, known: readonly TreePicture[], disk: SkillDisk = computer.disk): SkillDisk {
  const report = (what: string) => violations.push(what);
  return each(disk, async (name, args, call) => {
    const places = args.filter(arg => typeof arg === "string").map(arg => path.relative(computer.home, arg as string));
    const target = name === "makeLink" || name === "move" || name === "copyFile" ? places[1]! : places[0]!;
    const isApps = (place: string) => !place.startsWith(".clero");
    if (["createFile", "copyFile", "removeFolder", "setMode"].includes(name) && isApps(target)) report(`${name} in an app's folder: ${target}`);
    // The one thing that goes from an app's folder by its name: a link, once the same one is among the kept copies.
    const isLinkOf = (tree: TreePicture | null) => tree !== null && tree[""]!.startsWith("-> ");
    if (name === "removeFile" && isApps(target)) {
      const tree = computer.tree(target);
      if (!isLinkOf(tree) || !computer.picture().kept.some(([place, kept]) => place === target && isSame(tree, kept))) report(`removeFile in an app's folder: ${target}`);
    }
    if (["removeFile", "removeFolder"].includes(name) && target.includes("/files") && !isLinkOf(computer.tree(target))) report(`${name} among the kept copies: ${target}`);
    if (name === "move" && isApps(places[0]!) && !/^\.clero\/skills\/kept\/[0-9a-f]{24}\/files$/.test(target.replace(/\/$/, ""))) report(`moved to ${target}`);
    if (name === "move" && isApps(target) && !/skills\/[^/]+$/.test(target)) report(`moved into ${target}`);
    await call();
    if (isApps(target) || isApps(places[0]!)) for (const [place, tree] of Object.entries(computer.picture().places)) if (!known.some(item => isSame(item, tree))) report(`not whole after ${name}: ${place}`);
  });
}

async function stage(scenario: Scenario, run: (computer: Computer, request: JsonObject) => Promise<void>): Promise<void> {
  // All in one folder: hundreds that come and go in the folder every test uses are what holds up file watching most.
  const folder = await temporaryHome("computer-", home.value);
  try {
    const computer = new Computer(folder, server);
    await scenario.installed?.(computer);
    for (const [place, tree] of Object.entries(scenario.before.places)) if (!isSame(computer.tree(place), tree)) await make(computer, place, tree);
    assert.deepEqual(diskOf(computer), inOrder(scenario.before), "the disk before");
    // The person is asked, by a program that may change nothing, and says yes.
    const [action, args] = await scenario.request(computer);
    const asked = await computer.apply(action, args, { mayBegin: () => false });
    assert.deepEqual(diskOf(computer), inOrder(scenario.before), "asking changes nothing");
    const agreed = asked.skills.map(agreedTo);
    const yes = action === "remove" ? { skills: (args.skills as object[]).map((skill, index) => ({ ...skill, agreed: agreed[index] })) } : { ...args, agreed: agreed[0] };
    await run(computer, await computer.request(action, yes));
    assertNoViolations();
  } finally {
    // Folders without the right to write cannot be emptied.
    for (const [name, value] of Object.entries(treePicture(folder) ?? {})) if (value.endsWith(" folder")) await chmod(path.join(folder, name), 0o755).catch(() => undefined);
    await rm(folder, { recursive: true, force: true });
  }
}

/** Runs all at once would hold too many files open. */
async function inTurns<T>(items: readonly T[], run: (item: T) => Promise<unknown>): Promise<void> {
  for (const item of items) await run(item);
}

/** When nothing goes wrong it is the last of the ends, and this many steps. */
async function countSteps(scenario: Scenario): Promise<number> {
  let steps = 0;
  await stage(scenario, async (computer, request) => {
    const counting = dyingDisk(watched(computer, wholeIn(scenario)), Infinity);
    const result = await applyHarnessSkills(7, request, computer.options({ disk: counting.disk }));
    assert.deepEqual([result.state, diskOf(computer)], ["done", inOrder(scenario.ends.find(end => end.answer === "done")!)]);
    computer.assertTidy();
    steps = counting.steps();
  });
  assert.ok(steps > 10);
  return steps;
}
const wholeIn = ({ before, ends }: Scenario) => [before, ...ends].flatMap(disk => Object.values(disk.places));

const FOLDERS: Record<string, string> = { agents: ".agents/skills", claude: ".claude/skills", cursor: ".cursor/skills", antigravity: ".gemini/config/skills" };
const placesOf = (disk: Disk, place: string): TreePicture | null => disk.places[place] ?? null;

/** After a stop or an error: what is there, what is said of it, and that the person can go on. `answer`: what somebody was told, if anybody was. */
async function assertLeft(computer: Computer, request: JsonObject, scenario: Scenario, answer: HarnessSkillsOperation | null, message: string): Promise<string> {
  const id = String(request.operation_id);
  await computer.starts(id);
  const now = diskOf(computer);
  const say = (text: string) => `${message}: ${text}\n${JSON.stringify({ answer, now }, null, 1)}`;
  const last = scenario.ends.find(end => end.answer === "done")!;
  const all = [...now.kept, ...now.own];
  for (const place of new Set([scenario.before, last, now].flatMap(disk => Object.keys(disk.places)))) {
    const [was, is, wanted] = [placesOf(scenario.before, place), placesOf(now, place), placesOf(last, place)];
    if (isSame(is, was)) continue;
    assert.ok(is === null || isSame(is, wanted), say(`${place} is as it was, as it was asked for, or empty`));
    if (was) assert.ok(all.some(([from, tree]) => from === place && isSame(tree, was)), say(`what was in ${place} is among the kept copies`));
  }
  for (const [place, tree] of [...scenario.before.kept, ...scenario.before.own]) assert.ok(all.some(([from, kept]) => from === place && isSame(kept, tree)), say("what was kept before is still kept"));
  const status = await computer.status(id);
  const ends: End[] = [{ answer: "failed", ...scenario.before }, ...scenario.ends];
  if (status) {
    if (status.state !== "unfinished") assert.ok(ends.some(end => end.answer === status.state && isSame(end.places, now.places) && isSame(end.record, now.record)), say(`it is ${status.state}`));
    for (const skill of status.skills) {
      for (const { folder, state, now: there } of skill.folders) {
        const place = `${FOLDERS[folder]}/${skill.name}`;
        const [is, was, wanted] = [placesOf(now, place), placesOf(scenario.before, place), placesOf(last, place)];
        if (["written", "removed", "unchanged"].includes(state)) assert.ok(isSame(is, wanted), say(`${place} is ${state}`));
        if (state === "not_done") assert.ok(isSame(is, was), say(`${place} is as before`));
        assert.equal(there !== undefined, state === "failed" && status.state === "unfinished" && there !== undefined, say("what is there now is told where it is open"));
        if (there === "nothing") assert.equal(is, null, say(`${place} is empty`));
        if (there === "new") assert.ok(isSame(is, wanted), say(`${place} has the new one`));
        if (there === "old") assert.ok(isSame(is, was), say(`${place} has the old one`));
        assert.ok(there !== "other" && there !== "unknown", say("nobody else was here"));
        // Whatever is missing now can be put back by what the answer names.
        if (is === null && was !== null && wanted !== null) assert.ok(skill.kept.some(kept => isSame(computer.tree(`.clero/skills/kept/${kept}/files`), was)), say(`the old one of ${place} is named`));
      }
    }
    const again = await applyHarnessSkills(7, request, computer.options());
    assert.deepEqual({ ...again, finished_at: null }, { ...status, finished_at: null }, say("asked again"));
  } else assert.ok(isDisk(now, scenario.before), say("nobody knows of it, so nothing was changed"));
  if (answer && status && answer.state !== "refused") {
    // What somebody was told stays true. Only what was never written down is less sure afterwards.
    if (answer.state === "done") assert.equal(status.state, "done", say("the answer was true"));
    if (status.state === "done") assert.ok(["done", "unfinished"].includes(answer.state), say("nobody was told that it failed"));
  }
  assert.deepEqual(diskOf(computer), now, say("asking changes nothing"));
  // And it is not in the way of another one.
  assert.equal((await computer.one("add", { name: "next", apps: ["antigravity"], ...pack1() })).state, "done", message);
  await computer.remove("next");
  return status?.state ?? "failed";
}

/** The person says yes to everything, and asks for the same again: then all of it is as it was asked for. */
async function redo(computer: Computer, scenario: Scenario, message: string): Promise<void> {
  const last = scenario.ends.find(end => end.answer === "done")!;
  if (isSame(computer.picture().places, last.places) && isSame(computer.picture().record, last.record)) return;
  const [action, args] = await scenario.again?.(computer) ?? await scenario.request(computer);
  // A skill that a link leads to goes after the link.
  if (action === "remove") for (const name of ["short", "hand", "report"]) await computer.remove(name);
  else {
    const result = await computer.agree(action, args);
    assert.equal(result.state, "done", `${message}, again: ${JSON.stringify(result)}`);
  }
  assert.deepEqual(computer.picture().places, last.places, `${message}, again`);
  for (const row of (await computer.list()).skills) assert.equal(row.unfinished, undefined, `${message}, again: nothing of ${row.name} is open any more`);
}

const home = { value: "" };
/** The home folder of the whole process is an empty temporary one, whatever home each run has. */
const crashTest = (name: string, run: () => Promise<void>) => test(name, { skip: isWindows }, () => withEnvironment(home.value, async () => {
  await run();
  await assertTemporary(home.value);
  assertNoViolations();
}));
const upTo = (count: number) => Array.from({ length: count }, (_, index) => index + 1);

if (process.env.CLERO_SKILLS_CHILD) await asChild(JSON.parse(process.env.CLERO_SKILLS_CHILD) as ChildTask);
else {
  before(async () => {
    home.value = await temporaryHome("clero-skills-none-");
    await server.start();
  });
  after(async () => {
    await server.stop();
    await rm(home.value, { recursive: true, force: true });
  });

  crashTest("the helpers of these tests fail when they should", async () => {
    await withComputer(server, async computer => {
      // A program that catches every error does not hide what it did.
      await computer.disk.removeFile("/nowhere/at/all", {} as never).catch(() => undefined);
      assert.throws(assertNoViolations, /outside of the temporary home/);
      assert.doesNotThrow(assertNoViolations, "each is told once");
      await make(computer, A, V1);
      const disk = watched(computer, [V1]);
      await disk.ready();
      await disk.setMode(computer.at(`${A}/SKILL.md`), 0o600, { parent: identityNow(computer.at(A))!, id: identityNow(computer.at(`${A}/SKILL.md`))! }).catch(() => undefined);
      assert.throws(assertNoViolations, /setMode in an app's folder.*not whole after setMode/s);
      await mkdir(computer.at(".clero/skills/kept/x/files"), { recursive: true });
      await computer.write(".clero/skills/kept/x/note.json", JSON.stringify({ installed: null, path: computer.at(A) }));
      await disk.removeFolder(computer.at(".clero/skills/kept/x/files"), {} as never).catch(() => undefined);
      await disk.move(computer.at(A), computer.at("elsewhere"), {} as never).catch(() => undefined);
      assert.throws(assertNoViolations, /among the kept copies.*moved to elsewhere/s);
      // A disk that is another one than was written down.
      assert.equal(isDisk(none, { ...none, places: { [A]: V1 } }), false);
      assert.equal(isDisk({ ...none, kept: [[A, V1]] }, { ...none, kept: [[A, { ...V1, "SKILL.md": "600 one" }]] }), false);
    });
    await assert.rejects(assertTemporary(process.cwd()));
    await assert.rejects(assertTemporary("/"));
    const { homedir } = await import("node:os").then(os => os.userInfo());
    await assert.rejects(assertTemporary(homedir), "the real home folder");
    await assert.rejects(withEnvironment(homedir, async () => undefined));
  });

  for (const [name, scenario] of Object.entries(SCENARIOS)) {
    crashTest(`${name}: after a stop at any step nothing is lost, the next start changes nothing, and the person can go on`, async () => {
      const steps = await countSteps(scenario);
      const met = new Set<string>();
      for (const n of upTo(steps)) {
        for (const when of EVERYTHING || n % 5 === 0 ? ["half", "after"] as const : ["after"] as const) {
          await stage(scenario, async (computer, request) => {
            const { disk, isDead } = dyingDisk(watched(computer, wholeIn(scenario)), n, when);
            const answer = await applyHarnessSkills(7, request, computer.options({ disk }));
            assert.ok(isDead());
            const message = `${name}, ${when} step ${n} of ${steps}`;
            met.add(await assertLeft(computer, request, scenario, answer, message));
            await redo(computer, scenario, message);
          });
        }
      }
      for (const state of ["failed", "unfinished", "done"]) assert.ok(met.has(state), `${state} was met`);
    });

    crashTest(`${name}: a second stop, while the person asks again, loses nothing either`, async () => {
      const steps = await countSteps(scenario);
      await inTurns(upTo(steps).filter(n => EVERYTHING ? n % 3 === 0 : n === Math.ceil(steps * 0.6)), async n => {
        for (let isOver = false, m = 1; !isOver; m += EVERYTHING ? 1 : 3) {
          await stage(scenario, async (computer, request) => {
            await applyHarnessSkills(7, request, computer.options({ disk: dyingDisk(computer.disk, n).disk }));
            newProgram();
            const { disk, isDead } = dyingDisk(watched(computer, wholeIn(scenario)), m, m % 2 ? "after" : "half");
            const [action, args] = await scenario.again?.(computer) ?? await scenario.request(computer);
            // Everything was back before the first stop: there is nothing to ask for again.
            if (Array.isArray(args.kept) && args.kept.length === 0) {
              isOver = true;
              return;
            }
            const asked = await computer.apply(action, args, { mayBegin: () => false });
            const agreed = asked.skills.map(agreedTo);
            const yes = action === "remove" ? { skills: (args.skills as object[]).map((skill, index) => ({ ...skill, agreed: agreed[index] })) } : { ...args, agreed: agreed[0] };
            const second = await computer.request(action, yes);
            await applyHarnessSkills(7, second, computer.options({ disk }));
            isOver = !isDead();
            const message = `${name}, step ${n} of ${steps}, then step ${m} of the next one`;
            await computer.starts(String(request.operation_id), String(second.operation_id));
            const now = diskOf(computer);
            for (const [place, tree] of [...Object.entries(scenario.before.places), ...scenario.before.kept, ...scenario.before.own]) {
              assert.ok(isSame(now.places[place], tree) || [...now.kept, ...now.own].some(([from, kept]) => from === place && isSame(kept, tree)), `${message}: ${place} is there or kept: ${JSON.stringify(now, null, 1)}`);
            }
            await redo(computer, scenario, message);
          });
        }
      });
    });

    crashTest(`${name}: an error at any step leaves what the answer says`, async () => {
      const steps = await countSteps(scenario);
      const points = upTo(steps).flatMap(n => ["ENOSPC", "EACCES", "EIO", "EBUSY"].filter((_, index) => EVERYTHING || index === n % 4).map(code => ({ n, code })));
      await inTurns(points, ({ n, code }) => stage(scenario, async (computer, request) => {
        let count = 0;
        const disk = each(computer.disk, (call, _, go) => {
          count += 1;
          // A full disk stays full: only what frees room, or needs none, still works.
          const isFull = code === "ENOSPC" && count >= n && ["createFile", "copyFile", "makeFolder", "makeLink"].includes(call);
          return count === n || isFull ? fail(code) : go();
        });
        const answer = await applyHarnessSkills(7, request, computer.options({ disk: watched(computer, wholeIn(scenario), disk) }));
        const message = `${name}, ${code} at step ${n} of ${steps}`;
        if (answer.state !== "done") assert.ok(answer.skills.some(skill => skill.code !== null), message);
        if (answer.state === "failed") {
          assert.deepEqual([computer.picture().places, computer.picture().record], [scenario.before.places, scenario.before.record], `${message}: ${JSON.stringify(answer)}`);
          for (const row of (await computer.list()).skills) assert.equal(row.unfinished, undefined, `${message}: failed means that nothing is open`);
        }
        await assertLeft(computer, request, scenario, answer, message);
        await redo(computer, scenario, message);
      }));
    });
  }

  // Another program saves a file at the very moment of the stop

  const LATE = "saved by an editor";
  const EDITED_LATE = (tree: TreePicture): TreePicture => ({ ...tree, "SKILL.md": `${tree["SKILL.md"]!.slice(0, 3)} ${LATE}` });
  const LATE_CASES: Record<string, Omit<Scenario, "ends">> = {
    "update": { installed: addV1(["codex"]), before: { ...none, places: { [A]: V1 }, record: { [A]: "v1" } }, request: async () => ["update", { name: "report", ...pack2() }] },
    "remove": { before: { ...none, places: { [A]: WANTED } }, request: async computer => ["remove", { skills: [await computer.removal("report")] }] },
    "add in place of another": { before: { ...none, places: { [A]: WANTED } }, request: async () => ["add", { name: "report", apps: ["codex"], ...pack1() }] }
  };
  for (const [name, scenario] of Object.entries(LATE_CASES)) {
    for (const editor of ["by its name", "in the file it has open"] as const) {
      crashTest(`${name}: a program that saves a file ${editor}, at any step at which the other one is stopped, loses nothing`, async () => {
        for (let n = 1, isOver = false; !isOver; n += 1) {
          await stage({ ...scenario, ends: [] }, async (computer, request) => {
            const file = await open(computer.at(`${A}/SKILL.md`), "r+");
            let where: TreePicture | null = null;
            const save = async () => {
              if (editor === "by its name") {
                if (!await computer.has(`${A}/SKILL.md`)) return;
                await writeFile(computer.at(`${A}/SKILL.md`), LATE);
                where = computer.tree(A);
                return;
              }
              await file.truncate(0);
              await file.write(LATE, 0);
              where = EDITED_LATE(scenario.before.places[A]!);
            };
            const { disk, isDead } = dyingDisk(computer.disk, n, "after", save);
            const answer = await applyHarnessSkills(7, request, computer.options({ disk }));
            await file.close();
            isOver = !isDead();
            if (isOver) return;
            await computer.starts(String(request.operation_id));
            const now = diskOf(computer);
            const message = `${name}, ${editor}, step ${n}: ${JSON.stringify({ where, now }, null, 1)}`;
            const all = [now.places[A], ...now.kept.map(([, tree]) => tree), ...now.own.map(([, tree]) => tree)];
            if (where) assert.ok(all.some(tree => isSame(tree, where)), message);
            // The old one is in its place or kept, unless it is the one that was written into.
            assert.ok([scenario.before.places[A]!, EDITED_LATE(scenario.before.places[A]!)].some(tree => all.some(item => isSame(item, tree))), message);
            // Once it left as Clero's own, and somebody wrote into it, it is the person's.
            for (const copy of await computer.kept()) assert.equal(copy.clero?.changed ?? true, !isSame(computer.tree(`.clero/skills/kept/${copy.id}/files`), V1), message);
            if (answer.state === "done") assert.ok(where === null || isSame(all[0], where) || editor !== "by its name" || !isSame(where, now.places[A]), message);
          });
        }
      });
    }
  }

  crashTest("a half finished operation says so, and can be tried again", async () => {
    await withComputer(server, async computer => {
      const blocked = each(computer.disk, (name, args, call) => name === "move" && String(args[0]).includes("/new/") && String(args[1]) === computer.at(C) ? fail("EIO") : call());
      const first = await computer.one("add", { name: "report", apps: EVERY, ...pack1() }, { disk: blocked });
      assert.deepEqual([first.state, first.code, first.folders.map(folder => [folder.folder, folder.state, folder.code])], ["partial", "write_failed", [["agents", "written", null], ["claude", "failed", "write_failed"]]]);
      const row = (await computer.row("report"))!;
      assert.deepEqual([row.chosen_apps, openOf(row)], [[...EVERY], { action: "add", version_id: "v1", apps: ["claude-code", "cursor"] }]);
      assert.equal((await computer.one("set_apps", { name: "report", apps: row.chosen_apps, ...pack1() })).state, "done");
      assert.deepEqual([computer.picture().record, (await computer.row("report"))!.unfinished], [{ [A]: "v1", [C]: "v1" }, undefined]);

      // An update that reached one folder only: the other copy is still its own version, and not "edited".
      const second = await computer.one("update", { name: "report", ...pack2() }, { disk: blocked });
      assert.deepEqual([second.state, second.folders.map(({ state, now }) => [state, now]), second.kept.length], ["unfinished", [["written", undefined], ["failed", "nothing"]], 1]);
      const open = (await computer.row("report"))!;
      assert.deepEqual([computer.picture().record, openOf(open)], [{ [A]: "v2" }, { action: "update", version_id: "v2", apps: ["claude-code", "cursor"], kept: second.kept }]);
      assert.equal((await computer.one("update", { name: "report", ...pack2() })).state, "done");
      assert.deepEqual(diskOf(computer), { places: { [A]: V2, [C]: V2 }, kept: [], own: [[A, V1], [C, V1]], record: { [A]: "v2", [C]: "v2" } });

      // An update goes to the folder that was never written as well.
      await computer.remove("report");
      await computer.one("add", { name: "report", apps: EVERY, ...pack1() }, { disk: blocked });
      assert.equal((await computer.one("update", { name: "report", ...pack2() })).state, "done");
      assert.deepEqual(computer.picture().record, { [A]: "v2", [C]: "v2" });
    });
  });

  crashTest("a program that is killed leaves what the next one can tell, and the person can go on", async () => {
    for (const [name, at] of [["update of an edited skill", 0.35], ["update of an edited skill", 0.6], ["remove several", 0.5], ["remove several", 0.8], ["put_back over other versions", 0.7]] as const) {
      const scenario = SCENARIOS[name]!;
      const steps = await countSteps(scenario);
      await stage(scenario, async (computer, request) => {
        const child = startChild({ home: computer.home, url: server.url, request, holdAt: Math.floor(steps * at) });
        await child.said("holding");
        // The lock is the other program's: this one is told so, and does not take what it does for left over.
        assert.equal((await computer.status(String(request.operation_id)))!.state, "running");
        const busy = await applyHarnessSkills(7, await computer.request("remove", { skills: [{ name: "x", seen: [] }] }), computer.options({ lockWaitMs: 20 }));
        assert.equal(busy.skills[0]!.code, "busy");
        child.process.kill("SIGKILL");
        await once(child.process, "exit");
        await assertLeft(computer, request, scenario, null, `${name}, killed`);
        await redo(computer, scenario, `${name}, killed`);
      });
    }
  });

  crashTest("two programs at once take turns", async () => {
    await withComputer(server, async computer => {
      const requests = [
        await computer.request("add", { name: "report", apps: EVERY, ...pack1() }),
        await computer.request("add", { name: "report", apps: EVERY, ...pack2() }),
        await computer.request("add", { name: "other", apps: EVERY, ...pack1() })
      ];
      const children = requests.map(request => startChild({ home: computer.home, url: server.url, request }));
      const results = await Promise.all(children.map(async child => JSON.parse(/^\{.*$/m.exec(await child.said("{"))![0]) as HarnessSkillsOperation));
      const [loser, ...others] = results.slice(0, 2).filter(result => result.state !== "done");
      assert.deepEqual([others.length, loser!.state, loser!.skills[0]!.code, results[2]!.state], [0, "refused", "changed_meanwhile", "done"], "it had seen an empty place");
      const { places, record } = computer.picture();
      const winner = record[A] === "v1" ? V1 : V2;
      assert.deepEqual([places[A], places[C], record[A]], [winner, winner, record[C]]);
      computer.assertTidy();
    });
  });
}

type ChildTask = { home: string; url: string; request: JsonObject; /** Stops at this change until it is killed. */ holdAt?: number };

function startChild(task: ChildTask) {
  const { NODE_TEST_CONTEXT: _, ...env } = process.env;
  const child = spawn(process.execPath, ["--experimental-strip-types", fileURLToPath(import.meta.url)], { env: { ...env, HOME: task.home, USERPROFILE: task.home, CLERO_SKILLS_CHILD: JSON.stringify(task) }, stdio: ["ignore", "pipe", "inherit"] });
  let text = "";
  child.stdout.on("data", part => { text += String(part); });
  return {
    process: child,
    async said(what: string): Promise<string> {
      const until = Date.now() + 30_000;
      while (!(text.includes(what) && text.endsWith("\n"))) {
        assert.ok((Date.now() < until && child.exitCode === null) || text.includes(what), `the other program said: ${text}`);
        await wait(5);
      }
      return text;
    }
  };
}

/** The other program: with the real disk, flushing and all. */
async function asChild(task: ChildTask): Promise<void> {
  await assertTemporary(task.home);
  let count = 0;
  const disk = each(testDisk(task.home, true), async (_name, _, call) => {
    if (++count === task.holdAt) {
      process.stdout.write("holding\n");
      await wait(60_000);
    }
    return call();
  });
  process.stdout.write(`${JSON.stringify(await applyHarnessSkills(7, task.request, { serverUrl: task.url, homes: skillHomes(task.home), disk, lockWaitMs: 20_000 }))}\n`);
  process.exit(0);
}
