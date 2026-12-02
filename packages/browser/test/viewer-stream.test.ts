import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { AgentScopedManagedBrowserAdapter, ManagedBrowserAdapter } from "../src/index.ts";
import { startViewerStream, type ViewerStreamFrame, type ViewerStreamMeta, type ViewerStreamTarget } from "../src/viewer-stream.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// ---- unit: a fake CDP session ----

class FakeSession extends EventEmitter {
  readonly sent: Array<{ method: string; params?: any; at: number }> = [];
  detached = false;
  pageSize: [number, number] | null = null;
  async send(method: string, params?: any) {
    this.sent.push({ method, params, at: Date.now() });
    if (method === "Runtime.evaluate" && this.pageSize) return { result: { value: this.pageSize } };
    if (method === "Browser.getWindowForTarget") return { windowId: 5, bounds: { width: 1440, height: 900, windowState: "normal" } };
    return {};
  }
  async detach() { this.detached = true; }
  frame(sessionId: number, width = 800, height = 600, image?: [number, number]) {
    this.emit("Page.screencastFrame", { data: (image ? jpegHeader(image[0], image[1]) : Buffer.from([0xff, 0xd8, sessionId])).toString("base64"), sessionId, metadata: { deviceWidth: width, deviceHeight: height } });
  }
}

/** The start of a JPEG: SOI and a baseline start-of-frame marker with the pixel size. */
function jpegHeader(width: number, height: number): Buffer {
  return Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 255, width >> 8, width & 255, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11]);
}

function fakeTarget(pageId: string, context: EventEmitter & { sessions: FakeSession[] }): ViewerStreamTarget {
  const page = Object.assign(new EventEmitter(), { closed: false, isClosed() { return this.closed; }, url: () => `https://example.test/${pageId}`, title: async () => pageId });
  return { context, page, pageId, tabs: async () => [{ page_id: pageId, active: true, url: `https://example.test/${pageId}`, title: pageId }] };
}

function fakeContext() {
  const context = Object.assign(new EventEmitter(), {
    sessions: [] as FakeSession[],
    pages: () => [],
    async newCDPSession() { const session = new FakeSession(); context.sessions.push(session); return session; }
  });
  return context;
}

test("unit: screencast settings, CSS size from metadata, and paced acknowledgements", async () => {
  const context = fakeContext();
  const target = fakeTarget("page_1", context);
  const frames: ViewerStreamFrame[] = [];
  const stream = startViewerStream(() => target, { frame: (frame) => frames.push(frame) });
  await sleep(30);
  const session = context.sessions[0];
  assert.deepEqual(session.sent[0], { method: "Page.startScreencast", params: { format: "jpeg", quality: 60, maxWidth: 1280, maxHeight: 1280, everyNthFrame: 1 }, at: session.sent[0].at });
  for (let id = 1; id <= 6; id++) session.frame(id, 1440, 757);
  assert.equal(frames.length, 6);
  assert.deepEqual({ width: frames[0].width, height: frames[0].height, pageId: frames[0].pageId }, { width: 1440, height: 757, pageId: "page_1" });
  assert.deepEqual([...frames[0].jpeg], [0xff, 0xd8, 1]);
  await sleep(450);
  const acks = session.sent.filter((entry) => entry.method === "Page.screencastFrameAck");
  assert.deepEqual(acks.map((ack) => ack.params.sessionId), [1, 2, 3, 4, 5, 6]);
  for (let index = 1; index < acks.length; index++) assert.ok(acks[index].at - acks[index - 1].at >= 60, "acks are at most 15 a second");
  await stream.close();
  assert.ok(session.sent.some((entry) => entry.method === "Page.stopScreencast"));
  assert.equal(session.detached, true);
});

