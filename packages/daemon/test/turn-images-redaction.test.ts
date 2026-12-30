import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { ConsoleAuditLogger } from "../src/audit-log.ts";
import { RuntimeWebSocketClient } from "../src/websocket-client.ts";

// Bytes of a PNG (magic number plus a marker) as a coding turn would carry them.
const PNG_BASE64 = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from("IMAGE-BYTES-MUST-NOT-BE-LOGGED-".repeat(8))
]).toString("base64");

const PNG_BYTES = Buffer.from(PNG_BASE64, "base64").length;

const startTaskArguments = {
  prompt: "what is on the screenshot?",
  images: [{ name: "shot.png", mime_type: "image/png", data_base64: PNG_BASE64 }]
};

test("the audit log keeps only name, type and size of a turn's images", (t) => {
  const lines: string[] = [];
  t.mock.method(console, "log", (line: string) => lines.push(line));
  new ConsoleAuditLogger().record({
    at: new Date().toISOString(),
    event: "tool_call",
    tool: "coding_agent.start_task",
    metadata: startTaskArguments,
    result: { status: "ok", result: { images: [{ name: "shot.png", mime_type: "image/png", bytes: PNG_BYTES }] } }
  });
  assert.equal(lines.length, 1);
  assert.equal(lines[0]!.includes(PNG_BASE64.slice(20, 80)), false);
  const audit = JSON.parse(lines[0]!).audit;
  assert.deepEqual(audit.metadata.images, [{ name: "shot.png", mime_type: "image/png", bytes: PNG_BYTES }]);
  assert.deepEqual(audit.result.result.images, [{ name: "shot.png", mime_type: "image/png", bytes: PNG_BYTES }]);
  assert.equal(audit.metadata.prompt, "what is on the screenshot?");
});

/** Feeds raw websocket frames to a client and returns what it logged and emitted. */
function receiveFrames(t: TestContext, frames: string[]): { logged: unknown[]; received: unknown[] } {
  type Listener = (event: any) => void;
  class FakeWebSocket {
    static readonly OPEN = 1;
    static last: FakeWebSocket | null = null;
    readonly listeners = new Map<string, Listener[]>();
    readyState = FakeWebSocket.OPEN;
    constructor() {
      FakeWebSocket.last = this;
    }
    send(): void {}
    close(): void {
      this.readyState = 3;
    }
    addEventListener(type: string, listener: Listener): void {
      this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
    }
    emit(type: string, event: any): void {
      for (const listener of this.listeners.get(type) ?? []) listener(event);
    }
  }
  const originalWebSocket = globalThis.WebSocket;
  globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
  t.after(() => {
    globalThis.WebSocket = originalWebSocket;
  });
  const logged: unknown[] = [];
  const logger = { debug() {}, info: (_message: string, metadata?: unknown) => logged.push(metadata), warn: (_message: string, metadata?: unknown) => logged.push(metadata), error() {} };
  const client = new RuntimeWebSocketClient({ url: "wss://example.test/ws/local-runtime/", token: "t", logger });
  const received: unknown[] = [];
  client.on("message", (message) => received.push(message));
  void client.start();
  t.after(() => client.stop());
  for (const data of frames) FakeWebSocket.last!.emit("message", { data });
  return { logged, received };
}

test("the inbound websocket log never contains a turn's image bytes", (t) => {
  const { logged, received } = receiveFrames(t, [
    JSON.stringify({ type: "tool_call", request_id: "r", tool: "coding_agent.start_task", arguments: startTaskArguments })
  ]);
  const text = JSON.stringify(logged);
  assert.match(text, /shot\.png/);
  assert.equal(text.includes(PNG_BASE64.slice(20, 80)), false);
  assert.match(text, /"bytes":\d+/);
  // The daemon itself still gets the bytes.
  assert.equal(JSON.stringify(received).includes(PNG_BASE64), true);
});

test("the inbound websocket log never contains image bytes of arguments sent as a JSON string", (t) => {
  const encoded = JSON.stringify(startTaskArguments);
  const { logged, received } = receiveFrames(t, [
    JSON.stringify({ type: "tool_call", request_id: "r1", tool: "coding_agent.start_task", arguments: encoded }),
    JSON.stringify({ type: "tool_call", request_id: "r2", tool: "coding_agent.start_task", input: { arguments: encoded } }),
    JSON.stringify({ type: "tool_call", request_id: "r3", tool: "coding_agent.start_task", params: encoded })
  ]);
  assert.equal(logged.length >= 3, true);
  const text = JSON.stringify(logged);
  assert.equal(text.includes(PNG_BASE64.slice(20, 80)), false);
  assert.equal(text.match(/shot\.png/g)?.length, 3);
  assert.match(text, /\\"bytes\\":\d+/);
  // The daemon itself still gets the bytes.
  assert.equal(received.length, 3);
  assert.equal(JSON.stringify(received).split(PNG_BASE64).length - 1, 3);
});

test("the inbound websocket log has only the name of a request about skills", (t) => {
  const request = { type: "control_request", request_id: "SECRET-NAME", action: "harness_skills.compare", arguments: { owner_id: 7, after: { package: { files: [{ path: "SKILL.md", text: "TEXT-OF-A-SKILL" }] } } } };
  // One that is no valid request either.
  const { logged, received } = receiveFrames(t, [JSON.stringify(request), JSON.stringify({ ...request, arguments: "TEXT-OF-A-SKILL" })]);
  assert.deepEqual(logged.map((entry: any) => entry.inbound).filter(Boolean), Array(2).fill({ type: "control_request", action: "harness_skills.compare" }));
  assert.equal(received.length, 2);
});

test("m: whatever is shaped like something about skills, and what cannot be read, brings no name and no text into the log", (t) => {
  const inside = { owner_id: 7, name: "SECRET-NAME", package: { files: [{ path: "SKILL.md", text: "SECRET-TEXT" }] } };
  const frames = [
    { type: "tool_call", request_id: "lrt_control_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", tool: "harness_skills.apply", arguments: inside },
    { type: "tool_call", request_id: "SECRET-NAME", tool: "harness_skills.apply", arguments: inside },
    { type: "tool_call", request_id: "SECRET-NAME is no id", tool: "Harness-Skills.SECRET-NAME", input: inside },
    { type: "control_request", request_id: 5, action: "harness_skills.SECRET-NAME", arguments: inside },
    { type: "harness_skills.SECRET-NAME", ...inside },
    { type: "SECRET-NAME", action: "harness_skills.apply", ...inside }
  ].map(frame => JSON.stringify(frame));
  // Node.js quotes the beginning of what it cannot read.
  const { logged, received } = receiveFrames(t, [...frames, `SECRET-TEXT ${frames[0]}`, `{"action":"harness_skills.apply","name":"SECRET-NAME`]);
  assert.equal(received.length, 6);
  assert.deepEqual(JSON.stringify(logged).match(/SECRET[^"]*/g), null);
  assert.deepEqual((logged as any[]).map(entry => entry?.inbound?.request_id).filter(Boolean), ["lrt_control_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"]);
});
