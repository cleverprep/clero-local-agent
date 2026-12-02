import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import http from "node:http";
import type { Socket } from "node:net";
import { test } from "node:test";
import type { JsonObject } from "@clero-local-agent/protocol";
import { DesktopBrowserViewer } from "../src/desktop-browser-viewer.ts";
import { LoopbackViewerServer, type LoopbackViewerFrame, type LoopbackViewerServerOptions, type LoopbackViewerStreamSink } from "../src/loopback-viewer-server.ts";

const ORIGIN = "https://app.example.test";
const TOKEN = "t".repeat(43);
const OTHER = "u".repeat(43);

type Message = { kind: "text"; json: any } | { kind: "binary"; data: Buffer } | { kind: "close"; code: number; reason: string } | { kind: "pong"; data: Buffer };

/** A raw RFC 6455 client: it can send what browsers never would (unmasked, fragmented, oversized). */
class RawClient {
  readonly socket: Socket;
  private buffer = Buffer.alloc(0);
  private readonly queue: Message[] = [];
  private waiter: ((message: Message) => void) | null = null;
  ended = false;
  constructor(socket: Socket, head: Buffer) {
    this.socket = socket;
    socket.on("data", (chunk: Buffer) => this.receive(chunk));
    socket.on("close", () => { this.ended = true; });
    if (head.length) this.receive(head);
  }
  private receive(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 2) {
      const opcode = this.buffer[0] & 0x0f;
      assert.equal(this.buffer[1] & 0x80, 0, "server frames are never masked");
      let length = this.buffer[1] & 0x7f, offset = 2;
      if (length === 126) { if (this.buffer.length < 4) return; length = this.buffer.readUInt16BE(2); offset = 4; }
      else if (length === 127) { if (this.buffer.length < 10) return; length = Number(this.buffer.readBigUInt64BE(2)); offset = 10; }
      if (this.buffer.length < offset + length) return;
      const payload = Buffer.from(this.buffer.subarray(offset, offset + length));
      this.buffer = this.buffer.subarray(offset + length);
      if (opcode === 0x1) this.push({ kind: "text", json: JSON.parse(payload.toString("utf8")) });
      else if (opcode === 0x2) this.push({ kind: "binary", data: payload });
      else if (opcode === 0xa) this.push({ kind: "pong", data: payload });
      else if (opcode === 0x8) this.push({ kind: "close", code: payload.length >= 2 ? payload.readUInt16BE(0) : 1005, reason: payload.subarray(2).toString("utf8") });
    }
  }
  private push(message: Message): void {
    if (this.waiter) { const waiter = this.waiter; this.waiter = null; waiter(message); } else this.queue.push(message);
  }
  next(timeoutMs = 2000): Promise<Message> {
    const queued = this.queue.shift();
    if (queued) return Promise.resolve(queued);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.waiter = null; reject(new Error("no message")); }, timeoutMs);
      this.waiter = (message) => { clearTimeout(timer); resolve(message); };
    });
  }
  async nothingFor(ms: number): Promise<void> {
    await assert.rejects(this.next(ms), /no message/);
  }
  async json(): Promise<any> {
    const message = await this.next();
    assert.equal(message.kind, "text", `expected text, got ${JSON.stringify(message)}`);
    return (message as { json: any }).json;
  }
  async closed(): Promise<{ code: number; reason: string }> {
    for (;;) {
      const message = await this.next();
      if (message.kind === "close") return message;
    }
  }
  raw(opcode: number, payload: Buffer, { fin = true, mask = true, length }: { fin?: boolean; mask?: boolean; length?: number } = {}): void {
    const size = length ?? payload.length;
    const parts: Buffer[] = [];
    const first = (fin ? 0x80 : 0) | opcode;
    const maskBit = mask ? 0x80 : 0;
    if (size < 126) parts.push(Buffer.from([first, maskBit | size]));
    else if (size < 0x10000) { const header = Buffer.alloc(4); header[0] = first; header[1] = maskBit | 126; header.writeUInt16BE(size, 2); parts.push(header); }
    else { const header = Buffer.alloc(10); header[0] = first; header[1] = maskBit | 127; header.writeBigUInt64BE(BigInt(size), 2); parts.push(header); }
    if (mask) {
      const key = randomBytes(4);
      const body = Buffer.from(payload);
      for (let index = 0; index < body.length; index++) body[index] ^= key[index & 3];
      parts.push(key, body);
    } else parts.push(payload);
    this.socket.write(Buffer.concat(parts));
  }
  send(message: unknown): void { this.raw(0x1, Buffer.from(JSON.stringify(message), "utf8")); }
  close(code = 1000): void { const payload = Buffer.alloc(2); payload.writeUInt16BE(code, 0); this.raw(0x8, payload); }
  destroy(): void { this.socket.destroy(); }
}