test("unit: the reported size is what the image shows, and a cropped view is grown once", async () => {
  const context = fakeContext();
  const target = fakeTarget("page_1", context);
  const frames: ViewerStreamFrame[] = [];
  const stream = startViewerStream(() => target, { frame: (frame) => frames.push(frame) });
  await sleep(30);
  const session = context.sessions[0];
  session.pageSize = [1440, 900];
  // Headless with an emulated 1440x900 viewport: the frame shows only the top 813 CSS px.
  session.frame(1, 1440, 813, [1280, 723]);
  await sleep(20);
  session.frame(2, 1440, 813, [1280, 723]);
  assert.deepEqual(frames.map((frame) => [frame.width, frame.height]), [[1440, 813], [1440, 813]]);
  await sleep(20);
  const grow = session.sent.filter((entry) => entry.method === "Browser.setWindowBounds");
  assert.deepEqual(grow.map((entry) => entry.params), [{ windowId: 5, bounds: { width: 1440, height: 987 } }]);
  // After the window grew: the whole viewport.
  session.frame(3, 1440, 900, [1280, 800]);
  await sleep(20);
  session.frame(4, 1440, 900, [1280, 800]);
  assert.deepEqual(frames.slice(2).map((frame) => [frame.width, frame.height]), [[1440, 900], [1440, 900]]);
  // The whole viewport shrunk into a smaller frame, with a wrong reported height: the page's size.
  session.pageSize = [800, 600];
  session.frame(5, 800, 513, [684, 513]);
  assert.deepEqual([frames[4].width, frames[4].height], [800, 600], "first frame of a size: the image's proportions");
  await sleep(20);
  session.frame(6, 800, 513, [684, 513]);
  assert.deepEqual([frames[5].width, frames[5].height], [800, 600]);
  assert.equal(session.sent.filter((entry) => entry.method === "Browser.setWindowBounds").length, 1, "nothing was cropped");
  await stream.close();
});

test("unit: follows the source's target and ends when the session is gone", async () => {
  const context = fakeContext();
  const first = fakeTarget("page_1", context), second = fakeTarget("page_2", context);
  let current: ViewerStreamTarget | null | "ended" = first;
  let ended = 0;
  const metas: ViewerStreamMeta[] = [];
  const stream = startViewerStream(() => current, { frame: () => undefined, meta: (meta) => metas.push(meta), end: () => { ended++; } }, { followMs: 20, metaIntervalMs: 50 });
  await sleep(80);
  assert.equal(metas[0]?.page_id, "page_1");
  current = second;
  await sleep(150);
  assert.equal(context.sessions.length, 2);
  assert.equal(context.sessions[0].detached, true);
  assert.equal(metas.at(-1)?.page_id, "page_2");
  current = null; // the browser closed: wait without capturing
  await sleep(60);
  assert.equal(context.sessions[1].detached, true);
  assert.equal(stream.closed, false);
  current = "ended";
  await sleep(60);
  assert.equal(ended, 1);
  assert.equal(stream?.closed, true);
});

test("unit: no page at all is published at once as a no-page meta", async () => {
  const context = fakeContext();
  const target = fakeTarget("page_1", context);
  let current: ViewerStreamTarget | null = target;
  const metas: ViewerStreamMeta[] = [];
  const stream = startViewerStream(() => current, { frame: () => undefined, meta: (meta) => metas.push(meta) }, { followMs: 20, metaIntervalMs: 1000 });
  await sleep(60);
  assert.equal(metas.at(-1)?.page_id, "page_1");
  current = null; // the last tab closed
  await sleep(60); // well inside the 1 s meta interval
  assert.deepEqual(metas.at(-1), { page_id: "", url: "", title: "", tabs: [] });
  assert.equal(metas.filter((meta) => meta.page_id === "").length, 1, "sent once");
  current = target;
  await sleep(1100);
  assert.equal(metas.at(-1)?.page_id, "page_1", "a page again replaces it");
  await stream.close();
});

