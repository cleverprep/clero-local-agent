import type { HarnessSkillApp } from "@clero-local-agent/protocol";
import type { NewCopy } from "./change.ts";
import { SkillProblem } from "./disk.ts";
import { foldersForApps } from "./folders.ts";
import { readKept } from "./kept.ts";
import { asADiskCompares } from "./names.ts";
import { folderOfPlace, missedHere, placeKey } from "./places.ts";
import { byId, union, type Fill, type PlanBase, type SkillPlan, type Target } from "./plan-base.ts";
import type { Wanted } from "./plan.ts";

/**
 * Where a kept copy goes. One that an interrupted operation took away returns
 * to its own place. Else, when an app has the skill now, it goes wherever the
 * skill is, so that no two apps have different ones; and when nobody has it, to
 * its own place, and wherever something still waits.
 */
export async function putBack(plan: PlanBase, { kept, apps, ...confirmed }: Wanted<"put_back">): Promise<SkillPlan> {
  const copies: (NonNullable<Awaited<ReturnType<typeof readKept>>>["note"] & { digest: string; source: NewCopy })[] = [];
  for (const { id, tree } of kept) {
    const copy = await readKept(plan.work, id);
    if (!copy) throw new SkillProblem("kept_gone");
    // Only what the person saw: somebody can have written into it since, also a program that still had a file of it open.
    if (copy.tree.digest !== tree) throw new SkillProblem("changed_meanwhile");
    // A single file is no skill, whatever stands in the note.
    if (copy.tree.entries[0]!.type === "file") throw new SkillProblem("not_copyable", { state: "unreadable" });
    copies.push({ ...copy.note, digest: copy.tree.digest, source: { tree: copy.tree, contents: copy.files } });
  }
  const { name } = copies[0]!;
  if (copies.some(copy => asADiskCompares(copy.name) !== asADiskCompares(name))) throw new SkillProblem("bad_name");
  await plan.look(name, confirmed);
  const readable = plan.spots.filter(spot => spot.listed && spot.apps.length > 0);
  const back = (copy: typeof copies[0], targets: Target[], readers: readonly HarnessSkillApp[]): Fill => {
    const installed = copy.installed?.tree === copy.digest ? copy.installed : null;
    return {
      keptSource: copy.id, name: copy.name, skillId: installed?.skill_id ?? null, versionId: installed?.version_id ?? null, targets, readers, fingerprint: copy.fingerprint,
      apps: union(plan.chosen(null), installed ? copy.chosen : []), takes: (_, isRead) => isRead,
      at: async old => {
        // What no app can use takes the place of nothing that works.
        const isSkill = copy.source.tree.entries.some(entry => entry.path === "SKILL.md" && entry.type === "file");
        if (!isSkill && plan.spots.some(spot => spot.usable && (spot === old || readers.length > 0))) throw new SkillProblem("not_copyable", { state: "unreadable" });
        return old && old.name === copy.name && (await plan.treeOf(old)).digest === copy.digest ? { keep: installed ?? "clear" } : { write: copy.source, installed };
      }
    };
  };
  // What an interrupted operation took away returns to its place, whoever else has the skill. So does a link, which can be nowhere else.
  const isMissed = copies.every(copy => copy.link || plan.records.some(({ file, open }) => placeKey(file.path) === copy.record && missedHere(open).some(item => item.kept === copy.id)));
  const waiting = plan.waiting();
  if (apps || (!isMissed && (readable.length > 0 || (copies.length === 1 && waiting.length > 0)))) {
    if (copies.length > 1 || copies[0]!.link) throw new SkillProblem("name_in_use", { copies: await plan.describe(readable, null) });
    // When nobody has it, its own place is one of them.
    const own = readable.length === 0 ? await folderOfPlace(copies[0]!.path, plan.work.homes) : null;
    const folders = apps ? foldersForApps(apps, plan.work.homes) : byId([...plan.foldersOf(readable.filter(spot => !plan.leadsToAnother(spot))), ...waiting, ...(own ? [own] : [])]);
    return plan.fill(back(copies[0]!, await plan.targets(folders), apps ?? union(...readable.map(spot => spot.apps), ...folders.map(folder => folder.apps))));
  }
  // Nobody has it, or it is missed there: each to its own place.
  const plans: SkillPlan[] = [];
  for (const copy of copies) {
    const folder = await folderOfPlace(copy.path, plan.work.homes);
    if (!folder) throw new SkillProblem("place_gone");
    // Of two copies of one place only one can go back there.
    if (plans.some(item => item.steps[0]!.folder.id === folder.id)) throw new SkillProblem("name_in_use", { copies: [] });
    if (await plan.isLinked(folder)) throw new SkillProblem("folder_is_link");
    plans.push(await plan.fill(back(copy, [{ folder, apps: folder.apps }], [])));
  }
  return { ...plans[0]!, steps: plans.flatMap(item => item.steps), apps: union(...plans.map(item => item.apps)), versionId: plans.find(item => item.versionId)?.versionId ?? null };
}
