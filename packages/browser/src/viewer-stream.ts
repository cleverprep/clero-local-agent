// Live view frame source: a CDP screencast of the page an agent's browser shows.
// Self-contained (no imports): the same file is used by the Connector and by the
// Clero desktop local agent.

/** One screencast frame. width/height are the page's CSS pixel size, which pointer coordinates use. */
export type ViewerStreamFrame = { jpeg: Buffer; width: number; height: number; pageId: string };
export type ViewerStreamTab = { page_id: string; active?: boolean; url: string; title: string };
/**
 * Same field shapes as the viewer's `frame` action. NO_PAGE_META (empty page_id,
 * url and title, no tabs) means the browser shows no page: the last tab closed or
 * the browser is not open; the last picture no longer applies.
 */
export type ViewerStreamMeta = { page_id: string; url: string; title: string; tabs: ViewerStreamTab[] };
export const NO_PAGE_META: ViewerStreamMeta = Object.freeze({ page_id: "", url: "", title: "", tabs: [] }) as ViewerStreamMeta;

/** What the stream needs from a browser: the context and the page the agent works on now. */
export type ViewerStreamTarget = {
  context: any;
  page: any;
  pageId: string;
  tabs(): Promise<ViewerStreamTab[]>;
};

/**
 * Returns the current target without opening a browser or a page. `null`: no
 * browser is open right now (wait for one). `"ended"`: the browser session is
 * gone for good (the stream ends).
 */
export type ViewerStreamSource = () => ViewerStreamTarget | null | "ended";

export type ViewerStreamHandlers = {
  frame(frame: ViewerStreamFrame): void;
  meta?(meta: ViewerStreamMeta): void;
  end?(): void;
};

export type ViewerStreamOptions = {
  quality?: number;
  maxWidth?: number;
  maxHeight?: number;
  /** Chrome is acknowledged no faster than this, so it renders no more frames than this. */
  maxFps?: number;
  /** How often the active tab is re-checked (it can change without an event). */
  followMs?: number;
  metaIntervalMs?: number;
};

export type ViewerStream = { readonly closed: boolean; close(): Promise<void> };

type Attached = {
  target: ViewerStreamTarget;
  session: any | null;
  detach: () => void;
};

const DEFAULTS = { quality: 60, maxWidth: 1280, maxHeight: 1280, maxFps: 15, followMs: 250, metaIntervalMs: 1000 };

/**
 * Starts a screencast of the source's active page and follows it across tab
 * switches and closes. It only reads: it never opens a browser or a page, never
 * counts as agent activity, and holds nothing that keeps a browser open.
 */
