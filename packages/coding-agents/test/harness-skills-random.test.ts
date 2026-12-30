import assert from "node:assert/strict";
import { lstat, mkdir, open, readdir, readFile, rename, rm, symlink, writeFile, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual as isDeepEqual } from "node:util";
import test, { after, before } from "node:test";
import type { HarnessSkillRow, HarnessSkillsOperation, JsonObject } from "@clero-local-agent/protocol";
import { applyHarnessSkills } from "../src/harness-skills/apply.ts";
import { agreedTo, Computer, each, isWindows, PackageServer, withComputer } from "./harness-skills-home.ts";
import { leftovers, type TreePicture } from "./harness-skills-picture.ts";

/*
 * Many sequences of everything that can happen: all actions with and without a
 * yes, stops and errors at any step, and a person who writes, replaces, moves
 * and deletes at any moment, also in files a program holds open and among the
 * kept copies. After each there is one rule:
 *
 *   no byte that a person wrote is ever gone, unless the person took it away,
 *   or cleared the kept copy it was in, just as they had seen it.
 *
 * Each file of the person is followed by its inode, which a move keeps: so one
 * of two files with the same words cannot hide that the other one is gone. A
 * new start changes nothing. And whatever is told is held against what was asked
 * and what was there before: which skills, which places, which copies stay, whole
 * trees, versions, whose they are, and for which apps. That these checks notice
 * a wrong answer is tested with wrong answers. A run that fails names its seed:
 * CLERO_SKILLS_SEED=<seed> repeats it, and CLERO_SKILLS_RUNS=<count> makes more.
 */

const DAY = 24 * 60 * 60 * 1_000;
const FIRST_SEED = Number(process.env.CLERO_SKILLS_SEED ?? Math.floor(Math.random() * 2 ** 31));
const RUNS = Number(process.env.CLERO_SKILLS_RUNS ?? (process.env.CLERO_SKILLS_SEED ? 1 : 25));
const STEPS = 40;
const NAMES = ["report", "notes"];
const FOLDERS = [".agents/skills", ".claude/skills", ".cursor/skills", ".gemini/config/skills", ".codex/skills"];
const APPS = ["claude-code", "codex", "cursor", "antigravity"] as const;

const server = new PackageServer();
before(() => server.start());
after(() => server.stop());

function chance(seed: number) {
  let state = seed;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 2 ** 32;
  };
  const below = (count: number) => Math.floor(next() * count);
  return { below, is: (part: number) => next() < part, one: <T>(items: readonly T[]) => items[below(items.length)]!, some: <T>(items: readonly T[]) => { const taken = items.filter(() => next() < 0.5); return taken.length > 0 ? taken : [items[0]!]; } };
}

type Found = { file: string; text: string; inode: string };
async function filesIn(root: string): Promise<Found[]> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true }).catch(() => []);
  const files = entries.filter(entry => entry.isFile()).map(entry => path.join(entry.parentPath, entry.name));
  const found = await Promise.all(files.map(async file => {
    const stats = await lstat(file, { bigint: true }).catch(() => null);
    return stats && { file, inode: String(stats.ino), text: await readFile(file, "utf8").catch(() => "") };
  }));
  return found.filter(file => file !== null);
}

/** The person, and what of theirs must be there. */
class Person {
  /** By inode: what is in each file they wrote. */
  readonly files = new Map<string, string>();
  /** How often they did something, to know whether an answer can still be compared with the disk. */
  acted = 0;
  private count = 0;
  private readonly computer: Computer;
  private readonly random: ReturnType<typeof chance>;
  readonly log: string[] = [];

  constructor(computer: Computer, random: ReturnType<typeof chance>) {
    this.computer = computer;
    this.random = random;
  }

  /** Mostly a new one; also one they wrote before, or just what Clero writes. */
  private text(): string {
    if (this.random.is(0.1)) return `catalog v${this.random.below(3)}`;
    return this.random.is(0.3) ? `mine again ${this.random.below(3)}` : `mine ${this.count += 1}`;
  }

