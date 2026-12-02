// Loopback live-view listener: a minimal WebSocket server (RFC 6455) on
// 127.0.0.1 that lets the owner's Clero web page watch, and with the control
// lease drive, the agent's local browser. It exists only while a loopback viewer
// grant is live. Self-contained: Node built-ins and protocol types only, so the
// Connector and the Clero desktop local agent share this file unchanged.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import type { JsonObject, JsonValue } from "@clero-local-agent/protocol";

/**
 * A live loopback grant: its token is the shared secret the page proves. `scope`
 * names the run it belongs to; a socket only ever receives data while its grant
 * is still live with the same scope.
 */
export type LoopbackViewerGrant = { token: string; origin: string; agentId: string; scope: string };
export type LoopbackViewerFrame = { jpeg: Buffer; width: number; height: number; pageId: string };
/** `page_id: ""` (with empty url and title and no tabs) means the browser shows no page. */
export type LoopbackViewerMeta = { page_id: string; url: string; title: string; tabs: unknown[] };
export type LoopbackViewerStreamSink = {
  frame(frame: LoopbackViewerFrame): void;
  meta(meta: LoopbackViewerMeta): void;
  /** The agent's browser session is gone. */
  end(): void;
};
export type LoopbackViewerHost = {
  /** Live loopback grants only. */
  grants(): LoopbackViewerGrant[];
  /** Runs a viewer action for the grant (control lease rules apply there). */
  request(token: string, action: string, args: JsonObject): Promise<JsonObject>;
  /** The grant's last socket closed: release a control lease it holds, keep the grant. */
  releaseControl(token: string): void;
  /** Starts the agent's frame source; one per agent, shared by every socket that streams it. */
  stream(agentId: string, sink: LoopbackViewerStreamSink): { close(): unknown };
};
export type LoopbackViewerServerOptions = {
  host: LoopbackViewerHost;
  authTimeoutMs?: number;
  ackTimeoutMs?: number;
  maxFps?: number;
  /** How often grants are re-checked for expiry (at most 5 s). */
  checkIntervalMs?: number;
  maxSockets?: number;
  maxSocketsPerGrant?: number;
  maxMessageBytes?: number;
  /** Bytes queued on a socket above which frames wait for it to drain. */
  maxBufferedBytes?: number;
  closeGraceMs?: number;
  log?: (message: string, fields?: Record<string, unknown>) => void;
};

export const LOOPBACK_VIEWER_CLOSE = {
  invalidMessage: 4400,
  unauthorized: 4401,
  expired: 4403,
  tooMany: 4429,
  goingAway: 1001
} as const;

const PROOF_PREFIX = "clero-viewer-v1";
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const NONCE = /^[A-Za-z0-9_-]{43}$/;
const MAX_PENDING_REQUESTS = 8;

type Conn = {
  socket: Socket;
  origin: string;
  serverNonce: string;
  state: "auth" | "ready" | "closing";
  buffer: Buffer;
  grant: LoopbackViewerGrant | null;
  authTimer: ReturnType<typeof setTimeout> | null;
  closeTimer: ReturnType<typeof setTimeout> | null;
  pendingRequests: number;
  streaming: boolean;
  seq: number;
  pending: LoopbackViewerFrame | null;
  unacked: { seq: number; at: number } | null;
  lastSentAt: number;
  frameTimer: ReturnType<typeof setTimeout> | null;
};

/** One frame source per agent and run: cached frames never cross from one run to another. */
type AgentStream = {
  key: string;
  agentId: string;
  conns: Set<Conn>;
  handle: { close(): unknown } | null;
  lastFrame: LoopbackViewerFrame | null;
  lastMeta: LoopbackViewerMeta | null;
};