type UpgradeResult = { status: number; client?: RawClient };

function upgrade(port: number, { origin = ORIGIN, host = `127.0.0.1:${port}`, path = "/viewer" }: { origin?: string | null; host?: string; path?: string } = {}): Promise<UpgradeResult> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {
      Host: host, Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": randomBytes(16).toString("base64")
    };
    if (origin !== null) headers.Origin = origin;
    const request = http.request({ host: "127.0.0.1", port, path, headers, agent: false });
    request.on("upgrade", (response, socket, head) => resolve({ status: response.statusCode ?? 0, client: new RawClient(socket, head) }));
    request.on("response", (response) => { response.resume(); resolve({ status: response.statusCode ?? 0 }); });
    request.on("error", reject);
    request.end();
  });
}

function hmac(token: string, message: string): string {
  return createHmac("sha256", Buffer.from(token, "utf8")).update(message, "utf8").digest("base64url");
}

async function authenticate(client: RawClient, token = TOKEN, origin = ORIGIN): Promise<{ hello: any; ready: any; serverNonce: string; clientNonce: string }> {
  const hello = await client.json();
  const clientNonce = randomBytes(32).toString("base64url");
  client.send({ type: "auth", nonce: clientNonce, proof: hmac(token, `clero-viewer-v1|client|${hello.nonce}|${clientNonce}|${origin}`) });
  const ready = await client.json();
  return { hello, ready, serverNonce: hello.nonce, clientNonce };
}

type Harness = Awaited<ReturnType<typeof harness>>;

async function harness(options: Partial<LoopbackViewerServerOptions> = {}, run?: (agentId: string, action: string, args: JsonObject) => Promise<JsonObject>) {
  let now = 1_000_000;
  const viewer = new DesktopBrowserViewer(() => now);
  viewer.track("7", "11", 1);
  const grantArgs = (token: string) => ({ token, user_id: 3, agent_id: "7", run_id: "11", generation: 1, transport: "loopback", origin: ORIGIN });
  viewer.control("authorize", grantArgs(TOKEN));
  const calls: Array<{ action: string; args: JsonObject }> = [];
  const streams: Array<{ agentId: string; sink: LoopbackViewerStreamSink; closed: boolean }> = [];
  const released: string[] = [];
  const server = new LoopbackViewerServer({
    host: {
      grants: () => viewer.loopbackGrants(),
      request: (token, action, args) => viewer.loopbackRequest(token, { action, arguments: args }, run ?? (async (_agent, viewerAction, viewerArgs) => {
        calls.push({ action: viewerAction, args: viewerArgs });
        if (viewerArgs.fail) throw new Error("The browser tab changed.");
        return { done: viewerAction };
      })),
      releaseControl: (token) => { released.push(token); viewer.releaseControl(token); },
      stream: (agentId, sink) => {
        const entry = { agentId, sink, closed: false };
        streams.push(entry);
        return { close: () => { entry.closed = true; } };
      }
    },
    closeGraceMs: 200,
    ...options
  });
  const port = await server.open();
  return {
    viewer, server, port, calls, streams, released, grantArgs,
    advance: (ms: number) => { now += ms; },
    async ready(token = TOKEN) {
      const { client } = await upgrade(port);
      await authenticate(client!, token);
      return client!;
    }
  };
}

async function withHarness(options: Partial<LoopbackViewerServerOptions>, body: (h: Harness) => Promise<void>, run?: Parameters<typeof harness>[1]): Promise<void> {
  const h = await harness(options, run);
  try { await body(h); } finally { await h.server.close(); }
}

function frame(n: number, size = 100): LoopbackViewerFrame {
  return { jpeg: Buffer.alloc(size, n), width: 1440, height: 757, pageId: `page_${n}` };
}

test("plain HTTP gets an empty 404 on every path", async () => {
  await withHarness({}, async ({ port }) => {
    for (const path of ["/", "/viewer", "/json/version"]) {
      const response = await fetch(`http://127.0.0.1:${port}${path}`, { headers: { Origin: ORIGIN } });
      assert.equal(response.status, 404);
      assert.equal(await response.text(), "");
    }
    assert.equal((await upgrade(port, { path: "/other" })).status, 404);
  });
});

