import { spawn, type ChildProcess } from "node:child_process";
import { realpathSync } from "node:fs";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import { DiskError, type SkillDisk } from "./disk.ts";
import { folderParts, skillFolders, type SkillHomes } from "./folders.ts";

/*
 * The program that changes the disk, `clero-skills-disk`: its source and what
 * it promises are in native/skills-disk. It comes with the app. When
 * it is not there, or is another version, nothing is written: there is no other
 * way that would keep what it promises.
 *
 * One of them runs for this process, from the first change on, and ends when
 * this process does, however that ends: then what it had begun is whole.
 */
const PROTOCOL = "2";
/**
 * How long one request may take: the longest one copies a file of 200 MB. After
 * `late` nobody wants to wait any more. When it takes longer the program is
 * ended, and only when it is gone somebody can say what became of the request.
 * The last two and GRACE_MS in apply.ts together are less than SKILLS_STOP_MS
 * in daemon.ts.
 */
const LIMITS = { helloMs: 5_000, requestMs: 120_000, lateMs: 1_500, exitMs: 1_000 };
type Limits = typeof LIMITS;

/** Set by whoever starts the local agent; else it is beside its program. */
function programFile(): string {
  return process.env.CLERO_SKILLS_DISK_BIN || path.join(path.dirname(process.argv[1] ?? "."), "clero-skills-disk");
}

type Answer = { resolve: (value: string) => void; reject: (error: DiskError) => void };

class Helper {
  private readonly child: ChildProcess;
  private readonly waiting: Answer[] = [];
  private input = Buffer.alloc(0);
  private timer: NodeJS.Timeout | undefined;
  private readonly limits: Limits;
  private readonly onEnd: () => void;
  private limitMs: number;
  /** What those that wait hear when it is gone. */
  private code = "HELPER";
  /** It takes no request any more. */
  isOver = false;
  isGone = false;
  /** When it does nothing any more, whatever it was asked. */
  readonly gone: Promise<void>;

  constructor(file: string, limits: Limits, onEnd: () => void) {
    this.limits = limits;
    this.onEnd = onEnd;
    this.limitMs = limits.helloMs;
    // On its own, so that a key pressed in a terminal, which ends everything there, does not end it in the middle.
    this.child = spawn(file, [], { stdio: ["pipe", "pipe", "ignore"], env: {}, detached: true });
    this.gone = new Promise(resolve => {
      const over = () => {
        this.isGone = true;
        this.end(this.code);
        resolve();
      };
      this.child.once("exit", over);
      // Also when it could not be ended: only one that never began is gone.
      this.child.on("error", () => { if (this.child.pid === undefined) over(); });
    });
    // It reads no more: whatever it still does ends soon, or not at all.
    (this.child.stdin as Writable).on("error", () => this.kill());
    (this.child.stdout as Readable).on("data", (part: Buffer) => {
      this.input = Buffer.concat([this.input, part]);
      for (let fields = this.next(); fields; fields = this.next()) {
        const answer = this.waiting.shift();
        if (fields[0] === "ok") answer?.resolve(fields[1] ?? "");
        else answer?.reject(new DiskError(fields[1] || "EIO", fields[2] || null));
        this.watch();
      }
      this.hold();
    });
    this.hold();
  }

  /** It keeps this process alive only while somebody waits for it. */
  private hold(): void {
    for (const part of [this.child, this.child.stdin, this.child.stdout] as unknown as ({ ref?: () => void; unref?: () => void } | null)[]) {
      if (this.waiting.length > 0) part?.ref?.();
      else part?.unref?.();
    }
  }

  private next(): string[] | null {
    if (this.input.length < 4) return null;
    const fields: string[] = [];
    let at = 4;
    for (let left = this.input.readUInt32LE(0); left > 0; left -= 1) {
      if (this.input.length < at + 4) return null;
      const length = this.input.readUInt32LE(at);
      at += 4;
      if (this.input.length < at + length) return null;
      fields.push(this.input.toString("utf8", at, at + length));
      at += length;
    }
    this.input = this.input.subarray(at);
    return fields;
  }

  /** The first in the row is the one it works on. */
  private watch(): void {
    clearTimeout(this.timer);
    if (this.waiting.length > 0) this.timer = setTimeout(() => this.kill(), this.limitMs);
  }

  /** From now on, and also for what it is asked just now. */
  limit(ms: number): void {
    if (ms === this.limitMs) return;
    this.limitMs = ms;
    this.watch();
  }

  /**
   * It takes no request any more. Those that wait hear of it when it is gone:
   * what is on the disk then stays so. When it does not go, for the system is
   * in the middle of a call, they hear that.
   */
  kill(): void {
    if (this.isOver) return;
    this.isOver = true;
    // Told as what it was, and not as a program that is missing.
    this.code = "TIMEOUT";
    clearTimeout(this.timer);
    this.onEnd();
    this.child.kill("SIGKILL");
    const timer = setTimeout(() => this.end("STUCK"), this.limits.exitMs);
    void this.gone.then(() => clearTimeout(timer));
  }