  /** After it was done, and only when it was: what failed changed nothing. */
  private async wrote(file: string, text: string): Promise<void> {
    const now = await readFile(file, "utf8").catch(() => null);
    if (now !== text) return;
    this.noted(String((await lstat(file, { bigint: true })).ino), text);
    this.log.push(`  writes "${text}" into ${path.relative(this.computer.home, file)}`);
  }

  private noted(inode: string, text: string): void {
    this.files.set(inode, text);
  }

  private async write(file: string): Promise<void> {
    const text = this.text();
    await mkdir(path.dirname(file), { recursive: true }).then(() => writeFile(file, text)).catch(() => undefined);
    await this.wrote(file, text);
  }

  /** By the person: only what is gone afterwards is theirs to have taken away. */
  private async deletes(place: string): Promise<void> {
    const before = await filesIn(place);
    const itself = await lstat(place, { bigint: true }).catch(() => null);
    await rm(place, { recursive: true, force: true }).catch(() => undefined);
    for (const { file, inode } of before) if (!await lstat(file).catch(() => null)) this.files.delete(inode);
    if (itself?.isFile() && !await lstat(place).catch(() => null)) this.files.delete(String(itself.ino));
  }

  /** One thing, anywhere the person has skills. */
  async acts(): Promise<void> {
    const { random, computer } = this;
    this.acted += 1;
    const place = computer.at(`${random.one(FOLDERS)}/${random.one(NAMES)}`);
    switch (random.below(8)) {
      case 0: case 1: return this.write(path.join(place, "SKILL.md"));
      case 2: return this.write(path.join(place, "docs", `${random.below(3)}.md`));
      case 3: {
        this.log.push(`  deletes ${path.relative(computer.home, place)}`);
        return this.deletes(place);
      }
      case 4: {
        // As git and others do: the new folder takes the place of the old one.
        const next = computer.at(`checkout-${this.count}`);
        await this.write(path.join(next, "SKILL.md"));
        await this.deletes(place);
        await mkdir(path.dirname(place), { recursive: true });
        this.log.push(`  replaces ${path.relative(computer.home, place)}`);
        await rename(next, place).catch(() => undefined);
        return;
      }
      case 5: {
        if (await computer.has(path.relative(computer.home, place))) return;
        await mkdir(path.dirname(place), { recursive: true });
        await symlink(random.one(["../../.agents/skills/report", "../nowhere"]), place).catch(() => undefined);
        return;
      }
      case 6: {
        const files = (await filesIn(computer.at(".clero/skills/kept"))).filter(({ file }) => file.includes("/files/"));
        if (files.length > 0) await this.write(random.one(files).file);
        return;
      }
      default: {
        await mkdir(path.dirname(place), { recursive: true });
        await mkdir(place).catch(() => undefined);
      }
    }
  }

  /** A program that has a file open does not notice that it was moved. */
  async opens(): Promise<FileHandle | null> {
    const files = (await Promise.all(FOLDERS.map(folder => filesIn(this.computer.at(folder))))).flat();
    return files.length > 0 ? open(this.random.one(files).file, "r+").catch(() => null) : null;
  }

  async saves(file: FileHandle): Promise<void> {
    const stats = await file.stat({ bigint: true });
    if (stats.nlink === 0n) return;
    this.acted += 1;
    const text = this.text();
    await file.truncate(0);
    await file.write(text, 0);
    this.noted(String(stats.ino), text);
    this.log.push(`  saves "${text}" in a file it had open`);
  }

  /** What the person may lose by clearing these: only files that are in there now, as they are now. */
  async clears(ids: readonly string[]): Promise<Map<string, string>> {
    const files = await Promise.all(ids.map(id => filesIn(this.computer.at(`.clero/skills/kept/${id}/files`))));
    return new Map(files.flat().map(({ inode, text }) => [inode, text]));
  }

