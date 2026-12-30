import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import type { HarnessSkillApp, HarnessSkillKept, HarnessSkillResult, HarnessSkillsKeptList, HarnessSkillsList, HarnessSkillsOperation, HarnessSkillUnfinished, JsonObject } from "@clero-local-agent/protocol";
import * as applying from "../src/harness-skills/apply.ts";
import type { ApplySkillsOptions } from "../src/harness-skills/apply.ts";
import type { SkillDisk } from "../src/harness-skills/disk.ts";
import { skillHomes, type SkillHomes } from "../src/harness-skills/folders.ts";
import { harnessSkillsKept } from "../src/harness-skills/kept.ts";
import { listHarnessSkills } from "../src/harness-skills/list.ts";
import { nativeDisk, type NativeOptions } from "../src/harness-skills/native.ts";
import { keptOf, leftovers, pictureOf, treePicture, type Picture, type TreePicture } from "./harness-skills-picture.ts";

/*
 * Invented home folders for the tests that write skills. No test may write
 * without them: they make sure that nothing can reach the real home folder.
 */

const { applyHarnessSkills, harnessSkillsStatus } = applying;
/** A new program knows nothing of what the last one did. */
export const newProgram = () => (applying as { forgetOperations?: () => void }).forgetOperations?.();
/**
 * What must never happen. What is tested catches errors, so an assertion that
 * is thrown in there could never fail a test: it is written down here, and
 * looked at outside, at the end of every computer.
 */
export const violations: string[] = [];
export function assertNoViolations(): void {
  assert.deepEqual(violations.splice(0), []);
}

export const isWindows = process.platform === "win32";
export const isRoot = process.getuid?.() === 0;
export const sha256 = (content: string | Buffer) => createHash("sha256").update(content).digest("hex");
export const skillText = (name: string, words = "Does a thing") => `---\nname: ${name}\ndescription: ${words}\n---\n\n# ${name}\n`;
const MOVING_VARIABLES = ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "XDG_STATE_HOME"];

/** Fails when the folder is not a temporary one, or has anything to do with the person who runs the tests. */
export async function assertTemporary(folder: string): Promise<void> {
  const real = await realpath(folder);
  const temporary = await realpath(os.tmpdir());
  const person = await realpath(os.userInfo().homedir).catch(() => os.userInfo().homedir);
  const isWithin = (inner: string, outer: string) => inner === outer || inner.startsWith(outer + path.sep);
  assert.ok(real !== temporary && isWithin(real, temporary), "the home folder of a test is a temporary folder");
  assert.ok(!isWithin(person, real), "the home folder of a test is not, and does not contain, the real one");
  assert.ok(!isWithin(real, person) || isWithin(temporary, person), "the home folder of a test is not in the real one");
}

