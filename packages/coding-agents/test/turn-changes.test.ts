import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { TurnChanges } from "../src/turn-changes.ts";

function workspace(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "turn-changes-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function git(cwd: string, ...args: string[]) {
  execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.org", "-c", "commit.gpgsign=false", ...args], { cwd });
}

function repo(dir: string, name: string) {
  const root = join(dir, name);
  mkdirSync(root);
  git(root, "init", "-q", "-b", "main");
  writeFileSync(join(root, "code.ts"), "unchanged context\nbefore\n");
  writeFileSync(join(root, "other.ts"), "other\n");
  writeFileSync(join(root, ".gitignore"), "ignored*\n");
  git(root, "add", ".");
  git(root, "commit", "-qm", "baseline");
  return root;
}

function edit(turn: TurnChanges, detail: string, success = true) {
  turn.observe({ actions: [{ kind: "file_change", phase: "completed", detail, success }] });
}

test("two repositories and a linked worktree retain separate net patches across commits", async t => {
  const dir = workspace(t);
  const web = repo(dir, "web");
  const api = repo(dir, "api");
  const linked = join(dir, "linked");
  git(web, "worktree", "add", "-q", "-b", "feature", linked);
  const turn = await TurnChanges.prepare(dir, [dir]);
  turn.start();
  writeFileSync(join(web, "code.ts"), "unchanged context\nafter\n");
  unlinkSync(join(api, "code.ts"));
  writeFileSync(join(linked, "a, b.ts"), "new\nline\n");
  turn.observe({
    data: { item: { changes: [{ path: "web/code.ts" }, { path: "api/code.ts" }, { path: "linked/a, b.ts" }] } },
    actions: [{ kind: "file_change", phase: "completed", success: true }]
  });
  edit(turn, "web/code.ts");
  git(web, "commit", "-qam", "during turn");
  const report = await turn.finish();
  assert.equal(report?.partial, false);
  assert.deepEqual(report.repositories.map(r => [r.name, r.branch, r.files.map(f => [f.path, f.added, f.removed])]), [
    ["web", "main", [["code.ts", 1, 1]]],
    ["api", "main", [["code.ts", 0, 2]]],
    ["linked", "feature", [["a, b.ts", 2, 0]]]
  ]);
  assert.equal(report.repositories[0].files[0].patch, "@@ -2 +2 @@\n-before\n+after");
  assert.ok(!JSON.stringify(report).includes(dir));
});

test("skip pre-existing, unrelated, unsafe, failed and subsequently modified files", async t => {
  const dir = workspace(t);
  const cwd = repo(dir, "web");
  const outside = repo(dir, "outside");
  writeFileSync(join(cwd, "code.ts"), "user\n");
  git(cwd, "add", "code.ts");
  writeFileSync(join(cwd, "previous"), "untracked");
  const turn = await TurnChanges.prepare(cwd, [cwd]);
  turn.start();
  for (const name of ["code.ts", "previous", "other.ts", "unrelated", "failed", ".env.local", "ignored.txt", "../outside/code.ts", "safe.ts"]) {
    writeFileSync(join(cwd, name), "edit\n");
    if (name !== "unrelated") edit(turn, name, name !== "failed");
  }
  symlinkSync(join(outside, "code.ts"), join(cwd, "link"));
  edit(turn, "link");
  writeFileSync(join(cwd, "other.ts"), "edited again\n");
  writeFileSync(join(cwd, "binary"), Buffer.from([0, 1, 2]));
  edit(turn, "binary");
  const report = await turn.finish();
  assert.equal(report?.partial, true);
  assert.deepEqual(report.repositories[0].files.map(f => f.path), ["safe.ts"]);
});

test("overlapping turns exclude conflicting paths but retain independent edits", async t => {
  const cwd = repo(workspace(t), "web");
  const a = await TurnChanges.prepare(cwd, [cwd]);
  const b = await TurnChanges.prepare(cwd, [cwd]);
  a.start();
  b.start();
  writeFileSync(join(cwd, "code.ts"), "one\n");
  edit(a, "code.ts");
  writeFileSync(join(cwd, "code.ts"), "two\n");
  edit(b, "code.ts");
  writeFileSync(join(cwd, "other.ts"), "a".repeat(18000));
  edit(b, "other.ts");
  assert.equal(await a.finish(), undefined);
  const report = await b.finish();
  assert.equal(report?.partial, true);
  assert.deepEqual(report.repositories[0].files, [{ path: "other.ts", added: 1, removed: 1 }]);
});

