import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { isJsonObject, type JsonObject } from "@clero-local-agent/protocol";
import { probeEnvironment, signalProcessTree } from "./detection.ts";
import { harnessEnvironment } from "./harness-path.ts";

type RunQuotaWindow = { label: string; remaining_percent: number; window_minutes?: number; resets_at?: number };

const numeric = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const count = (v: unknown): v is number => numeric(v) && Number.isSafeInteger(v) && v >= 0;
const percent = (v: unknown): v is number => numeric(v) && v >= 0 && v <= 100;
const label = (v: unknown) => typeof v === "string" ? v.trim().slice(0, 100) : "";

function resetTime(value: unknown) {
  const seconds = typeof value === "string" ? Math.floor(Date.parse(value) / 1000) : value;
  return count(seconds) && seconds > 0 && seconds <= 253402300799 ? { resets_at: seconds } : {};
}

function codexQuotaWindows(snapshot: unknown, bucketId = ""): RunQuotaWindow[] {
  if (!isJsonObject(snapshot)) return [];
  return (["primary", "secondary"] as const).flatMap(key => {
    const w = snapshot[key];
    if (!isJsonObject(w) || !percent(w.usedPercent)) return [];
    const bucket = label(snapshot.limitName) || label(snapshot.limitId) || label(bucketId);
    return [{
      label: `${bucket ? `${bucket} · ` : ""}${key === "primary" ? "Primary" : "Secondary"}`,
      remaining_percent: 100 - w.usedPercent,
      ...(count(w.windowDurationMins) && w.windowDurationMins > 0 ? { window_minutes: w.windowDurationMins } : {}),
      ...resetTime(w.resetsAt),
    }];
  });
}

/** JSON from `agy usage --json`, not the usage totals of a print-mode conversation. */
function antigravityQuota(report: JsonObject): RunQuotaWindow[] {
  const cmd = report.command;
  if (!isJsonObject(cmd) || cmd.name !== "usage" || !isJsonObject(cmd.data) || !Array.isArray(cmd.data.groups)) return [];
  return cmd.data.groups.filter(isJsonObject).flatMap(group => {
    if (!label(group.name) || !Array.isArray(group.buckets)) return [];
    return group.buckets.filter(isJsonObject).flatMap(b => {
      if (!numeric(b.remaining_fraction) || b.remaining_fraction < 0 || b.remaining_fraction > 1 || !label(b.window)) return [];
      return [{
        label: `${label(group.name)} · ${label(b.window)}`.slice(0, 100),
        remaining_percent: b.remaining_fraction * 100,
        ...resetTime(b.reset_time),
      }];
    });
  }).slice(0, 24);
}

/** Only account windows. Ignore balances, spend, and other billing metadata. */
function claudeQuota(response: JsonObject): RunQuotaWindow[] {
  if (response.rate_limits_available !== true || !isJsonObject(response.rate_limits)) return [];
  const limits = response.rate_limits;
  // Claude's /usage meters can be present even when the legacy windows are null.
  if (Array.isArray(limits.limits)) {
    const windows: RunQuotaWindow[] = [];
    for (const meter of limits.limits) {
      if (!isJsonObject(meter) || !percent(meter.percent)) continue;
      let name: string;
      if (meter.kind === "session") name = "Session";
      else if (meter.kind === "weekly_all") name = "Weekly";
      else if (meter.kind === "weekly_scoped" && isJsonObject(meter.scope)) {
        const scope = [meter.scope.model, meter.scope.surface].filter(isJsonObject)
          .map(part => label(part.display_name)).filter(Boolean);
        if (!scope.length) continue;
        name = `Weekly · ${scope.join(" · ")}`;
      } else continue;
      windows.push({ label: name.slice(0, 100), remaining_percent: 100 - meter.percent, ...resetTime(meter.resets_at) });
      if (windows.length === 24) break;
    }
    if (windows.length) return windows;
  }
  return Object.entries(limits).flatMap(([key, w]) =>
    /^(five_hour|seven_day)(_[a-z0-9_]+)?$/.test(key) && isJsonObject(w) && percent(w.utilization) ? [{
      label: key.replaceAll("_", " ").slice(0, 100), remaining_percent: 100 - w.utilization, ...resetTime(w.resets_at),
    }] : []).slice(0, 24);
}