test("the listener is bound to 127.0.0.1 only", async () => {
  await withHarness({}, async ({ port }) => {
    await assert.rejects(fetch(`http://[::1]:${port}/`));
  });
});

test("the upgrade needs the exact Host and the origin of a live grant", async () => {
  await withHarness({}, async ({ port, viewer, advance }) => {
    assert.equal((await upgrade(port, { origin: "https://evil.example.test" })).status, 403);
    assert.equal((await upgrade(port, { origin: null })).status, 403);
    assert.equal((await upgrade(port, { host: `localhost:${port}` })).status, 403);
    assert.equal((await upgrade(port, { host: "127.0.0.1" })).status, 403);
    assert.equal((await upgrade(port, { host: `127.0.0.1:${port + 1}` })).status, 403);
    const ok = await upgrade(port);
    assert.equal(ok.status, 101);
    ok.client!.destroy();
    advance(91_000); // the only grant expires; the next check has not run yet
    assert.deepEqual(viewer.loopbackGrants(), []);
    assert.equal((await upgrade(port)).status, 403);
  });
});

test("a socket that does not authenticate in time is closed with 4401", async () => {
  await withHarness({ authTimeoutMs: 150 }, async ({ port }) => {
    const { client } = await upgrade(port);
    const hello = await client!.json();
    assert.equal(hello.type, "hello");
    assert.equal(hello.version, 1);
    assert.match(hello.nonce, /^[A-Za-z0-9_-]{43}$/);
    assert.equal((await client!.closed()).code, 4401);
  });
});

test("a wrong proof, a proof for another origin, or a request before auth closes with 4401", async () => {
  await withHarness({}, async ({ port }) => {
    for (const proofFor of [(s: string, c: string) => hmac(OTHER, `clero-viewer-v1|client|${s}|${c}|${ORIGIN}`),
      (s: string, c: string) => hmac(TOKEN, `clero-viewer-v1|client|${s}|${c}|https://evil.example.test`),
      (s: string, c: string) => hmac(TOKEN, `clero-viewer-v1|server|${s}|${c}`),
      () => "not-a-proof"]) {
      const { client } = await upgrade(port);
      const hello = await client!.json();
      const nonce = randomBytes(32).toString("base64url");
      client!.send({ type: "auth", nonce, proof: proofFor(hello.nonce, nonce) });
      assert.equal((await client!.closed()).code, 4401);
    }
    const { client } = await upgrade(port);
    await client!.json();
    client!.send({ type: "request", id: 1, action: "frame" });
    assert.equal((await client!.closed()).code, 4401);
  });
});

test("the right proof gets ready with a server proof the page can verify", async () => {
  await withHarness({}, async ({ port }) => {
    const { client } = await upgrade(port);
    const { ready, serverNonce, clientNonce } = await authenticate(client!);
    assert.equal(ready.type, "ready");
    assert.equal(ready.proof, hmac(TOKEN, `clero-viewer-v1|server|${serverNonce}|${clientNonce}`));
    assert.notEqual(serverNonce, clientNonce);
    client!.destroy();
  });
});

test("requests reach the viewer with the grant's own rights, and errors come back by id", async () => {
  await withHarness({}, async (h) => {
    const client = await h.ready();
    client.send({ type: "request", id: 1, action: "frame", arguments: {} });
    assert.deepEqual(await client.json(), { type: "result", id: 1, result: { done: "frame" } });
    client.send({ type: "request", id: 2, action: "frame", arguments: { fail: true } });
    assert.deepEqual(await client.json(), { type: "error", id: 2, message: "The browser tab changed." });
    client.send({ type: "request", id: 3, action: "evaluate" });
    assert.deepEqual(await client.json(), { type: "error", id: 3, message: "Unsupported viewer action." });
    // Input without the control lease is refused before it reaches the browser.
    client.send({ type: "request", id: 4, action: "text", arguments: { text: "secret" } });
    assert.deepEqual(await client.json(), { type: "error", id: 4, message: "Take control before interacting with this browser." });
    h.viewer.control("take_control", h.grantArgs(TOKEN));
    client.send({ type: "request", id: 5, action: "text", arguments: { text: "hello" } });
    assert.deepEqual(await client.json(), { type: "result", id: 5, result: { done: "text" } });
    assert.deepEqual(h.calls.map((call) => call.action), ["frame", "frame", "text"]);
    client.destroy();
  });
});

