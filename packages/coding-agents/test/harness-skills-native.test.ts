import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { Worker } from "node:worker_threads";
import type { SkillDisk } from "../src/harness-skills/disk.ts";
import { skillHomes } from "../src/harness-skills/folders.ts";
import { nativeDisk } from "../src/harness-skills/native.ts";
import { identityNow } from "../src/harness-skills/tree.ts";
import { applyHarnessSkills } from "../src/harness-skills/apply.ts";
import { Computer, isRoot, isWindows, PackageServer, sha256, temporaryHome, unflushed } from "./harness-skills-home.ts";

/*
 * The program that changes the disk, on this very disk, and what it promises:
 * nothing is replaced, and nothing outside of the folder that was looked at is
 * changed, also not while another program exchanges folders as fast as it can.
 */

const run = (name: string, body: (home: string, disk: SkillDisk) => Promise<void>, skip = false) => test(name, { skip: isWindows || skip }, async () => {
  const home = await temporaryHome("clero-skills-native-");
  try {
    const disk = nativeDisk(skillHomes(home), { unflushed });
    await disk.ready();
    await body(home, disk);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
const id = (location: string) => identityNow(location)!;
const codeOf = (work: Promise<unknown>) => work.then(() => "done", (error: { code: string }) => error.code);
const make: Record<string, (location: string, text: string) => void> = {
  folder: (location, text) => { mkdirSync(location); writeFileSync(path.join(location, "x"), text); },
  "empty folder": location => { mkdirSync(location); },
  file: (location, text) => writeFileSync(location, text),
  link: (location, text) => symlinkSync(`nowhere-${text}`, location)
};
const look = (location: string) => {
  const stats = lstatSync(location, { throwIfNoEntry: false });
  return stats && `${stats.ino} ${stats.isFile() ? readFileSync(location, "utf8") : stats.isDirectory() ? readdirSync(location).join() : "link"}`;
};

run("a move goes to a free name only, whatever is moved and whatever is there", async (home, disk) => {
  for (const [what, from] of Object.entries(make)) {
    for (const [there, to] of Object.entries(make)) {
      const [one, two] = [path.join(home, `${what} one`), path.join(home, `${there} two`)];
      from(one, "one");
      to(two, "two");
      const before = [look(one), look(two)];
      assert.equal(await codeOf(disk.move(one, two, { fromParent: id(home), id: id(one), parent: id(home) })), "EEXIST", `${what} onto ${there}`);
      assert.deepEqual([look(one), look(two)], before);
      rmSync(two, { recursive: true });
      await disk.move(one, two, { fromParent: id(home), id: id(one), parent: id(home) });
      assert.deepEqual([look(one), look(two)], [undefined, before[0]]);
      rmSync(two, { recursive: true });
    }
  }
});

run("nothing is done for another thing than was said, nor through a link, nor in another folder", async (home, disk) => {
  mkdirSync(path.join(home, "a/b"), { recursive: true });
  const [folder, file, other] = [path.join(home, "a/b"), path.join(home, "a/b/file"), path.join(home, "other")];
  writeFileSync(file, "mine");
  writeFileSync(other, "mine");
  const right = { parent: id(folder), id: id(file), mode: 0o644, value: sha256("mine") };
  chmodSync(file, 0o644);
  for (const wrong of [{ id: id(other) }, { parent: id(home) }, { mode: 0o600 }, { value: sha256("other") }]) assert.equal(await codeOf(disk.removeFile(file, { ...right, ...wrong })), "CHANGED", JSON.stringify(wrong));
  // The same folder, reached through a link.
  symlinkSync("a", path.join(home, "way"));
  assert.equal(await codeOf(disk.removeFile(path.join(home, "way/b/file"), right)), "CHANGED");
  assert.equal(await codeOf(disk.createFile(path.join(home, "way/b/new"), "x", 0o600, { parent: id(folder) })), "CHANGED");
  assert.equal(await codeOf(disk.makeFolder(path.join(home, "a/../a/new"), 0o700, { parent: id(path.join(home, "a")) })), "done", "a path is made plain before");
  assert.equal(await codeOf(disk.removeFolder(folder, { parent: id(path.join(home, "a")), id: id(folder) })), "ENOTEMPTY");
  assert.equal(await codeOf(disk.createFile(file, "x", 0o600, { parent: id(folder) })), "EEXIST");
  assert.equal(readFileSync(file, "utf8"), "mine");
  await disk.removeFile(file, right);
  assert.equal(existsSync(file), false);
});

run("a request that cannot be made is refused, and those after it get their own answers", async (home, disk) => {
  const wrong = [disk.removeFolder(path.join(home, "x"), {} as never), disk.createFile(path.join(home, "x"), undefined as never, 0o600, { parent: id(home) })];
  assert.deepEqual((await Promise.allSettled(wrong)).map(({ status }) => status), ["rejected", "rejected"]);
  // Many at once: each gets what it made.
  const made = await Promise.all(Array.from({ length: 50 }, (_, index) => disk.makeFolder(path.join(home, String(index)), 0o700, { parent: id(home) })));
  assert.deepEqual(made, made.map((_, index) => id(path.join(home, String(index)))));
});

run("an exchange loses neither of the two, and is undone when one of them is another one", async (home, disk) => {
  const [one, two] = [path.join(home, "one"), path.join(home, "two")];
  writeFileSync(one, "1", { mode: 0o600 });
  writeFileSync(two, "2", { mode: 0o600 });
  const at = { fromParent: id(home), id: id(one), parent: id(home), replaced: id(two), mode: 0o600, value: sha256("2") };
  for (const wrong of [{ replaced: id(home) }, { mode: 0o644 }, { value: sha256("other") }]) assert.equal(await codeOf(disk.exchange(one, two, { ...at, ...wrong })), "CHANGED");
  assert.deepEqual([readFileSync(one, "utf8"), readFileSync(two, "utf8")], ["1", "2"]);
  await disk.exchange(one, two, at);
  assert.deepEqual([readFileSync(one, "utf8"), readFileSync(two, "utf8")], ["2", "1"]);
});

run("rights are those that were asked for, whatever the mask of this program", async (home, disk) => {
  await disk.makeFolder(path.join(home, "private"), 0o700, { parent: id(home) });
  await disk.createFile(path.join(home, "private/run.sh"), "x", 0o755, { parent: id(path.join(home, "private")) });
  await disk.createFile(path.join(home, "private/read"), "x", 0o444, { parent: id(path.join(home, "private")) });
  assert.deepEqual(["private", "private/run.sh", "private/read"].map(name => (lstatSync(path.join(home, name)).mode & 0o777).toString(8)), ["700", "755", "444"]);
});

/** Another program, which does one thing over and over as fast as it can until it is told to end. Gives how often it did it. */
async function against(code: string, data: object, act: () => Promise<void>): Promise<number> {
  const shared = new Int32Array(new SharedArrayBuffer(12));
  const worker = new Worker(`const { workerData: { shared, data } } = require("node:worker_threads"); const fs = require("node:fs"); const path = require("node:path");
    Atomics.store(shared, 0, 1); Atomics.notify(shared, 0); while (!Atomics.load(shared, 1)) { ${code} Atomics.add(shared, 2, 1); }`, { eval: true, workerData: { shared, data } });
  const over = new Promise((resolve, reject) => worker.once("exit", resolve).once("error", reject));
  await Atomics.waitAsync(shared, 0, 0).value;
  try {
    await act();
  } finally {
    Atomics.store(shared, 1, 1);
    await over;
  }
  return Atomics.load(shared, 2);
}

run("while another program makes a file at the destination again and again, none of them is lost", async (home, disk) => {
  const to = path.join(home, "place");
  let [met, moved] = [0, 0];
  // It writes a number only where nothing is, and remembers the last one it wrote.
  const count = new Int32Array(new SharedArrayBuffer(4));
  const swaps = await against(`for (let wait = Math.random() * 40_000; wait > 0; wait -= 1) Atomics.load(shared, 1); try { fs.writeFileSync(data.to, String(Atomics.load(data.count, 0) + 1), { flag: "wx" }); Atomics.add(data.count, 0, 1); } catch {}`, { to, count }, async () => {
    // On a busy computer the two meet less often: then it takes longer.
    for (let round = 0; round < 1_500 || (round < 30_000 && (met < 20 || moved < 20)); round += 1) {
      const from = path.join(home, `from-${round}`);
      writeFileSync(from, "moved");
      const code = await codeOf(disk.move(from, to, { fromParent: id(home), id: id(from), parent: id(home) }));
      if (code === "done") {
        moved += 1;
        assert.equal(readFileSync(to, "utf8"), "moved");
        rmSync(to);
        continue;
      }
      assert.equal(code, "EEXIST");
      met += 1;
      assert.equal(readFileSync(from, "utf8"), "moved", "what was not moved is still there");
      // The one it wrote last is there, whole.
      for (let tries = 0; readFileSync(to, "utf8") !== String(Atomics.load(count, 0)); tries += 1) assert.ok(tries < 10_000, "a file of the other program was replaced");
      rmSync(from);
      rmSync(to);
    }
  });
  assert.ok(met >= 20 && moved >= 20 && swaps > 100, `${met} met, ${moved} moved, ${swaps} tries`);
});

run("while another program puts a link in the place of the folder again and again, nothing behind the link is deleted or moved", async (home, disk) => {
  const [folder, aside, outside] = [path.join(home, "skill"), path.join(home, "aside"), path.join(home, "outside")];
  let [removed, refused] = [0, 0];
  const swaps = await against(`try { fs.renameSync(data.folder, data.aside); fs.symlinkSync(data.outside, data.folder); fs.unlinkSync(data.folder); fs.renameSync(data.aside, data.folder); } catch {}`, { folder, aside, outside }, async () => {
    const names = Array.from({ length: 40 }, (_, index) => `${index}.md`);
    mkdirSync(outside);
    for (const name of names) writeFileSync(path.join(outside, name), "the same", { mode: 0o644 });
    for (let round = 0; round < 40 || (round < 1_000 && (removed < 20 || refused < 20)); round += 1) {
      const next = path.join(home, `next-${round}`);
      mkdirSync(next);
      for (const name of names) writeFileSync(path.join(next, name), "the same", { mode: 0o644 });
      const parent = id(next);
      const files = names.map(name => ({ name, id: id(path.join(next, name)) }));
      for (;;) try { renameSync(next, folder); break; } catch { /* The other one has it aside just now. */ }
      for (const file of files) {
        const code = await codeOf(disk.removeFile(path.join(folder, file.name), { parent, id: file.id, mode: 0o644, value: sha256("the same") }));
        assert.ok(["done", "CHANGED"].includes(code), code);
        if (code === "done") removed += 1;
        else refused += 1;
      }
      for (const place of [folder, aside]) if (identityNow(place)?.startsWith("folder:")) try { rmSync(place, { recursive: true }); } catch { /* It moved just now. */ }
      assert.equal(readdirSync(outside).length, names.length, "nothing behind the link was touched");
    }
  });
  assert.ok(removed >= 20 && refused >= 20 && swaps > 100, `${removed} removed, ${refused} refused, ${swaps} swaps`);
});

run("while another program puts its own folder in the place again and again, only the one that was meant is moved", async (home, disk) => {
  const [from, theirs, aside] = [path.join(home, "skill"), path.join(home, "theirs"), path.join(home, "aside")];
  let [moved, refused] = [0, 0];
  mkdirSync(theirs);
  const their = id(theirs);
  const swaps = await against(`try { fs.renameSync(data.from, data.aside); fs.renameSync(data.theirs, data.from); } catch {} try { fs.renameSync(data.from, data.theirs); } catch {} try { fs.renameSync(data.aside, data.from); } catch {}`, { from, theirs, aside }, async () => {
    for (let round = 0; round < 600 || (round < 20_000 && (moved < 20 || refused < 20)); round += 1) {
      const next = path.join(home, `next-${round}`);
      const to = path.join(home, `to-${round}`);
      mkdirSync(next);
      const mine = id(next);
      for (;;) try { if (identityNow(from) === null) { renameSync(next, from); break; } } catch { /* The other one was faster. */ }
      const code = await codeOf(disk.move(from, to, { fromParent: id(home), id: mine, parent: id(home) }));
      if (code === "done") {
        moved += 1;
        assert.equal(id(to), mine);
        rmSync(to, { recursive: true });
      } else {
        refused += 1;
        assert.notEqual(identityNow(to), their, "the folder of the other program was not taken away");
      }
      // Wherever it is just now.
      for (let isGone = false; !isGone && code !== "done";) {
        for (const place of [from, aside, theirs]) if (identityNow(place) === mine) try { renameSync(place, `${to}-over`); } catch { /* It moved just now. */ }
        isGone = identityNow(`${to}-over`) !== null;
        if (isGone && id(`${to}-over`) !== mine) { renameSync(`${to}-over`, theirs); isGone = false; }
      }
    }
  });
  assert.ok(moved >= 20 && refused >= 20 && swaps > 100, `${moved} moved, ${refused} refused, ${swaps} swaps`);
});

run("what cannot be written is told, and what is left of it is empty", async (home, disk) => {
  mkdirSync(path.join(home, "closed"), { mode: 0o555 });
  assert.equal(await codeOf(disk.createFile(path.join(home, "closed/file"), "x", 0o600, { parent: id(path.join(home, "closed")) })), "EACCES");
}, isRoot);

test("without its program, or with another version of it, Clero writes nothing and makes nothing", { skip: isWindows }, async () => {
  const home = await temporaryHome("clero-skills-native-");
  const known = process.env.CLERO_SKILLS_DISK_BIN;
  const server = new PackageServer();
  await server.start();
  try {
    const other = path.join(home, "other-version");
    // Answers "3" to whatever it is asked.
    writeFileSync(other, `#!/bin/sh\nprintf '\\002\\000\\000\\000\\002\\000\\000\\000ok\\001\\000\\000\\0003'\ncat > /dev/null\n`, { mode: 0o755 });
    for (const program of [path.join(home, "nowhere"), other, unflushed, "/usr/bin/true", realpathSync(process.execPath)]) {
      process.env.CLERO_SKILLS_DISK_BIN = program;
      const computer = new Computer(home, server);
      const result = await applyHarnessSkills(7, await computer.request("add", { name: "report", apps: ["codex"], ...server.pack("v1", { "SKILL.md": "one" }) }), { serverUrl: server.url, homes: computer.homes });
      assert.deepEqual([result.state, result.skills[0]!.code, readdirSync(home)], ["failed", "helper_missing", ["other-version"]], program);
    }
  } finally {
    process.env.CLERO_SKILLS_DISK_BIN = known;
    await server.stop();
    rmSync(home, { recursive: true, force: true });
  }
});
