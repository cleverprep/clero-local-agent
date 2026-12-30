import { stat } from "node:fs/promises";
import type { HarnessSkillApp, HarnessSkillConcerned, HarnessSkillsCode } from "@clero-local-agent/protocol";
import type { NewCopy, Step } from "./change.ts";
import { problemOf, SkillProblem, type SkillWork } from "./disk.ts";
import { foldersForApps, shownPath, writtenFolders, type SkillFolder } from "./folders.ts";
import { isPlainName } from "./names.ts";
import { openChange, type Stay } from "./notes.ts";
import { placeOf, recordsOf, type Change, type Installed, type PlaceFile } from "./places.ts";
import type { Confirmed } from "./request.ts";
import { newId, storeAt } from "./store.ts";
import { checkParts, folderKey, isSeen, Survey, type Spot } from "./survey.ts";
import { identityNow, readTree, type Tree } from "./tree.ts";

/*
 * What all plans share: what is there, what the person has to be asked about,
 * and the steps, one for each place. change.ts carries them out and knows no
 * actions.
 *
 * One rule for all: what would leave a place and is not exactly what Clero put
 * there, or is another skill of the catalog, needs the person's yes, to exactly
 * this content.
 */

export type SkillPlan = {
  name: string;
  /** In this order; after one that did not work out the rest is not begun. */
  steps: Step[];
  /** The apps the person chose. */
  apps: HarnessSkillApp[];
  versionId: string | null;
  left: HarnessSkillConcerned[];
  /** Copies that are no step but have to stay when others go: an app reads them. */
  stays: (Omit<Stay, "folder"> & { folder: SkillFolder })[];
  /** Links of other skills in the request that must be gone first, or they would lead nowhere. */
  after: string[];
};
export type OperationPlan = {
  skills: SkillPlan[];
  /** Skills of the request that are refused, by their place in it. */
  refused: Map<number, SkillProblem>;
  /** Which skill of the request each of `skills` is. */
  order: number[];
  /** Whose contents have to be downloaded first; null when nothing of it is written. */
  download: NewCopy | null;
};

export type Target = { folder: SkillFolder; apps: HarnessSkillApp[] };
/** `keep`: the files stay. As Clero's, with this record; as the person's; or as what they are. */
export type Decision = { write: NewCopy; installed: Installed | null } | { keep: Installed | "clear" | "preserve" };
type Agreed = ReadonlyMap<string, string>;
export type Leaving = { spot: Spot; code: HarnessSkillsCode };
export type Fill = {
  name: string;
  /** Of the catalog skill that comes; null when it is none of Clero's. */
  skillId: string | null;
  versionId: string | null;
  targets: Target[];
  /** Whose other folders are looked at: a copy there would hide the new one. */
  readers: readonly HarnessSkillApp[];
  apps: HarnessSkillApp[];
  /** Of what is written, to say which copies are the same. */
  fingerprint: string | null;
  at: (old: Spot | null) => Promise<Decision>;
  /** Of copies in no target. `isRead`: one of the readers takes it for a skill. */
  takes?: (spot: Spot, isRead: boolean) => boolean;
  /** Read by one of the apps, and no target. */
  stays?: Spot[];
  /** The kept copy that is put back. */
  keptSource?: string | null;
};

export const fingerprintOf = (spot: Spot) => spot.contents.state === "ok" ? spot.contents.fingerprint : null;
export const union = <T>(...lists: (readonly T[])[]): T[] => [...new Set(lists.flat())];
export const byId = (folders: readonly SkillFolder[]) => [...new Map(folders.map(folder => [folder.id, folder])).values()];

export class PlanBase {
  readonly work: SkillWork;
  survey!: Survey;
  private readonly trees = new Map<string, Promise<Tree>>();
  /** Of the skill this is about. */
  name = "";
  spots: Spot[] = [];
  /** `open`: what did not come to its end there; see openChange. */
  records: { folder: SkillFolder; file: PlaceFile; open: Change | null }[] = [];
  agreed: Agreed = new Map();
  /** How many copies may still go to the kept ones. */
  room = 0;

  constructor(work: SkillWork) {
    this.work = work;
  }

  /** Where something was begun for an app and not brought to its end. Such a place can be empty now. */
  waiting(): SkillFolder[] {
    return this.records.filter(({ open }) => open !== null && open.apps.length > 0).map(({ folder }) => folder);
  }