export function startViewerStream(source: ViewerStreamSource, handlers: ViewerStreamHandlers, options: ViewerStreamOptions = {}): ViewerStream {
  const settings = { ...DEFAULTS, ...options };
  const ackGapMs = 1000 / settings.maxFps;
  let closed = false;
  let current: Attached | null = null;
  let syncing: Promise<void> | null = null;
  let resync = false;
  let lastAckAt = 0;
  let metaDirty = true;
  let lastMetaAt = 0;
  let lastMetaJson = "";
  let lastState = "";
  let metaTimer: ReturnType<typeof setTimeout> | null = null;
  let metaRunning = false;
  const ackTimers = new Set<ReturnType<typeof setTimeout>>();

  const stream: ViewerStream = {
    get closed() { return closed; },
    async close() {
      if (closed) return;
      closed = true;
      clearInterval(follow);
      if (metaTimer) clearTimeout(metaTimer);
      for (const timer of ackTimers) clearTimeout(timer);
      ackTimers.clear();
      await syncing?.catch(() => undefined);
      await detach();
    }
  };

  const end = () => {
    if (closed) return;
    void stream.close();
    handlers.end?.();
  };

  const detach = async () => {
    const attached = current;
    current = null;
    if (!attached) return;
    attached.detach();
    const session = attached.session;
    if (!session) return;
    await session.send("Page.stopScreencast").catch(() => undefined);
    await session.detach().catch(() => undefined);
  };

  const attach = async (target: ViewerStreamTarget) => {
    const attached: Attached = { target, session: null, detach: () => undefined };
    current = attached;
    const onPageClose = () => sync();
    const onNavigated = (frame: any) => { if (!frame?.parentFrame?.()) markMeta(); };
    const onNewPage = () => markMeta();
    target.page.on?.("close", onPageClose);
    target.page.on?.("framenavigated", onNavigated);
    target.page.on?.("load", onNavigated);
    target.context.on?.("page", onNewPage);
    const listeners = () => {
      target.page.off?.("close", onPageClose);
      target.page.off?.("framenavigated", onNavigated);
      target.page.off?.("load", onNavigated);
      target.context.off?.("page", onNewPage);
    };
    attached.detach = listeners;
    let session: any;
    try {
      session = await target.context.newCDPSession(target.page);
    } catch {
      // The page or browser closed meanwhile; the next check tries again.
      listeners();
      if (current === attached) current = null;
      return;
    }
    if (closed || current !== attached) {
      await session.detach().catch(() => undefined);
      return;
    }
    attached.session = session;
    // What a frame shows (measured on Chrome 158): normally the whole viewport, and
    // deviceWidth/deviceHeight say its CSS size. Under Playwright's viewport
    // emulation in headless Chrome the window's view is smaller than the emulated
    // viewport (by the 87 px of simulated browser UI), and frames show only the
    // view's top-left part, with deviceWidth/deviceHeight giving that part's size;
    // a frame can also show the whole viewport shrunk into it. So the reported size
    // follows the image's proportions: the page's own size when the image has them,
    // else the size Chrome reports. A crop is also corrected once, by growing the
    // window to the viewport (emulation keeps the page's size; only the view grows).
    let sizeKey = "";
    let pageSize: { width: number; height: number } | null = null;
    let last: { image: { width: number; height: number } | null; meta: { width: number; height: number } } | null = null;
    let cropFixed = false;
    const fixCrop = () => {
      const seen = last;
      if (cropFixed || !seen || !pageSize || !shows(seen.image, seen.meta) || shows(seen.image, pageSize)) return;
      const grow = { width: Math.max(0, pageSize.width - seen.meta.width), height: Math.max(0, pageSize.height - seen.meta.height) };
      if (grow.width + grow.height <= 2) return;
      cropFixed = true;
      void (async () => {
        const { windowId, bounds } = await session.send("Browser.getWindowForTarget");
        if (closed || current !== attached || !bounds || (bounds.windowState && bounds.windowState !== "normal")) return;
        await session.send("Browser.setWindowBounds", { windowId, bounds: { width: bounds.width + grow.width, height: bounds.height + grow.height } });
      })().catch(() => undefined);
    };
    const readPageSize = (key: string) => {
      session.send("Runtime.evaluate", { expression: "[innerWidth, innerHeight]", returnByValue: true }).then((reply: any) => {
        const value = reply?.result?.value;
        if (key === sizeKey && Array.isArray(value) && value.length === 2 && value.every((n: unknown) => Number.isFinite(n) && Number(n) > 0)) {
          pageSize = { width: Math.round(value[0]), height: Math.round(value[1]) };
          fixCrop();
        }
      }, () => undefined);
    };
    const onFrame = (event: any) => {
      if (closed || current !== attached) return;
      const metaWidth = Math.round(Number(event?.metadata?.deviceWidth) || 0);
      const metaHeight = Math.round(Number(event?.metadata?.deviceHeight) || 0);
      if (typeof event?.data === "string" && metaWidth > 0 && metaHeight > 0) {
        const jpeg = Buffer.from(event.data, "base64");
        const image = jpegSize(jpeg);
        const meta = { width: metaWidth, height: metaHeight };
        const key = `${image?.width}x${image?.height}|${metaWidth}x${metaHeight}`;
        if (key !== sizeKey) { sizeKey = key; pageSize = null; readPageSize(key); }
        last = { image, meta };
        handlers.frame({ jpeg, ...frameSize(image, meta, pageSize), pageId: target.pageId });
        markMeta();
        fixCrop();
      }
      // Pacing the acknowledgements caps how many frames Chrome renders.
      const now = Date.now();
      const due = Math.max(now, lastAckAt + ackGapMs);
      lastAckAt = due;
      const timer = setTimeout(() => {
        ackTimers.delete(timer);
        if (closed || current !== attached) return;
        session.send("Page.screencastFrameAck", { sessionId: event.sessionId }).catch(() => undefined);
      }, due - now);
      ackTimers.add(timer);
    };
    session.on("Page.screencastFrame", onFrame);
    attached.detach = () => { listeners(); session.off?.("Page.screencastFrame", onFrame); };
    try {
      await session.send("Page.startScreencast", {
        format: "jpeg", quality: settings.quality, maxWidth: settings.maxWidth, maxHeight: settings.maxHeight, everyNthFrame: 1
      });
    } catch {
      // A page that cannot be captured (closing, crashed): the next check tries again.
      if (current === attached) await detach();
      return;
    }
    markMeta();
  };

  const syncOnce = async () => {
    let target: ViewerStreamTarget | null | "ended";
    try { target = source(); } catch { target = null; }
    if (target === "ended") { end(); return; }
    if (current && (!target || target.page !== current.target.page || target.context !== current.target.context || isClosed(current.target.page))) {
      await detach();
      markMeta();
    }
    // No page at all (last tab closed, browser closed): say so at once.
    if (!target) publishNoPage();
    if (!closed && target && !current && !isClosed(target.page)) await attach(target);
    if (current) {
      // Navigations inside a page and tabs closing in the background change the meta without a frame.
      const state = `${safeUrl(current.target.page)}\n${tabCount(current.target.context)}`;
      if (state !== lastState) { lastState = state; markMeta(); }
    }
  };

  function sync(): void {
    if (closed) return;
    if (syncing) { resync = true; return; }
    syncing = (async () => {
      do {
        resync = false;
        await syncOnce().catch(() => undefined);
      } while (resync && !closed);
    })().finally(() => { syncing = null; });
  }

  function markMeta(): void {
    metaDirty = true;
    if (closed || metaTimer || metaRunning || !handlers.meta) return;
    const wait = Math.max(0, lastMetaAt + settings.metaIntervalMs - Date.now());
    metaTimer = setTimeout(() => { metaTimer = null; void sendMeta(); }, wait);
  }

  function publishNoPage(): void {
    if (closed || !handlers.meta) return;
    const json = JSON.stringify(NO_PAGE_META);
    if (json === lastMetaJson) return;
    lastMetaJson = json;
    handlers.meta({ ...NO_PAGE_META, tabs: [] });
  }

  async function sendMeta(): Promise<void> {
    const attached = current;
    if (closed || !metaDirty || !attached || !handlers.meta) return;
    metaDirty = false;
    metaRunning = true;
    lastMetaAt = Date.now();
    try {
      const page = attached.target.page;
      const [title, tabs] = await Promise.all([
        Promise.resolve().then(() => page.title()).catch(() => ""),
        attached.target.tabs().catch(() => [] as ViewerStreamTab[])
      ]);
      if (closed || current !== attached) return;
      const meta: ViewerStreamMeta = { page_id: attached.target.pageId, url: safeUrl(page), title: String(title ?? ""), tabs };
      const json = JSON.stringify(meta);
      if (json !== lastMetaJson) { lastMetaJson = json; handlers.meta(meta); }
    } finally {
      metaRunning = false;
      if (metaDirty) markMeta();
    }
  }

  const follow = setInterval(sync, settings.followMs);
  follow.unref?.();
  sync();
  return stream;
}

