import type { NewCopy } from "./change.ts";
import { SkillProblem } from "./disk.ts";
import { readSkillFiles } from "./files.ts";
import { foldersForApps } from "./folders.ts";
import { copiesLeft } from "./kept.ts";
import { hasClashingPaths, isSkillFilePath, isSkillFolderName } from "./names.ts";
import { shownDigest, type Installed } from "./places.ts";
import { byId, fingerprintOf, PlanBase, union, type Decision, type Fill, type OperationPlan, type SkillPlan } from "./plan-base.ts";
import { putBack } from "./plan-put-back.ts";
import { remove } from "./plan-remove.ts";
import type { PackageFile, SkillPackage, SkillsRequest } from "./request.ts";
import { Survey, type Spot } from "./survey.ts";
import { treeOfFiles, type Tree } from "./tree.ts";

export type { OperationPlan, SkillPlan } from "./plan-base.ts";
export type Wanted<Action> = Extract<SkillsRequest, { action: Action }>;

/*
 * What an operation will do, worked out and checked before anything is
 * changed. Every action becomes the same thing: steps, one for each place. Here
 * are those that write a skill; taking away and putting back have files of their own.
 */
export class Planner extends PlanBase {
  private download: NewCopy | null = null;

  async plan(request: Exclude<SkillsRequest, Wanted<"clear_kept">>): Promise<OperationPlan> {
    this.survey = await Survey.make(this.work);
    this.room = await copiesLeft(this.work);
    if (request.action === "remove") return remove(this, request.skills);
    // Nothing can be in the way of everything any more.
    if (request.action === "set_aside") throw new SkillProblem("not_on_computer");
    const skill = request.action === "put_back" ? await putBack(this, request) : await this.planOne(request);
    const isUsed = skill.steps.some(step => step.source !== null && step.source === this.download);
    return { skills: [skill], refused: new Map(), order: [0], download: isUsed ? this.download : null };
  }

  private async planOne(request: Exclude<SkillsRequest, Wanted<"remove" | "put_back" | "clear_kept" | "set_aside">>): Promise<SkillPlan> {
    if (!isSkillFolderName(request.name)) throw new SkillProblem("bad_name");
    await this.look(request.name, request);
    switch (request.action) {
      case "add": return this.add(request);
      case "update": return this.update(request);
      case "set_apps": return this.setApps(request);
      case "fill_in": return this.fillIn(request);
      case "adopt": return this.adopt(request);
      case "keep_as_is": return this.nothing(request.name);
    }
  }

  /** Nothing is to be moved. That something of this skill was interrupted is over then: the person has decided. */
  private nothing(name: string): SkillPlan {
    if (!this.records.some(({ open }) => open)) throw new SkillProblem("not_on_computer");
    return { name, steps: [], apps: [], versionId: null, left: [], stays: [], after: [] };
  }

  private async add({ name, package: wanted, apps }: Wanted<"add">): Promise<SkillPlan> {
    // Apps that have this very skill keep it.
    const all = union(this.chosen(wanted.version.skill_id), apps);
    return this.fill({ ...this.ofPackage(name, wanted), readers: all, apps: all, targets: await this.targets(foldersForApps(all, this.work.homes)), takes: (_, isRead) => isRead });
  }

  private async update({ name, package: wanted }: Wanted<"update">): Promise<SkillPlan> {
    // Copies the person deleted by hand are not written again; those that could not be written the last time are.
    const waiting = this.waiting();
    const mine = this.spots.filter(spot => spot.record?.installed).map(spot => spot.folder);
    if (mine.length + waiting.length === 0) throw await this.nothingOfClero();
    return this.fill({ ...this.ofPackage(name, wanted), readers: [], apps: this.chosen(null), targets: await this.targets(byId([...mine, ...waiting])) });
  }

  private async setApps({ name, package: wanted, apps }: Wanted<"set_apps">): Promise<SkillPlan> {
    // Without a SKILL.md that can be read no app takes it for a skill, whatever stands in the record.
    const mine = this.spots.filter(spot => spot.record?.installed && spot.usable);
    if (mine.length === 0 && !wanted) throw await this.nothingOfClero();
    // An unchanged copy, the newest first; else the one the person edited.
    const newest = mine.toSorted((one, two) => two.record!.installed!.installed_at.localeCompare(one.record!.installed!.installed_at));
    const isUnchanged = await Promise.all(newest.map(spot => this.isExact(spot)));
    const original = newest[Math.max(0, isUnchanged.indexOf(true))];
    const skillId = wanted?.version.skill_id ?? original!.record!.installed!.skill_id;
    const isMine = (spot: Spot) => spot.record?.installed?.skill_id === skillId;
    let copied: Promise<Decision> | undefined;
    return this.fill({
      ...(wanted ? this.ofPackage(name, wanted) : {
        name, skillId, versionId: original!.record!.installed!.version_id, fingerprint: fingerprintOf(original!),
        at: async old => old && old.usable && isMine(old) ? { keep: "preserve" } : copied ??= this.copyOf(original!)
      }),
      readers: apps, apps, targets: await this.targets(foldersForApps(apps, this.work.homes)), takes: (spot, isRead) => isMine(spot) || isRead
    });
  }