/** HOME and USERPROFILE lead to the temporary home, and no variable of this computer moves a folder. The login shell inherits them. */
export async function withEnvironment<T>(home: string, run: () => Promise<T>): Promise<T> {
  await assertTemporary(home);
  const names = ["HOME", "USERPROFILE", ...MOVING_VARIABLES];
  const before = names.map(name => [name, process.env[name]] as const);
  for (const name of MOVING_VARIABLES) delete process.env[name];
  Object.assign(process.env, { HOME: home, USERPROFILE: home });
  try {
    assert.equal(os.homedir(), home);
    return await run();
  } finally {
    for (const [name, value] of before) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

export async function temporaryHome(prefix: string, parent = os.tmpdir()): Promise<string> {
  const home = await realpath(await mkdtemp(path.join(parent, prefix)));
  await assertTemporary(home);
  return home;
}

/** The program that changes the disk, built from native/skills-disk: tests use the real one. */
process.env.CLERO_SKILLS_DISK_BIN ??= path.resolve("native/skills-disk/target/release/clero-skills-disk");
/** The same without flushing, which makes hundreds of runs slow: a build of its own, that is in no app. */
export const unflushed = process.env.CLERO_SKILLS_DISK_UNFLUSHED ?? path.resolve("native/skills-disk/target/without-flushing/release/clero-skills-disk");

/** Without flushing, and only below `root`. */
export function testDisk(root: string, isSlow = false, homes = skillHomes(root), options: NativeOptions = {}): SkillDisk {
  return each(nativeDisk(homes, { ...(isSlow ? {} : { unflushed }), ...options }), async (name, args, call) => {
    // The content of a file and the target of a link are no places.
    const places = name === "makeLink" ? args.slice(1, 2) : name === "createFile" ? args.slice(0, 1) : args.filter(arg => typeof arg === "string");
    for (const place of places) {
      const isInside = path.resolve(String(place)).startsWith(root + path.sep) || (name === "flushFolder" && place === root);
      if (!isInside) violations.push(`${name} outside of the temporary home: ${String(place)}`);
      assert.ok(isInside, "only the temporary home is changed");
    }
    return call();
  });
}

export type DiskCall = Exclude<keyof SkillDisk, "ready" | "settled">;
/** The same disk with something around every call. What a call gives back is given back whatever is around it. */
export function each(disk: SkillDisk, around: (name: DiskCall, args: unknown[], call: () => Promise<void>) => Promise<void>): SkillDisk {
  return Object.fromEntries((Object.keys(disk) as (keyof SkillDisk)[]).map(name =>
    [name, name === "ready" || name === "settled" ? disk[name] : async (...args: unknown[]) => {
      let given: unknown;
      await around(name, args, async () => { given = await (disk[name] as (...args: unknown[]) => Promise<unknown>)(...args); });
      return given;
    }])) as SkillDisk;
}

/** Clero's server, for the one address packages come from. */
export class PackageServer {
  readonly requests: { url?: string; headers: IncomingMessage["headers"] }[] = [];
  /** Instead of the package. */
  answer?: (response: ServerResponse, request: IncomingMessage) => void;
  private readonly bodies = new Map<string, Buffer>();
  private readonly server = createServer((request, response) => {
    this.requests.push({ url: request.url, headers: request.headers });
    if (this.answer) return this.answer(response, request);
    const body = this.bodies.get(request.headers.authorization?.replace("Bearer ", "") ?? "");
    response.writeHead(body ? 200 : 403).end(body);
  });

  async start(): Promise<void> {
    await new Promise<void>(resolve => this.server.listen(0, "127.0.0.1", resolve));
    // A test that fails must not keep the process alive.
    this.server.unref();
  }

  get url(): string {
    return `ws://127.0.0.1:${(this.server.address() as AddressInfo).port}/ws/local-runtime/?key=1`;
  }

  /** `skill`, `package` and `download` as the backend sends them. */
  pack(version: string, files: Record<string, string | Buffer>, scripts: string[] = []) {
    const token = `token-SECRET-${version}`;
    const contents = Object.entries(files).map(([file, content]) => ({ path: file, content: Buffer.from(content) }));
    this.bodies.set(token, Buffer.concat(contents.map(file => file.content)));
    return {
      skill: { organization_id: 12, skill_id: "481", version_id: version },
      package: { files: contents.map(file => ({ path: file.path, size: file.content.length, sha256: sha256(file.content), may_run: scripts.includes(file.path) })) },
      download: { token }
    };
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise(resolve => this.server.close(resolve));
  }
}

let operations = 0;

/** One invented computer. */
export class Computer {
  readonly home: string;
  readonly homes: SkillHomes;
  readonly server: PackageServer;
  disk: SkillDisk;

  constructor(home: string, server: PackageServer, variables: Record<string, string> = {}) {
    this.home = home;
    this.server = server;
    this.homes = skillHomes(home, variables);
    this.disk = testDisk(home, false, this.homes);
  }

  at(file: string): string {
    return path.join(this.home, ...file.split("/"));
  }

  async write(file: string, content: string | Buffer): Promise<string> {
    await mkdir(path.dirname(this.at(file)), { recursive: true });
    await writeFile(this.at(file), content);
    return this.at(file);
  }

  async link(target: string, file: string): Promise<void> {
    await mkdir(path.dirname(this.at(file)), { recursive: true });
    await symlink(isWindows ? path.resolve(path.dirname(this.at(file)), target) : target, this.at(file), "junction");
  }

  read(file: string): Promise<string> {
    return readFile(this.at(file), "utf8");
  }

  async has(file: string): Promise<boolean> {
    return lstat(this.at(file)).then(() => true, () => false);
  }

  list(): Promise<HarnessSkillsList> {
    return listHarnessSkills({ homes: this.homes });
  }

  async row(name: string) {
    return (await this.list()).skills.find(row => row.kind === "personal" && row.name === name);
  }

  /** As a page takes it from the list. */
  async seen(name: string) {
    return ((await this.row(name))?.copies ?? []).flatMap(copy => copy.places.map(place => ({ place: place.id, fingerprint: copy.fingerprint, skill_md_hash: copy.skill_md_hash })));
  }

  async place(name: string, folder: string): Promise<string> {
    const place = (await this.row(name))?.copies.flatMap(copy => copy.places).find(item => item.folder === folder);
    assert.ok(place, `${name} is in ${folder}`);
    return place.id;
  }

  nextId(): string {
    return `operation-${String(++operations).padStart(4, "0")}`;
  }

  options(more: Partial<ApplySkillsOptions> = {}): ApplySkillsOptions {
    return { serverUrl: this.server.url, homes: this.homes, disk: this.disk, lockWaitMs: 2_000, ...more };
  }

  /** `seen` is filled in from the list when it is left out. */
  async request(action: string, args: Record<string, unknown>): Promise<JsonObject> {
    // As the page does it: kept copies by their id, just as the list shows them, and what is open.
    const list = action === "put_back" ? await this.kept() : [];
    const kept = action === "put_back" ? { kept: (args.kept as (string | object)[]).map(item => typeof item === "string" && /^[0-9a-f]{24}$/.test(item) ? { id: item, tree: list.find(copy => copy.id === item)?.tree ?? "0".repeat(64) } : item) } : {};
    const name = action === "put_back" ? list.find(copy => (kept.kept as { id?: string }[]).some(item => item?.id === copy.id))?.name ?? "" : args.name as string;
    const open = action === "keep_as_is" && !("operations" in args) ? { operations: (await this.row(name))?.unfinished?.operations ?? ["operation-none"] } : {};
    const seen = ["remove", "clear_kept", "set_aside"].includes(action) || "seen" in args ? {} : { seen: await this.seen(name) };
    return { operation_id: this.nextId(), action, ...seen, ...open, ...args, ...kept } as JsonObject;
  }

  async apply(action: string, args: Record<string, unknown>, more: Partial<ApplySkillsOptions> = {}): Promise<HarnessSkillsOperation> {
    return applyHarnessSkills(7, await this.request(action, args), this.options(more));
  }

  /** Of one skill, which is all most tests are about. */
  async one(action: string, args: Record<string, unknown>, more: Partial<ApplySkillsOptions> = {}): Promise<HarnessSkillResult> {
    const operation = await this.apply(action, args, more);
    assert.equal(operation.skills.length, 1);
    assert.equal(operation.state, operation.skills[0]!.state);
    return operation.skills[0]!;
  }

  /** As a person who says yes to whatever is asked, as often as it takes. */
  async agree(action: string, args: Record<string, unknown>, more: Partial<ApplySkillsOptions> = {}): Promise<HarnessSkillResult> {
    let agreed: ReturnType<typeof agreedTo> = [];
    for (;;) {
      const result = await this.one(action, { ...args, agreed }, more);
      const asked = agreedTo(result).filter(item => !agreed.some(known => known.place === item.place));
      if (result.state !== "refused" || asked.length === 0) return result;
      agreed = [...agreed, ...asked];
    }
  }

  /** One skill of a `remove` with what the list says. */
  async removal(name: string, agreed: ReturnType<typeof agreedTo> = []) {
    return { name, seen: await this.seen(name), agreed };
  }

  /** Whatever its copies are, after a yes to each. */
  async remove(name: string, more: Partial<ApplySkillsOptions> = {}): Promise<HarnessSkillResult> {
    const ask = async (agreed: ReturnType<typeof agreedTo>) => (await this.apply("remove", { skills: [await this.removal(name, agreed)] }, more)).skills[0]!;
    const asked = await ask([]);
    return asked.state === "refused" ? ask(agreedTo(asked)) : asked;
  }

  add(name: string, version: string, files: Record<string, string>, apps: HarnessSkillApp[], scripts: string[] = []) {
    return this.one("add", { name, apps, ...this.server.pack(version, files, scripts) });
  }

  status(operationId: string, ownerId = 7) {
    return harnessSkillsStatus(ownerId, { operation_id: operationId }, this.options());
  }

  /** A new program, and all that it reads: it changes nothing by itself, whatever the last one left. */
  async starts(...operations: string[]): Promise<void> {
    newProgram();
    // SQLite clears up after a program that was killed while it had the lock.
    const everything = () => Object.fromEntries(Object.entries(treePicture(this.home)!).filter(([name]) => !name.includes("lock.sqlite")));
    const before = everything();
    await this.list();
    await this.kept();
    for (const id of operations) await this.status(id).catch(() => null);
    assert.deepEqual(everything(), before, "a new start changes nothing");
  }

  /** `folder: version` of the record. */
  async versions(name: string): Promise<Record<string, string>> {
    return Object.fromEntries((await this.row(name))?.copies.flatMap(copy => copy.places.flatMap(place => copy.clero && !place.link ? [[place.folder, copy.clero.version_id]] : [])) ?? []);
  }

  /** Every page. */
  async kept(): Promise<HarnessSkillKept[]> {
    const kept: HarnessSkillKept[] = [];
    for (let after: string | null | undefined; after !== null;) {
      const page: HarnessSkillsKeptList | null = await harnessSkillsKept(after, { homes: this.homes });
      assert.ok(page);
      kept.push(...page.kept);
      after = page.next;
    }
    return kept;
  }

  picture(): Picture {
    return pictureOf(this.home);
  }

  /** Clero's own unchanged copies among the kept ones. */
  own(): Picture["kept"] {
    return keptOf(this.home, true);
  }

  tree(file: string): TreePicture | null {
    return treePicture(this.at(file));
  }

  /** As a person who clears what the list of kept copies shows. */
  async clear(ids?: string[], more: Partial<ApplySkillsOptions> = {}): Promise<HarnessSkillsOperation> {
    const kept = (await this.kept()).filter(copy => !ids || ids.includes(copy.id)).map(({ id, tree }) => ({ id, tree }));
    return this.apply("clear_kept", { kept }, more);
  }

  /** Nothing of an operation is left. */
  assertTidy(): void {
    assert.deepEqual(leftovers(this.home), []);
  }
}

/** The yes to everything an answer asked about. */
export function agreedTo(result: HarnessSkillResult): { place: string; tree: string }[] {
  return (result.details?.copies ?? []).filter(copy => copy.tree !== null).map(({ place, tree }) => ({ place, tree: tree! }));
}

/** Of what is open, what most tests are about. */
export const openOf = (row: { unfinished?: HarnessSkillUnfinished } | undefined) => {
  if (!row?.unfinished) return undefined;
  const { operations: _, places: __, ...rest } = row.unfinished;
  return rest;
};

export const fail = (code: string) => Promise.reject(Object.assign(new Error("invented"), { code }));

export async function withComputer(server: PackageServer, run: (computer: Computer) => Promise<void>, variables: (home: string) => Record<string, string> = () => ({})): Promise<void> {
  const home = await temporaryHome("clero-skills-write-");
  try {
    await withEnvironment(home, () => run(new Computer(home, server, variables(home))));
    assertNoViolations();
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}