function isClosed(page: any): boolean {
  try { return page.isClosed?.() === true; } catch { return true; }
}

type Size = { width: number; height: number };

/** Whether an image has these proportions, within the rounding of its scaling. */
function shows(image: Size | null, size: Size): boolean {
  return !!image && Math.abs(Math.round(image.width * size.height / size.width) - image.height) <= 2
    && Math.abs(Math.round(image.height * size.width / size.height) - image.width) <= 2;
}

/** The CSS size a frame shows, so that image pixel (x, y) is CSS point (x * width / imageWidth, y * height / imageHeight). */
function frameSize(image: Size | null, meta: Size, page: Size | null): Size {
  if (page && shows(image, page)) return page;
  if (!image || shows(image, meta)) return meta;
  // Neither: the reported width with the image's proportions.
  return { width: meta.width, height: Math.round(meta.width * image.height / image.width) };
}

/** Pixel size from the JPEG's start-of-frame marker. */
function jpegSize(jpeg: Buffer): { width: number; height: number } | null {
  let index = 2;
  if (jpeg[0] !== 0xff || jpeg[1] !== 0xd8) return null;
  while (index + 9 < jpeg.length) {
    if (jpeg[index] !== 0xff) return null;
    const marker = jpeg[index + 1];
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      const height = jpeg.readUInt16BE(index + 5), width = jpeg.readUInt16BE(index + 7);
      return width > 0 && height > 0 ? { width, height } : null;
    }
    index += 2 + jpeg.readUInt16BE(index + 2);
  }
  return null;
}

function tabCount(context: any): number {
  try { return context.pages().length; } catch { return 0; }
}

function safeUrl(page: any): string {
  try { return String(page.url()); } catch { return ""; }
}