  /** The part all writing actions share. */
  async fill({ name, skillId, versionId, targets, readers, apps, fingerprint, at, takes = () => false, stays = [], keptSource = null }: Fill): Promise<SkillPlan> {
    const steps: Step[] = [];
    const writes: { target: Target; old: Spot | null; decision: Extract<Decision, { write: NewCopy }> }[] = [];
    const atTargets = this.spots.filter(spot => targets.some(({ folder }) => folder.id === spot.folder.id));
    const isMine = (spot: Spot) => spot.record?.installed != null && (skillId === null || spot.record.installed.skill_id === skillId);
    const leaving: Leaving[] = [];
    for (const target of targets) {
      const old = atTargets.find(spot => spot.folder.id === target.folder.id) ?? null;
      const decision = await at(old);
      if ("keep" in decision) {
        const { keep } = decision;
        const record = old!.record;
        const ownership = typeof keep === "string" ? keep : "set";
        const isChosen = !record || (record.apps.length === apps.length && apps.every(app => record.apps.includes(app)));
        steps.push(await this.step({
          kind: "keep", ...target, name: old!.name, source: null, keptSource, fingerprint: old!.usable ? fingerprintOf(old!) : null, expected: (await this.treeOf(old!)).digest, identity: identityNow(old!.location),
          installed: typeof keep !== "string" ? keep : keep === "preserve" ? record?.installed ?? null : null, isChange: ownership === "set" || !isChosen || this.records.some(({ folder, open }) => open !== null && folder.id === target.folder.id) || (ownership === "clear" && !!record?.installed), old: null
        }));
      }
      else writes.push({ target, old, decision });
      if (old && "write" in decision) leaving.push({ spot: old, code: isMine(old) ? "edited" : "name_in_use" });
    }
    const taken = this.spots.filter(spot => !atTargets.includes(spot) && !this.leadsTo(spot, atTargets) && takes(spot, spot.listed && spot.apps.some(app => readers.includes(app))));
    leaving.push(...taken.map((spot): Leaving => ({ spot, code: isMine(spot) ? "edited" : "name_in_use" })));
    // Nobody chose that these lose it. The apps of this very skill were chosen anew.
    const others = union(...taken.filter(spot => skillId === null || !isMine(spot)).map(spot => spot.apps)).filter(app => !readers.includes(app));
    if (others.length > 0) throw new SkillProblem("other_apps_use_it", { apps: others, copies: await this.describe(leaving.map(({ spot }) => spot), fingerprint) });
    // A place that is written again keeps its links; one that is empty afterwards breaks them.
    const known = new Set(taken);
    const inTheWay = await this.addLinks(taken, atTargets);
    leaving.push(...[...taken.filter(spot => !known.has(spot)), ...inTheWay].map((spot): Leaving => ({ spot, code: "links_point_here" })));
    await this.approve(leaving, skillId, fingerprint);
    for (const { target, old, decision } of writes) {
      const { write: source, installed } = decision;
      steps.push(await this.step({
        kind: "write", ...target, name, source, keptSource, fingerprint: null, expected: source.tree.digest, identity: null, isChange: true, installed, old: old && await this.oldCopy(old)
      }));
    }
    for (const spot of taken) steps.push(await this.takeAway(spot));
    return { name, steps, apps, versionId, left: [], after: [], stays: stays.map(spot => ({ folder: spot.folder, name: spot.name, fingerprint: fingerprintOf(spot)! })) };
  }

  async step(step: Omit<Step, "path">): Promise<Step> {
    return { ...step, path: await placeOf(step.folder, step.name, this.work.homes) };
  }

  async takeAway(spot: Spot): Promise<Step> {
    return this.step({ kind: "take", folder: spot.folder, apps: spot.apps, name: spot.name, source: null, keptSource: null, fingerprint: null, expected: null, identity: null, isChange: true, installed: null, old: await this.oldCopy(spot) });
  }

