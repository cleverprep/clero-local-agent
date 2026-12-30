import assert from "node:assert/strict";
import { chmod, mkdir, readdir, readFile, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import test, { after, before } from "node:test";
import type { HarnessSkillResult, JsonObject } from "@clero-local-agent/protocol";
import { applyHarnessSkills, harnessSkillsStatus } from "../src/harness-skills/apply.ts";
import { packageAddress } from "../src/harness-skills/download.ts";
import { foldersForApps, skillHomes } from "../src/harness-skills/folders.ts";
import { takeLock } from "../src/harness-skills/lock.ts";
import { HarnessSkillsRequestError } from "../src/harness-skills/request.ts";
import { agreedTo, Computer, each, fail, isRoot, isWindows, openOf, newProgram, PackageServer, sha256, withComputer } from "./harness-skills-home.ts";
import { leftovers, type TreePicture } from "./harness-skills-picture.ts";

// What each action does to invented home folders. The rules that protect what
// a person has are in harness-skills-safety.test.ts, crashes in
// harness-skills-crash.test.ts.

const server = new PackageServer();
before(() => server.start());
after(() => server.stop());

const V1 = { "SKILL.md": "one", "scripts/run.sh": "#!/bin/sh one", "metadata.json": "{}" };
const V2 = { "SKILL.md": "two", "docs/é.md": "two" };
const TREE1: TreePicture = { "": "755 folder", "SKILL.md": "644 one", "metadata.json": "644 {}", "scripts": "755 folder", "scripts/run.sh": "755 #!/bin/sh one" };
const TREE2: TreePicture = { "": "755 folder", "SKILL.md": "644 two", "docs": "755 folder", "docs/é.md": "644 two" };
const pack1 = (version = "v1") => server.pack(version, V1, ["scripts/run.sh"]);
const pack2 = (version = "v2") => server.pack(version, V2);
const mine = (text: string): TreePicture => ({ "": "755 folder", "SKILL.md": `644 ${text}` });
const EVERY = ["claude-code", "codex", "cursor", "antigravity"] as const;
const NOBODY = "0".repeat(24);
const [AGENTS, CLAUDE, CURSOR] = [".agents/skills/report", ".claude/skills/report", ".cursor/skills/report"] as const;

const run = (name: string, body: (computer: Computer) => Promise<void>, options: { skip?: boolean; variables?: (home: string) => Record<string, string> } = {}) =>
  test(name, { skip: options.skip }, () => withComputer(server, body, options.variables));

const statesOf = (result: HarnessSkillResult) => result.folders.map(({ folder, state, code }) => [folder, state, ...(code ? [code] : [])].join(" "));
/** Answered with this code, and nothing at all is different. */
async function unchanged(computer: Computer, code: string, act: () => Promise<HarnessSkillResult>, state = "refused"): Promise<HarnessSkillResult> {
  const old = computer.picture();
  const result = await act();
  assert.deepEqual([result.state, result.code, result.kept], [state, code, []]);
  assert.deepEqual(computer.picture(), old);
  computer.assertTidy();
  return result;
}

// Folders

test("which folders are written for which apps", () => {
  const ids = (apps: readonly (typeof EVERY)[number][], variables = {}) => foldersForApps(apps, skillHomes("/home/maya", variables, "linux")).map(folder => folder.id);
  assert.deepEqual(ids(EVERY), ["agents", "claude"]);
  assert.deepEqual(ids(["codex", "cursor"]), ["agents"]);
  assert.deepEqual(ids(["cursor", "claude-code"]), ["claude"]);
  assert.deepEqual([ids(["cursor"]), ids(["antigravity"]), ids(["antigravity", "cursor"])], [["cursor"], ["antigravity"], ["cursor", "antigravity"]]);
  assert.deepEqual(ids(["cursor", "claude-code"], { CLAUDE_CONFIG_DIR: "/work/claude" }), ["claude", "cursor"], "Cursor does not follow CLAUDE_CONFIG_DIR");
  assert.deepEqual(ids(["codex", "claude-code"], { CLAUDE_CONFIG_DIR: "/home/maya/.agents" }), ["agents"], "one folder for both");
});

// add

run("add writes whole folders with the right modes, and where each is", async computer => {
  const junk = { "docs/.DS_Store": "junk", ".git/config": "junk" };
  const pack = server.pack("v1", { ...V1, ...junk }, ["scripts/run.sh"]);
  const operation = await computer.apply("add", { name: "report", apps: EVERY, ...pack });
  assert.deepEqual([operation.version, operation.action, operation.state], [1, "add", "done"]);
  assert.deepEqual(statesOf(operation.skills[0]!), ["agents written", "claude written"]);
  // What a fingerprint leaves out is not written either.
  assert.deepEqual(computer.picture(), { places: { [AGENTS]: TREE1, [CLAUDE]: TREE1 }, kept: [], record: { [AGENTS]: "v1", [CLAUDE]: "v1" } });
  const row = (await computer.row("report"))!;
  assert.deepEqual([row.chosen_apps, row.unfinished, row.copies.map(copy => copy.clero?.changed)], [[...EVERY], undefined, [false, false]]);
  if (!isWindows) for (const [name, value] of Object.entries(computer.tree(".clero")!)) if (!name.endsWith("lock.sqlite")) assert.match(value, value.endsWith("folder") ? /^700/ : /^600/, name);
  computer.assertTidy();
  assert.deepEqual(statesOf(await computer.one("add", { name: "report", apps: EVERY, ...pack })), ["agents unchanged", "claude unchanged"]);
});

run("a skill of the same name is in the way: asked for once, then kept whole", async computer => {
  await computer.write(`${AGENTS}/SKILL.md`, "mine");
  await computer.write(`${AGENTS}/.git/HEAD`, "my history");
  const wanted = { name: "report", apps: ["codex"], ...pack1() };
  const requests = server.requests.length;
  const refused = await unchanged(computer, "name_in_use", () => computer.one("add", wanted));
  assert.equal(server.requests.length, requests, "nothing is downloaded for a question");
  const [copy] = refused.details!.copies!;
  assert.deepEqual({ ...copy, place: "", tree: "", fingerprint: "" }, {
    place: "", name: "report", folder: "agents", apps: ["codex", "cursor", "antigravity"], path: path.join("~", ".agents", "skills", "report"),
    link: false, clero: false, edited: false, same: false, fingerprint: "", tree: "", files: 2, bytes: 14
  });
  const result = await computer.one("add", { ...wanted, agreed: agreedTo(refused) });
  assert.deepEqual([result.state, statesOf(result), result.kept.length], ["done", ["agents written"], 1]);
  assert.deepEqual(computer.picture(), {
    places: { [AGENTS]: TREE1 }, record: { [AGENTS]: "v1" },
    kept: [[AGENTS, { ...mine("mine"), ".git": "755 folder", ".git/HEAD": "644 my history" }]]
  });
  const [kept] = await computer.kept();
  assert.deepEqual([kept!.id, kept!.name, kept!.folder, kept!.link, kept!.clero, kept!.files], [result.kept[0], "report", "agents", false, null, 2]);
  assert.equal(kept!.until, null, "nothing ends its time but the person");
  assert.equal((await computer.list()).kept_count, 1);
  computer.assertTidy();
});

run("a copy in another folder the chosen apps read hides the new one: it is asked for, unless another app uses it", async computer => {
  await computer.write(`${CURSOR}/SKILL.md`, "mine");
  assert.equal((await computer.one("add", { name: "report", apps: ["codex"], ...pack1() })).state, "done", "Codex does not read it");
  await computer.one("set_apps", { name: "report", apps: ["codex"] });
  const wanted = { name: "report", apps: ["codex", "cursor"], ...pack1() };
  assert.equal((await unchanged(computer, "name_in_use", () => computer.one("add", wanted))).details!.copies![0]!.folder, "cursor");
  assert.deepEqual(statesOf(await computer.agree("add", wanted)), ["agents unchanged", "cursor removed"]);
  assert.deepEqual(computer.picture(), { places: { [AGENTS]: TREE1 }, kept: [[CURSOR, mine("mine")]], record: { [AGENTS]: "v1" } });

  await computer.write(".codex/skills/other/SKILL.md", "mine");
  const refused = await unchanged(computer, "other_apps_use_it", () => computer.one("add", { name: "other", apps: ["codex"], ...pack1() }));
  assert.deepEqual([refused.details?.apps, refused.details?.copies?.length], [["cursor"], 1]);
});

run("another skill of the catalog with the same name is asked for, although Clero wrote it", async computer => {
  await computer.add("report", "v1", V1, ["codex"]);
  const other = pack2();
  other.skill.skill_id = "999";
  const refused = await unchanged(computer, "name_in_use", () => computer.one("add", { name: "report", apps: ["codex"], ...other }));
  assert.deepEqual([refused.details!.copies![0]!.clero, refused.details!.copies![0]!.edited], [true, false]);
  assert.equal((await computer.agree("add", { name: "report", apps: ["codex"], ...other })).state, "done");
  assert.deepEqual(computer.picture(), { places: { [AGENTS]: TREE2 }, kept: [], record: { [AGENTS]: "v2" } });
  assert.deepEqual(computer.own(), [[AGENTS, { ...TREE1, "scripts/run.sh": "644 #!/bin/sh one" }]], "the first one can be put back");
});

// update

run("update replaces what Clero wrote, and asks for a copy that is not exactly that", async computer => {
  await computer.one("add", { name: "report", apps: EVERY, ...pack1() });
  assert.deepEqual(statesOf(await computer.one("update", { name: "report", ...pack2() })), ["agents written", "claude written"]);
  assert.deepEqual(computer.picture(), { places: { [AGENTS]: TREE2, [CLAUDE]: TREE2 }, kept: [], record: { [AGENTS]: "v2", [CLAUDE]: "v2" } });
  assert.deepEqual(computer.own(), [[AGENTS, TREE1], [CLAUDE, TREE1]], "Clero's own unchanged copies are kept too");
  assert.deepEqual((await computer.kept()).map(copy => [copy.clero!.version_id, copy.clero!.changed, copy.until]), Array(2).fill(["v1", false, null]));
  await computer.write(`${CLAUDE}/SKILL.md`, "edited");
  const refused = await unchanged(computer, "edited", () => computer.one("update", { name: "report", ...pack1("v3") }));
  assert.deepEqual(refused.details!.copies!.map(copy => [copy.folder, copy.clero, copy.edited]), [["claude", true, true]]);
  assert.equal((await computer.agree("update", { name: "report", ...pack1("v3") })).state, "done");
  assert.deepEqual(computer.picture(), { places: { [AGENTS]: TREE1, [CLAUDE]: TREE1 }, kept: [[CLAUDE, { ...TREE2, "SKILL.md": "644 edited" }]], record: { [AGENTS]: "v3", [CLAUDE]: "v3" } });
  computer.assertTidy();
});

run("update does not write again what the person deleted, and takes over what another program updated", async computer => {
  await computer.one("add", { name: "report", apps: EVERY, ...pack1() });
  await rm(computer.at(CLAUDE), { recursive: true });
  assert.deepEqual(statesOf(await computer.one("update", { name: "report", ...pack2() })), ["agents written"]);
  assert.deepEqual(computer.picture().record, { [AGENTS]: "v2", [CLAUDE]: "v1" }, "of an empty place it says nothing about anybody's files");
  await rm(computer.at(AGENTS), { recursive: true });
  for (const [file, text] of Object.entries(V1)) await computer.write(`${AGENTS}/${file}`, text);
  if (!isWindows) await chmod(computer.at(`${AGENTS}/scripts/run.sh`), 0o755);
  const inode = (await stat(computer.at(AGENTS))).ino;
  assert.deepEqual(statesOf(await computer.one("update", { name: "report", ...pack1("v3") })), ["agents unchanged"]);
  assert.deepEqual([computer.picture().record, (await stat(computer.at(AGENTS))).ino], [{ [AGENTS]: "v3", [CLAUDE]: "v1" }, inode]);
  await rm(computer.at(AGENTS), { recursive: true });
  assert.equal((await computer.one("update", { name: "report", ...pack2("v4") })).code, "not_on_computer");
  await computer.write(".agents/skills/hand/SKILL.md", "of somebody");
  await unchanged(computer, "not_from_clero", () => computer.one("update", { name: "hand", ...pack2("v4") }));
});

// set_apps

run("set_apps writes the new folders first and takes the others away after", async computer => {
  await computer.one("add", { name: "report", apps: ["codex", "cursor"], ...pack1() });
  const requests = server.requests.length;
  const order: string[] = [];
  const disk = each(computer.disk, async (name, args, call) => {
    if (name === "move" && String(args[1]) === computer.at(CLAUDE)) order.push("in");
    if (name === "move" && String(args[0]) === computer.at(AGENTS)) order.push("out");
    return call();
  });
  assert.deepEqual(statesOf(await computer.one("set_apps", { name: "report", apps: ["cursor", "claude-code"] }, { disk })), ["claude written", "agents removed"]);
  assert.deepEqual([order, server.requests.length], [["in", "out"], requests], "from the copy that was there");
  assert.deepEqual((await computer.row("report"))!.chosen_apps, ["cursor", "claude-code"]);
  assert.deepEqual(statesOf(await computer.one("set_apps", { name: "report", apps: ["cursor"] })), ["cursor written", "claude removed"]);
  assert.deepEqual(computer.picture(), { places: { [CURSOR]: TREE1 }, kept: [], record: { [CURSOR]: "v1" } });
  computer.assertTidy();
});

run("set_apps copies an edited skill as it is, and asks before the edited one leaves its place", async computer => {
  await computer.one("add", { name: "report", apps: ["codex"], ...pack1() });
  await computer.write(`${AGENTS}/SKILL.md`, "edited");
  await unchanged(computer, "edited", () => computer.one("set_apps", { name: "report", apps: ["claude-code"] }));
  assert.deepEqual(statesOf(await computer.agree("set_apps", { name: "report", apps: ["claude-code"] })), ["claude written", "agents removed"]);
  const edited = { ...TREE1, "SKILL.md": "644 edited" };
  assert.deepEqual(computer.picture(), { places: { [CLAUDE]: edited }, kept: [[AGENTS, edited]], record: {} });
  assert.equal((await computer.row("report"))!.copies[0]!.clero, null, "Clero writes down only what it put there whole: an edited copy is the person's");
  await computer.write(".agents/skills/hand/SKILL.md", "by hand");
  await unchanged(computer, "not_from_clero", () => computer.one("set_apps", { name: "hand", apps: ["claude-code"] }));
  await unchanged(computer, "not_on_computer", () => computer.one("set_apps", { name: "nowhere", apps: ["claude-code"] }));
});

run("a link of another name that goes with a skill is told by its name", async computer => {
  await computer.one("add", { name: "report", apps: ["codex"], ...pack1() });
  await computer.link("report", ".agents/skills/short");
  const result = await computer.agree("set_apps", { name: "report", apps: ["claude-code"] });
  assert.deepEqual(result.folders.map(({ folder, name, state }) => [folder, name, state]), [["claude", undefined, "written"], ["agents", undefined, "removed"], ["agents", "short", "removed"]]);
}, { skip: isWindows });

// fill_in

run("fill_in copies one copy to other apps, and the record follows the files", async computer => {
  await computer.write(".agents/skills/hand/SKILL.md", "by hand");
  await computer.write(".agents/skills/hand/run.sh", "#!/bin/sh");
  await computer.write(".agents/skills/hand/.git/HEAD", "history");
  if (!isWindows) await chmod(computer.at(".agents/skills/hand/run.sh"), 0o700);
  const from = { place: await computer.place("hand", "agents") };
  assert.deepEqual(statesOf(await computer.one("fill_in", { name: "hand", from, apps: EVERY })), ["claude written"], "the others read the original");
  assert.deepEqual(computer.tree(".claude/skills/hand"), { ...mine("by hand"), "run.sh": "755 #!/bin/sh" }, "without the history, and with plain rights");
  assert.deepEqual(computer.picture().record, {}, "it is still nobody's but the person's");

  await computer.one("add", { name: "report", apps: EVERY, ...pack1() });
  await computer.write(`${CURSOR}/SKILL.md`, "my version");
  const own = { place: await computer.place("report", "cursor") };
  // What Clero wrote is no loss, so nobody is asked.
  assert.deepEqual(statesOf(await computer.one("fill_in", { name: "report", from: own, apps: EVERY })), ["agents written", "claude written"]);
  assert.deepEqual([computer.tree(AGENTS), computer.picture().record, computer.picture().kept], [mine("my version"), {}, []]);

  await computer.remove("report");
  await computer.one("add", { name: "report", apps: ["codex"], ...pack1() });
  await computer.one("fill_in", { name: "report", from: { place: await computer.place("report", "agents") }, apps: ["claude-code"] });
  assert.deepEqual([computer.picture().record, (await computer.row("report"))!.chosen_apps], [{ [AGENTS]: "v1", [CLAUDE]: "v1" }, ["codex", "claude-code"]]);
});

run("fill_in refuses what cannot be copied, and says why", async computer => {
  await computer.write(".agents/skills/spy/SKILL.md", "x");
  await symlink("/etc/hosts", computer.at(".agents/skills/spy/hosts"));
  await computer.write(".agents/skills/odd/SKILL.md", "x");
  await computer.write(".agents/skills/odd/a:b", "x");
  await computer.write(".agents/skills/Big Name/SKILL.md", "x");
  await computer.write(".agents/skills/big/SKILL.md", "x");
  await computer.write(".agents/skills/big/film", Buffer.alloc(6 * 1024 * 1024, 1));
  const fill = async (name: string) => computer.one("fill_in", { name, from: { place: await computer.place(name, "agents") }, apps: ["claude-code"] });
  for (const [name, state] of [["spy", "has_links"], ["odd", "bad_file_name"], ["big", "too_large"]] as const) assert.deepEqual((await unchanged(computer, "not_copyable", () => fill(name))).details, { state });
  await unchanged(computer, "bad_name", () => fill("Big Name"));
}, { skip: isWindows });

// adopt

run("adopt only writes the record when the files are those of the package", async computer => {
  for (const place of [AGENTS, CLAUDE, CURSOR]) for (const [file, text] of Object.entries(V1)) if (place !== CLAUDE || file !== "metadata.json") await computer.write(`${place}/${file}`, text);
  const { download: _, ...pack } = pack1();
  const old = computer.picture();
  const times = () => Promise.all([AGENTS, CLAUDE, CURSOR].flatMap(place => [place, `${place}/SKILL.md`]).map(async file => (await stat(computer.at(file))).ctimeMs));
  const before = await times();
  const requests = server.requests.length;
  assert.deepEqual(statesOf(await computer.one("adopt", { name: "report", ...pack })), ["agents unchanged", "claude unchanged", "cursor unchanged"], "each copy, or an update would leave one behind");
  assert.deepEqual([await times(), server.requests.length], [before, requests]);
  assert.deepEqual(computer.picture(), { ...old, record: { [AGENTS]: "v1", [CLAUDE]: "v1", [CURSOR]: "v1" } });
  assert.ok((await computer.row("report"))!.copies.every(copy => copy.clero?.changed === false), "with the files and rights that are really there");
  assert.equal((await computer.one("update", { name: "report", ...pack2() })).state, "done");
});

run("adopt makes a real copy of a link, after a yes; what it led to stays", async computer => {
  for (const [file, text] of Object.entries(V1)) await computer.write(`dotfiles/report/${file}`, text);
  await computer.link("../../dotfiles/report", CLAUDE);
  const { download: _, ...pack } = pack1();
  const refused = await unchanged(computer, "name_in_use", () => computer.one("adopt", { name: "report", ...pack }));
  assert.deepEqual(refused.details!.copies!.map(copy => [copy.link, copy.same]), [[true, true]]);
  assert.deepEqual(statesOf(await computer.agree("adopt", { name: "report", ...pack })), ["claude written"]);
  const { places, kept, record } = computer.picture();
  assert.deepEqual([places[CLAUDE]!["SKILL.md"], record, kept.map(([place, tree]) => [place, Object.keys(tree)])], ["644 one", { [CLAUDE]: "v1" }, [[CLAUDE, [""]]]]);
  assert.match(kept[0]![1][""]!, /^-> /);
  assert.equal(Object.keys(computer.tree("dotfiles/report")!).length, 5);
});

run("adopt asks before it replaces other files, or a copy in a folder Clero does not write", async computer => {
  await computer.write(`${AGENTS}/SKILL.md`, "other");
  const { download, ...pack } = pack1();
  assert.equal((await computer.agree("adopt", { name: "report", ...pack })).code, "name_in_use", "there is nothing to write without a download");
  assert.deepEqual(statesOf(await computer.agree("adopt", { name: "report", ...pack, download })), ["agents written"]);
  for (const [file, text] of Object.entries(V1)) await computer.write(`.codex/skills/old/${file}`, text);
  const refused = await unchanged(computer, "name_in_use", () => computer.one("adopt", { name: "old", ...pack }));
  assert.deepEqual(refused.details!.copies!.map(copy => [copy.folder, copy.same]), [["codex", true]]);
  assert.deepEqual(statesOf(await computer.agree("adopt", { name: "old", ...pack })), ["agents written", "codex removed"]);
  await unchanged(computer, "not_on_computer", () => computer.one("adopt", { name: "nowhere", ...pack }));
});

// remove

run("remove takes away what Clero wrote, and others only after a yes to each", async computer => {
  await computer.one("add", { name: "report", apps: ["codex"], ...pack1() });
  await computer.write(`${CURSOR}/SKILL.md`, "mine");
  await computer.write(".agents/skills/Old Notes/SKILL.md", "by hand");
  const first = await computer.apply("remove", { skills: [await computer.removal("report"), await computer.removal("Old Notes"), { name: "nowhere", seen: [] }] });
  assert.deepEqual([first.state, first.skills.map(skill => [skill.name, skill.state, skill.code])], ["partial", [["report", "done", null], ["Old Notes", "refused", "not_from_clero"], ["nowhere", "refused", "not_on_computer"]]]);
  const [left] = first.skills[0]!.left;
  assert.deepEqual([left!.folder, left!.clero, left!.apps], ["cursor", false, ["cursor"]]);
  assert.deepEqual(computer.picture().places, { [CURSOR]: mine("mine"), ".agents/skills/Old Notes": mine("by hand") });
  // The answer has what a yes needs.
  const second = await computer.apply("remove", { skills: [await computer.removal("report", [{ place: left!.place, tree: left!.tree! }]), await computer.removal("Old Notes", agreedTo(first.skills[1]!))] });
  assert.deepEqual([second.state, second.skills.map(skill => skill.kept.length)], ["done", [1, 1]]);
  assert.deepEqual(computer.picture(), { places: {}, record: {}, kept: [[".agents/skills/Old Notes", mine("by hand")], [CURSOR, mine("mine")]] });
  computer.assertTidy();
});

run("a link that leads to the place is told, and goes only after a yes, whatever its name", async computer => {
  await computer.one("add", { name: "report", apps: ["codex"], ...pack1() });
  await computer.link("../../.agents/skills/report", ".claude/skills/short");
  await computer.link("../../.claude/skills/short", ".cursor/skills/shorter");
  await computer.link("../../.agents/skills/report/scripts", ".claude/skills/.hidden");
  const act = async (agreed: { place: string; tree: string }[] = []) => (await computer.apply("remove", { skills: [await computer.removal("report", agreed)] })).skills[0]!;
  const refused = await unchanged(computer, "links_point_here", act);
  const copies = refused.details!.copies!;
  assert.deepEqual(copies.map(copy => [copy.name, copy.link, copy.path]).sort(), [
    [".hidden", true, path.join("~", ".claude", "skills", ".hidden")], ["short", true, path.join("~", ".claude", "skills", "short")], ["shorter", true, path.join("~", ".cursor", "skills", "shorter")]
  ]);
  const named = (...names: string[]) => agreedTo({ ...refused, details: { copies: copies.filter(copy => names.includes(copy.name)) } });
  await unchanged(computer, "links_point_here", () => act(named("shorter")));
  await unchanged(computer, "bad_name", () => act(named("short", "shorter", ".hidden")));
  await unchanged(computer, "changed_meanwhile", () => act([{ place: NOBODY, tree: "0".repeat(64) }]));
  await unlink(computer.at(".claude/skills/.hidden"));
  const result = await act(named("short", "shorter"));
  assert.deepEqual([result.state, result.kept.length], ["done", 2]);
  assert.deepEqual(computer.picture(), { places: {}, record: {}, kept: [[".claude/skills/short", { "": "-> ../../.agents/skills/report" }], [".cursor/skills/shorter", { "": "-> ../../.claude/skills/short" }]] });
  // The same for a change of apps.
  await computer.one("add", { name: "report", apps: ["codex"], ...pack1() });
  await computer.link("../../.agents/skills/report", ".cursor/skills/short");
  await unchanged(computer, "links_point_here", () => computer.one("set_apps", { name: "report", apps: ["claude-code"] }));
  assert.deepEqual(statesOf(await computer.agree("set_apps", { name: "report", apps: ["claude-code"] })), ["claude written", "agents removed", "cursor removed"]);
}, { skip: isWindows });

run("in a removal of several, one that only links of the others lead to waits for them", async computer => {
  await computer.write(".agents/skills/a/SKILL.md", "a");
  await computer.link("../../.agents/skills/a", ".claude/skills/b");
  await computer.link("../../.claude/skills/b", ".cursor/skills/c");
  await computer.write(".agents/skills/d/SKILL.md", "d");
  await computer.link("../../.agents/skills/d", ".claude/skills/e");
  const yes = async (names: string[]) => {
    const asked = await computer.apply("remove", { skills: await Promise.all(names.map(name => computer.removal(name))) });
    return Promise.all(asked.skills.map(skill => computer.removal(skill.name, agreedTo(skill))));
  };
  const operation = await computer.apply("remove", { skills: await yes(["a", "b", "c", "d"]) });
  assert.deepEqual(operation.skills.map(skill => [skill.name, skill.state, skill.code]), [["a", "done", null], ["b", "done", null], ["c", "done", null], ["d", "refused", "links_point_here"]]);
  assert.deepEqual(operation.skills[3]!.details!.copies!.map(link => link.name), ["e"]);
  // The link cannot go after all: then what it leads to stays too.
  const disk = each(computer.disk, (name, args, call) => name === "move" && args[0] === computer.at(".claude/skills/e") ? fail("EIO") : call());
  const failed = await computer.apply("remove", { skills: await yes(["d", "e"]) }, { disk });
  assert.deepEqual(failed.skills.map(skill => [skill.name, skill.state, skill.code]), [["d", "refused", "links_point_here"], ["e", "failed", "write_failed"]]);
}, { skip: isWindows });

run("two hundred skills are removed at once, and an app's own names never", async computer => {
  for (let index = 0; index < 200; index += 1) await computer.write(`.agents/skills/s${index}/SKILL.md`, `${index}`);
  await computer.write(".claude/skills/synced/account/mail/SKILL.md", "of the app");
  await computer.write(".claude/skills/anthropic-skills/SKILL.md", "of the app");
  const rows = (await computer.list()).skills.filter(row => row.kind === "personal" && row.name !== "anthropic-skills");
  const skills = rows.map(row => ({ name: row.name, seen: row.copies.flatMap(copy => copy.places.map(place => ({ place: place.id, fingerprint: copy.fingerprint, skill_md_hash: copy.skill_md_hash }))) }));
  const asked = await computer.apply("remove", { skills });
  assert.ok(asked.skills.every(skill => skill.code === "not_from_clero"));
  assert.equal((await computer.apply("remove", { skills: skills.map((skill, index) => ({ ...skill, agreed: agreedTo(asked.skills[index]!) })) })).state, "done");
  for (const name of ["anthropic-skills", "synced", ".hidden"]) assert.equal((await computer.apply("remove", { skills: [{ name, seen: await computer.seen(name) }] })).skills[0]!.code, "bad_name");
  assert.equal(await computer.has(".claude/skills/synced/account/mail/SKILL.md"), true);
  // More than one page of them.
  const kept = await computer.kept();
  assert.deepEqual([kept.length, new Set(kept.map(copy => copy.name)).size, (await computer.list()).kept_count], [200, 200, 200]);
});

// put_back

run("put_back returns a copy whole, with history, links and rights, to where it was", async computer => {
  await computer.write(".agents/skills/Notes/SKILL.md", "mine");
  await computer.write(".agents/skills/Notes/.git/HEAD", "history");
  await computer.write(".agents/skills/Notes/run", "#!/bin/sh");
  await computer.write(".agents/skills/Notes/locked/inner", "x");
  await mkdir(computer.at(".agents/skills/Notes/empty"));
  if (!isWindows) {
    await symlink("../elsewhere", computer.at(".agents/skills/Notes/link"));
    await chmod(computer.at(".agents/skills/Notes/run"), 0o500);
    await chmod(computer.at(".agents/skills/Notes/locked/inner"), 0o440);
    await chmod(computer.at(".agents/skills/Notes/locked"), 0o555);
  }
  await computer.link("../../.agents/skills/Notes", ".claude/skills/Notes");
  const old = computer.picture();
  assert.equal((await computer.remove("Notes")).state, "done");
  const kept = await computer.kept();
  assert.equal(kept.length, 2);
  const result = await computer.one("put_back", { kept: kept.map(copy => copy.id) });
  assert.equal(result.state, "done");
  assert.deepEqual(computer.picture(), { ...old, kept: Object.entries(old.places).sort() }, "and nothing left the kept ones");
  computer.assertTidy();
  if (!isWindows) for (const place of [".agents/skills/Notes", `.clero/skills/kept/${kept.find(copy => !copy.link)!.id}/files`]) await chmod(computer.at(`${place}/locked`), 0o755);
});

run("put_back goes to the apps that have the skill now, and is Clero's only when it is exactly what Clero wrote", async computer => {
  await computer.one("add", { name: "report", apps: EVERY, ...pack1() });
  await computer.write(`${AGENTS}/SKILL.md`, "edited");
  await computer.agree("update", { name: "report", ...pack2() });
  const edited = { ...TREE1, "SKILL.md": "644 edited" };
  const [theirs, unchangedOne] = [true, false].map(changed => computer.kept().then(kept => kept.find(copy => copy.clero!.changed === changed)!.id));
  assert.deepEqual(statesOf(await computer.one("put_back", { kept: [await theirs] })), ["agents written", "claude written"]);
  assert.deepEqual(computer.picture(), { places: { [AGENTS]: edited, [CLAUDE]: edited }, kept: [[AGENTS, edited]], record: {} });
  assert.equal((await computer.agree("put_back", { kept: [await unchangedOne] })).state, "done");
  assert.deepEqual(computer.picture().record, { [AGENTS]: "v1", [CLAUDE]: "v1" });
  assert.ok((await computer.row("report"))!.copies.every(copy => copy.clero!.changed === false));

  assert.deepEqual((await computer.remove("report")).kept, [], "they are only in the list");
  const own = (await computer.kept()).filter(copy => copy.clero?.version_id === "v1" && !copy.clero.changed);
  const [first, second] = own.toSorted((one, two) => one.folder.localeCompare(two.folder)).map(copy => copy.id);
  await unchanged(computer, "kept_gone", () => computer.one("put_back", { kept: [NOBODY] }));
  // Something the list does not have is in its place: asked for like everything else.
  await computer.write(`${AGENTS}/notes.txt`, "mine");
  await unchanged(computer, "name_in_use", () => computer.one("put_back", { kept: [first] }));
  await rm(computer.at(AGENTS), { recursive: true });
  assert.deepEqual(statesOf(await computer.one("put_back", { kept: [first], apps: ["cursor"] })), ["cursor written"]);
  assert.deepEqual(computer.picture().record, { [CURSOR]: "v1" });
  // Changed in Clero's own folder: it is what it is now, and the person's.
  await writeFile(computer.at(`.clero/skills/kept/${second}/files/SKILL.md`), "changed");
  assert.equal((await computer.kept()).find(copy => copy.id === second)!.clero!.changed, true);
  assert.equal((await computer.agree("put_back", { kept: [second] })).state, "done");
  assert.deepEqual([computer.tree(CURSOR), computer.picture().record], [{ ...TREE1, "SKILL.md": "644 changed" }, {}]);
});

run("put_back takes one copy when the skill is there, and one for each place when it is not", async computer => {
  const ids: string[] = [];
  for (const text of ["one", "two"]) {
    await computer.write(`${AGENTS}/SKILL.md`, text);
    ids.push(...(await computer.remove("report")).kept);
  }
  await unchanged(computer, "name_in_use", () => computer.one("put_back", { kept: ids }));
  await computer.write(".agents/skills/other/SKILL.md", "x");
  const [other] = (await computer.remove("other")).kept;
  await unchanged(computer, "bad_name", () => computer.one("put_back", { kept: [ids[0], other] }));
  await computer.write(`${CLAUDE}/SKILL.md`, "three");
  await unchanged(computer, "name_in_use", () => computer.one("put_back", { kept: ids }));
  assert.deepEqual(statesOf(await computer.agree("put_back", { kept: [ids[0]] })), ["claude written"]);
  assert.deepEqual(computer.tree(CLAUDE), mine("one"));
});

// Folders behind links

run("nothing is written below a link", async computer => {
  await mkdir(computer.at("dotfiles/claude/skills"), { recursive: true });
  await symlink(computer.at("dotfiles/claude"), computer.at(".claude"), "junction");
  await unchanged(computer, "folder_is_link", () => computer.one("add", { name: "report", apps: ["claude-code"], ...pack1() }));
  await unchanged(computer, "folder_is_link", () => computer.one("add", { name: "report", apps: EVERY, ...pack1() }));
  await computer.write("dotfiles/claude/skills/hand/SKILL.md", "mine");
  await unchanged(computer, "folder_is_link", () => computer.remove("hand"));
});

run("a linked folder that is really another target needs nothing of its own", async computer => {
  await mkdir(computer.at(".agents/skills"), { recursive: true });
  await mkdir(computer.at(".claude"));
  await symlink(isWindows ? computer.at(".agents/skills") : "../.agents/skills", computer.at(".claude/skills"), "junction");
  const result = await computer.one("add", { name: "report", apps: EVERY, ...pack1() });
  assert.deepEqual([statesOf(result), [...result.folders[0]!.apps].sort()], [["agents written"], [...EVERY].sort()]);
  const seen = await computer.seen("report");
  assert.equal(seen.length, 2, "the list has both ways");
  assert.deepEqual(statesOf((await computer.apply("remove", { skills: [{ name: "report", seen }] })).skills[0]!), ["agents removed"]);
  await unchanged(computer, "folder_is_link", () => computer.one("add", { name: "x", apps: ["claude-code"], ...pack1() }));
});

// The download

run("a download that is not exactly the package writes nothing", async computer => {
  const pack = pack1();
  const body = Buffer.concat(Object.values(V1).map(text => Buffer.from(text)));
  const answers: Record<string, [string, NonNullable<PackageServer["answer"]>]> = {
    short: ["package_wrong", response => { response.writeHead(200).end(body.subarray(1)); }],
    long: ["package_wrong", response => { response.writeHead(200).end(Buffer.concat([body, Buffer.from("x")])); }],
    endless: ["package_wrong", response => { response.writeHead(200); const more = () => { while (!response.destroyed && response.write(Buffer.alloc(64 * 1024))); if (!response.destroyed) response.once("drain", more); }; more(); }],
    other: ["package_wrong", response => { response.writeHead(200).end(Buffer.alloc(body.length, 1)); }],
    gzip: ["package_wrong", response => { response.writeHead(200, { "content-encoding": "gzip" }).end(body); }],
    moved: ["download_failed", response => { response.writeHead(302, { location: server.url.replace("ws", "http") }).end(); }],
    refused: ["download_refused", response => { response.writeHead(403).end(); }],
    gone: ["download_refused", response => { response.writeHead(410).end(); }],
    broken: ["download_failed", response => { response.writeHead(500).end(body); }],
    cut: ["download_failed", response => { response.writeHead(200, { "content-length": String(body.length) }); response.write(body.subarray(0, 5), () => response.destroy()); }],
    silent: ["download_failed", () => undefined]
  };
  try {
    for (const [name, [code, answer]] of Object.entries(answers)) {
      server.answer = answer;
      const requests = server.requests.length;
      await unchanged(computer, code, () => computer.one("add", { name: "report", apps: EVERY, ...pack }, { downloadTimeLimitMs: name === "silent" ? 100 : 10_000 }), "failed");
      assert.equal(server.requests.length, requests + 1, `${name}: a redirect is not followed`);
    }
  } finally {
    server.answer = undefined;
  }
  assert.equal(await computer.has(".agents"), false);
  assert.equal((await computer.one("add", { name: "report", apps: ["codex"], ...pack })).state, "done");
  const { url, headers } = server.requests.at(-1)!;
  assert.deepEqual([url, headers.authorization, headers["accept-encoding"]], ["/api/v1/integrations/local-runtime/skill-package/", "Bearer token-SECRET-v1", "identity"]);
});

test("a package comes from the server this program is connected to, with TLS, or from this computer", () => {
  const rest = "/api/v1/integrations/local-runtime/skill-package/";
  assert.equal(packageAddress("wss://app.example.com/ws/local-runtime/?token=x"), `https://app.example.com${rest}`);
  assert.equal(packageAddress("wss://user:pass@app.example.com:8443/ws"), `https://app.example.com:8443${rest}`);
  for (const host of ["127.0.0.1:8000", "localhost:8000", "[::1]:8000"]) assert.equal(packageAddress(`ws://${host}/ws`), `http://${host}${rest}`);
  for (const url of ["ws://app.example.com/ws", "ws://127.0.0.1.example.com/ws", "ws://localhost.example.com", "http://app.example.com", "https://app.example.com", "file:///etc/passwd", "x"]) assert.equal(packageAddress(url), null, url);
});

run("the token is written nowhere", async computer => {
  await computer.one("add", { name: "report", apps: ["codex"], ...pack1() });
  let isDead = false;
  const disk = each(computer.disk, (name, args, call) => (isDead ||= name === "move" && String(args[1]) === computer.at(AGENTS)) ? Promise.reject(new Error("dead")) : call());
  assert.equal((await computer.one("update", { name: "report", ...pack2() }, { disk })).state, "unfinished");
  assert.equal(leftovers(computer.home).length > 0, true, "with everything of an operation that did not end");
  for (const name of await readdir(computer.at(".clero"), { recursive: true })) {
    const text = await readFile(computer.at(`.clero/${name.replaceAll(path.sep, "/")}`), "utf8").catch(() => "");
    assert.equal(text.includes("SECRET"), false, name);
    assert.equal(text.includes(sha256("token-SECRET-v2")), false, name);
  }
});

// Requests

run("requests that are not right are refused before anything is looked at", async computer => {
  const pack = pack1();
  const good = { operation_id: "operation-x", action: "add", name: "report", apps: ["codex"], seen: [], ...pack };
  const file = pack.package.files[0]!;
  const withFiles = (...more: object[]) => ({ package: { files: [file, ...more] } });
  const agreed = { place: NOBODY, tree: "0".repeat(64) };
  const wrong: Record<string, unknown>[] = [
    { operation_id: undefined }, { operation_id: "short" }, { operation_id: "../../../../x" }, { operation_id: "a".repeat(65) }, { action: "explain" }, { action: undefined },
    { name: 5 }, { name: "" }, { apps: [] }, { apps: ["other"] }, { apps: ["codex", "codex"] }, { apps: "codex" }, { seen: undefined }, { seen: [{ place: "/etc", fingerprint: null }] },
    { seen: [{ place: NOBODY, fingerprint: "x" }] }, { agreed: "yes" }, { agreed: [NOBODY] }, { agreed: [{ place: NOBODY }] }, { agreed: [{ ...agreed, place: "/etc" }] }, { agreed: [agreed, agreed] },
    { skill: undefined }, { skill: { ...pack.skill, version_id: "a b" } }, { skill: { ...pack.skill, organization_id: "1" } },
    { package: undefined }, { package: { files: [] } }, { download: undefined }, { download: { token: "a\r\nb: c" } }, { download: { token: "" } },
    withFiles({ ...file, path: "../x" }), withFiles({ ...file, path: "/x" }), withFiles({ ...file, path: "a\\b" }), withFiles({ ...file, path: "skill.md" }), withFiles({ ...file, path: "SKILL.md/x" }),
    withFiles({ ...file, path: "a/x" }, { ...file, path: "A/y" }), withFiles({ ...file, path: "x", size: -1 }), withFiles({ ...file, path: "x", size: 5 * 1024 * 1024 }), withFiles({ ...file, path: "x", sha256: "" }),
    withFiles({ ...file, path: "x", may_run: undefined }), { package: { files: [{ ...file, path: "docs/SKILL.md" }] } }, { package: { files: Array.from({ length: 301 }, (_, index) => ({ ...file, path: `f${index}` })) } },
    { action: "remove", skills: undefined }, { action: "remove", skills: [] }, { action: "remove", skills: [{ name: "x" }] }, { action: "remove", skills: [{ name: "x", seen: [] }, { name: "X", seen: [] }] },
    { action: "remove", skills: Array.from({ length: 201 }, (_, index) => ({ name: `s${index}`, seen: [] })) }, { action: "fill_in", from: { place: "../x" } }, { action: "put_back", kept: ["../x"] }, { action: "put_back", kept: [] },
    { action: "set_apps", download: undefined }
  ];
  for (const args of wrong) {
    await assert.rejects(applyHarnessSkills(7, { ...good, ...args } as JsonObject, computer.options()), (error: unknown) => error instanceof HarnessSkillsRequestError, JSON.stringify(args).slice(0, 200));
  }
  assert.deepEqual(computer.tree("."), { "": computer.tree(".")![""]! }, "not even a folder was made");
  for (const name of ["../x", "a/b", "Report", "synced", "con", ".hidden", "a--b"]) assert.equal((await computer.one("add", { ...good, operation_id: computer.nextId(), name })).code, "bad_name", name);
});

run("the same operation gives the same answer and does nothing again", async computer => {
  const request = await computer.request("add", { name: "report", apps: ["codex"], ...pack1() });
  // Sent twice at the same time, as after a lost answer.
  const [first, second] = await Promise.all([1, 2].map(() => applyHarnessSkills(7, request, computer.options())));
  assert.deepEqual(first, second);
  const reversed = Object.fromEntries(Object.entries({ ...request, download: { token: "a-new-token" } }).reverse()) as JsonObject;
  assert.deepEqual(await applyHarnessSkills(7, reversed, computer.options()), first, "with another token and another order of fields");
  assert.deepEqual(await computer.status(request.operation_id as string), first);
  for (const [owner, args] of [[8, request], [7, { ...request, apps: ["claude-code"] }]] as const) {
    await assert.rejects(applyHarnessSkills(owner, args as JsonObject, computer.options()), (error: unknown) => error instanceof HarnessSkillsRequestError);
  }
  assert.equal(await computer.status(request.operation_id as string, 8), null);
  assert.equal(await computer.status("operation-none"), null);
  await assert.rejects(harnessSkillsStatus(7, { operation_id: "../x" }, computer.options()));
  // What was done and is not so any more is not told as done, by the same program neither.
  await rm(computer.at(AGENTS), { recursive: true });
  for (const later of [await applyHarnessSkills(7, request, computer.options()), await computer.status(request.operation_id as string)]) {
    assert.deepEqual([later!.state, later!.skills[0]!.folders[0]!.now, await computer.has(AGENTS)], ["unfinished", "nothing", false]);
  }

  // A refusal is an answer too.
  await computer.write(`${AGENTS}/SKILL.md`, "mine");
  const refusal = await computer.request("add", { name: "report", apps: ["codex"], ...pack1() });
  const refused = await applyHarnessSkills(7, refusal, computer.options());
  await rm(computer.at(AGENTS), { recursive: true });
  assert.deepEqual([refused.state, await applyHarnessSkills(7, refusal, computer.options())], ["refused", refused]);
  // It is not done again, however late, and the next program does not make up an answer.
  newProgram();
  const again = await applyHarnessSkills(7, request, computer.options());
  assert.deepEqual([again.state, again.finished_at, statesOf(again.skills[0]!)], ["unfinished", null, ["agents failed changed_meanwhile"]], "it was done, and what is there now is something else");
  assert.equal((await computer.status(request.operation_id as string))!.state, "unfinished");
  await assert.rejects(applyHarnessSkills(7, { ...request, apps: ["claude-code"] }, computer.options()));
  assert.equal(await computer.status(request.operation_id as string, 8), null);
  assert.equal(await computer.has(AGENTS), false);
  assert.equal((await computer.one("set_aside", { blocked: "x" })).code, "not_on_computer", "nothing blocks any more");
});

run("while an operation runs its status says so, and another one waits or is told", async computer => {
  let answer!: () => void;
  const isAsked = new Promise<void>(resolve => {
    server.answer = response => {
      answer = () => { server.answer = undefined; response.writeHead(200).end(Buffer.concat(Object.values(V1).map(text => Buffer.from(text)))); };
      resolve();
    };
  });
  const request = await computer.request("add", { name: "report", apps: ["codex"], ...pack1() });
  const first = applyHarnessSkills(7, request, computer.options());
  await isAsked;
  const status = await computer.status(request.operation_id as string);
  assert.deepEqual([status!.state, status!.finished_at, status!.skills], ["running", null, []]);
  assert.equal(await computer.status(request.operation_id as string, 8), null);
  const other = await computer.request("remove", { skills: [{ name: "x", seen: [] }] });
  const busy = await applyHarnessSkills(7, other, computer.options({ lockWaitMs: 50 }));
  assert.deepEqual([busy.state, busy.skills[0]!.code], ["refused", "busy"]);
  assert.equal(await computer.status(other.operation_id as string), null, "not remembered: it can be sent again");
  const waiting = applyHarnessSkills(7, other, computer.options());
  answer();
  assert.equal((await first).state, "done");
  assert.equal((await waiting).skills[0]!.code, "not_on_computer");
});

run("the lock is for one at a time, and is no problem when its file is odd", async computer => {
  const file = await computer.write("lock.sqlite", "");
  const release = await takeLock(file, 0);
  assert.ok(release);
  assert.equal(await takeLock(file, 20), null);
  // Waiting ends with the program.
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 20);
  const started = Date.now();
  await assert.rejects(takeLock(file, 60_000, stop.signal), (error: any) => error.code === "stopped");
  assert.ok(Date.now() - started < 1_000);
  release();
  (await takeLock(file, 0))!();
  await assert.rejects(takeLock(await computer.write("no-database", "x".repeat(5_000)), 0));
  if (!isWindows) {
    await symlink("lock.sqlite", computer.at("link"));
    await assert.rejects(takeLock(computer.at("link"), 0));
  }
});