  private end(code: string): void {
    this.isOver = true;
    clearTimeout(this.timer);
    this.onEnd();
    for (const { reject } of this.waiting.splice(0)) reject(new DiskError(code));
    this.hold();
  }

  /** Handed over at once, before anything else can happen in this process. */
  ask(...fields: (string | Buffer)[]): Promise<string> {
    return new Promise((resolve, reject) => {
      if (this.isOver) return reject(new DiskError("HELPER"));
      const number = (value: number) => { const bytes = Buffer.alloc(4); bytes.writeUInt32LE(value); return bytes; };
      const message = fields.flatMap(field => { const bytes = Buffer.from(field as string); return [number(bytes.length), bytes]; });
      // Only once the message is whole: whoever waits here gets the next answer.
      this.waiting.push({ resolve, reject });
      if (this.waiting.length === 1) this.watch();
      this.hold();
      this.child.stdin!.write(Buffer.concat([number(fields.length), ...message]));
    });
  }
}

const running = new Map<string, Promise<Helper>>();
/** The one that runs, or that starts: whoever asks at the same time gets the same one, or hears the same. */
function helper(file: string, protocol: string, limits: Limits): Promise<Helper> {
  const key = JSON.stringify([file, protocol, limits]);
  const known = running.get(key);
  if (known) return known;
  const start = async () => {
    const started = new Helper(file, limits, () => { if (running.get(key) === starting) running.delete(key); });
    try {
      // Another program under its name could wait for ever, or answer anything.
      if (await started.ask("hello") !== protocol) throw new DiskError("HELPER");
      started.limit(limits.requestMs);
      return started;
    } catch (error: unknown) {
      started.kill();
      throw error;
    }
  };
  // Nothing is waited for between the look and this.
  const starting: Promise<Helper> = Promise.resolve().then(start);
  running.set(key, starting);
  starting.catch(() => { if (running.get(key) === starting) running.delete(key); });
  return starting;
}

/** For tests: `unflushed` is a build of the program that does not flush. No other one is taken for it, and it is taken for no other one. */
export type NativeOptions = { unflushed?: string; limits?: Partial<Limits> };

export function nativeDisk(homes: SkillHomes, { unflushed, limits: own }: NativeOptions = {}): SkillDisk {
  const limits = { ...LIMITS, ...own };
  let program: Helper | null = null;
  /*
   * It goes from the root of the disk and through no link, but the home folder
   * itself, or one that a setting names, may be reached through one: that is the
   * person's affair. Below these nothing is a link, or it refuses.
   */
  const starts = [...new Set([homes.home, ...skillFolders(homes).filter(folder => folder.kind === "personal").map(folder => path.dirname(folderParts(folder.path, homes)[0]!))])].sort((one, two) => two.length - one.length);
  const real = new Map<string, string>();
  const toReal = (location: string): string => {
    const start = starts.find(item => location === item || location.startsWith(item.endsWith(path.sep) ? item : item + path.sep));
    if (start === undefined) throw new DiskError("EINVAL");
    if (!real.has(start)) real.set(start, realpathSync(start));
    return path.join(real.get(start)!, path.relative(start, location));
  };
  /** No waiting between this call and the request: whoever asked whether it may be done asked right before. */
  const ask = (...fields: (string | Buffer)[]): Promise<string> => program ? program.ask(...fields) : Promise.reject(new DiskError("HELPER"));
  const nothing = () => undefined;
  const bits = (mode: number) => mode.toString(8);
  return {
    async ready(late) {
      const started = await helper(unflushed ?? programFile(), unflushed ? `${PROTOCOL} without flushing` : PROTOCOL, limits).catch(() => { throw new DiskError("HELPER"); });
      program = started;
      started.limit(limits.requestMs);
      late?.addEventListener("abort", () => { started.limit(limits.lateMs); }, { once: true });
    },
    settled: () => !program || program.isGone || !program.isOver ? null : program.gone,
    makeFolder: async (location, mode, { parent }) => ask("makeFolder", toReal(location), parent, bits(mode)),
    createFile: async (location, content, mode, { parent }) => ask("createFile", toReal(location), parent, bits(mode), content),
    copyFile: async (from, to, mode, { fromParent, id, value, parent }) => ask("copyFile", toReal(from), fromParent, id, toReal(to), parent, bits(mode), value),
    makeLink: async (target, location, { parent }) => ask("makeLink", target, toReal(location), parent),
    move: async (from, to, { fromParent, id, parent }) => ask("move", toReal(from), fromParent, id, toReal(to), parent).then(nothing),
    exchange: async (from, to, { fromParent, id, parent, replaced, mode, value }) => ask("exchange", toReal(from), fromParent, id, toReal(to), parent, replaced, bits(mode), value).then(nothing),
    removeFile: async (location, { parent, id, mode, value }) => ask("removeFile", toReal(location), parent, id, bits(mode), value).then(nothing),
    removeFolder: async (location, { parent, id }) => ask("removeFolder", toReal(location), parent, id).then(nothing),
    setMode: async (location, mode, { parent, id }) => ask("setMode", toReal(location), parent, id, bits(mode)).then(nothing),
    flushFolder: async (location, { parent, id }) => ask("flushFolder", toReal(location), parent, id).then(nothing)
  };
}