  /** Everything leaves by way of the kept copies: there must be room, and it must be able to come back. */
  async oldCopy(spot: Spot): Promise<Step["old"]> {
    if (await this.isLinked(spot.folder)) throw new SkillProblem("folder_is_link");
    const tree = await this.treeOf(spot);
    const [root] = tree.entries;
    const refuse = async (code: HarnessSkillsCode) => new SkillProblem(code, { copies: await this.describe([spot], null) });
    // Without them the system does not move the folder out of the one it is in.
    if (root!.type === "folder" && (root!.mode & 0o700) !== 0o700) throw await refuse("not_keepable");
    if (this.room < 1) throw await refuse("kept_full");
    this.room -= 1;
    return {
      name: spot.name, identity: identityNow(spot.location) ?? "", kept: newId(), tree: tree.digest,
      copy: {
        name: spot.name, title: spot.header.name, description: spot.header.description, folder: spot.folder.id, path: await placeOf(spot.folder, spot.name, this.work.homes),
        apps: spot.apps, link: spot.link, fingerprint: fingerprintOf(spot), installed: spot.record?.installed ?? null, chosen: spot.record?.apps ?? []
      }
    };
  }

  /** Adds the links that lead to places which will be empty, when the person agreed to them. The others are given back. */
  async addLinks(taken: Spot[], replaced: readonly Spot[] = []): Promise<Spot[]> {
    for (;;) {
      const through = (await this.survey.linksThrough(new Set(taken.map(({ key }) => key)))).filter(link => !replaced.some(spot => spot.key === link.key));
      const next = through.find(link => this.agreed.has(link.id));
      if (!next) return this.spotsById(through);
      // Hidden ones are told about, but like all hidden things they are the person's own to remove.
      if (!isPlainName(next.name)) throw new SkillProblem("bad_name");
      taken.push(...await this.spotsById([next]));
    }
  }

  async spotsById(links: readonly { id: string }[]): Promise<Spot[]> {
    return (await Promise.all(links.map(link => this.survey.spotById(link.id)))).filter(spot => spot !== null);
  }

  /** `known`: other copies of the skill, to be told about when something is asked anyway. */
  async approve(leaving: readonly Leaving[], skillId: string | null, fingerprint: string | null, known: readonly Spot[] = []): Promise<void> {
    const asking: Leaving[] = [];
    let isChanged = false;
    for (const item of leaving) {
      const { spot } = item;
      const { digest, entries } = await this.treeOf(spot).catch(async (error: unknown) => {
        throw new SkillProblem(problemOf(error).code, { copies: await this.describe([spot], fingerprint) });
      });
      // A single file under the name of a skill is no skill. The system could not move it without the danger to replace another one.
      if (entries[0]!.type === "file") throw new SkillProblem("not_keepable", { copies: await this.describe([spot], fingerprint) });
      if (await this.isExact(spot) && (skillId === null || spot.record!.installed!.skill_id === skillId)) continue;
      const named = spot.ids.map(id => this.agreed.get(id)).find(value => value !== undefined);
      if (named === digest) continue;
      asking.push(item);
      isChanged ||= named !== undefined;
    }
    if (asking.length === 0) return;
    const code = isChanged ? "changed_meanwhile" : (["name_in_use", "edited", "links_point_here"] as const).find(item => asking.some(({ code }) => code === item))!;
    const more = known.filter(spot => !leaving.some(item => item.spot === spot));
    throw new SkillProblem(code, { copies: await this.describe([...asking.map(({ spot }) => spot), ...more], fingerprint) });
  }

  async nothingOfClero(): Promise<SkillProblem> {
    return this.spots.length > 0 ? new SkillProblem("not_from_clero", { copies: await this.describe(this.spots, null) }) : new SkillProblem("not_on_computer");
  }

  /** The skill this is about from here on, as it is now, and what the person agreed to. */
  async look(name: string, { seen, agreed, operations }: Confirmed): Promise<void> {
    this.name = name;
    this.spots = await this.survey.spotsOf(name);
    // Two in one folder: which one an app takes, or a system that moves the folder, nobody knows.
    const folders = this.spots.map(spot => spot.folder.id);
    if (new Set(folders).size < folders.length) throw new SkillProblem("ambiguous_name", { copies: await this.describe(this.spots, null) });
    // What is agreed to and stays anyway does no harm, but it must be there.
    if (!isSeen(this.spots, seen) || (await this.spotsById(agreed.map(({ place }) => ({ id: place })))).length < agreed.length) throw new SkillProblem("changed_meanwhile");
    this.agreed = new Map(agreed.map(({ place, tree }) => [place, tree]));
    this.records = await Promise.all((await recordsOf(name, this.work.homes)).map(async item => ({ ...item, open: await openChange(this.work.homes, item.file) })));
    // The person decided about what the list showed as open. Something else can be open by now.
    const open = new Set(this.records.flatMap(item => item.open?.operation ?? []));
    if (operations && (open.size !== operations.length || !operations.every(id => open.has(id)))) throw new SkillProblem("changed_meanwhile");
  }

