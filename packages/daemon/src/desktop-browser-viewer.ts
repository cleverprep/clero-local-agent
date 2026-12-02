import type { JsonObject } from "@clero-local-agent/protocol";

/** "native": the Clero desktop app's own bridge. "loopback": a web page over the local loopback socket. */
export type ViewerTransport = "native" | "loopback";
/** `scope` names the run (and generation) the grant belongs to; it changes when a new run takes the browser. */
export type LoopbackViewerGrantInfo = { token: string; origin: string; agentId: string; scope: string; userId: number; expires: number };

type Grant = { token: string; userId: number; agentId: string; runId: string; generation: number; expires: number; transport: ViewerTransport; origin?: string };
/** One control lease. A new take_control after a release is a new lease, even for the same token. */
type Control = { token: string; expires: number };
/** `dirty` is the number of the last takeover the agent has not yet observed. */
type BrowserSession = { runId: string; generation: number; active: number; tail: Promise<void>; dirty?: number; takeovers: number; resetInput?: boolean; control?: Control };
type RunViewerAction = (agentId: string, action: string, args: JsonObject) => Promise<JsonObject>;

const VIEWER_ACTIONS = ["frame", "navigate", "back", "forward", "reload", "switch_tab", "close_tab", "pointer", "text", "key"];
const OBSERVING_TOOLS = ["browser.observe", "browser.get_snapshot", "browser.get_page_content", "browser.get_interactive_elements", "browser.screenshot", "browser.extract", "browser.list_tabs"];

/**
 * Authorization arrives over the authenticated broker. Pixels and input only use
 * the grant's own transport: the native bridge, or the loopback socket whose
 * handshake proves the grant's token.
 */
export class DesktopBrowserViewer {
  private readonly grants = new Map<string, Grant>();
  private readonly sessions = new Map<string, BrowserSession>();
  private readonly now: () => number;
  constructor(now = () => Date.now()) { this.now = now; }

  track(agentId: string, runId: string, generation: number): void {
    const old = this.sessions.get(agentId);
    if (old && old.runId === runId && old.generation === generation) return;
    for (const [token, grant] of this.grants) if (grant.agentId === agentId) this.grants.delete(token);
    this.sessions.set(agentId, { runId, generation, active: 0, takeovers: 0, tail: Promise.resolve() });
  }

  async agent<T>(agentId: string, runId: string, generation: number, run: () => Promise<T>, toolName = "browser.observe", resetInput?: () => Promise<unknown>): Promise<T> {
    const old = this.sessions.get(agentId);
    if (old && (old.runId !== runId || old.generation !== generation)) await old.tail;
    this.track(agentId, runId, generation);
    const session = this.sessions.get(agentId)!;
    return this.serialized(session, async () => {
      this.prune();
      if (session.control) throw new Error("The user has browser control. Inspect the page after they return control; this action was not executed.");
      const observing = OBSERVING_TOOLS.includes(toolName);
      if (session.dirty && !observing) throw new Error("The user changed the browser. Observe the page before choosing another action.");
      const unobserved = session.dirty;
      session.active++;
      try {
        if (session.resetInput) { session.resetInput = false; await resetInput?.(); }
        const result = await run();
        // Only a successful observation counts, and only for the takeovers it could have seen.
        if (observing && unobserved !== undefined && session.dirty === unobserved) session.dirty = undefined;
        return result;
      } finally { session.active--; }
    });
  }

  private serialized<T>(session: BrowserSession, run: () => Promise<T>): Promise<T> {
    const next = session.tail.then(run);
    session.tail = next.then(() => undefined, () => undefined);
    return next;
  }

  control(action: string, args: JsonObject): JsonObject {
    this.prune();
    const token = String(args.token || "");
    const agentId = String(args.agent_id || "");
    const userId = Number(args.user_id);
    const session = this.sessions.get(agentId);
    if (!/^[A-Za-z0-9_-]{32,128}$/.test(token) || !Number.isSafeInteger(userId) || userId <= 0 || !session
        || session.runId !== String(args.run_id) || session.generation !== Number(args.generation)) {
      throw new Error("This browser session is no longer available.");
    }
    // Only authorize sets the transport; later actions may restate it but never change it.
    const transport = args.transport === undefined ? undefined : args.transport === "native" || args.transport === "loopback" ? args.transport : null;
    if (transport === null) throw new Error("Unsupported viewer transport.");
    const origin = args.origin === undefined ? undefined : viewerOrigin(args.origin);
    if (action === "authorize") {
      const grantTransport = transport ?? "native";
      if (grantTransport === "loopback" && !origin) throw new Error("Invalid viewer origin.");
      const old = this.grants.get(token);
      if (old && (old.userId !== userId || old.agentId !== agentId || old.transport !== grantTransport
          || (grantTransport === "loopback" && old.origin !== origin))) throw new Error("Invalid viewer ownership.");
      if (!old && this.grants.size >= 32) throw new Error("Too many browser viewers. Close another viewer.");
      this.grants.set(token, { token, userId, agentId, runId: session.runId, generation: session.generation, expires: this.now() + 90_000,
        transport: grantTransport, ...(grantTransport === "loopback" ? { origin } : {}) });
    }
    const grant = this.requireGrant(userId, token);
    if (grant.agentId !== agentId) throw new Error("Invalid viewer scope.");
    if ((transport && transport !== grant.transport) || (origin !== undefined && origin !== grant.origin)) throw new Error("Invalid viewer scope.");
    if (action === "take_control") {
      if (session.control && session.control.token !== token) throw new Error("Another viewer has control.");
      // Taking control again while holding it keeps the same lease.
      if (session.control) session.control.expires = this.now() + 45_000;
      else session.control = { token, expires: this.now() + 45_000 };
      session.dirty = ++session.takeovers;
    } else if (action === "heartbeat") {
      if (session.control?.token === token) session.control.expires = this.now() + 45_000;
      grant.expires = this.now() + 90_000;
    } else if (action === "resume") {
      if (session.control?.token === token) { session.control = undefined; session.resetInput = true; }
    } else if (action !== "authorize") throw new Error("Unsupported viewer control action.");
    return { controller: !session.control ? "agent" : session.control.token !== token ? "other_user" : session.active ? "taking_control" : "user" };
  }