export class LoopbackViewerServer {
  private readonly host: LoopbackViewerHost;
  private readonly authTimeoutMs: number;
  private readonly ackTimeoutMs: number;
  private readonly frameGapMs: number;
  private readonly checkIntervalMs: number;
  private readonly maxSockets: number;
  private readonly maxSocketsPerGrant: number;
  private readonly maxMessageBytes: number;
  private readonly maxBufferedBytes: number;
  private readonly closeGraceMs: number;
  private readonly log: (message: string, fields?: Record<string, unknown>) => void;
  private server: Server | null = null;
  private opening: Promise<number> | null = null;
  private listeningPort: number | null = null;
  private checkTimer: ReturnType<typeof setInterval> | null = null;
  private readonly conns = new Set<Conn>();
  private readonly streams = new Map<string, AgentStream>();
  private readonly closing = new Set<Promise<void>>();

  constructor(options: LoopbackViewerServerOptions) {
    this.host = options.host;
    this.authTimeoutMs = options.authTimeoutMs ?? 5_000;
    this.ackTimeoutMs = options.ackTimeoutMs ?? 5_000;
    this.frameGapMs = 1000 / (options.maxFps ?? 15);
    this.checkIntervalMs = Math.min(options.checkIntervalMs ?? 1_000, 5_000);
    this.maxSockets = options.maxSockets ?? 8;
    this.maxSocketsPerGrant = options.maxSocketsPerGrant ?? 2;
    this.maxMessageBytes = options.maxMessageBytes ?? 16 * 1024;
    this.maxBufferedBytes = options.maxBufferedBytes ?? 4 * 1024 * 1024;
    this.closeGraceMs = options.closeGraceMs ?? 1_000;
    this.log = options.log ?? (() => undefined);
  }

  /** The port while listening, else null. */
  get port(): number | null { return this.listeningPort; }

  /** Opens the listener if needed and returns its port. */
  open(): Promise<number> {
    if (this.server && this.listeningPort !== null) return Promise.resolve(this.listeningPort);
    this.opening ??= this.listen().finally(() => { this.opening = null; });
    return this.opening;
  }

  /** Closes sockets whose grant ended, and the listener once no live grant remains. */
  refresh(): void {
    if (!this.server) return;
    const grants = this.liveGrants();
    const live = liveScopes(grants);
    for (const conn of this.conns) {
      if (conn.state === "ready") this.stillLive(conn, live);
    }
    if (grants.length === 0) void this.shutdown();
  }

  /** Closes every socket (1001) and the listener. */
  async close(): Promise<void> {
    await this.shutdown();
    await Promise.all([...this.closing]);
  }

