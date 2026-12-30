import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import test, { after, before } from "node:test";
import { Computer, each, isWindows, PackageServer, sha256, skillText, temporaryHome, withEnvironment } from "../../coding-agents/test/harness-skills-home.ts";
import { LocalRuntimeDaemon } from "../src/daemon.ts";

// harness_skills.apply and .status as the server sends them, with the real disk, in an invented home folder.

const OWNER = 7;
const APPS = ["claude-code", "codex", "cursor"];
const V1 = { "SKILL.md": skillText("private-name", "private words"), "scripts/run.sh": "#!/bin/sh\n" };
const V2 = { "SKILL.md": skillText("private-name", "newer private words") };

const server = new PackageServer();
before(() => server.start());
after(() => server.stop());

type Setup = {
  computer: Computer;
  daemon: LocalRuntimeDaemon;
  runtime: any;
  recorded: unknown[];
  sent: any[];
  ask: (action: string, args?: object, owner?: number) => Promise<any>;
  apply: (action: string, args: Record<string, unknown>) => Promise<any>;
};

function makeDaemon(home: string, recorded: unknown[], sent: any[]): LocalRuntimeDaemon {
  const record = (...args: unknown[]) => { recorded.push(args); };
  const daemon = new LocalRuntimeDaemon({
    wsUrl: server.url,
    token: "synthetic",
    allowedDirectories: [home],
    logger: { debug: record, info: record, warn: record, error: record },
    auditLogger: { record },
    interactiveApprovals: false,
    capabilities: { browser: { enabled: false }, codex: { enabled: false } }
  });
  const runtime = daemon as any;
  for (const name of ["sendHeartbeat", "sendHello", "startHeartbeat", "startConnectionRefresh"]) runtime[name] = () => undefined;
  runtime.websocket.start = async () => undefined;
  runtime.websocket.send = (message: unknown) => { sent.push(structuredClone(message)); };
  return daemon;
}

