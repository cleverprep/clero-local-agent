import path from "node:path";
import { problemOf, SkillProblem } from "./disk.ts";
import type { Step } from "./change.ts";
import { isAppFolderName } from "./names.ts";
import type { OperationPlan, PlanBase } from "./plan-base.ts";
import type { Wanted } from "./plan.ts";
import type { Spot } from "./survey.ts";

/** Works out each skill, then the order: a skill that a link leads to can go once the link is gone. */
export async function remove(base: PlanBase, skills: Wanted<"remove">["skills"]): Promise<OperationPlan> {
  const plan: OperationPlan = { skills: [], refused: new Map(), order: [], download: null };
  const waiting = new Map<number, Removal>();
  for (const [index, skill] of skills.entries()) {
    // One that cannot be looked at does not hold up the others.
    await removal(base, skill).then(removal => waiting.set(index, removal), (error: unknown) => plan.refused.set(index, problemOf(error)));
  }
  // A link that is itself a skill of the request belongs to that one, and each only once.
  const owners = new Map([...waiting].flatMap(([index, { spots, taken }]) => taken.filter(spot => spots.includes(spot)).map(spot => [spot.key, index] as const)));
  for (const [index, removal] of waiting) removal.taken = removal.taken.filter(({ key }) => (owners.has(key) ? owners : owners.set(key, index)).get(key) === index);
  const gone = new Map<string, string>();
  const linksTo = (taken: readonly Spot[]) => base.survey.linksThrough(new Set(taken.map(({ key }) => key)));
  for (let isMoving = true; isMoving;) {
    isMoving = false;
    for (const [index, { spots, taken, empty }] of waiting) {
      const links = await linksTo(taken);
      if (links.some(link => !gone.has(link.key))) continue;
      waiting.delete(index);
      isMoving = true;
      const { room } = base;
      try {
        const steps = [...empty];
        for (const spot of taken) steps.push(await base.takeAway(spot));
        const records = taken.flatMap(spot => spot.record ?? []);
        plan.skills.push({
          name: skills[index]!.name, steps, apps: records[0]?.apps ?? [], versionId: records[0]?.installed?.version_id ?? null, stays: [], after: links.map(link => link.location),
          left: await base.describe(spots.filter(spot => !taken.includes(spot)), null)
        });
        plan.order.push(index);
        for (const { key, location } of taken) gone.set(key, location);
      } catch (error: unknown) {
        base.room = room;
        plan.refused.set(index, problemOf(error));
      }
    }
  }
  for (const [index, { taken }] of waiting) {
    const links = (await linksTo(taken)).filter(link => !gone.has(link.key));
    plan.refused.set(index, new SkillProblem("links_point_here", { copies: await base.describe(await base.spotsById(links), null) }));
  }
  return plan;
}

type Removal = { spots: Spot[]; taken: Spot[]; /** For the places in which nothing is any more. */ empty: Step[] };

async function removal(base: PlanBase, skill: Wanted<"remove">["skills"][0]): Promise<Removal> {
  if (isAppFolderName(skill.name)) throw new SkillProblem("bad_name");
  // The list shows long and strange names in another way, so the places say which skill is meant.
  await base.look(base.survey.nameAt(skill.seen[0]?.place, skill.name), skill);
  const { spots } = base;
  // An interrupted operation left these empty. That nothing is there is a part of what is asked for, and not only that nothing is open.
  const isEmpty = ({ folder, open }: PlanBase["records"][0]) => open !== null && !spots.some(spot => spot.folder.id === folder.id);
  const empty = await Promise.all(base.records.filter(isEmpty).map(({ folder, file }) => base.step({
    kind: "take", folder, apps: folder.apps, name: path.basename(file.path), source: null, keptSource: null, expected: null, identity: null, fingerprint: null, installed: null, isChange: true, old: null
  })));
  if (spots.length === 0 && empty.length > 0) return { spots, taken: [], empty };
  if (spots.length === 0) throw new SkillProblem("not_on_computer");
  const taken = spots.filter(spot => spot.record?.installed || spot.ids.some(id => base.agreed.has(id)));
  if (taken.length === 0) throw await base.nothingOfClero();
  // Links of other names, when the person agreed to them.
  await base.addLinks(taken);
  await base.approve(taken.map(spot => ({ spot, code: "edited" })), null, null, spots);
  return { spots, taken, empty };
}