test("unit: with no page only navigate opens one, after checking its URL; without a session it is refused", async () => {
  const adapter = new ManagedBrowserAdapter({ userDataDir: path.join(os.tmpdir(), "clero-viewer-no-page-unused"), headless: true });
  let launches = 0;
  (adapter as any).ensureContext = async () => { launches++; throw new Error("launch attempted"); };
  const args = { x: 1, y: 1, kind: "click", text: "a", key: "a", page_id: "page_1", url: "https://example.test/" };
  for (const action of ["frame", "pointer", "text", "key", "back", "forward", "reload", "switch_tab", "close_tab"]) {
    await assert.rejects(adapter.viewerRequest(action, args), /no longer open/, action);
  }
  assert.deepEqual(await adapter.viewerRequest("reset_input", {}), {});
  await assert.rejects(adapter.viewerRequest("navigate", { url: "javascript:alert(1)" }), /http/);
  await assert.rejects(adapter.viewerRequest("navigate", {}), /url/);
  assert.equal(launches, 0, "nothing opened for any of these");
  await assert.rejects(adapter.viewerRequest("navigate", { url: "https://example.test/" }), /launch attempted/);
  assert.equal(launches, 1, "navigate opens the browser");
  const scoped = new AgentScopedManagedBrowserAdapter({ sessionFactory: () => { throw new Error("no session may be created"); } });
  await assert.rejects(scoped.viewerSessionRequest("7", "navigate", { url: "https://example.test/" }), /no longer open/);
});

// ---- a real Chrome (headless), launched by Playwright and attached over CDP ----

const pages: Record<string, string> = {
  "/anim": `<!doctype html><title>anim</title><body style="margin:0"><canvas id="c" style="width:100vw;height:100vh"></canvas><script>
    const c = document.getElementById('c'), x = c.getContext('2d'); c.width = innerWidth; c.height = innerHeight; let t = 0;
    (function f() { t++; x.fillStyle = 'hsl(' + (t * 7 % 360) + ',80%,50%)'; x.fillRect(0, 0, c.width, c.height); requestAnimationFrame(f); })();</script></body>`,
  // Black squares at known CSS points; one is in the bottom 87 px that headless emulation used to crop.
  "/marks": `<!doctype html><title>marks</title><body style="margin:0;background:#fff;overflow:hidden">
    <div style="position:fixed;left:100px;top:100px;width:40px;height:40px;background:#000"></div>
    <div style="position:fixed;left:1360px;top:840px;width:40px;height:40px;background:#000"></div>
    <div id="tick" style="position:fixed;left:700px;top:0;width:4px;height:4px;background:#888"></div>
    <script>let t = 0; setInterval(() => { document.getElementById("tick").style.opacity = (++t % 2) ? "1" : "0.6"; }, 50);</script></body>`,
  "/static": `<!doctype html><title>static</title><body style="font:16px sans-serif"><p>Nothing moves here.</p></body>`
};
let server: http.Server;
let base = "";
let profileRoot = "";
let chromeError: string | null = null;