test("another viewer's lease is not usable from this socket", async () => {
  await withHarness({}, async (h) => {
    h.viewer.control("authorize", h.grantArgs(OTHER));
    h.viewer.control("take_control", h.grantArgs(OTHER));
    const client = await h.ready(TOKEN);
    client.send({ type: "request", id: 1, action: "pointer", arguments: { kind: "click", x: 1, y: 1 } });
    assert.equal((await client.json()).type, "error");
    assert.equal(h.calls.length, 0);
    client.destroy();
  });
});

test("when a grant's last socket closes its control lease is released, the grant stays", async () => {
  await withHarness({}, async (h) => {
    h.viewer.control("take_control", h.grantArgs(TOKEN));
    const first = await h.ready();
    const second = await h.ready();
    first.close();
    assert.equal((await first.closed()).code, 1000);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(h.viewer.hasControl("7"), true);
    second.destroy();
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(h.viewer.hasControl("7"), false);
    assert.deepEqual(h.released, [TOKEN]);
    assert.equal(h.viewer.loopbackGrants().length, 1);
  });
});

test("stream: at most 15 frames a second, one unacknowledged frame, newest frame wins", async () => {
  await withHarness({}, async (h) => {
    const client = await h.ready();
    client.send({ type: "stream", enabled: true });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(h.streams.length, 1);
    const sink = h.streams[0].sink;
    sink.meta({ page_id: "page_1", url: "https://example.test/", title: "Example", tabs: [{ page_id: "page_1", active: true, url: "https://example.test/", title: "Example" }] });
    assert.deepEqual(await client.json(), { type: "meta", page_id: "page_1", url: "https://example.test/", title: "Example", tabs: [{ page_id: "page_1", active: true, url: "https://example.test/", title: "Example" }] });
    const started = Date.now();
    sink.frame(frame(1));
    const header = await client.json();
    assert.deepEqual(header, { type: "frame", seq: 1, width: 1440, height: 757, page_id: "page_1" });
    const body = await client.next();
    assert.equal(body.kind, "binary");
    assert.deepEqual((body as { data: Buffer }).data, frame(1).jpeg);
    for (let n = 2; n <= 6; n++) sink.frame(frame(n));
    await client.nothingFor(150); // nothing until the ack
    client.send({ type: "ack", seq: 1 });
    const next = await client.json();
    assert.equal(next.seq, 2);
    assert.equal(next.page_id, "page_6"); // frames 2..5 were replaced
    assert.deepEqual(((await client.next()) as { data: Buffer }).data, frame(6).jpeg);
    // Acknowledged immediately: the next frame still waits for the 1/15 s gap.
    client.send({ type: "ack", seq: 2 });
    const ackedAt = Date.now();
    sink.frame(frame(7));
    assert.equal((await client.json()).seq, 3);
    await client.next();
    const gaps: number[] = [];
    let last = Date.now();
    for (let n = 8; n < 14; n++) {
      client.send({ type: "ack", seq: n - 5 });
      sink.frame(frame(n));
      assert.equal((await client.json()).seq, n - 4);
      await client.next();
      gaps.push(Date.now() - last);
      last = Date.now();
    }
    assert.ok(Date.now() - ackedAt >= 6 * 60, `paced: ${gaps.join(",")}`);
    for (const gap of gaps) assert.ok(gap >= 55, `gap ${gap} ms is under 1/15 s (${gaps.join(",")})`);
    assert.ok(Date.now() - started > 0);
    client.send({ type: "stream", enabled: false });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(h.streams[0].closed, true, "the source stops with its last streaming socket");
    client.destroy();
  });
});

test("stream: an ack that never comes counts as given after the ack timeout", async () => {
  await withHarness({ ackTimeoutMs: 300 }, async (h) => {
    const client = await h.ready();
    client.send({ type: "stream", enabled: true });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const sink = h.streams[0].sink;
    sink.frame(frame(1));
    await client.json(); await client.next();
    const sentAt = Date.now();
    sink.frame(frame(2));
    await client.nothingFor(200);
    assert.equal((await client.json()).seq, 2);
    assert.ok(Date.now() - sentAt >= 290);
    await client.next();
    client.destroy();
  });
});