  private async listen(): Promise<number> {
    const server = createServer((request: IncomingMessage, response: ServerResponse) => {
      // No plain HTTP endpoint at all.
      response.writeHead(404, { "Content-Length": "0", Connection: "close" });
      response.end();
    });
    server.headersTimeout = 5_000;
    server.requestTimeout = 5_000;
    server.keepAliveTimeout = 1_000;
    server.maxHeadersCount = 64;
    server.maxConnections = this.maxSockets + 8;
    server.on("upgrade", (request: IncomingMessage, socket: Socket, head: Buffer) => this.upgrade(server, request, socket, head));
    server.on("clientError", (_error: Error, socket: Socket) => socket.destroy());
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen({ host: "127.0.0.1", port: 0, exclusive: true }, () => { server.off("error", reject); resolve(); });
    });
    server.on("error", (error: Error) => this.log("loopback viewer listener error", { error: error.message }));
    const address = server.address();
    if (!address || typeof address === "string") {
      server.close();
      throw new Error("The live view listener could not open.");
    }
    this.server = server;
    this.listeningPort = address.port;
    this.checkTimer = setInterval(() => this.refresh(), this.checkIntervalMs);
    this.checkTimer.unref?.();
    this.log("loopback viewer listener opened", { port: address.port });
    return address.port;
  }

  private async shutdown(): Promise<void> {
    const server = this.server;
    if (!server) return;
    this.server = null;
    this.listeningPort = null;
    if (this.checkTimer) clearInterval(this.checkTimer);
    this.checkTimer = null;
    for (const conn of [...this.conns]) this.closeConn(conn, LOOPBACK_VIEWER_CLOSE.goingAway, "Live view closed.");
    for (const stream of [...this.streams.values()]) this.stopStream(stream);
    const closed = new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, this.closeGraceMs + 500);
      timer.unref?.();
      server.close(() => { clearTimeout(timer); resolve(); });
      server.closeIdleConnections?.();
    });
    this.closing.add(closed);
    try { await closed; } finally { this.closing.delete(closed); }
    this.log("loopback viewer listener closed");
  }

  private liveGrants(): LoopbackViewerGrant[] {
    try { return this.host.grants(); } catch { return []; }
  }

  /** Closes (4403) a socket whose grant was revoked, expired or moved to another run. */
  private stillLive(conn: Conn, live: Map<string, string> = liveScopes(this.liveGrants())): boolean {
    if (conn.state !== "ready" || !conn.grant) return false;
    if (live.get(conn.grant.token) === conn.grant.scope) return true;
    this.closeConn(conn, LOOPBACK_VIEWER_CLOSE.expired, "Viewer authorization expired.");
    return false;
  }

  private upgrade(server: Server, request: IncomingMessage, socket: Socket, head: Buffer): void {
    socket.on("error", () => socket.destroy());
    const reject = (status: number, text: string) => {
      socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      setTimeout(() => socket.destroy(), 1_000).unref?.();
    };
    if (this.server !== server || this.listeningPort === null) return reject(503, "Service Unavailable");
    if (request.method !== "GET" || request.url !== "/viewer") return reject(404, "Not Found");
    const upgrade = String(request.headers.upgrade || "").toLowerCase();
    const connection = String(request.headers.connection || "").toLowerCase().split(",").map((part) => part.trim());
    const key = request.headers["sec-websocket-key"];
    if (upgrade !== "websocket" || !connection.includes("upgrade") || request.headers["sec-websocket-version"] !== "13"
        || typeof key !== "string" || Buffer.from(key, "base64").length !== 16) return reject(400, "Bad Request");
    if (request.headers.host !== `127.0.0.1:${this.listeningPort}`) return reject(403, "Forbidden");
    const origin = request.headers.origin;
    if (typeof origin !== "string" || !this.liveGrants().some((grant) => grant.origin === origin)) return reject(403, "Forbidden");

    const accept = createHash("sha1").update(key + WS_GUID).digest("base64");
    socket.setNoDelay(true);
    socket.setTimeout(0);
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const conn: Conn = {
      socket, origin, serverNonce: randomBytes(32).toString("base64url"), state: "auth", buffer: Buffer.alloc(0), grant: null,
      authTimer: null, closeTimer: null, pendingRequests: 0, streaming: false, seq: 0, pending: null, unacked: null, lastSentAt: 0, frameTimer: null
    };
    this.conns.add(conn);
    socket.on("close", () => this.dropConn(conn));
    // The peer half-closed: finish closing our side too (HTTP server sockets allow half-open).
    socket.on("end", () => socket.end());
    socket.on("drain", () => this.pump(conn));
    socket.on("data", (chunk: Buffer) => this.receive(conn, chunk));
    if (this.conns.size > this.maxSockets) {
      this.closeConn(conn, LOOPBACK_VIEWER_CLOSE.tooMany, "Too many live views.");
      return;
    }
    conn.authTimer = setTimeout(() => this.closeConn(conn, LOOPBACK_VIEWER_CLOSE.unauthorized, "Authentication timed out."), this.authTimeoutMs);
    conn.authTimer.unref?.();
    this.sendJson(conn, { type: "hello", version: 1, nonce: conn.serverNonce });
    if (head.length) this.receive(conn, head);
  }

  // ---- inbound frames (client frames are masked; RFC 6455 section 5.2) ----

  private receive(conn: Conn, chunk: Buffer): void {
    if (conn.state === "closing" && !conn.closeTimer) return;
    conn.buffer = conn.buffer.length ? Buffer.concat([conn.buffer, chunk]) : chunk;
    while (conn.buffer.length >= 2 && this.conns.has(conn)) {
      const first = conn.buffer[0], second = conn.buffer[1];
      const fin = (first & 0x80) !== 0, rsv = first & 0x70, opcode = first & 0x0f;
      const masked = (second & 0x80) !== 0;
      let length = second & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (conn.buffer.length < 4) return;
        length = conn.buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (conn.buffer.length < 10) return;
        const high = conn.buffer.readUInt32BE(2), low = conn.buffer.readUInt32BE(6);
        if (high > 0x1fffff) return this.protocolError(conn, "Message too large.");
        length = high * 0x1_0000_0000 + low;
        offset = 10;
      }
      const control = opcode >= 0x8;
      if (rsv || !masked || !fin || opcode === 0x0) return this.protocolError(conn, fin ? "Invalid frame." : "Fragmented messages are not accepted.");
      if (![0x1, 0x2, 0x8, 0x9, 0xa].includes(opcode)) return this.protocolError(conn, "Invalid frame.");
      if ((control && length > 125) || length > this.maxMessageBytes) return this.protocolError(conn, "Message too large.");
      if (conn.buffer.length < offset + 4 + length) return;
      const mask = conn.buffer.subarray(offset, offset + 4);
      const payload = Buffer.from(conn.buffer.subarray(offset + 4, offset + 4 + length));
      for (let index = 0; index < payload.length; index++) payload[index] ^= mask[index & 3];
      conn.buffer = conn.buffer.subarray(offset + 4 + length);
      if (opcode === 0x8) { this.receivedClose(conn, payload); return; }
      if (conn.state === "closing") continue;
      if (opcode === 0x9) { this.sendFrame(conn, 0xa, payload); continue; }
      if (opcode === 0xa) continue;
      if (opcode === 0x2) return this.protocolError(conn, "Binary messages are not accepted.");
      let message: unknown;
      try { message = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(payload)); }
      catch { return this.protocolError(conn, "Invalid message."); }
      this.handleMessage(conn, message);
    }
  }

  private protocolError(conn: Conn, reason: string): void {
    conn.buffer = Buffer.alloc(0);
    this.closeConn(conn, LOOPBACK_VIEWER_CLOSE.invalidMessage, reason);
  }

  private receivedClose(conn: Conn, payload: Buffer): void {
    conn.buffer = Buffer.alloc(0);
    if (conn.state === "closing") {
      // Our close was answered: the handshake is complete.
      conn.socket.end();
      return;
    }
    const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
    this.closeConn(conn, validCloseCode(code) ? code : 1000, "");
    conn.socket.end();
  }

  // ---- messages ----

  private handleMessage(conn: Conn, message: unknown): void {
    if (!isObject(message) || typeof message.type !== "string") return this.protocolError(conn, "Invalid message.");
    if (conn.state === "auth") {
      if (message.type !== "auth") return this.closeConn(conn, LOOPBACK_VIEWER_CLOSE.unauthorized, "Authenticate first.");
      return this.authenticate(conn, message);
    }
    if (message.type === "request") return this.request(conn, message);
    if (message.type === "stream") {
      if (typeof message.enabled !== "boolean") return this.protocolError(conn, "Invalid message.");
      return message.enabled ? this.startStreaming(conn) : this.stopStreaming(conn);
    }
    if (message.type === "ack") {
      if (!Number.isSafeInteger(message.seq)) return this.protocolError(conn, "Invalid message.");
      if (conn.unacked && conn.unacked.seq === message.seq) { conn.unacked = null; this.pump(conn); }
      return;
    }
    this.protocolError(conn, "Invalid message.");
  }

  private authenticate(conn: Conn, message: Record<string, unknown>): void {
    const clientNonce = message.nonce, proof = message.proof;
    if (typeof clientNonce !== "string" || !NONCE.test(clientNonce) || typeof proof !== "string" || proof.length > 64) {
      return this.closeConn(conn, LOOPBACK_VIEWER_CLOSE.unauthorized, "Authentication failed.");
    }
    const given = Buffer.from(proof, "base64url");
    let matched: LoopbackViewerGrant | null = null;
    // Every candidate is compared in constant time; none is skipped once one matches.
    for (const grant of this.liveGrants()) {
      if (grant.origin !== conn.origin) continue;
      const expected = hmac(grant.token, `${PROOF_PREFIX}|client|${conn.serverNonce}|${clientNonce}|${grant.origin}`);
      if (given.length === expected.length && timingSafeEqual(given, expected) && !matched) matched = grant;
    }
    if (!matched) return this.closeConn(conn, LOOPBACK_VIEWER_CLOSE.unauthorized, "Authentication failed.");
    if (conn.authTimer) clearTimeout(conn.authTimer);
    conn.authTimer = null;
    const token = matched.token;
    const sockets = [...this.conns].filter((other) => other.state === "ready" && other.grant?.token === token).length;
    if (sockets >= this.maxSocketsPerGrant) return this.closeConn(conn, LOOPBACK_VIEWER_CLOSE.tooMany, "Too many live views for this viewer.");
    conn.grant = { token, origin: matched.origin, agentId: matched.agentId, scope: matched.scope };
    conn.state = "ready";
    this.sendJson(conn, { type: "ready", proof: hmac(token, `${PROOF_PREFIX}|server|${conn.serverNonce}|${clientNonce}`).toString("base64url") });
  }

  private request(conn: Conn, message: Record<string, unknown>): void {
    const id = message.id, action = message.action, args = message.arguments;
    if (!Number.isSafeInteger(id) || typeof action !== "string" || action.length > 32 || (args !== undefined && !isObject(args))) {
      return this.protocolError(conn, "Invalid message.");
    }
    if (conn.pendingRequests >= MAX_PENDING_REQUESTS) {
      this.sendJson(conn, { type: "error", id: id as number, message: "Too many requests in progress." });
      return;
    }
    const grant = conn.grant!;
    conn.pendingRequests++;
    Promise.resolve()
      .then(() => this.host.request(grant.token, action, (args ?? {}) as JsonObject))
      .then(
        (result) => { if (conn.state === "ready") this.sendJson(conn, { type: "result", id: id as number, result }); },
        (error: unknown) => {
          if (conn.state === "ready") this.sendJson(conn, { type: "error", id: id as number, message: error instanceof Error ? error.message : "The browser action failed." });
        }
      )
      .finally(() => {
        conn.pendingRequests--;
        // A detach ends the grant; its sockets close now rather than at the next check.
        this.refresh();
      });
  }

  // ---- streaming ----

  private startStreaming(conn: Conn): void {
    if (conn.streaming) return;
    if (!this.stillLive(conn)) return;
    const { agentId, scope } = conn.grant!;
    const key = `${agentId}\n${scope}`;
    conn.streaming = true;
    const existing = this.streams.get(key);
    if (existing) {
      existing.conns.add(conn);
      // A later viewer of an idle page still gets the current picture.
      if (existing.lastMeta) this.sendMeta(conn, existing.lastMeta);
      if (existing.lastFrame) this.offer(conn, existing.lastFrame);
      return;
    }
    const created: AgentStream = { key, agentId, conns: new Set([conn]), handle: null, lastFrame: null, lastMeta: null };
    this.streams.set(key, created);
    try {
      const handle = this.host.stream(agentId, {
        frame: (frame) => {
          if (this.streams.get(key) !== created) return;
          // A revoked grant gets nothing more, not even what was captured before it learns.
          const live = liveScopes(this.liveGrants());
          const subscribers = [...created.conns].filter((subscriber) => this.stillLive(subscriber, live));
          if (this.streams.get(key) !== created) return;
          created.lastFrame = frame;
          for (const subscriber of subscribers) this.offer(subscriber, frame);
        },
        meta: (meta) => {
          if (this.streams.get(key) !== created) return;
          const live = liveScopes(this.liveGrants());
          const subscribers = [...created.conns].filter((subscriber) => this.stillLive(subscriber, live));
          if (this.streams.get(key) !== created) return;
          created.lastMeta = meta;
          if (meta.page_id === "") {
            // No page: forget the picture so nobody is shown (or later replayed) a page that is gone.
            created.lastFrame = null;
            for (const subscriber of created.conns) subscriber.pending = null;
          }
          for (const subscriber of subscribers) this.sendMeta(subscriber, meta);
        },
        end: () => {
          if (this.streams.get(key) !== created) return;
          for (const subscriber of [...created.conns]) this.closeConn(subscriber, LOOPBACK_VIEWER_CLOSE.expired, "The browser session ended.");
          this.stopStream(created);
        }
      });
      // Stopped while starting: close what just started.
      if (this.streams.get(key) === created) created.handle = handle;
      else void Promise.resolve(handle.close()).catch(() => undefined);
    } catch (error) {
      this.log("loopback viewer stream failed", { error: error instanceof Error ? error.message : String(error) });
      this.stopStream(created);
      this.closeConn(conn, LOOPBACK_VIEWER_CLOSE.expired, "The browser session ended.");
    }
  }

  private stopStreaming(conn: Conn): void {
    conn.streaming = false;
    conn.pending = null;
    conn.unacked = null;
    if (conn.frameTimer) clearTimeout(conn.frameTimer);
    conn.frameTimer = null;
    const stream = conn.grant ? this.streams.get(`${conn.grant.agentId}\n${conn.grant.scope}`) : undefined;
    if (!stream) return;
    stream.conns.delete(conn);
    if (stream.conns.size === 0) this.stopStream(stream);
  }

  private stopStream(stream: AgentStream): void {
    if (this.streams.get(stream.key) === stream) this.streams.delete(stream.key);
    for (const conn of stream.conns) { conn.streaming = false; conn.pending = null; }
    stream.conns.clear();
    const handle = stream.handle;
    stream.handle = null;
    try { void Promise.resolve(handle?.close()).catch(() => undefined); } catch { /* already closed */ }
  }

  private sendMeta(conn: Conn, meta: LoopbackViewerMeta): void {
    if (conn.state !== "ready" || !conn.streaming || !this.stillLive(conn)) return;
    this.sendJson(conn, { type: "meta", page_id: meta.page_id, url: meta.url, title: meta.title, tabs: meta.tabs as JsonValue[] });
  }

  /** Latest frame wins: a newer one replaces the frame waiting to be sent. */
  private offer(conn: Conn, frame: LoopbackViewerFrame): void {
    if (conn.state !== "ready" || !conn.streaming) return;
    conn.pending = frame;
    this.pump(conn);
  }

  /** At most `maxFps` frames a second, one unacknowledged frame, and nothing while the socket is backed up. */
  private pump(conn: Conn): void {
    // Any wake-up already planned is recomputed here (an ack can arrive before its timeout).
    if (conn.frameTimer) { clearTimeout(conn.frameTimer); conn.frameTimer = null; }
    if (conn.state !== "ready" || !conn.streaming || !conn.pending) return;
    const now = Date.now();
    if (conn.unacked) {
      const waited = now - conn.unacked.at;
      if (waited < this.ackTimeoutMs) return this.wake(conn, this.ackTimeoutMs - waited);
      conn.unacked = null; // An ack that never came counts as given.
    }
    const gap = conn.lastSentAt + this.frameGapMs - now;
    if (gap > 0) return this.wake(conn, gap);
    if (conn.socket.writableLength > this.maxBufferedBytes) return; // "drain" pumps again.
    if (!this.stillLive(conn)) return;
    const frame = conn.pending;
    conn.pending = null;
    conn.seq++;
    conn.unacked = { seq: conn.seq, at: now };
    conn.lastSentAt = now;
    this.sendJson(conn, { type: "frame", seq: conn.seq, width: frame.width, height: frame.height, page_id: frame.pageId });
    this.sendFrame(conn, 0x2, frame.jpeg);
  }

  private wake(conn: Conn, delayMs: number): void {
    conn.frameTimer = setTimeout(() => { conn.frameTimer = null; this.pump(conn); }, Math.max(1, Math.ceil(delayMs)));
    conn.frameTimer.unref?.();
  }

  // ---- outbound frames (server frames are not masked) ----

  private sendJson(conn: Conn, message: JsonObject): void {
    this.sendFrame(conn, 0x1, Buffer.from(JSON.stringify(message), "utf8"));
  }

  private sendFrame(conn: Conn, opcode: number, payload: Buffer): void {
    const socket = conn.socket;
    if (socket.destroyed || !socket.writable) return;
    const length = payload.length;
    let header: Buffer;
    if (length < 126) {
      header = Buffer.from([0x80 | opcode, length]);
    } else if (length < 0x10000) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode; header[1] = 126; header.writeUInt16BE(length, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode; header[1] = 127;
      header.writeUInt32BE(Math.floor(length / 0x1_0000_0000), 2);
      header.writeUInt32BE(length >>> 0, 6);
    }
    socket.cork();
    socket.write(header);
    socket.write(payload);
    socket.uncork();
  }

  private closeConn(conn: Conn, code: number, reason: string): void {
    if (conn.state === "closing") return;
    const wasReady = conn.state === "ready";
    conn.state = "closing";
    if (conn.authTimer) clearTimeout(conn.authTimer);
    conn.authTimer = null;
    if (conn.streaming) this.stopStreaming(conn);
    if (conn.frameTimer) clearTimeout(conn.frameTimer);
    conn.frameTimer = null;
    const text = Buffer.from(reason, "utf8").subarray(0, 120);
    const payload = Buffer.alloc(2 + text.length);
    payload.writeUInt16BE(code, 0);
    text.copy(payload, 2);
    this.sendFrame(conn, 0x8, payload);
    // Wait briefly for the peer's close frame, then drop the connection.
    conn.closeTimer = setTimeout(() => conn.socket.destroy(), this.closeGraceMs);
    conn.closeTimer.unref?.();
    if (wasReady) this.releaseIfLast(conn);
  }

  private dropConn(conn: Conn): void {
    if (!this.conns.has(conn)) return;
    const wasReady = conn.state === "ready";
    if (conn.state !== "closing") {
      conn.state = "closing";
      if (conn.streaming) this.stopStreaming(conn);
    }
    if (conn.authTimer) clearTimeout(conn.authTimer);
    if (conn.closeTimer) clearTimeout(conn.closeTimer);
    if (conn.frameTimer) clearTimeout(conn.frameTimer);
    conn.authTimer = conn.closeTimer = conn.frameTimer = null;
    this.conns.delete(conn);
    if (wasReady) this.releaseIfLast(conn);
  }

  /** When a grant's last socket goes, a control lease it holds is released (the grant stays). */
  private releaseIfLast(conn: Conn): void {
    const token = conn.grant?.token;
    if (!token) return;
    if ([...this.conns].some((other) => other !== conn && other.state === "ready" && other.grant?.token === token)) return;
    try { this.host.releaseControl(token); } catch { /* the grant is already gone */ }
  }
}

/** Live grant token -> its run scope. */
function liveScopes(grants: LoopbackViewerGrant[]): Map<string, string> {
  return new Map(grants.map((grant) => [grant.token, grant.scope]));
}

function hmac(token: string, message: string): Buffer {
  return createHmac("sha256", Buffer.from(token, "utf8")).update(message, "utf8").digest();
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function validCloseCode(code: number): boolean {
  return (code >= 1000 && code <= 1003) || (code >= 1007 && code <= 1011) || (code >= 3000 && code <= 4999);
}