  private async fillIn({ name, from, apps }: Wanted<"fill_in">): Promise<SkillPlan> {
    const original = this.spots.find(spot => spot.ids.includes(from));
    if (!original) throw new SkillProblem("not_on_computer");
    if (original.name !== name) throw new SkillProblem("bad_name");
    if (!original.usable) throw new SkillProblem("not_copyable", { state: "unreadable" });
    const copy = await this.copyOf(original);
    const fingerprint = fingerprintOf(original);
    const installed = "write" in copy ? copy.installed : null;
    return this.fill({
      name, fingerprint, skillId: installed?.skill_id ?? null, versionId: installed?.version_id ?? null, readers: apps, apps: union(this.chosen(null), apps),
      // An app that reads the original has it already.
      targets: await this.targets(foldersForApps(apps.filter(app => !original.apps.includes(app)), this.work.homes)),
      at: async old => old && fingerprintOf(old) === fingerprint ? { keep: "preserve" } : copy,
      stays: [original],
      // The same files in another place hide nothing.
      takes: (spot, isRead) => isRead && spot !== original && fingerprintOf(spot) !== fingerprint
    });
  }

  private async adopt({ name, package: wanted }: Wanted<"adopt">): Promise<SkillPlan> {
    const readable = this.spots.filter(spot => spot.listed && spot.apps.length > 0 && !this.leadsToAnother(spot));
    if (readable.length === 0) throw new SkillProblem("not_on_computer");
    const isSame = (spot: Spot) => [wanted.fingerprint, wanted.plainFingerprint].includes(fingerprintOf(spot) ?? "");
    const same = readable.find(isSame);
    const waiting = this.waiting();
    const apps = union(...readable.map(spot => spot.apps), ...waiting.map(folder => folder.apps));
    return this.fill({
      ...this.ofPackage(name, wanted), readers: apps, apps, targets: await this.targets(byId([...this.foldersOf(readable), ...waiting])), takes: (_, isRead) => isRead,
      at: async old => {
        if (old ? !isSame(old) : !same) {
          if (wanted.token === null) throw new SkillProblem("name_in_use", { copies: await this.describe(old ? [old] : readable, wanted.fingerprint) });
          return this.packed(wanted);
        }
        const files = await this.localFiles(old ?? same!);
        const tree = treeOfFiles(files.list);
        const installed = this.installed(wanted, tree, files.list);
        // Only a whole folder that is nothing but these files can be Clero's. Another one is kept, and a clean copy comes.
        const isClean = old && !old.link && old.name === name && (await this.treeOf(old)).digest === tree.digest;
        return isClean ? { keep: installed } : { write: { tree, contents: files.contents }, installed };
      }
    });
  }

  private ofPackage(name: string, wanted: SkillPackage): Pick<Fill, "name" | "skillId" | "versionId" | "fingerprint" | "at"> {
    const { skill_id: skillId, version_id: versionId } = wanted.version;
    return {
      name, skillId, versionId, fingerprint: wanted.fingerprint,
      at: async old => {
        const packed = this.packed(wanted);
        // Another program can have brought the same version already, or one that was interrupted: then the person asks for just what is there.
        const isWanted = old?.record?.installed?.skill_id === skillId || old?.record?.change?.version_id === versionId;
        const isThere = old?.name === name && isWanted && (await this.treeOf(old)).digest === packed.write.tree.digest;
        return isThere ? { keep: packed.installed } : packed;
      }
    };
  }

  private packed(wanted: SkillPackage) {
    this.download ??= { tree: treeOfFiles(wanted.written), contents: null };
    return { write: this.download, installed: this.installed(wanted, this.download.tree, wanted.written) };
  }

  private installed(wanted: SkillPackage, tree: Tree, files: readonly PackageFile[]): Installed {
    return { ...wanted.version, installed_at: new Date(this.work.now()).toISOString(), tree: tree.digest, shown: shownDigest(files) };
  }

  /** What this copy is somewhere else: with plain rights and without what systems leave. Clero's only when it is just what Clero wrote. */
  private async copyOf(spot: Spot): Promise<Decision> {
    const { list, contents } = await this.localFiles(spot);
    const tree = treeOfFiles(list);
    const installed = spot.record?.installed;
    return { write: { tree, contents }, installed: installed?.tree === tree.digest ? { ...installed, installed_at: new Date(this.work.now()).toISOString() } : null };
  }

  /** The files of a copy on this computer, read once and held: later nobody can exchange them. */
  private async localFiles(spot: Spot): Promise<{ list: PackageFile[]; contents: Map<string, Buffer> }> {
    if (spot.contents.state !== "ok") throw new SkillProblem("not_copyable", { state: spot.contents.state });
    const read = await readSkillFiles(spot.root!, { isOver: () => false }, { keepContent: true });
    if (read.state !== "ok" || read.fingerprint !== spot.contents.fingerprint) throw new SkillProblem("changed_meanwhile");
    const names = read.files.map(file => file.path);
    if (!names.every(isSkillFilePath) || hasClashingPaths(names)) throw new SkillProblem("not_copyable", { state: "bad_file_name" });
    return {
      list: read.files.map(file => ({ path: file.path, size: file.size, sha256: file.sha256, may_run: file.executable })),
      contents: new Map(read.files.map(file => [file.path, file.content!]))
    };
  }
}
