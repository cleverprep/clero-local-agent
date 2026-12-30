import type { HarnessSkillLine } from "@clero-local-agent/protocol";

/** Equal lines shown before and after a change. */
const CONTEXT = 3;
/** Above this many different lines the search for the shortest difference stops: a whole block is shown as replaced. */
const MAX_EDITS = 1_000;

type Change = { before: [number, number]; after: [number, number] };

/** The lines of a text without their ends. */
export function linesOf(text: string): string[] {
  if (text === "") return [];
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

/** The lines around each change, a list for each part. Empty when the lines are the same. */
export function differentParts(before: readonly string[], after: readonly string[]): HarnessSkillLine[][] {
  const parts: HarnessSkillLine[][] = [];
  let part: HarnessSkillLine[] = [];
  let [old, now] = [0, 0];
  const same = (until: number) => {
    for (; old < until; old++, now++) part.push({ type: "same", text: before[old]!, before: old + 1, after: now + 1 });
  };
  for (const change of changesOf(before, after)) {
    const gap = change.before[0] - old;
    if (part.length > 0 && gap > CONTEXT * 2) {
      same(old + CONTEXT);
      parts.push(part);
      part = [];
    }
    if (part.length === 0) {
      const skipped = Math.max(0, change.before[0] - old - CONTEXT);
      old += skipped;
      now += skipped;
    }
    same(change.before[0]);
    for (; old < change.before[1]; old++) part.push({ type: "removed", text: before[old]!, before: old + 1 });
    for (; now < change.after[1]; now++) part.push({ type: "added", text: after[now]!, after: now + 1 });
  }
  if (part.length > 0) {
    same(Math.min(before.length, old + CONTEXT));
    parts.push(part);
  }
  return parts;
}

function changesOf(before: readonly string[], after: readonly string[]): Change[] {
  let start = 0;
  let [oldEnd, newEnd] = [before.length, after.length];
  while (start < oldEnd && start < newEnd && before[start] === after[start]) start++;
  while (oldEnd > start && newEnd > start && before[oldEnd - 1] === after[newEnd - 1]) { oldEnd--; newEnd--; }
  if (start === oldEnd && start === newEnd) return [];
  const pairs = equalLines(before.slice(start, oldEnd), after.slice(start, newEnd));
  if (!pairs) return [{ before: [start, oldEnd], after: [start, newEnd] }];
  const changes: Change[] = [];
  let [old, now] = [start, start];
  for (const [one, two] of [...pairs.map(([one, two]) => [one + start, two + start] as const), [oldEnd, newEnd] as const]) {
    if (one > old || two > now) changes.push({ before: [old, one], after: [now, two] });
    [old, now] = [one + 1, two + 1];
  }
  return changes;
}

/** The pairs of equal lines of a shortest difference (Myers' algorithm); null when it is too long. */
function equalLines(before: readonly string[], after: readonly string[]): [number, number][] | null {
  const [n, m] = [before.length, after.length];
  const most = Math.min(n + m, MAX_EDITS);
  const middle = most + 1;
  const furthest = new Int32Array(2 * middle + 1);
  const history: Int32Array[] = [];
  for (let edits = 0; edits <= most; edits++) {
    history.push(furthest.slice(middle - edits - 1, middle + edits + 2));
    for (let line = -edits; line <= edits; line += 2) {
      const down = line === -edits || (line !== edits && furthest[middle + line - 1]! < furthest[middle + line + 1]!);
      let x = down ? furthest[middle + line + 1]! : furthest[middle + line - 1]! + 1;
      while (x < n && x - line < m && before[x] === after[x - line]) x++;
      furthest[middle + line] = x;
      if (x >= n && x - line >= m) return backwards(history, n, m);
    }
  }
  return null;
}

function backwards(history: readonly Int32Array[], n: number, m: number): [number, number][] {
  const pairs: [number, number][] = [];
  let [x, y] = [n, m];
  for (let edits = history.length - 1; edits >= 0; edits--) {
    const furthest = history[edits]!;
    const at = (line: number) => furthest[line + edits + 1]!;
    const line = x - y;
    const down = line === -edits || (line !== edits && at(line - 1) < at(line + 1));
    const oldLine = down ? line + 1 : line - 1;
    // Before the first edit there is nothing but equal lines.
    const oldX = edits === 0 ? 0 : at(oldLine);
    const oldY = edits === 0 ? 0 : oldX - oldLine;
    while (x > oldX && y > oldY) pairs.push([--x, --y]);
    [x, y] = [oldX, oldY];
  }
  return pairs.reverse();
}