test("reverted edits and shell commands alone have no attributable diff", async t => {
  const cwd = repo(workspace(t), "web");
  const turn = await TurnChanges.prepare(cwd, [cwd]);
  turn.start();
  edit(turn, "code.ts");
  writeFileSync(join(cwd, "other.ts"), "shell");
  turn.observe({ actions: [{ kind: "command", phase: "completed", detail: "other.ts", success: true }] });
  assert.equal(await turn.finish(), undefined);
});

test("a later file event cannot claim an overlapping turn's completed edit", async t => {
  const cwd = repo(workspace(t), "web");
  const first = await TurnChanges.prepare(cwd, [cwd]);
  const second = await TurnChanges.prepare(cwd, [cwd]);
  first.start();
  second.start();
  writeFileSync(join(cwd, "code.ts"), "first");
  edit(first, "code.ts");
  assert.ok(await first.finish());
  writeFileSync(join(cwd, "code.ts"), "first\nsecond");
  edit(second, "code.ts");
  assert.equal(await second.finish(), undefined);
});

test("an adjacent permitted checkout can contribute, with sensitive patch text withheld", async t => {
  const dir = workspace(t);
  const cwd = repo(dir, "web");
  const api = repo(dir, "api");
  const turn = await TurnChanges.prepare(cwd, [dir]);
  turn.start();
  writeFileSync(join(api, "other.ts"), 'const password = "example";\n');
  edit(turn, join(api, "other.ts"));
  const report = await turn.finish();
  assert.equal(report?.repositories[0].name, "api");
  assert.deepEqual(report.repositories[0].files, [{ path: "other.ts", added: 1, removed: 1 }]);
});

test("JSON and YAML credential additions and removals keep counts only", async t => {
  const cwd = repo(workspace(t), "api");
  writeFileSync(join(cwd, "old.json"), '{"password": "example"}\n');
  writeFileSync(join(cwd, "old.yaml"), "api_key: example\n");
  git(cwd, "add", ".");
  git(cwd, "commit", "-qm", "configuration");
  const turn = await TurnChanges.prepare(cwd, [cwd]);
  turn.start();
  for (const file of ["old.json", "old.yaml"]) {
    unlinkSync(join(cwd, file));
    edit(turn, file);
  }
  writeFileSync(join(cwd, "new.json"), '{"password": "example"}\n');
  writeFileSync(join(cwd, "new.yaml"), "api_key: example\n");
  edit(turn, "new.json");
  edit(turn, "new.yaml");
  const report = await turn.finish();
  assert.deepEqual(report?.repositories[0].files, [
    { path: "old.json", added: 0, removed: 1 },
    { path: "old.yaml", added: 0, removed: 1 },
    { path: "new.json", added: 1, removed: 0 },
    { path: "new.yaml", added: 1, removed: 0 },
  ]);
});

test("a branch switch omits that checkout and keeps independent repositories", async t => {
  const dir = workspace(t);
  const web = repo(dir, "web");
  const api = repo(dir, "api");
  git(web, "switch", "-qc", "feature");
  writeFileSync(join(web, "existing.ts"), "unrelated branch content\n");
  git(web, "add", ".");
  git(web, "commit", "-qm", "pre-existing file");
  git(web, "switch", "-q", "main");
  const turn = await TurnChanges.prepare(dir, [dir]);
  turn.start();
  git(web, "switch", "-q", "feature");
  writeFileSync(join(web, "existing.ts"), "unrelated branch content\nedit\n");
  edit(turn, "web/existing.ts");
  writeFileSync(join(api, "other.ts"), "intended edit\n");
  edit(turn, "api/other.ts");
  const report = await turn.finish();
  assert.equal(report?.partial, true);
  assert.deepEqual(report.repositories.map(r => r.name), ["api"]);
});

test("switching branches at the same commit still invalidates the baseline", async t => {
  const cwd = repo(workspace(t), "app");
  const turn = await TurnChanges.prepare(cwd, [cwd]);
  turn.start();
  git(cwd, "switch", "-qc", "other");
  writeFileSync(join(cwd, "code.ts"), "edit\n");
  edit(turn, "code.ts");
  assert.equal(await turn.finish(), undefined);
});
