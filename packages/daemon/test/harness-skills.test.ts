import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { JsonObject } from "@clero-local-agent/protocol";
import { LocalRuntimeDaemon } from "../src/daemon.ts";

// harness_skills.* through the daemon's message handling, with an invented home folder.

const OWNER = 7;
const request = (action: string, args?: JsonObject, id = action): JsonObject =>
  ({ type: "control_request", request_id: id, action: `harness_skills.${action}`, ...(args ? { arguments: args } : {}) });

async function withDaemon(run: (daemon: {
  runtime: any;
  sent: any[];
  recorded: unknown[];
  deliver: (message: JsonObject) => Promise<any>;
  connect: (owner?: unknown) => Promise<void>;
}) => Promise<void>) {
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), "clero-daemon-skills-")));
  const kept = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  Object.assign(process.env, { HOME: home, USERPROFILE: home });
  try {
    for (const [folder, text] of [[".agents", "SECRET-TEXT one"], [".claude", "SECRET-TEXT two"]] as const) {
      await mkdir(path.join(home, folder, "skills/private-name"), { recursive: true });
      await writeFile(path.join(home, folder, "skills/private-name/SKILL.md"), `---\nname: private-name\ndescription: private words\n---\n${text}\n`);
    }
    const recorded: unknown[] = [];
    const sent: any[] = [];
    const record = (...args: unknown[]) => { recorded.push(args); };
    const daemon = new LocalRuntimeDaemon({
      wsUrl: "wss://example.invalid/runtime",
      token: "synthetic",
      allowedDirectories: [home],
      logger: { debug: record, info: record, warn: record, error: record },
      auditLogger: { record },
      interactiveApprovals: false,
      capabilities: { browser: { enabled: false }, codex: { enabled: false } }
    });
    const runtime = daemon as any;
    runtime.sendHeartbeat = () => undefined;
    runtime.sendHello = () => undefined;
    runtime.startHeartbeat = () => undefined;
    runtime.startConnectionRefresh = () => undefined;
    runtime.websocket.send = (message: unknown) => { sent.push(message); };
    await run({
      runtime,
      sent,
      recorded,
      deliver: async message => {
        const before = sent.length;
        await runtime.handleMessage(message);
        assert.equal(sent.length, before + 1, "one answer per message");
        return sent.at(-1);
      },
      connect: owner => runtime.handleMessage({ type: "connected", connection_id: 1, session_id: "s", ...(owner === undefined ? {} : { owner_id: owner }) })
    });
    await daemon.stop();
  } finally {
    for (const [name, value] of Object.entries(kept)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(home, { recursive: true, force: true });
  }
}

test("the owner gets the list and a comparison; names and texts reach neither the log nor the audit record", async () => {
  await withDaemon(async ({ deliver, connect, recorded }) => {
    await connect(OWNER);
    const list = await deliver(request("list", { owner_id: OWNER }));
    assert.deepEqual([list.type, list.request_id, list.status, list.result.version, list.result.complete], ["control_result", "list", "ok", 1, true]);
    const [row] = list.result.skills;
    assert.deepEqual([row.name, row.copies.length], ["private-name", 2]);
    const [before, after] = row.copies.map((copy: any) => ({ place: copy.places[0].id }));
    const comparison = await deliver(request("compare", { owner_id: OWNER, before, after }));
    assert.equal(comparison.status, "ok");
    assert.deepEqual(comparison.result.files[0].parts[0].filter((line: any) => line.type !== "same").map((line: any) => line.text), ["SECRET-TEXT one", "SECRET-TEXT two"]);
    const audits = recorded.flat().filter((entry: any) => entry?.event?.startsWith("harness_skills.")) as any[];
    assert.deepEqual(audits.map(({ event, metadata: { duration_ms: _, ...rest } }) => [event, rest]), [
      ["harness_skills.list", { skills: 1, copies: 2, complete: true }], ["harness_skills.compare", { files: 1 }]
    ]);
    assert.equal(/private-name|private words|SECRET-TEXT/.test(JSON.stringify(recorded)), false);
  });
});