async function withDaemon(run: (setup: Setup) => Promise<void>): Promise<void> {
  const home = await temporaryHome("clero-daemon-skills-");
  try {
    await withEnvironment(home, async () => {
      const recorded: unknown[] = [];
      const sent: any[] = [];
      const daemon = makeDaemon(home, recorded, sent);
      const runtime = daemon as any;
      const computer = new Computer(home, server);
      let count = 0;
      const ask = async (action: string, args: object = {}, owner = OWNER) => {
        const id = `request-${++count}`;
        await runtime.handleMessage({ type: "control_request", request_id: id, action: `harness_skills.${action}`, arguments: { owner_id: owner, ...args } });
        const answers = sent.filter(message => message.request_id === id);
        assert.equal(answers.length, 1, "one answer for each message");
        return answers[0];
      };
      await runtime.handleMessage({ type: "connected", connection_id: 1, session_id: "s", owner_id: OWNER });
      await run({ computer, daemon, runtime, recorded, sent, ask, apply: async (action, args) => ask("apply", await computer.request(action, args)) });
      await daemon.stop();
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

const doneOf = (answer: any) => {
  assert.deepEqual([answer.type, answer.status], ["control_result", "ok"], JSON.stringify(answer));
  return [answer.result.state, ...answer.result.skills.flatMap((skill: any) => skill.folders.map((folder: any) => `${folder.folder} ${folder.state}`))];
};

const agreedTo = (answer: any) => answer.result.skills.flatMap((skill: any) => (skill.details?.copies ?? []).map((copy: any) => ({ place: copy.place, tree: copy.tree })));

test("a skill from its first day to its last, and its name reaches neither the log nor the audit record", async () => {
  await withDaemon(async ({ computer, ask, apply, recorded }) => {
    const name = "private-name";
    const row = async () => (await ask("list")).result.skills.find((item: any) => item.name === name);
    /** As a page does it: ask, show, and send again with the yes. */
    const agree = async (action: string, args: Record<string, unknown>) => {
      const asked = await apply(action, args);
      assert.equal(asked.result.state, "refused");
      return apply(action, { ...args, agreed: agreedTo(asked) });
    };
    assert.equal(await row(), undefined);
    assert.deepEqual(doneOf(await apply("add", { name, apps: APPS, ...server.pack("v1", V1, ["scripts/run.sh"]) })), ["done", "agents written", "claude written"]);
    assert.deepEqual((await row()).copies.map((copy: any) => [copy.clero.version_id, copy.clero.changed]), [["v1", false], ["v1", false]]);
    if (!isWindows) assert.match(computer.tree(".agents/skills/private-name")!["scripts/run.sh"]!, /^755 /);
    assert.deepEqual(doneOf(await apply("update", { name, ...server.pack("v2", V2) })), ["done", "agents written", "claude written"]);

    await computer.write(".agents/skills/private-name/SKILL.md", "SECRET-TEXT of mine");
    const replaced = await agree("update", { name, ...server.pack("v3", V1) });
    assert.equal(replaced.result.state, "done");
    assert.equal((await ask("list")).result.kept_count, 4);
    const { kept, next } = (await ask("kept")).result;
    const theirs = kept.filter((copy: any) => copy.clero.changed);
    assert.deepEqual([theirs.map((copy: any) => [copy.id, copy.name]), next, kept.length], [[[replaced.result.skills[0].kept[0], name]], null, 4], "and three that are exactly what Clero wrote");
    assert.equal((await ask("kept", { after: "../x" })).error_code, "invalid_arguments");

    assert.deepEqual(doneOf(await apply("put_back", { kept: [theirs[0].id] })), ["done", "agents written", "claude written"]);
    assert.equal(await computer.read(".claude/skills/private-name/SKILL.md"), "SECRET-TEXT of mine");
    // It is the person's now, until they let Clero manage it again.
    assert.equal((await row()).copies[0].clero, null);
    assert.equal((await apply("set_apps", { name, apps: ["claude-code"] })).result.skills[0].code, "not_from_clero");
    assert.deepEqual(doneOf(await agree("adopt", { name, ...server.pack("v3", V1) })), ["done", "agents written", "claude written"]);
    assert.deepEqual(doneOf(await apply("set_apps", { name, apps: ["claude-code"] })), ["done", "claude unchanged", "agents removed"]);
    assert.deepEqual(doneOf(await apply("fill_in", { name, from: { place: await computer.place(name, "claude") }, apps: APPS })), ["done", "agents written"]);

    await computer.write(".codex/skills/other-name/SKILL.md", V2["SKILL.md"]);
    assert.deepEqual(doneOf(await agree("adopt", { name: "other-name", ...server.pack("v2", V2) })), ["done", "agents written", "codex removed"]);

    await computer.write(".claude/skills/private-name/SKILL.md", "SECRET-TEXT of mine");
    const skills = async (agreed: object[] = []) => ({ skills: [await computer.removal(name, agreed as never), await computer.removal("other-name"), { name: "nowhere", seen: [] }] });
    const asked = await apply("remove", await skills());
    assert.deepEqual(asked.result.skills.map((skill: any) => [skill.state, skill.code]), [["refused", "edited"], ["done", null], ["refused", "not_on_computer"]]);
    const request = await computer.request("remove", { skills: [await computer.removal(name, agreedTo(asked))] });
    const removed = await ask("apply", request);
    assert.equal(removed.result.state, "done");
    assert.deepEqual((await ask("status", { operation_id: request.operation_id })).result, removed.result);
    assert.deepEqual([(await ask("list")).result.skills, computer.picture().places, computer.picture().record], [[], {}, {}]);
    computer.assertTidy();

    const audits = recorded.flat().filter((entry: any) => entry?.event === "harness_skills.apply") as any[];
    assert.equal(audits.length, 14);
    const { duration_ms: _, ...last } = audits.at(-2).metadata;
    assert.deepEqual(last, { action: "remove", state: "partial", skills: 3, done: 1, codes: ["edited", "not_on_computer"] });
    const page = recorded.flat().find((entry: any) => entry?.event === "harness_skills.kept") as any;
    assert.deepEqual({ ...page.metadata, duration_ms: 0 }, { kept: 4, more: false, duration_ms: 0 });
    const log = JSON.stringify(recorded);
    for (const secret of ["private-name", "other-name", "private words", "SECRET", "token-", computer.home, ".agents", sha256(V1["SKILL.md"])]) assert.equal(log.includes(secret), false, secret);
  });
});

test("only the owner may change skills, and it is no tool", async () => {
  await withDaemon(async ({ computer, runtime, ask, sent }) => {
    const request = await computer.request("add", { name: "private-name", apps: APPS, ...server.pack("v1", V1) });
    for (const action of ["apply", "status", "list", "kept", "compare"]) assert.equal((await ask(action, request, 8)).error_code, "wrong_owner");
    assert.deepEqual([(await ask("apply", { ...request, name: "" })).error_code, (await ask("status", { operation_id: "none-such" })).error_code], ["invalid_arguments", "not_found"]);
    for (const action of ["apply", "kept"]) {
      await runtime.handleMessage({ type: "tool_call", request_id: "tool", tool: `harness_skills.${action}`, arguments: { owner_id: OWNER, ...request } });
      assert.equal(sent.at(-1).error_code, "unknown_tool");
    }

    // The computer changes hands during the download.
    const body = Buffer.concat(Object.values(V1).map(text => Buffer.from(text)));
    server.answer = response => {
      server.answer = undefined;
      void runtime.handleMessage({ type: "heartbeat_ack", owner_id: 8 }).then(() => response.writeHead(200).end(body));
    };
    const late = await ask("apply", request);
    assert.deepEqual([late.error_code, late.result, await computer.has(".agents")], ["wrong_owner", undefined, false]);
    assert.equal(JSON.stringify(late).includes("private-name"), false);
  });
});

test("whose computer it is: said by the server alone, on each connection, and at once", async () => {
  await withDaemon(async ({ runtime, ask }) => {
    const code = async (owner: number) => (await ask("list", {}, owner)).error_code;
    const connected = (rest: object) => runtime.handleMessage({ type: "connected", connection_id: 2, session_id: "s", ...rest });
    const beat = (rest: object) => runtime.handleMessage({ type: "heartbeat_ack", ...rest });
    assert.deepEqual([await code(OWNER), await code(8)], [undefined, "wrong_owner"]);
    await beat({});
    assert.equal(await code(OWNER), undefined, "nothing said changes nothing");
    await beat({ owner_id: 8 });
    assert.deepEqual([await code(OWNER), await code(8)], ["wrong_owner", undefined]);
    for (const wrong of [null, "8", 0, 8.5]) {
      await beat({ owner_id: 8 });
      await beat({ owner_id: wrong });
      assert.equal(await code(8), "wrong_owner", `${wrong} is nobody`);
    }
    await connected({});
    assert.equal(await code(8), "wrong_owner", "a new connection begins with nobody");
    await connected({ owner_id: OWNER });
    assert.equal(await code(OWNER), undefined);
  });
});

/** Answers the download only after `meanwhile`. */
const duringDownload = (meanwhile: () => unknown) => {
  const body = Buffer.concat(Object.values(V1).map(text => Buffer.from(text)));
  server.answer = response => {
    server.answer = undefined;
    void Promise.resolve(meanwhile()).then(() => response.writeHead(200).end(body));
  };
};

test("f: a connection that is lost and comes back, with the same owner: nothing more is begun, and the old one gets no answer", async () => {
  await withDaemon(async ({ computer, runtime, ask, sent }) => {
    const request = await computer.request("add", { name: "private-name", apps: APPS, ...server.pack("v1", V1) });
    const connect = (connection_id: number, owner_id: number) => runtime.handleMessage({ type: "connected", connection_id, session_id: "s", owner_id });
    duringDownload(() => {
      runtime.websocket.emit("close");
      return connect(2, OWNER);
    });
    const send = (id: string, action: string, args: object) => runtime.handleMessage({ type: "control_request", request_id: id, action: `harness_skills.${action}`, arguments: { owner_id: OWNER, ...args } });
    await send("lost", "apply", request);
    assert.equal(sent.some(message => message.request_id === "lost"), false);
    assert.deepEqual(runtime.pendingRuntimeMessages, [], "nor is it queued");
    assert.equal(await computer.has(".agents"), false);
    await connect(3, 8);
    assert.equal((await ask("status", { operation_id: request.operation_id }, 8)).error_code, "not_found");
    await connect(4, OWNER);
    const { result } = await ask("status", { operation_id: request.operation_id });
    assert.deepEqual([result.state, result.skills[0].code], ["failed", "stopped"]);
    // The same for what only reads.
    const reading = send("list", "list", {});
    await connect(5, OWNER);
    await reading;
    assert.equal(sent.some(message => message.request_id === "list"), false);
  });
});

test("11: a computer that belonged to somebody else in between: what was asked before changes nothing, and is not answered with it", async () => {
  await withDaemon(async ({ computer, runtime, ask }) => {
    const request = await computer.request("add", { name: "private-name", apps: APPS, ...server.pack("v1", V1) });
    duringDownload(async () => {
      for (const owner_id of [8, OWNER]) await runtime.handleMessage({ type: "heartbeat_ack", owner_id });
    });
    assert.equal((await ask("apply", request)).error_code, "wrong_owner");
    assert.equal(await computer.has(".agents"), false);
    const { result } = await ask("status", { operation_id: request.operation_id });
    assert.deepEqual([result.state, result.skills[0].code], ["failed", "stopped"]);
  });
});

test("f: between two places the computer changes hands or the connection is lost: the first is whole, the second is not touched", async () => {
  for (const change of [(runtime: any) => runtime.handleMessage({ type: "heartbeat_ack", owner_id: 8 }), (runtime: any) => runtime.websocket.emit("close")]) {
    await withDaemon(async ({ computer, runtime, ask, sent }) => {
      runtime.websocket.on("close", () => { runtime.skillsConnection = {}; runtime.setOwner(undefined); });
      const request = await computer.request("add", { name: "private-name", apps: APPS, ...server.pack("v1", V1) });
      const answer = runtime.handleMessage({ type: "control_request", request_id: "a", action: "harness_skills.apply", arguments: { owner_id: OWNER, ...request } });
      while (!await computer.has(".agents/skills/private-name")) await new Promise(resolve => setImmediate(resolve));
      await change(runtime);
      await answer;
      assert.deepEqual([await computer.has(".agents/skills/private-name/SKILL.md"), await computer.has(".claude/skills/private-name")], [true, false]);
      assert.ok(["wrong_owner", undefined].includes(sent.find(message => message.request_id === "a")?.error_code));
      assert.equal(sent.some(message => message.request_id === "a" && message.result), false);
      computer.assertTidy();
      await runtime.handleMessage({ type: "connected", connection_id: 9, session_id: "s", owner_id: OWNER });
      const { result } = await ask("status", { operation_id: request.operation_id });
      assert.deepEqual([result.state, result.skills[0].folders.map((folder: any) => folder.state)], ["partial", ["written", "failed"]]);
      assert.deepEqual((await computer.row("private-name"))!.unfinished?.apps, ["claude-code", "cursor"]);
    });
  }
});

test("a list asked for after a change has the change", async () => {
  await withDaemon(async ({ computer, runtime, ask, apply, sent }) => {
    // One that began before, and ends after.
    const early = runtime.handleMessage({ type: "control_request", request_id: "early", action: "harness_skills.list", arguments: { owner_id: OWNER } });
    await apply("add", { name: "private-name", apps: APPS, ...server.pack("v1", V1) });
    assert.equal((await ask("list")).result.skills.length, 1);
    await early;
    assert.ok(sent.some(message => message.request_id === "early"));
    computer.assertTidy();
  });
});

test("stop() ends a download, and waits for a write", async () => {
  await withDaemon(async ({ computer, daemon, runtime, sent }) => {
    const request = await computer.request("add", { name: "private-name", apps: APPS, ...server.pack("v1", V1) });
    let isAsked!: () => void;
    const asked = new Promise<void>(resolve => { isAsked = resolve; });
    server.answer = () => isAsked();
    const answer = runtime.handleMessage({ type: "control_request", request_id: "a", action: "harness_skills.apply", arguments: { owner_id: OWNER, ...request } });
    await asked;
    server.answer = undefined;
    const started = Date.now();
    await daemon.stop();
    assert.ok(Date.now() - started < 5_000);
    await answer;
    assert.equal(sent.find(message => message.request_id === "a")?.result.skills[0].code, "stopped");
    assert.equal(await computer.has(".agents"), false);
    computer.assertTidy();
  });
  await withDaemon(async ({ computer, daemon, runtime }) => {
    const request = await computer.request("add", { name: "private-name", apps: APPS, ...server.pack("v1", V1) });
    const answer = runtime.handleMessage({ type: "control_request", request_id: "a", action: "harness_skills.apply", arguments: { owner_id: OWNER, ...request } });
    while (!await computer.has(".agents/skills/private-name")) await new Promise(resolve => setImmediate(resolve));
    await daemon.stop();
    // No waiting for the answer: stop() did that. The place that was begun is whole, and no other was begun.
    assert.deepEqual([await computer.has(".agents/skills/private-name/SKILL.md"), await computer.has(".claude/skills/private-name")], [true, false]);
    computer.assertTidy();
    await answer;
  });
});

test("stop() does not wait for ever for a disk that does not answer", async () => {
  await withDaemon(async ({ daemon, runtime }) => {
    runtime.skillsStopMs = 100;
    runtime.skillsWrites.add(new Promise(() => undefined));
    const started = Date.now();
    await daemon.stop();
    assert.ok(Date.now() - started < 3_000);
  });
});

test("the start changes nothing: not where Clero never wrote a skill, and not where something was interrupted, which it tells", async () => {
  await withDaemon(async ({ computer, daemon, runtime }) => {
    await computer.write(".agents/skills/hand/SKILL.md", "mine");
    const old = computer.tree(".");
    await daemon.start();
    await Promise.all(runtime.skillsWrites);
    assert.deepEqual(computer.tree("."), old);
  });
  await withDaemon(async ({ computer, daemon, runtime, apply, ask, recorded }) => {
    await apply("add", { name: "private-name", apps: APPS, ...server.pack("v1", V1) });
    // As after a crash between the two moves of a place.
    const { disk } = computer;
    let isDead = false;
    computer.disk = each(disk, (name, args, call) => (isDead ||= name === "move" && String(args[1]) === computer.at(".agents/skills/private-name")) ? Promise.reject(new Error("dead")) : call());
    await computer.one("update", { name: "private-name", ...server.pack("v2", V2) });
    assert.equal(await computer.has(".agents/skills/private-name/SKILL.md"), false);
    const left = computer.tree(".");
    await daemon.start();
    await Promise.all(runtime.skillsWrites);
    assert.deepEqual(computer.tree("."), left);
    const [skill] = (await ask("list")).result.skills;
    assert.deepEqual([skill.name, skill.unfinished.action, skill.unfinished.kept.length], ["private-name", "update", 1]);
    assert.equal((await apply("put_back", { kept: skill.unfinished.kept })).result.state, "done");
    assert.equal(await computer.read(".agents/skills/private-name/SKILL.md"), V1["SKILL.md"]);
    // Notes nobody understands hold up nothing, and nothing is told of them.
    await computer.write(".clero/skills/places/private-name.json", "{");
    await computer.write(".clero/skills/kept/private-name/note.json", "{");
    recorded.length = 0;
    await daemon.start();
    await Promise.all(runtime.skillsWrites);
    assert.equal(/private-name|clero-daemon/.test(JSON.stringify(recorded)), false);
    assert.equal((await apply("update", { name: "private-name", ...server.pack("v3", V2) })).result.state, "done");
  });
});