  async check(what: string, cleared: ReadonlyMap<string, string> = new Map()): Promise<void> {
    const say = (text: string) => `${what}: ${text}\n${this.log.join("\n")}`;
    // What is called Clero's own and unchanged has to be that as a whole, down to each right.
    for (const { copies } of (await this.computer.list()).skills) {
      for (const copy of copies) if (copy.clero?.changed === false) for (const place of copy.places) if (!place.link) assert.deepEqual(this.computer.tree(place.path.slice(2)), TREES[copy.clero.version_id], say(place.path));
    }
    for (const copy of await this.computer.kept()) if (copy.clero?.changed === false) assert.deepEqual(this.computer.tree(`.clero/skills/kept/${copy.id}/files`), TREES[copy.clero.version_id], say(copy.id));
    const found = new Map((await filesIn(this.computer.home)).map(file => [file.inode, file.text]));
    for (const [inode, text] of [...this.files]) {
      if (found.get(inode) === text) continue;
      assert.equal(cleared.get(inode), text, say(`"${text}" is gone`));
      this.files.delete(inode);
    }
  }
}

/** What Clero writes for each version, by hand. */
const TREES: Record<string, TreePicture> = {
  v0: { "": "755 folder", "SKILL.md": "644 catalog v0" },
  v1: { "": "755 folder", "SKILL.md": "644 catalog v1", "docs": "755 folder", "docs/0.md": "644 catalog docs" },
  v2: { "": "755 folder", "SKILL.md": "644 catalog v2" }
};

const FOLDER_OF: Record<string, string> = { agents: ".agents/skills", claude: ".claude/skills", cursor: ".cursor/skills", antigravity: ".gemini/config/skills", codex: ".codex/skills" };
const READS: Record<string, string[]> = { codex: ["agents", "codex"], "claude-code": ["claude"], cursor: ["agents", "claude", "cursor", "codex"], antigravity: ["agents", "antigravity"] };

type Row = HarnessSkillRow | undefined;
type State = {
  rows: Record<string, Row>;
  places: Record<string, TreePicture | null>;
  /** Of each kept copy that is put back: what it is, and where it was. */
  kept: { id: string; tree: TreePicture | null; path: string; link: boolean }[];
  /** Where something was begun for an app and not ended, by Clero's own files. */
  open: string[];
  /** Where something is that Clero had put there, also when it is no skill any more and in no list. A link is somebody else's. */
  own: string[];
};
const isSame = (one: readonly string[], two: readonly string[]) => one.length === two.length && one.every(item => two.includes(item));

async function stateOf(computer: Computer, args: Record<string, unknown> = {}): Promise<State> {
  const list = await computer.list();
  const ids = Array.isArray(args.kept) && typeof args.kept[0] === "string" ? args.kept as string[] : [];
  const records = (await filesIn(computer.at(".clero/skills/places"))).map(({ text }) => JSON.parse(text) as { path: string; installed: object | null; change: { apps: string[] } | null });
  return {
    own: records.filter(({ installed, path: place }) => installed !== null && (computer.tree(path.relative(computer.home, place))?.[""] ?? "-> ").startsWith("-> ") === false).map(record => path.relative(computer.home, record.path)),
    open: records.filter(({ change }) => (change?.apps.length ?? 0) > 0).map(record => path.relative(computer.home, record.path)),
    rows: Object.fromEntries(NAMES.map(name => [name, list.skills.find(row => row.kind === "personal" && row.name === name)])),
    places: Object.fromEntries(FOLDERS.flatMap(folder => NAMES.map(name => [`${folder}/${name}`, computer.tree(`${folder}/${name}`)]))),
    kept: (await computer.kept()).filter(copy => ids.includes(copy.id)).map(({ id, path: place, link }) => ({ id, link, path: place.slice(2), tree: computer.tree(`.clero/skills/kept/${id}/files`) }))
  };
}

/**
 * Holds an answer against the disk. What has to be there comes from the request
 * and from what was there before, and never from the answer: one that leaves
 * something out is as wrong as one that says too much. Only when nobody else did
 * anything in between.
 */