  /** The apps that were chosen the last time, for this skill of the catalog or for any, and that still have it or wait for it. What the person deleted by hand is not wanted any more. */
  chosen(skillId: string | null): HarnessSkillApp[] {
    // What was only wanted, and never came to its end, was no choice.
    const files = this.records.map(({ file }) => file).filter(file => file.apps.length > 0).filter(file => skillId === null || file.installed?.skill_id === skillId);
    const apps = files.sort((one, two) => two.at.localeCompare(one.at))[0]?.apps ?? [];
    const here = this.spots.filter(spot => spot.link || (spot.record?.installed && (skillId === null || spot.record.installed.skill_id === skillId)));
    const having = union(...here.map(spot => spot.apps), ...this.waiting().map(folder => folder.apps));
    return apps.filter(app => having.includes(app));
  }

  treeOf(spot: Spot): Promise<Tree> {
    if (!this.trees.has(spot.key)) this.trees.set(spot.key, readTree(this.work, spot.location));
    return this.trees.get(spot.key)!;
  }

  /** Whether it is what Clero put there: every name, every byte, the rights, and nothing more. */
  async isExact(spot: Spot): Promise<boolean> {
    return spot.record?.installed != null && await this.treeOf(spot).then(tree => tree.digest, () => null) === spot.record.installed.tree;
  }

  async isLinked(folder: SkillFolder): Promise<boolean> {
    const { state, disk } = await checkParts(folder, this.work.homes);
    // On another disk no skill could come or go by one move.
    if (state !== "link" && disk !== (await stat(storeAt(this.work.homes).root)).dev) throw new SkillProblem("other_disk");
    return state === "link";
  }

  /** The folders, checked. One that is really another of them, through a link, needs nothing of its own. */
  async targets(folders: readonly SkillFolder[]): Promise<Target[]> {
    const bad = folders.find(folder => this.survey.bad.has(folder.id));
    if (bad) throw new SkillProblem(this.survey.bad.get(bad.id)!);
    const checked = await Promise.all(folders.map(async folder => ({ folder, apps: [...folder.apps], isLink: await this.isLinked(folder), key: await folderKey(folder.path) })));
    for (const item of checked.filter(({ isLink }) => isLink)) {
      const same = checked.find(other => !other.isLink && other.key !== null && other.key === item.key);
      if (!same) throw new SkillProblem("folder_is_link");
      same.apps = union(same.apps, item.apps);
    }
    return checked.filter(item => !item.isLink).map(({ folder, apps }) => ({ folder, apps }));
  }

  /** So that whoever has the skill now has it afterwards: each folder Clero may write that has a copy, and one for apps that read it elsewhere. */
  foldersOf(readable: readonly Spot[]): SkillFolder[] {
    const written = writtenFolders(this.work.homes);
    const own = readable.filter(spot => written.has(spot.folder.id)).map(spot => spot.folder);
    const uncovered = union(...readable.map(spot => spot.apps)).filter(app => !own.some(folder => folder.apps.includes(app)));
    return byId([...own, ...foldersForApps(uncovered, this.work.homes)]);
  }

  /** A link to one of the others shows whatever is there: it is in nobody's way. */
  leadsTo(spot: Spot, others: readonly Spot[]): boolean {
    return spot.link && spot.root !== null && others.some(other => other !== spot && !other.link && other.root === spot.root);
  }

  leadsToAnother(spot: Spot): boolean {
    const written = writtenFolders(this.work.homes);
    return !written.has(spot.folder.id) && this.leadsTo(spot, this.spots.filter(other => written.has(other.folder.id)));
  }

  async describe(spots: readonly Spot[], fingerprint: string | null): Promise<HarnessSkillConcerned[]> {
    return Promise.all(spots.map(async spot => {
      const tree = await this.treeOf(spot).catch(() => null);
      const clero = spot.record?.installed != null;
      return {
        place: spot.ids[0]!, name: spot.name, folder: spot.folder.id, apps: spot.apps, path: shownPath(spot.location, this.work.homes), link: spot.link,
        clero, edited: clero && !await this.isExact(spot), same: fingerprint !== null && fingerprintOf(spot) === fingerprint, fingerprint: fingerprintOf(spot),
        tree: tree?.digest ?? null, files: tree?.files ?? 0, bytes: tree?.bytes ?? 0
      };
    }));
  }
}