test("stream: one source per agent shared by sockets; a late viewer gets the last frame and meta", async () => {
  await withHarness({}, async (h) => {
    const first = await h.ready();
    first.send({ type: "stream", enabled: true });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const sink = h.streams[0].sink;
    sink.meta({ page_id: "page_1", url: "https://example.test/", title: "Example", tabs: [] });
    sink.frame(frame(1, 200_000)); // a large binary frame (64-bit length)
    assert.equal((await first.json()).type, "meta");
    assert.equal((await first.json()).type, "frame");
    assert.equal(((await first.next()) as { data: Buffer }).data.length, 200_000);
    const second = await h.ready();
    second.send({ type: "stream", enabled: true });
    assert.equal((await second.json()).type, "meta");
    assert.equal((await second.json()).seq, 1);
    assert.equal(((await second.next()) as { data: Buffer }).data.length, 200_000);
    assert.equal(h.streams.length, 1);
    first.destroy();
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(h.streams[0].closed, false);
    second.destroy();
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(h.streams[0].closed, true);
  });
});

test("stream: the browser session ending closes the streaming sockets with 4403", async () => {
  await withHarness({}, async (h) => {
    const client = await h.ready();
    client.send({ type: "stream", enabled: true });
    await new Promise((resolve) => setTimeout(resolve, 20));
    h.streams[0].sink.end();
    assert.equal((await client.closed()).code, 4403);
  });
});

test("socket limits: 8 in all, 2 per grant after authentication (4429)", async () => {
  await withHarness({}, async (h) => {
    const one = await h.ready();
    const two = await h.ready();
    const { client: three } = await upgrade(h.port);
    const hello = await three!.json();
    const nonce = randomBytes(32).toString("base64url");
    three!.send({ type: "auth", nonce, proof: hmac(TOKEN, `clero-viewer-v1|client|${hello.nonce}|${nonce}|${ORIGIN}`) });
    assert.equal((await three!.closed()).code, 4429); // a third authenticated socket for one grant
    three!.destroy();
    await new Promise((resolve) => setTimeout(resolve, 50));
    const open: RawClient[] = [one, two];
    for (let index = 0; index < 6; index++) {
      const { client } = await upgrade(h.port);
      await client!.json(); // hello: accepted, not yet authenticated
      open.push(client!);
    }
    const { client: ninth } = await upgrade(h.port);
    assert.equal((await ninth!.closed()).code, 4429);
    for (const client of open) client.destroy();
  });
});