async function assertTrue(computer: Computer, action: string, args: Record<string, unknown>, before: State, answer: HarnessSkillsOperation, what: string, wasTroubled = false): Promise<void> {
  const now = await stateOf(computer);
  const wanted = args.skill as { version_id: string; skill_id: string } | undefined;
  const asked = action === "remove" ? (args.skills as { name: string }[]).map(skill => skill.name) : [args.name as string | undefined ?? path.basename(before.kept[0]?.path ?? "")];
  // What a kept copy is called stands in its note, which nobody had looked at yet when it ended this early.
  if (action !== "put_back" || answer.state !== "failed" || answer.skills[0]?.name !== "") assert.deepEqual(answer.skills.map(skill => skill.name), asked, `each skill that was asked for, and no other\n${what}`);
  const states = new Set(answer.skills.map(skill => skill.state));
  assert.equal(answer.state, states.has("unfinished") ? "unfinished" : states.size === 1 ? [...states][0] : states.has("done") || states.has("partial") ? "partial" : "failed", `all of them together\n${what}`);
  assert.equal(answer.finished_at === null, answer.state === "unfinished", `it is over\n${what}`);
  for (const [index, skill] of answer.skills.entries()) {
    const { name } = skill;
    const say = (text: string) => `${name}: ${text}\n${what}`;
    const [old, row] = [before.rows[name], now.rows[name]];
    const of = (state: State, folder: string) => state.places[`${FOLDER_OF[folder]}/${name}`] ?? null;
    const at = (folder: string) => of(now, folder);
    const isLink = (folder: string) => at(folder)?.[""]?.startsWith("-> ") === true;
    /** Clero's record of the copy in this folder, when it is a real one. */
    const recordIn = (item: Row, folder: string) => item?.copies.find(copy => copy.places.some(place => place.folder === folder && !place.link))?.clero ?? null;
    const isVersion = (folder: string) => {
      assert.deepEqual(at(folder), TREES[wanted!.version_id], say(`all of ${folder} is ${wanted!.version_id}`));
      const record = recordIn(row, folder);
      assert.deepEqual([record?.version_id, record?.skill_id, record?.changed], [wanted!.version_id, wanted!.skill_id, false], say(`${folder} is Clero's, in this version`));
    };
    if (["failed", "refused"].includes(skill.state)) {
      for (const folder of Object.keys(FOLDER_OF)) {
        assert.deepEqual(at(folder), of(before, folder), say(`it is ${skill.state}, so ${folder} is as before`));
        assert.deepEqual(recordIn(row, folder), recordIn(old, folder), say(`and whose it is in ${folder}`));
      }
      assert.deepEqual([row?.chosen_apps, row?.unfinished], [old?.chosen_apps, old?.unfinished], say("the choice of apps, and what is open, are as before"));
      assert.deepEqual(skill.kept, [], say("nothing was put aside"));
      continue;
    }
    for (const { folder, state, now: there, name: other } of skill.folders) {
      // A link of another name, which went with it.
      if (other !== undefined) continue;
      if (state === "removed") assert.equal(at(folder), null, say(`${folder} is removed`));
      if (state === "written" && wanted) isVersion(folder);
      if (state === "written" && action === "put_back") assert.ok(before.kept.some(copy => isDeepEqual(copy.tree, at(folder))), say(`${folder} has the kept copy`));
      if (state === "unchanged" || state === "not_done" || there === "old") assert.deepEqual(at(folder), of(before, folder), say(`${folder} is as before`));
      if (there === "nothing") assert.equal(at(folder), null, say(`${folder} is empty`));
      if (there === "new" && wanted) assert.deepEqual(at(folder), TREES[wanted.version_id], say(`${folder} has the new one`));
      if (there) assert.equal(skill.state, "unfinished", say("only then it is told what is there"));
    }
    // Whatever left its place is kept, and named when it was the person's.
    for (const folder of Object.keys(FOLDER_OF)) {
      const was = of(before, folder);
      if (was === null || isDeepEqual(at(folder), was)) continue;
      const all = (await computer.kept()).map(copy => ({ id: copy.id, tree: computer.tree(`.clero/skills/kept/${copy.id}/files`) })).filter(copy => isDeepEqual(copy.tree, was));
      assert.ok(all.length > 0, say(`what was in ${folder} is kept`));
      if (recordIn(old, folder)?.changed !== false) assert.ok(all.some(copy => skill.kept.includes(copy.id)), say(`and named: ${folder}`));
    }
    if (skill.state !== "done") continue;

    // What was open elsewhere is closed after that. When just this did not work, it is still told as open, which the person can end.
    if (!wasTroubled) assert.equal(row?.unfinished === undefined || (row.unfinished.kept?.length ?? 0) > 0, true, say("nothing is open, but where a copy is still missed"));
    const mine = Object.keys(FOLDER_OF).filter(folder => recordIn(old, folder) !== null);
    /** Each of the apps finds it, and in no folder another one. */
    const reads = (apps: readonly string[], check: (folder: string) => void) => {
      for (const app of apps) {
        // A link shows what it leads to, wherever that is.
        const folders = READS[app]!.filter(folder => at(folder)?.["SKILL.md"] !== undefined || (isLink(folder) && row!.copies.some(copy => copy.state === "ok" && copy.places.some(place => place.folder === folder))));
        assert.ok(folders.length > 0, say(`${app} has it`));
        for (const folder of folders) if (!isLink(folder)) check(folder);
      }
    };
    const apps = args.apps as string[] | undefined;
    const had = [...new Set((old?.copies ?? []).flatMap(copy => copy.places.flatMap(place => place.apps)))];
    const open = Object.keys(FOLDER_OF).filter(folder => before.open.includes(`${FOLDER_OF[folder]}/${name}`));
    switch (action) {
      case "add": {
        reads(apps!, isVersion);
        const chosen = [...new Set([...recordOf(old, wanted!.skill_id) ? old!.chosen_apps ?? [] : [], ...apps!])];
        assert.ok(apps!.every(app => row!.chosen_apps!.includes(app as never)) && row!.chosen_apps!.every(app => chosen.includes(app)), say(`chosen: ${row!.chosen_apps}, of ${chosen}`));
        break;
      }
      case "update": {
        const own = Object.keys(FOLDER_OF).filter(folder => before.own.includes(`${FOLDER_OF[folder]}/${name}`));
        assert.ok(own.length + open.length > 0, say("there was something to update"));
        for (const folder of [...mine, ...own, ...open]) isVersion(folder);
        break;
      }
      case "set_apps": {
        reads(apps!, wanted ? isVersion : () => undefined);
        assert.ok(isSame(row!.chosen_apps ?? [], apps!) || (!wanted && skill.folders.every(({ folder }) => recordIn(row, folder) === null)), say(`chosen: ${row!.chosen_apps}, and not ${apps}`));
        break;
      }
      case "fill_in": {
        const from = (args.from as { place: string }).place;
        const source = old!.copies.find(copy => copy.places.some(place => place.id === from))!;
        reads(apps!, folder => {
          const copy = row!.copies.find(item => item.places.some(place => place.folder === folder))!;
          assert.equal(copy.fingerprint, source.fingerprint, say(`${folder} has the same files`));
        });
        break;
      }
      case "adopt": {
        assert.ok(had.length > 0, say("somebody has it"));
        reads(had, isVersion);
        for (const folder of open) isVersion(folder);
        break;
      }
      case "put_back": {
        const isWhole = (folder: string) => assert.ok(before.kept.some(copy => isDeepEqual(copy.tree, at(folder))), say(`${folder} has the kept copy`));
        const missed = before.kept.every(copy => copy.link || old?.unfinished?.kept?.includes(copy.id));
        // What is no skill, no app finds; it is there all the same.
        if (before.kept.some(copy => copy.tree?.["SKILL.md"] === undefined && !copy.link)) assert.ok(Object.keys(FOLDER_OF).some(folder => isDeepEqual(at(folder), before.kept[0]!.tree)), say("the kept copy is there"));
        else if (apps) reads(apps, isWhole);
        else if (had.length > 0 && !missed) reads(had, isWhole);
        else for (const copy of before.kept) assert.deepEqual(now.places[copy.path], copy.tree, say(`${copy.path} has its copy again`));
        break;
      }
      case "remove": {
        const agreed = new Set((args.skills as { agreed?: { place: string }[] }[])[index]!.agreed?.map(item => item.place));
        const stay = (old?.copies ?? []).flatMap(copy => copy.places.filter(place => !agreed.has(place.id) && (place.link || copy.clero === null)).map(place => place.folder));
        for (const { places } of old?.copies ?? []) for (const { folder } of places) if (!stay.includes(folder)) assert.equal(at(folder), null, say(`${folder} is gone`));
        // Those that are not in the list are told too.
        const left = skill.left.map(copy => copy.folder);
        for (const folder of stay) assert.ok(left.includes(folder) && at(folder) !== null, say(`${folder} stays, and is told`));
        for (const folder of left) assert.ok(stay.includes(folder) || (at(folder) !== null && !old?.copies.some(copy => copy.places.some(place => place.folder === folder))), say(`${folder} is told as left, and was not to go`));
        break;
      }
      case "keep_as_is": {
        assert.deepEqual([now.places, row?.unfinished, skill.folders], [before.places, undefined, []], say("nothing is touched, and nothing open"));
        break;
      }
      default: assert.fail(action);
    }
  }
}
const recordOf = (row: Row, skillId: string) => row?.copies.some(copy => copy.clero?.skill_id === skillId) === true;

