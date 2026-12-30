/*
 * Text from files of other programs, made safe to show. The header of SKILL.md
 * is read by hand: only two fields are needed, and a YAML reader would have to
 * be protected against files made to break it.
 */

/** One line without control and direction characters, at most `limit` characters; null when nothing is left. */
export function shownText(value: unknown, limit: number): string | null {
  if (typeof value !== "string") return null;
  // Longer than needed, so that a huge value costs nothing.
  const clean = Buffer.from(value.slice(0, limit * 4)).toString("utf8")
    .replace(/[‪-‮⁦-⁩‎‏﻿]/g, "")
    .replace(/[\s\u0000-\u001f\u007f-\u009f]+/g, " ")
    .trim();
  const characters = [...clean];
  return characters.length > limit ? `${characters.slice(0, limit - 1).join("").trimEnd()}…` : clean || null;
}

export type SkillHeader = { name: string | null; description: string | null };

/** `name` and `description` from the header of a SKILL.md. Never throws. */
export function readSkillHeader(text: string): SkillHeader {
  const lines = text.replace(/^﻿/, "").split(/\r?\n/);
  if (lines[0]?.trimEnd() !== "---") return { name: null, description: null };
  const end = lines.findIndex((line, index) => index > 0 && /^(---|\.\.\.)\s*$/.test(line));
  // Without an end it may only be a header that was cut off: what is there is still right.
  const header = lines.slice(1, end < 0 ? undefined : end);
  return { name: shownText(field(header, "name"), 100), description: shownText(field(header, "description"), 300) };
}

function field(header: readonly string[], name: string): string | null {
  const start = header.findIndex(line => line.startsWith(`${name}:`));
  if (start < 0) return null;
  const first = header[start]!.slice(name.length + 1).trim();
  const more: string[] = [];
  for (const line of header.slice(start + 1)) {
    // A value goes on in the lines that are further in.
    if (line.trim() !== "" && !/^\s/.test(line)) break;
    more.push(line.trim());
  }
  if (/^[|>][+-]?\d?[+-]?(\s+#.*)?$/.test(first)) return more.join(" ");
  const value = [first, ...more].join(" ").trim();
  if (value.startsWith("\"")) {
    const quoted = /^"((?:[^"\\]|\\.)*)"/.exec(value)?.[1];
    return quoted === undefined ? value.slice(1) : quoted.replace(/\\(.)/g, (_, char: string) => ({ n: " ", t: " ", r: " " })[char] ?? char);
  }
  if (value.startsWith("'")) {
    const quoted = /^'((?:[^']|'')*)'/.exec(value)?.[1];
    return (quoted ?? value.slice(1)).replaceAll("''", "'");
  }
  // An alias, a tag, a list or a map is no text.
  if (/^[&*!{[]/.test(value)) return null;
  return value.replace(/(^|\s)#.*$/, "");
}