test("inbound: oversized, binary, fragmented, unmasked or malformed messages close with 4400", async () => {
  await withHarness({}, async (h) => {
    const cases: Array<(client: RawClient) => void> = [
      (client) => client.raw(0x1, Buffer.alloc(16 * 1024 + 1, 0x20)),
      (client) => client.raw(0x1, Buffer.alloc(0), { length: 2 ** 40 }), // a huge 64-bit length is refused before any payload
      (client) => client.raw(0x2, Buffer.from("{}")),
      (client) => { client.raw(0x1, Buffer.from('{"type":'), { fin: false }); client.raw(0x0, Buffer.from('"ack","seq":1}')); },
      (client) => client.raw(0x1, Buffer.from('{"type":"ack","seq":1}'), { mask: false }),
      (client) => client.raw(0x1, Buffer.from("not json")),
      (client) => client.raw(0x1, Buffer.from([0xc3, 0x28])),
      (client) => client.send({ type: "unknown" }),
      (client) => client.send({ type: "request", id: "1", action: "frame" }),
      (client) => client.send({ type: "stream", enabled: "yes" })
    ];
    for (const send of cases) {
      const client = await h.ready();
      send(client);
      assert.equal((await client.closed()).code, 4400);
      client.destroy();
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    // Exactly 16 KB is accepted.
    const client = await h.ready();
    const padding = " ".repeat(16 * 1024 - JSON.stringify({ type: "ack", seq: 1 }).length);
    client.raw(0x1, Buffer.from(JSON.stringify({ type: "ack", seq: 1 }) + padding));
    client.raw(0x9, Buffer.from("ping"));
    const pong = await client.next();
    assert.deepEqual(pong, { kind: "pong", data: Buffer.from("ping") });
    client.destroy();
  });
});

test("close handshake: the server answers a close and then ends the connection", async () => {
  await withHarness({}, async (h) => {
    const client = await h.ready();
    client.close(1000);
    assert.equal((await client.closed()).code, 1000);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(client.ended, true);
  });
});

test("an expired grant closes its sockets with 4403; the listener closes with the last grant and reopens on the next one", async () => {
  await withHarness({ checkIntervalMs: 50 }, async (h) => {
    const client = await h.ready();
    h.advance(91_000);
    assert.equal((await client.closed()).code, 4403);
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(h.server.port, null);
    await assert.rejects(fetch(`http://127.0.0.1:${h.port}/`));
    h.viewer.control("authorize", h.grantArgs(TOKEN));
    const port = await h.server.open();
    assert.equal(h.server.port, port);
    const { client: again } = await upgrade(port);
    await authenticate(again!);
    again!.destroy();
  });
});

test("a detach from the page ends the grant and its sockets at once", async () => {
  await withHarness({}, async (h) => {
    const client = await h.ready();
    client.send({ type: "request", id: 1, action: "detach" });
    assert.deepEqual(await client.json(), { type: "result", id: 1, result: {} });
    assert.equal((await client.closed()).code, 4403);
  });
});

test("closing the listener closes sockets with 1001", async () => {
  const h = await harness();
  const client = await h.ready();
  const { client: pending } = await upgrade(h.port);
  await pending!.json();
  await h.server.close();
  assert.equal((await client.closed()).code, 1001);
  assert.equal((await pending!.closed()).code, 1001);
  assert.equal(h.server.port, null);
});

// ---- review fixes: nothing from a new run reaches an old run's socket; "no page" clears the picture ----

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("a new run revokes the old run's socket before any of the new run's meta or frames reach it", async () => {
  // The periodic grant check is far away: only the per-update check can protect the socket.
  await withHarness({ checkIntervalMs: 5_000 }, async (h) => {
    const client = await h.ready();
    client.send({ type: "stream", enabled: true });
    await sleep(20);
    const sink = h.streams[0].sink;
    sink.frame(frame(1));
    assert.equal((await client.json()).seq, 1);
    await client.next();
    h.viewer.track("7", "11", 2); // a new run generation takes the agent's browser
    sink.meta({ page_id: "page_9", url: "https://example.test/new-run", title: "New run", tabs: [] });
    sink.frame(frame(9));
    client.send({ type: "ack", seq: 1 });
    const next = await client.next();
    assert.deepEqual({ kind: next.kind, code: (next as { code?: number }).code }, { kind: "close", code: 4403 });
    await sleep(50);
    assert.equal(h.streams[0].closed, true, "the old run's source stopped with its last socket");
    // The new run's viewer gets its own source; the old run's cached frame is not replayed.
    h.viewer.control("authorize", { ...h.grantArgs(OTHER), generation: 2 });
    const fresh = await h.ready(OTHER);
    fresh.send({ type: "stream", enabled: true });
    await sleep(20);
    assert.equal(h.streams.length, 2);
    await fresh.nothingFor(150);
    fresh.destroy();
  });
});

test("a frame waiting for its ack is not sent once the grant is revoked", async () => {
  await withHarness({ checkIntervalMs: 5_000 }, async (h) => {
    const client = await h.ready();
    client.send({ type: "stream", enabled: true });
    await sleep(20);
    const sink = h.streams[0].sink;
    sink.frame(frame(1));
    await client.json(); await client.next();
    sink.frame(frame(2)); // waits for the ack of frame 1
    h.viewer.track("7", "11", 2);
    client.send({ type: "ack", seq: 1 });
    const next = await client.next();
    assert.deepEqual({ kind: next.kind, code: (next as { code?: number }).code }, { kind: "close", code: 4403 });
  });
});

test("a no-page meta reaches viewers and clears the picture: later viewers get no stale frame", async () => {
  await withHarness({}, async (h) => {
    const first = await h.ready();
    first.send({ type: "stream", enabled: true });
    await sleep(20);
    const sink = h.streams[0].sink;
    sink.meta({ page_id: "page_1", url: "https://example.test/", title: "Example", tabs: [{ page_id: "page_1", active: true, url: "https://example.test/", title: "Example" }] });
    sink.frame(frame(1));
    assert.equal((await first.json()).page_id, "page_1");
    assert.equal((await first.json()).type, "frame");
    await first.next();
    sink.meta({ page_id: "", url: "", title: "", tabs: [] });
    assert.deepEqual(await first.json(), { type: "meta", page_id: "", url: "", title: "", tabs: [] });
    const second = await h.ready();
    second.send({ type: "stream", enabled: true });
    assert.deepEqual(await second.json(), { type: "meta", page_id: "", url: "", title: "", tabs: [] });
    await second.nothingFor(150);
    first.destroy(); second.destroy();
  });
});
