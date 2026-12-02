import assert from "node:assert/strict";
import { test } from "node:test";
import type { ToolRegistry } from "@clero-local-agent/mcp-runtime";
import type { ControlRequestMessage, ControlResultMessage, JsonObject } from "@clero-local-agent/protocol";
import { LocalRuntimeDaemon, type LocalRuntimeDaemonOptions } from "../src/daemon.ts";
import type { DesktopBrowserViewer } from "../src/desktop-browser-viewer.ts";
import type { LoopbackViewerServer } from "../src/loopback-viewer-server.ts";
import type { LeaseManager } from "../src/lease-manager.ts";

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const auditLogger = { record() {} };
const ORIGIN = "https://app.example.test";
const TOKEN = "v".repeat(43);

type Internals = {
  handleControlRequest(message: ControlRequestMessage): Promise<ControlResultMessage>;
  capabilityPayload(): JsonObject;
  desktopViewer: DesktopBrowserViewer;
  loopbackViewer: LoopbackViewerServer | null;
  registry: ToolRegistry;
  leaseManager: LeaseManager;
};

function makeDaemon(capabilities: LocalRuntimeDaemonOptions["capabilities"] = {}, extra: Partial<LocalRuntimeDaemonOptions> = {}) {
  const daemon = new LocalRuntimeDaemon({
    wsUrl: "ws://localhost/ws/local-runtime/", token: "token", allowedDirectories: [process.cwd()],
    interactiveApprovals: false, logger, auditLogger, capabilities, ...extra
  });
  const runtime = daemon as unknown as Internals;
  runtime.desktopViewer.track("7", "11", 1);
  return { daemon, runtime };
}

function control(action: string, args: Record<string, JsonObject[string] | undefined> = {}): ControlRequestMessage {
  // JSON drops undefined fields, as the broker's messages do.
  const argumentsJson = JSON.parse(JSON.stringify({ token: TOKEN, user_id: 3, agent_id: "7", run_id: "11", generation: 1, transport: "loopback", origin: ORIGIN, ...args }));
  return { type: "control_request", request_id: `r-${action}`, action: `desktop_browser.${action}` as ControlRequestMessage["action"], arguments: argumentsJson };
}

function okResult(result: ControlResultMessage): JsonObject {
  assert.equal(result.status, "ok", JSON.stringify(result));
  return (result as { result: JsonObject }).result;
}

test("every loopback control result carries the listener port", async () => {
  const { runtime } = makeDaemon();
  try {
    const ports: number[] = [];
    for (const [action, controller] of [["authorize", "agent"], ["take_control", "user"], ["heartbeat", "user"], ["resume", "agent"], ["heartbeat", "agent"]] as const) {
      const result = okResult(await runtime.handleControlRequest(control(action)));
      assert.equal(result.controller, controller, action);
      const loopback = result.loopback as { port: number };
      assert.ok(Number.isInteger(loopback.port) && loopback.port >= 1024 && loopback.port <= 65535, `${action}: ${JSON.stringify(result)}`);
      ports.push(loopback.port);
    }
    assert.equal(new Set(ports).size, 1, "one listener while the grant lives");
    assert.equal(runtime.loopbackViewer?.port, ports[0]);
    const response = await fetch(`http://127.0.0.1:${ports[0]}/`);
    assert.equal(response.status, 404);
  } finally {
    await runtime.loopbackViewer?.close();
  }
});

test("hello and heartbeat report loopback_browser_viewer only for the managed browser with live view on", async () => {
  assert.equal(makeDaemon().runtime.capabilityPayload().loopback_browser_viewer, true);
  assert.equal(makeDaemon({ browser: { enabled: true, liveView: true } }).runtime.capabilityPayload().loopback_browser_viewer, true);
  assert.equal(makeDaemon({ browser: { enabled: true, liveView: false } }).runtime.capabilityPayload().loopback_browser_viewer, false);
  assert.equal(makeDaemon({ browser: { enabled: false } }).runtime.capabilityPayload().loopback_browser_viewer, false);
  assert.equal(makeDaemon({}, { browserProvider: "mcp-chrome", browserMcpUrl: "http://127.0.0.1:9/mcp" }).runtime.capabilityPayload().loopback_browser_viewer, false);
});

test("no listener when live view is off, for native requests, or for a stale run", async () => {
  for (const [capabilities, extra, message] of [
    [{ browser: { enabled: true, liveView: false } }, {}, control("authorize")],
    [{ browser: { enabled: false } }, {}, control("authorize")],
    [{}, { browserProvider: "mcp-chrome" as const, browserMcpUrl: "http://127.0.0.1:9/mcp" }, control("authorize")],
    [{}, {}, control("authorize", { transport: "native", origin: undefined })],
    [{}, {}, control("authorize", { transport: undefined, origin: undefined })],
    [{}, {}, control("authorize", { generation: 2 })],
    [{}, {}, control("authorize", { origin: "null" })]
  ] as const) {
    const { runtime } = makeDaemon(capabilities, extra);
    const result = await runtime.handleControlRequest(message);
    assert.equal(result.status, "error", JSON.stringify(message.arguments));
    assert.equal(runtime.loopbackViewer?.port ?? null, null);
  }
});

test("browser tools wait for and are refused during the viewer's control lease", async () => {
  const { runtime } = makeDaemon();
  try {
    okResult(await runtime.handleControlRequest(control("authorize")));
    okResult(await runtime.handleControlRequest(control("take_control")));
    const result = await runtime.registry.execute({
      type: "tool_call", request_id: "call-1", tool: "browser.list_tabs", agent_id: "7", event_run_id: "11", runtime_generation: 1, arguments: {}
    }, runtime.leaseManager);
    assert.equal(result.status, "error");
    assert.match((result as { message: string }).message, /user has browser control/);
  } finally {
    await runtime.loopbackViewer?.close();
  }
});

test("stopping the daemon closes the listener and refuses new viewers", async () => {
  const { daemon, runtime } = makeDaemon();
  const port = (okResult(await runtime.handleControlRequest(control("authorize"))).loopback as { port: number }).port;
  await daemon.stop();
  assert.equal(runtime.loopbackViewer?.port ?? null, null);
  await assert.rejects(fetch(`http://127.0.0.1:${port}/`));
  assert.equal((await runtime.handleControlRequest(control("authorize"))).status, "error");
});