test("an answer that leaves something out, or says too much, is noticed", { skip: isWindows }, () => withComputer(server, async computer => {
  const pack = (version: string) => { const packed = server.pack(version, { "SKILL.md": `catalog ${version}`, ...(version === "v1" ? { "docs/0.md": "catalog docs" } : {}) }); return { ...packed, skill: { ...packed.skill, skill_id: "a" } }; };
  const says = async (action: string, args: Record<string, unknown>, before: State, skills: Partial<HarnessSkillsOperation["skills"][number]>[]) => {
    const answer: HarnessSkillsOperation = { version: 1, operation_id: "operation-x", action: action as never, state: skills[0]?.state ?? "done", finished_at: "x", skills: skills.map(skill => ({ id: "report", name: "report", state: "done", code: null, folders: [], kept: [], left: [], ...skill })) };
    return assertTrue(computer, action, args, before, answer, "wrong");
  };
  const add = { name: "report", apps: ["codex"], ...pack("v0") };
  let before = await stateOf(computer);
  await assert.rejects(says("add", add, before, [{}]), /codex has it/, "nothing was written");
  const real = await computer.one("add", add);
  await says("add", add, before, [real]);
  await assert.rejects(says("add", add, before, []), /each skill that was asked for/);
  await assert.rejects(says("add", { ...add, ...pack("v2") }, before, [real]), /is v2/, "another version");
  await assert.rejects(says("add", { ...add, skill: { ...add.skill, skill_id: "b" } }, before, [real]), /in this version/, "another skill of the catalog");
  await assert.rejects(says("add", { ...add, apps: ["codex", "claude-code"] }, before, [real]), /claude-code has it/, "one app less");
  await assert.rejects(says("add", add, before, [{ state: "failed", code: "write_failed" }]), "it says that nothing was changed");

  before = await stateOf(computer);
  const remove = { skills: [{ name: "report", agreed: [] }] };
  await assert.rejects(says("remove", remove, before, [{ left: [{ folder: "agents" } as never] }]), /agents is gone/, "Clero's own copy, told as left");
  await assert.rejects(says("remove", { skills: [...remove.skills, { name: "notes" }] }, before, [{}]), /each skill that was asked for/);
  await computer.write(".agents/skills/report/SKILL.md", "mine");
  const { kept } = await computer.remove("report");
  await computer.one("add", { name: "report", apps: ["claude-code"], ...pack("v0") });
  before = await stateOf(computer, { kept });
  await assert.rejects(says("put_back", { kept }, before, [{}]), /claude has the kept copy/, "nothing came back");
  await assert.rejects(says("put_back", { kept, apps: ["codex"] }, before, [{}]), /codex has it/);
  await assert.rejects(says("update", { name: "report", ...pack("v2") }, before, [{}]), /all of claude is v2/);
}));

