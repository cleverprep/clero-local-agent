import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { AgentScopedManagedBrowserAdapter, ViewerStreamFrame, ViewerStreamMeta } from "@clero-local-agent/browser";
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
  browserAdapter: AgentScopedManagedBrowserAdapter;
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

test("real Chrome: after the last tab closes, navigate under the lease opens a page and the same stream shows it", async (t) => {
  const pages: Record<string, string> = {
    "/one": `<!doctype html><title>one</title><body style="background:#c00"><canvas id="c"></canvas><script>let t=0;setInterval(()=>{document.body.style.background=(++t%2)?"#c00":"#a00"},60)</script></body>`,
    "/two": `<!doctype html><title>two</title><body style="background:#00c"><script>let t=0;setInterval(()=>{document.body.style.background=(++t%2)?"#00c":"#00a"},60)</script></body>`
  };
  const server = http.createServer((request, response) => {
    const body = pages[new URL(request.url ?? "/", "http://x").pathname];
    response.writeHead(body ? 200 : 404, { "Content-Type": "text/html" });
    response.end(body ?? "");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const profile = await mkdtemp(path.join(os.tmpdir(), "clero-viewer-navigate-"));
  const { daemon, runtime } = makeDaemon({}, { browserHeadless: true, browserProfileDir: profile, browserChannel: "chrome", browserViewport: { width: 800, height: 600 } });
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  try {
    const opened = await runtime.registry.execute({
      type: "tool_call", request_id: "open-1", tool: "browser.open_url", agent_id: "7", event_run_id: "11", runtime_generation: 1, arguments: { url: `${base}/one`, settle_ms: 0 }
    }, runtime.leaseManager);
    if (opened.status === "error") return t.skip(`Chrome could not start: ${(opened as { message: string }).message.split("\n")[0]}`);
    const adapter = runtime.browserAdapter;
    const frames: Array<ViewerStreamFrame & { at: number }> = [];
    const metas: Array<ViewerStreamMeta & { at: number }> = [];
    const stream = adapter.viewerSessionStream("7", { frame: (frame) => frames.push({ ...frame, at: Date.now() }), meta: (meta) => metas.push({ ...meta, at: Date.now() }) });
    okResult(await runtime.handleControlRequest(control("authorize")));
    okResult(await runtime.handleControlRequest(control("take_control")));
    const other = "w".repeat(43);
    okResult(await runtime.handleControlRequest(control("authorize", { token: other })));
    const run = (agentId: string, action: string, args: JsonObject) => adapter.viewerSessionRequest(agentId, action, args);
    const viewerRequest = (token: string, action: string, args: JsonObject = {}) => runtime.desktopViewer.loopbackRequest(token, { action, arguments: args }, run);
    await sleep(1000);
    assert.ok(frames.some((frame) => frame.pageId === "page_1"), "page one streams");

    await viewerRequest(TOKEN, "close_tab", { page_id: "page_1" });
    await sleep(600);
    assert.deepEqual({ ...metas.at(-1), at: 0 }, { page_id: "", url: "", title: "", tabs: [], at: 0 }, "no page");

    // With no page: nothing but navigate (with the lease) opens one.
    await assert.rejects(viewerRequest(TOKEN, "frame"), /no longer open/);
    await assert.rejects(viewerRequest(TOKEN, "pointer", { kind: "click", x: 10, y: 10 }), /no longer open/);
    await assert.rejects(viewerRequest(TOKEN, "navigate", { url: "file:///etc/hosts" }), /http/);
    await assert.rejects(viewerRequest(other, "navigate", { url: `${base}/two` }), /Take control/);
    const quietFrom = Date.now();
    await sleep(600);
    assert.equal(frames.filter((frame) => frame.at >= quietFrom).length, 0, "no page was opened");
    assert.equal(metas.filter((meta) => meta.at >= quietFrom).length, 0);

    const navigatedAt = Date.now();
    const result = await viewerRequest(TOKEN, "navigate", { url: `${base}/two` });
    assert.equal(result.url, `${base}/two`);
    await sleep(1500);
    const shown = frames.filter((frame) => frame.at >= navigatedAt);
    assert.ok(shown.length >= 3, `frames flow again on the same stream (${shown.length})`);
    const newPage = String(result.page_id);
    assert.ok(shown.every((frame) => frame.pageId === newPage));
    assert.ok(metas.some((meta) => meta.at >= navigatedAt && meta.page_id === newPage && meta.url === `${base}/two` && meta.title === "two" && meta.tabs.length === 1));
    await stream.close();
  } finally {
    await runtime.loopbackViewer?.close();
    await daemon.stop();
    server.close();
    await rm(profile, { recursive: true, force: true });
  }
});
