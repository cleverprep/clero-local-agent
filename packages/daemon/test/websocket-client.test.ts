import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import type { RuntimeMessage } from "@clero-local-agent/protocol";
import { RuntimeWebSocketClient } from "../src/websocket-client.ts";

const logger = {
  debug() {},
  info() {},
  warn() {},
  error() {}
};

type Listener = (event: any) => void;

class FakeWebSocket {
  static readonly OPEN = 1;
  static instances: FakeWebSocket[] = [];

  readonly listeners = new Map<string, Listener[]>();
  readonly sent: string[] = [];
  readonly url: string;
  readyState = FakeWebSocket.OPEN;

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = 3;
  }

  addEventListener(type: string, listener: Listener): void {
    const listeners = this.listeners.get(type) ?? [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  emit(type: string, event: any = {}): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event);
    }
  }
}

test("uses URL token authentication without sending a legacy auth message", async (t) => {
  const originalWebSocket = globalThis.WebSocket;
  FakeWebSocket.instances = [];
  globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
  t.after(() => {
    globalThis.WebSocket = originalWebSocket;
  });

  const client = new RuntimeWebSocketClient({
    url: "wss://clero.so/ws/local-runtime/",
    token: "clrt_test",
    logger
  });

  await client.start();
  const socket = FakeWebSocket.instances[0];
  assert.ok(socket);
  assert.equal(socket.url, "wss://clero.so/ws/local-runtime/?token=clrt_test");

  socket.emit("open");
  assert.deepEqual(socket.sent, []);

  let opened = false;
  client.on("open", () => {
    opened = true;
  });
  socket.emit("message", { data: JSON.stringify({ type: "connected", connection_id: 1 }) });
  assert.equal(opened, true);

  const heartbeat = { type: "heartbeat", capabilities: { tools: [] } } as RuntimeMessage;
  client.send(heartbeat);
  assert.deepEqual(socket.sent, [JSON.stringify(heartbeat)]);

  await client.stop();
});

test("reconnects when the active websocket errors without a close event", async (t) => {
  const originalWebSocket = globalThis.WebSocket;
  FakeWebSocket.instances = [];
  globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
  t.after(() => {
    globalThis.WebSocket = originalWebSocket;
  });

  const client = new RuntimeWebSocketClient({
    url: "wss://clero.so/ws/local-runtime/",
    token: "clrt_test",
    reconnectDelayMs: 1,
    logger
  });

  let closeEvents = 0;
  client.on("close", () => {
    closeEvents += 1;
  });

  await client.start();
  const firstSocket = FakeWebSocket.instances[0];
  assert.ok(firstSocket);

  firstSocket.emit("error", { message: "Received network error or non-101 status code." });
  await delay(10);

  assert.equal(closeEvents, 1);
  assert.equal(firstSocket.readyState, 3);
  assert.equal(FakeWebSocket.instances.length, 2);
  assert.equal(FakeWebSocket.instances[1]?.url, "wss://clero.so/ws/local-runtime/?token=clrt_test");

  await client.stop();
});

function setup(t: TestContext) {
  const originalWebSocket = globalThis.WebSocket;
  FakeWebSocket.instances = [];
  globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
  const client = new RuntimeWebSocketClient({ url: "wss://clero.so/ws/local-runtime/", token: "clrt_test", reconnectDelayMs: 20, logger });
  const events: unknown[] = [];
  for (const name of ["open", "close"]) client.on(name, () => events.push(name));
  client.on("message", (message: any) => events.push(message.type));
  t.after(async () => {
    await client.stop();
    globalThis.WebSocket = originalWebSocket;
  });
  const say = (socket: FakeWebSocket, type: string) => socket.emit("message", { data: JSON.stringify({ type }) });
  const sockets = FakeWebSocket.instances;
  return { client, events, say, sockets };
}
const heartbeat = { type: "heartbeat", capabilities: { tools: [] } } as RuntimeMessage;

test("a replaced websocket is not heard any more", async (t) => {
  const { client, events, say, sockets } = setup(t);
  await client.start();
  const first = sockets[0]!;
  say(first, "connected");
  client.reconnect();
  assert.deepEqual(events.splice(0), ["open", "connected", "close"]);
  // Between the two connections, and once the new one is there but not authenticated.
  const late = () => {
    first.emit("open");
    say(first, "auth_ack");
    say(first, "control_request");
    first.emit("error", {});
    first.emit("close", {});
    assert.deepEqual(events, []);
    assert.throws(() => client.send(heartbeat), /not connected/);
  };
  late();
  await delay(40);
  assert.equal(sockets.length, 2);
  late();
  say(sockets[1]!, "connected");
  assert.deepEqual(events.splice(0), ["open", "connected"]);
  say(first, "control_request");
  first.emit("close", {});
  assert.deepEqual(events, []);
  client.send(heartbeat);
  assert.deepEqual([first.sent.length, sockets[1]!.sent.length], [0, 1]);
  await delay(40);
  assert.equal(sockets.length, 2);
});

test("a stopped client hears nothing, and no reconnect brings it back or opens a second websocket", async (t) => {
  const { client, events, say, sockets } = setup(t);
  await client.start();
  await client.start();
  assert.equal(sockets.length, 1, "one connection at a time");
  say(sockets[0]!, "connected");
  events.length = 0;
  await client.stop();
  say(sockets[0]!, "connected");
  say(sockets[0]!, "control_request");
  sockets[0]!.emit("close", {});
  assert.deepEqual(events, []);

  await client.start();
  sockets[1]!.emit("close", {});
  await client.stop();
  await delay(40);
  assert.equal(sockets.length, 2, "the reconnect that was waiting is given up");

  await client.start();
  client.reconnect();
  client.reconnect();
  await client.start();
  await delay(60);
  assert.equal(sockets.length, 4, "started again before the reconnect: one more, not two");
});