run("folders without rights are told, and nothing is changed", async computer => {
  await computer.one("add", { name: "report", apps: ["codex", "claude-code"], ...pack1() });
  await chmod(computer.at(".claude/skills"), 0o500);
  try {
    // The first of two is already done: that is told, and nothing is lost.
    const result = await computer.one("update", { name: "report", ...pack2() });
    assert.deepEqual([result.state, statesOf(result)], ["partial", ["agents written", "claude failed no_rights"]]);
    assert.deepEqual(computer.picture().places, { [AGENTS]: TREE2, [CLAUDE]: TREE1 });
  } finally {
    await chmod(computer.at(".claude/skills"), 0o755);
  }
  assert.deepEqual(openOf(await computer.row("report")), { action: "update", version_id: "v2", apps: ["claude-code"] });
}, { skip: isWindows || isRoot });

run("an update writes what an earlier operation could not, and leaves alone what the person deleted", async computer => {
  await computer.write(".claude/skills/other/SKILL.md", "of the person");
  await chmod(computer.at(".claude/skills"), 0o500);
  try {
    const result = await computer.one("add", { name: "report", apps: ["codex", "claude-code"], ...pack1() });
    assert.deepEqual([result.state, statesOf(result)], ["partial", ["agents written", "claude failed no_rights"]]);
  } finally {
    await chmod(computer.at(".claude/skills"), 0o755);
  }
  assert.deepEqual(statesOf(await computer.one("update", { name: "report", ...pack2() })), ["agents written", "claude written"]);
  assert.deepEqual(computer.picture().places, { [AGENTS]: TREE2, [CLAUDE]: TREE2, ".claude/skills/other": computer.tree(".claude/skills/other") });
  await rm(computer.at(CLAUDE), { recursive: true });
  assert.deepEqual(statesOf(await computer.one("update", { name: "report", ...pack1() })), ["agents written"]);
  assert.equal(await computer.has(CLAUDE), false);
}, { skip: isWindows || isRoot });

run("CLAUDE_CONFIG_DIR leads to another folder", async computer => {
  assert.deepEqual(statesOf(await computer.one("add", { name: "report", apps: ["claude-code", "cursor"], ...pack1() })), ["claude written", "cursor written"]);
  assert.deepEqual([computer.tree("work/claude/skills/report"), await computer.has(".claude")], [TREE1, false]);
  await computer.write(`${CLAUDE}/SKILL.md`, "read by Cursor only");
  const refused = await unchanged(computer, "name_in_use", () => computer.one("set_apps", { name: "report", apps: ["cursor"] }));
  assert.equal(refused.details!.copies![0]!.folder, "claude-home");
}, { variables: home => ({ CLAUDE_CONFIG_DIR: path.join(home, "work/claude") }) });