  /** Native bridge: the caller states the signed-in user. Loopback grants are refused here. */
  async request(userId: number, input: JsonObject, run: RunViewerAction): Promise<JsonObject> {
    this.prune();
    const grant = this.requireGrant(userId, String(input.token || ""), "native");
    return this.grantRequest(grant, input, run);
  }

  /** Loopback socket: the socket already proved this token; only loopback grants are accepted. */
  async loopbackRequest(token: string, input: JsonObject, run: RunViewerAction): Promise<JsonObject> {
    this.prune();
    const found = this.grants.get(token);
    if (!found || found.transport !== "loopback") throw new Error("Browser viewer authorization expired. Reconnect the viewer.");
    const grant = this.requireGrant(found.userId, token, "loopback");
    return this.grantRequest(grant, input, run);
  }

  private async grantRequest(grant: Grant, input: JsonObject, run: RunViewerAction): Promise<JsonObject> {
    const userId = grant.userId;
    const action = String(input.action || "");
    const session = this.sessions.get(grant.agentId)!;
    if (action === "detach") {
      if (session.control?.token === grant.token) { session.control = undefined; session.resetInput = true; }
      this.grants.delete(grant.token); return {};
    }
    if (!VIEWER_ACTIONS.includes(action)) throw new Error("Unsupported viewer action.");
    const args = input.arguments;
    if (args && (Array.isArray(args) || typeof args !== "object")) throw new Error("Invalid browser arguments.");
    // Input is bound to the lease held when it was sent: a release and a new take_control
    // before it runs (even with the same token) make it stale.
    const lease = session.control?.token === grant.token ? session.control : undefined;
    const execute = async () => {
      this.requireGrant(userId, grant.token, grant.transport);
      this.prune();
      if (action !== "frame" && (!lease || session.control !== lease)) throw new Error("Take control before interacting with this browser.");
      const result = await run(grant.agentId, action, (args || {}) as JsonObject);
      this.requireGrant(userId, grant.token, grant.transport);
      return result;
    };
    return action === "frame" ? execute() : this.serialized(session, execute);
  }

  /** Live loopback grants, for the loopback listener's origin, proof and expiry checks. */
  loopbackGrants(): LoopbackViewerGrantInfo[] {
    this.prune();
    const live: LoopbackViewerGrantInfo[] = [];
    for (const grant of this.grants.values()) {
      const session = this.sessions.get(grant.agentId);
      if (grant.transport !== "loopback" || !grant.origin || !session || session.runId !== grant.runId || session.generation !== grant.generation) continue;
      live.push({ token: grant.token, origin: grant.origin, agentId: grant.agentId, scope: `${grant.runId}\n${grant.generation}`, userId: grant.userId, expires: grant.expires });
    }
    return live;
  }

  /** Releases a control lease held by this grant (as detach does) but keeps the grant until it expires. */
  releaseControl(token: string): void {
    const grant = this.grants.get(token);
    const session = grant && this.sessions.get(grant.agentId);
    if (session?.control?.token === token) { session.control = undefined; session.resetInput = true; }
  }

  hasControl(agentId: string): boolean {
    this.prune();
    return !!this.sessions.get(agentId)?.control;
  }

  close(agentId: string): void {
    for (const [token, grant] of this.grants) if (grant.agentId === agentId) this.grants.delete(token);
    this.sessions.delete(agentId);
  }

  clear(): void { this.grants.clear(); this.sessions.clear(); }

  private requireGrant(userId: number, token: string, transport?: ViewerTransport): Grant {
    const grant = this.grants.get(token);
    const session = grant && this.sessions.get(grant.agentId);
    if (!grant || grant.userId !== userId || grant.expires <= this.now() || !session || session.runId !== grant.runId || session.generation !== grant.generation
        || (transport && grant.transport !== transport)) throw new Error("Browser viewer authorization expired. Reconnect the viewer.");
    return grant;
  }
  private prune(): void {
    for (const [token, grant] of this.grants) if (grant.expires <= this.now()) this.grants.delete(token);
    for (const session of this.sessions.values()) if (session.control && (session.control.expires <= this.now() || !this.grants.has(session.control.token))) { session.control = undefined; session.resetInput = true; }
  }
}

/** An exact web origin (scheme, host, optional port), as browsers send it in `Origin`. */
function viewerOrigin(value: unknown): string {
  if (typeof value !== "string" || value.length > 256) throw new Error("Invalid viewer origin.");
  let url: URL;
  try { url = new URL(value); } catch { throw new Error("Invalid viewer origin."); }
  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.origin !== value) throw new Error("Invalid viewer origin.");
  return value;
}