test("nobody but the owner the server named gets an answer", async () => {
  await withDaemon(async ({ runtime, deliver, connect, sent }) => {
    const code = async (args?: JsonObject) => (await deliver(request("list", args))).error_code;
    await connect();
    assert.equal(await code({ owner_id: OWNER }), "wrong_owner", "an older server does not say who the owner is");
    await connect(OWNER);
    for (const args of [undefined, {}, { owner_id: "7" }, { owner_id: 0 }, { owner_id: 7.5 }] as (JsonObject | undefined)[]) assert.equal(await code(args), "invalid_arguments");
    assert.equal(await code({ owner_id: 8 }), "wrong_owner");
    assert.equal(await code({ owner_id: OWNER }), undefined);
    await runtime.handleMessage({ type: "heartbeat_ack" });
    assert.equal(await code({ owner_id: OWNER }), undefined, "an acknowledgement without an owner changes nothing");

    // The owner changes while the computer reads.
    const reading = runtime.handleMessage(request("list", { owner_id: OWNER }, "late"));
    await runtime.handleMessage({ type: "heartbeat_ack", owner_id: 8 });
    await reading;
    assert.equal(sent.find(message => message.request_id === "late").error_code, "wrong_owner");
    assert.equal(await code({ owner_id: 8 }), undefined);
  });
});

test("10: the id of a request is written down only when it is one of the server's: it could be a name", async () => {
  await withDaemon(async ({ deliver, connect, recorded }) => {
    await connect(OWNER);
    const real = `lrt_private_${"0a".repeat(16)}`;
    for (const id of ["SECRET-NAME", "lrt_control_SECRET", real]) assert.equal((await deliver(request("list", { owner_id: OWNER }, id))).request_id, id);
    const audits = recorded.flat().filter((entry: any) => entry?.event === "harness_skills.list") as any[];
    assert.deepEqual(audits.map(entry => entry.requestId), [undefined, undefined, real]);
    assert.equal(JSON.stringify(recorded).includes("SECRET"), false);
  });
});

test("wrong requests get a clear answer", async () => {
  await withDaemon(async ({ deliver, connect }) => {
    await connect(OWNER);
    const place = "0".repeat(24);
    const missing = await deliver(request("compare", { owner_id: OWNER, before: { place }, after: { place } }));
    assert.deepEqual([missing.error_code, missing.details], ["not_found", { reason: "not_found", side: "before" }]);
    const path = await deliver(request("compare", { owner_id: OWNER, before: { place: "/etc" }, after: { place } }));
    assert.deepEqual([path.error_code, path.details], ["invalid_arguments", { reason: "invalid", side: "before" }]);
    assert.equal((await deliver(request("explain", { owner_id: OWNER }))).error_code, "unknown_message");
  });
});

test("reading skills holds nothing up, is no tool, and an answer without a connection is dropped", async () => {
  await withDaemon(async ({ runtime, connect, sent, deliver, recorded }) => {
    await connect(OWNER);
    // A call that never ends holds the queue.
    runtime.messageQueue = new Promise(() => undefined);
    for (const id of ["a", "b"]) runtime.enqueueMessage(request("list", { owner_id: OWNER }, id));
    const until = Date.now() + 15_000;
    while (sent.length < 2 && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 10));
    assert.deepEqual(sent.map(message => [message.request_id, message.status]), [["a", "ok"], ["b", "ok"]]);
    assert.equal(sent[0].result, sent[1].result, "both share one reading");
    runtime.messageQueue = Promise.resolve();

    assert.equal(runtime.registry.capabilities().some((tool: any) => tool.name.startsWith("harness_skills")), false);
    const call = await deliver({ type: "tool_call", request_id: "t", tool: "harness_skills.list", arguments: { owner_id: OWNER } });
    assert.equal(call.error_code, "unknown_tool");
    await deliver({ type: "tool_call", request_id: "t", tool: "harness_skills.SECRET-TEXT", arguments: { owner_id: OWNER, name: "SECRET-TEXT" } });
    assert.equal(JSON.stringify([recorded, sent.at(-1)]).includes("SECRET-TEXT"), false);

    runtime.websocket.send = () => { throw new Error("offline"); };
    await runtime.handleMessage(request("list", { owner_id: OWNER }, "offline"));
    assert.deepEqual(runtime.pendingRuntimeMessages, []);
  });
});