for (let index = 0; index < RUNS; index += 1) {
  const seed = (FIRST_SEED + index * 7919) % 2 ** 31;
  test(`whatever happens, nothing a person wrote is gone (seed ${seed})`, { skip: isWindows }, () => withComputer(server, async computer => {
    const random = chance(seed);
    const person = new Person(computer, random);
    // Months go by, and it never stands still, or two choices would be of the same moment.
    let time = Date.now();
    const now = () => (time += random.is(0.02) ? 40 * DAY : 1);
    const pack = () => {
      const version = `v${random.below(3)}`;
      const packed = server.pack(version, { "SKILL.md": `catalog ${version}`, ...(version === "v1" ? { "docs/0.md": "catalog docs" } : {}) });
      return { ...packed, skill: { ...packed.skill, skill_id: random.one(["a", "a", "b"]) } };
    };
    const request = async (): Promise<[string, Record<string, unknown>]> => {
      const name = random.one(NAMES);
      const apps = random.some(APPS);
      const kept = (await computer.kept()).filter(copy => copy.name === name);
      const places = (await computer.row(name))?.copies.flatMap(copy => copy.places) ?? [];
      if ((await computer.row(name))?.unfinished && random.is(0.3)) return ["keep_as_is", { name }];
      switch (random.below(8)) {
        case 0: case 1: return ["add", { name, apps, ...pack() }];
        case 2: return ["update", { name, ...pack() }];
        case 3: return ["set_apps", { name, apps, ...(random.is(0.4) ? pack() : {}) }];
        case 4: return places.length > 0 ? ["fill_in", { name, apps, from: { place: random.one(places).id } }] : ["add", { name, apps, ...pack() }];
        case 5: return ["adopt", { name, ...pack() }];
        case 6: return kept.length > 0 ? ["put_back", { kept: [random.one(kept).id], ...(random.is(0.5) ? { apps } : {}) }] : ["update", { name, ...pack() }];
        default: return ["remove", { skills: await Promise.all(random.some(NAMES).map(item => computer.removal(item))) }];
      }
    };
    /** The disk, with whatever comes in between. */
    let hadTrouble = false;
    const troubled = (file: FileHandle | null) => {
      hadTrouble = false;
      const [stopAt, errorAt] = [random.is(0.4) ? random.below(60) : Infinity, random.is(0.2) ? random.below(60) : Infinity];
      const acts = new Set(random.is(0.6) ? [random.below(40), random.below(60)] : []);
      const savesAt = random.below(60);
      let step = 0;
      return each(computer.disk, async (_name, _, call) => {
        const here = step++;
        if (here >= Math.min(stopAt - 1, errorAt)) hadTrouble = true;
        if (here >= stopAt) throw new Error("dead");
        const act = async () => {
          if (acts.has(here)) await person.acts();
          if (here === savesAt && file) await person.saves(file);
        };
        // Also right before something is deleted: the program that does it looks at it once more.
        await act();
        if (here === errorAt) throw Object.assign(new Error("invented"), { code: random.one(["ENOSPC", "EIO", "EACCES"]) });
        await call();
        if (here === stopAt - 1) throw new Error("dead");
      });
    };

    await person.acts();
    for (let step = 0; step < STEPS; step += 1) {
      const what = `seed ${seed}, step ${step}`;
      if (random.is(0.4)) await person.acts();
      let cleared: Map<string, string> | undefined;
      if (random.is(0.15)) {
        person.log.push(`${step}: a new start`);
        await computer.starts();
      } else if (random.is(0.12) && (await computer.kept()).length > 0) {
        // From the list, just as it is; what is written after that has to stay.
        const chosen = random.some(await computer.kept()).slice(0, 5).filter(copy => copy.tree !== null).map(({ id, tree }) => ({ id, tree }));
        if (chosen.length === 0) continue;
        cleared = await person.clears(chosen.map(({ id }) => id));
        const sent = await computer.request("clear_kept", { kept: chosen });
        const file = await person.opens();
        const answer = await applyHarnessSkills(7, sent, computer.options({ disk: troubled(file), now }));
        await file?.close();
        person.log.push(`${step}: clears ${chosen.map(({ id }) => id)}: ${answer.state}`);
        const left = new Set((await computer.kept()).map(copy => copy.id));
        for (const [index, { state, kept }] of answer.skills.entries()) assert.deepEqual([state === "done", kept.length > 0], [!left.has(chosen[index]!.id), state === "unfinished" && left.has(chosen[index]!.id)], `${what}: ${JSON.stringify(answer)}\n${person.log.join("\n")}`);
      } else {
        const [action, args] = await request();
        const asked = await computer.apply(action, args, { now, mayBegin: () => false });
        const agreed = asked.skills.map(agreedTo);
        const yes = random.is(0.2) ? args : action === "remove" ? { skills: (args.skills as object[]).map((skill, position) => ({ ...skill, agreed: agreed[position] })) } : { ...args, agreed: agreed[0] };
        const file = await person.opens();
        const sent: JsonObject = await computer.request(action, yes);
        const acted = person.acted;
        const state = await stateOf(computer, yes);
        const answer = await applyHarnessSkills(7, sent, computer.options({ disk: troubled(file), now }));
        await file?.close();
        const isAlone = () => person.acted === acted;
        person.log.push(`${step}: ${action} ${JSON.stringify({ ...yes, package: undefined, seen: undefined, download: undefined })}: ${answer.state}`);
        const told = () => `${what}: ${JSON.stringify(answer)}\n${person.log.join("\n")}`;
        if (isAlone()) await assertTrue(computer, action, yes, state, answer, told(), hadTrouble);
        // The next program knows only what is written down, and says the same.
        if (random.is(0.5)) {
          await computer.starts(String(sent.operation_id));
          const later = await computer.status(String(sent.operation_id));
          person.log.push(`   and after a new start: ${later?.state}`);
          if (later && isAlone()) {
            // Refused is told in one word later: what had to be asked is not written down.
            await assertTrue(computer, action, yes, state, later, `${told()}\nafter a new start: ${JSON.stringify(later)}`, hadTrouble);
            if (answer.state === "done") assert.equal(later.state, "done", told());
            if (later.state === "done") assert.ok(["done", "unfinished"].includes(answer.state), told());
          }
          if (!later) assert.ok(["failed", "refused"].includes(answer.state), told());
        }
      }
      await person.check(what, cleared);
    }
    // At the end the person can bring everything to an end that is still open.
    for (const name of NAMES) {
      if ((await computer.row(name))?.unfinished) assert.equal((await computer.one("keep_as_is", { name })).state, "done");
      assert.equal((await computer.row(name))?.unfinished, undefined);
    }
    await computer.apply("clear_kept", { leftovers: true });
    // What a person wrote into something that was being prepared stays there, with what it is in.
    const theirs = (await filesIn(computer.at(".clero/skills/new"))).filter(({ inode, text }) => person.files.get(inode) === text).map(({ file }) => path.relative(computer.at(".clero/skills"), file).split(path.sep).slice(0, 2).join("/"));
    assert.deepEqual(leftovers(computer.home).filter(name => !theirs.includes(name)), [], JSON.stringify(computer.tree(".clero/skills/new"), null, 1));
    await person.check(`seed ${seed}, at the end`);
  }));
}
