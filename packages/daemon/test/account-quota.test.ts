import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { readAccountQuota } from "../../coding-agents/src/account-quota.ts";
import { LocalRuntimeDaemon } from "../src/daemon.ts";

const posixFixture = { skip: process.platform === "win32" && "Uses executable POSIX shebang fixtures" };

test("owner control reads coalesce and return only quota windows without starting a turn", posixFixture, async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "clero-account-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const log = path.join(dir, "requests");
  const limits = path.join(dir, "limits.json");
  const claudeLimits = path.join(dir, "claude-limits.json");
  await writeFile(claudeLimits, JSON.stringify({
    five_hour: { utilization: 12, resets_at: "2031-01-01T00:00:00.123Z" },
    limits: [],
    extra_usage: { utilization: 79, balance: "private" },
  }));
  const defaultLimits = {
    primary: { usedPercent: 100, windowDurationMins: 300 },
    secondary: { usedPercent: 10, resetsAt: 1 },
    credits: { balance: "private" }
  };
  await writeFile(limits, JSON.stringify({ rateLimits: defaultLimits }));
  const cli = path.join(dir, "codex");
  await writeFile(cli, `#!/usr/bin/env node
import { createInterface } from "node:readline";
import { appendFileSync, readFileSync } from "node:fs";
import { spawn } from "node:child_process";
const out = value => console.log(JSON.stringify(value));
const record = value => appendFileSync(${JSON.stringify(log)}, value + "\\n");
if (process.argv[2] === "--help" || process.argv[2] === "usage") {
  // Keep both pipes open after the CLI exits, as a background helper can.
  spawn(process.execPath, ["-e", "setTimeout(() => {}, 20000)"], { stdio: ["ignore", "inherit", "inherit"] }).unref();
}
if (process.argv[2] === "--help") { console.error("  usage   Show account quota usage"); process.exit(0); }
if (process.argv[2] === "usage") {
  out({ command: { name: "usage", data: { groups: [{ name: "Gemini", buckets: [{window:"5h",remaining_fraction:0.25}] }] } } });
  process.exit(0);
}
for await (const line of createInterface({ input: process.stdin })) {
  const msg = JSON.parse(line);
  record(msg.method ?? msg.request?.subtype ?? "unexpected");
  if (msg.method === "initialize") out({ id: msg.id, result: {} });
  if (msg.method === "account/rateLimits/read") out({ id: msg.id, result: JSON.parse(readFileSync(${JSON.stringify(limits)}, "utf8")) });
  if (msg.request?.subtype === "get_usage" && msg.request.skip_behaviors) {
    out({ type:"control_response", response:{ request_id:msg.request_id, subtype:"success", response:{
      rate_limits_available:true, rate_limits:JSON.parse(readFileSync(${JSON.stringify(claudeLimits)}, "utf8"))
    } } });
  }
}`, { mode: 0o700 });
  const claude = path.join(dir, "claude");
  const agy = path.join(dir, "agy");
  await symlink(cli, claude);
  await symlink(cli, agy);
  const daemon = new LocalRuntimeDaemon({
    wsUrl: "ws://localhost/ws/local-runtime/", token: "test", allowedDirectories: [dir],
    capabilities: { browser: { enabled: false }, codex: {
      provider: "codex", command: cli, providers: ["codex", "claude-code", "antigravity"],
      claudeCommand: claude, antigravityCommand: agy,
    } }
  });
  const request = (provider: string, owner_id = 5) => daemon["handleControlRequest"]({
    type: "control_request", request_id: "test", action: "read_harness_quota", arguments: { owner_id, provider },
  }).then(reply => reply.status === "ok" ? reply.result : assert.fail("control failed"));
  assert.deepEqual(await request("codex", 0), { quota: [] });
  assert.deepEqual(await request("cursor"), { quota: [] });
  const pair = await Promise.all([request("codex"), request("codex")]);
  for (const answer of pair) assert.deepEqual(answer, { quota: [{ label: "Primary", remaining_percent: 0, window_minutes: 300 }] });
  assert.deepEqual(await request("codex"), pair[0]);
  assert.deepEqual(await request("claude-code"), { quota: [{ label: "five hour", remaining_percent: 88, resets_at: 1924992000 }] });
  assert.deepEqual(await request("antigravity"), { quota: [{ label: "Gemini · 5h", remaining_percent: 25 }] });
  assert.deepEqual((await readFile(log, "utf8")).trim().split("\n"), ["initialize", "initialized", "account/rateLimits/read", "get_usage"]);
  // Modern /usage can report plan meters without the legacy five_hour / seven_day fields.
  await writeFile(claudeLimits, JSON.stringify({
    five_hour: null, seven_day: null, extra_usage: { utilization: 79, used_credits: 4200 },
    limits: [
      { kind: "session", group: "session", percent: 100, resets_at: "2031-01-01T00:00:00Z" },
      { kind: "weekly_all", group: "weekly", percent: 70 },
      { kind: "weekly_scoped", group: "weekly", percent: 0, scope: { model: { display_name: "Fable" } } },
      { kind: "extra_usage", group: "billing", percent: 70 },
      { kind: "weekly_scoped", group: "weekly", percent: null },
    ],
  }));
  assert.deepEqual(await request("claude-code", 6), { quota: [
    { label: "Session", remaining_percent: 0, resets_at: 1924992000 },
    { label: "Weekly", remaining_percent: 30 },
    { label: "Weekly · Fable", remaining_percent: 100 },
  ] });
  await writeFile(limits, JSON.stringify({
    rateLimits: defaultLimits,
    rateLimitsByLimitId: {
      codex: { ...defaultLimits, limitName: "Codex" },
      review: { secondary: { usedPercent: 24 } }
    }
  }));
  assert.deepEqual(await request("codex", 6), { quota: [
    { label: "Codex · Primary", remaining_percent: 0, window_minutes: 300 },
    { label: "review · Secondary", remaining_percent: 76 }
  ] });
});

test("an older Antigravity CLI never receives usage as a prompt", posixFixture, async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "clero-no-usage-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cli = path.join(dir, "agy.mjs");
  const log = path.join(dir, "calls");
  await writeFile(cli, `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(log)}, process.argv[2]);
console.log("Usage of agy:");`, { mode: 0o700 });
  assert.deepEqual(await readAccountQuota("antigravity", cli, new AbortController().signal), []);
  assert.equal(await readFile(log, "utf8"), "--help");
});