before(async () => {
  server = http.createServer((request, response) => {
    const body = pages[new URL(request.url ?? "/", "http://x").pathname];
    response.writeHead(body ? 200 : 404, { "Content-Type": "text/html" });
    response.end(body ?? "");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  profileRoot = await mkdtemp(path.join(os.tmpdir(), "clero-viewer-stream-test-"));
  // Chrome may be missing (for example on CI): the real-browser tests then skip and say why.
  try {
    const { chromium } = await import("playwright");
    const probe = await chromium.launch({ channel: "chrome", headless: true });
    await probe.close();
  } catch (error) {
    chromeError = error instanceof Error ? error.message.split("\n")[0] : String(error);
  }
});

after(async () => {
  server?.close();
  if (profileRoot) await rm(profileRoot, { recursive: true, force: true });
});

function collector() {
  const frames: Array<ViewerStreamFrame & { at: number }> = [];
  const metas: ViewerStreamMeta[] = [];
  return {
    frames, metas,
    handlers: { frame: (frame: ViewerStreamFrame) => frames.push({ ...frame, at: Date.now() }), meta: (meta: ViewerStreamMeta) => metas.push(meta) },
    since(at: number) { return frames.filter((frame) => frame.at >= at); }
  };
}

test("real Chrome: frames arrive for a changing page, stop when it is idle, and follow tab switches", async (t) => {
  if (chromeError) return t.skip(`Chrome could not start: ${chromeError}`);
  const adapter = new ManagedBrowserAdapter({ userDataDir: path.join(profileRoot, "launched"), headless: true, browserChannel: "chrome", viewport: { width: 800, height: 600 } });
  try {
    await adapter.openUrl({ url: `${base}/anim`, settle_ms: 0 });
    const seen = collector();
    const stream = adapter.viewerStream(seen.handlers);
    await sleep(2000);
    const busy = seen.since(Date.now() - 1500);
    assert.ok(busy.length >= 8, `a changing page streams (${busy.length} frames in 1.5 s)`);
    assert.ok(busy.length <= 1.5 * 15 + 3, `capped near 15 a second (${busy.length} frames in 1.5 s)`);
    const sample = busy.at(-1)!;
    assert.deepEqual({ width: sample.width, height: sample.height, pageId: sample.pageId }, { width: 800, height: 600, pageId: "page_1" });
    assert.deepEqual([...sample.jpeg.subarray(0, 2)], [0xff, 0xd8]);
    assert.ok(seen.metas.some((meta) => meta.page_id === "page_1" && meta.url === `${base}/anim` && meta.title === "anim" && meta.tabs.length === 1));

    await adapter.openUrl({ url: `${base}/static`, settle_ms: 0 });
    await sleep(800);
    const quietFrom = Date.now();
    await sleep(1500);
    assert.ok(seen.since(quietFrom).length <= 1, `an idle page sends no frames (${seen.since(quietFrom).length})`);
    assert.ok(seen.metas.some((meta) => meta.url === `${base}/static`));

    await adapter.openUrl({ url: `${base}/anim`, new_tab: true, settle_ms: 0 });
    await sleep(1200);
    assert.ok(seen.since(Date.now() - 800).filter((frame) => frame.pageId === "page_2").length >= 4, "follows the new active tab");
    assert.ok(seen.metas.some((meta) => meta.page_id === "page_2" && meta.tabs.length === 2));

    const switchedAt = Date.now();
    await adapter.switchTab({ page_id: "page_1" });
    await sleep(800);
    const afterSwitch = seen.since(switchedAt + 400);
    assert.ok(afterSwitch.every((frame) => frame.pageId === "page_1"), "no frames from the tab left behind");
    assert.ok(seen.since(switchedAt).some((frame) => frame.pageId === "page_1"), "the switched-to tab shows at once");

    await adapter.closeTab({ page_id: "page_1" });
    const closedAt = Date.now();
    await sleep(1000);
    assert.ok(seen.since(closedAt).filter((frame) => frame.pageId === "page_2").length >= 4, "follows when the active tab closes");

    // Closing the last tab: the viewer is told there is no page.
    await adapter.closeTab({ page_id: "page_2" });
    await sleep(500);
    assert.deepEqual(seen.metas.at(-1), { page_id: "", url: "", title: "", tabs: [] });

    await stream.close();
    const stoppedAt = Date.now();
    await sleep(500);
    assert.equal(seen.since(stoppedAt).length, 0, "nothing after close");
  } finally {
    await adapter.dispose();
  }
});

test("real Chrome: headless 1440x900, the reported frame size maps page points to the right pixels", async (t) => {
  if (chromeError) return t.skip(`Chrome could not start: ${chromeError}`);
  const adapter = new ManagedBrowserAdapter({ userDataDir: path.join(profileRoot, "marks"), headless: true, browserChannel: "chrome", viewport: { width: 1440, height: 900 } });
  const { chromium } = await import("playwright");
  const decoder = await chromium.launch({ channel: "chrome", headless: true });
  try {
    await adapter.openUrl({ url: `${base}/marks`, settle_ms: 0 });
    const seen = collector();
    const stream = adapter.viewerStream(seen.handlers);
    await sleep(1500);
    await stream.close();
    const frame = seen.frames.at(-1)!;
    assert.deepEqual([frame.width, frame.height], [1440, 900], "the whole viewport is shown");
    const decodePage = await decoder.newPage();
    // Image pixel for a CSS point, through the reported size; null when outside the frame.
    const pixel = async (x: number, y: number) => decodePage.evaluate(async ({ src, x, y, width, height }) => {
      const image = new Image(); image.src = src; await image.decode();
      const canvas = document.createElement("canvas"); canvas.width = image.width; canvas.height = image.height;
      const context = canvas.getContext("2d")!; context.drawImage(image, 0, 0);
      const ix = Math.floor(x * image.width / width), iy = Math.floor(y * image.height / height);
      if (ix >= image.width || iy >= image.height) return null;
      const [r, g, b] = context.getImageData(ix, iy, 1, 1).data; return r + g + b;
    }, { src: `data:image/jpeg;base64,${frame.jpeg.toString("base64")}`, x, y, width: frame.width, height: frame.height });
    for (const [x, y] of [[120, 120], [1380, 860], [1365, 845], [1395, 875]]) {
      const value = await pixel(x, y);
      assert.ok(value !== null && value < 150, `CSS (${x}, ${y}) is black in the frame (got ${value})`);
    }
    for (const [x, y] of [[720, 450], [1380, 820], [1380, 895], [160, 120]]) {
      const value = await pixel(x, y);
      assert.ok(value !== null && value > 600, `CSS (${x}, ${y}) is white in the frame (got ${value})`);
    }
  } finally {
    await decoder.close();
    await adapter.dispose();
  }
});

test("real Chrome: a browser attached with connectOverCDP streams too", async (t) => {
  if (chromeError) return t.skip(`Chrome could not start: ${chromeError}`);
  const profile = path.join(profileRoot, "attached");
  const owner = new ManagedBrowserAdapter({ userDataDir: profile, headless: true, browserChannel: "chrome", viewport: { width: 640, height: 480 } });
  const attached = new ManagedBrowserAdapter({ userDataDir: profile, headless: true, browserChannel: "chrome", viewport: { width: 640, height: 480 } });
  try {
    await owner.openUrl({ url: `${base}/anim`, settle_ms: 0 });
    // The second adapter finds the open profile's debugging port and attaches over CDP.
    const tabs = await attached.listTabs({});
    assert.equal((tabs.pages as unknown[]).length, 1);
    const seen = collector();
    const stream = attached.viewerStream(seen.handlers);
    await sleep(1500);
    assert.ok(seen.frames.length >= 5, `frames over CDP attach (${seen.frames.length})`);
    assert.equal(seen.frames[0].width, 640);
    await stream.close();
  } finally {
    await attached.dispose();
    await owner.dispose();
  }
});

test("real Chrome: an agent's stream does not keep its browser open and ends with the session", async (t) => {
  if (chromeError) return t.skip(`Chrome could not start: ${chromeError}`);
  const adapter = new AgentScopedManagedBrowserAdapter({ userDataDir: path.join(profileRoot, "agents"), headless: true, browserChannel: "chrome", viewport: { width: 800, height: 600 } });
  let ended = 0;
  const seen = collector();
  let stream: ReturnType<AgentScopedManagedBrowserAdapter["viewerSessionStream"]> | null = null;
  try {
    await adapter.openUrl({ url: `${base}/anim`, settle_ms: 0 }, { requestId: "r1", agentId: "7" });
    stream = adapter.viewerSessionStream("7", { ...seen.handlers, end: () => { ended++; } });
    await sleep(1200);
    assert.ok(seen.frames.length >= 4, `the agent's browser streams (${seen.frames.length})`);
    assert.equal(seen.frames.at(-1)?.pageId, "page_1");
    await assert.rejects(adapter.viewerSessionRequest("8", "frame", {}), /no longer open/);
  } finally {
    await adapter.dispose();
  }
  await sleep(500);
  assert.equal(ended, 1, "the stream ends once the session is gone");
  assert.equal(stream?.closed, true);
});