// Only fixed protocol messages. No project directory, model prompt, thread, or session resume.
export async function readAccountQuota(provider: string, command: string, signal: AbortSignal): Promise<RunQuotaWindow[]> {
  if (provider === "antigravity") {
    // Older agy versions can interpret an unknown subcommand as a prompt.
    const help = await probe(command, signal, ["--help"]);
    if (!/^\s*usage\s+Show account quota usage\s*$/mi.test(help)) return [];
    return antigravityQuota(parse(await probe(command, signal, ["usage", "--json"])));
  }
  if (provider === "claude-code") {
    const output = await probe(command, signal, [
      "--safe-mode", "--no-session-persistence", "--strict-mcp-config", "--tools", "",
      "-p", "--verbose", "--input-format", "stream-json", "--output-format", "stream-json"
    ], { type: "control_request", request_id: "quota", request: { subtype: "get_usage", skip_behaviors: true } });
    const response = parse(output).response;
    return isJsonObject(response) && response.subtype === "success" && isJsonObject(response.response)
      ? claudeQuota(response.response) : [];
  }
  if (provider === "codex") {
    const output = await probe(command, signal, ["app-server"], {
      method: "initialize", id: 1, params: { clientInfo: { name: "clero", title: "Clero", version: "1" }, capabilities: null }
    });
    const result = parse(output).result;
    if (!isJsonObject(result)) return [];
    if (isJsonObject(result.rateLimitsByLimitId)) {
      const windows = Object.entries(result.rateLimitsByLimitId).flatMap(([id, snapshot]) => codexQuotaWindows(snapshot, id));
      if (windows.length) return windows;
    }
    return codexQuotaWindows(result.rateLimits);
  }
  return [];
}

function parse(line: string): JsonObject {
  try {
    const value = JSON.parse(line);
    if (isJsonObject(value)) return value;
  } catch { /* The CLI may write startup diagnostics. */ }
  return {};
}

// Keep raw stdout local, bounded and out of the task/event logs, even on failure.
function probe(command: string, signal: AbortSignal, args: string[], first?: JsonObject): Promise<string> {
  if (signal.aborted) return Promise.resolve("");
  return new Promise(resolve => {
    const child = spawn(command, args, {
      cwd: homedir(),
      env: probeEnvironment(harnessEnvironment()),
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: "pipe",
    });
    const help = args[0] === "--help";
    let buffer = "";
    let received = 0;
    let done = false;
    let initialized = false;
    let drainTimer: NodeJS.Timeout | undefined;
    const timeout = setTimeout(() => finish(""), help ? 2500 : 10000);
    const abort = () => finish("");
    signal.addEventListener("abort", abort, { once: true });
    function finish(output: string) {
      if (done) return;
      done = true;
      clearTimeout(timeout);
      clearTimeout(drainTimer);
      signal.removeEventListener("abort", abort);
      child.stdin.end();
      // A helper can still hold a pipe after the harness exits. Its POSIX group belongs to this probe.
      if (process.platform !== "win32" || (child.exitCode === null && child.signalCode === null)) {
        signalProcessTree(child, "SIGKILL");
      }
      child.stdout.destroy();
      child.stderr.destroy();
      resolve(output);
    }
    const send = (msg: JsonObject) => child.stdin.write(JSON.stringify(msg) + "\n");
    function receive(chunk: string) {
      if (done) return;
      received += Buffer.byteLength(chunk);
      if (received > 256 * 1024) return finish("");
      buffer += chunk;
      if (!first) return;
      let newline: number;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        const event = parse(line);
        if (first.type === "control_request") {
          if (event.type === "control_response" && isJsonObject(event.response) && event.response.request_id === "quota") return finish(line);
        } else if (!initialized && event.id === 1) {
          if (!isJsonObject(event.result)) return finish("");
          initialized = true;
          send({ method: "initialized" });
          send({ method: "account/rateLimits/read", id: 2, params: {} });
        } else if (initialized && event.id === 2) return finish(line);
      }
    }
    child.once("error", () => finish(""));
    child.stdin.on("error", () => finish(""));
    const finishOnExit = (code: number | null) => finish(!first && code === 0 ? buffer : "");
    child.once("exit", code => {
      if (done || first) return;
      // Let queued output drain even if a helper keeps the CLI's pipes open.
      clearTimeout(timeout);
      drainTimer = setTimeout(() => finishOnExit(code), 500);
    });
    child.once("close", finishOnExit);
    child.stdout.setEncoding("utf8").on("data", receive);
    if (help) child.stderr.setEncoding("utf8").on("data", receive);
    else child.stderr.resume();
    if (first) send(first);
    else child.stdin.end();
  });
}
