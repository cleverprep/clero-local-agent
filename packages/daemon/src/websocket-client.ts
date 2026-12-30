import { EventEmitter } from "node:events";
import { redactTurnImagePayloads, type RuntimeMessage } from "@clero-local-agent/protocol";
import type { Logger } from "./logger.ts";

type RuntimeWebSocket = {
  readyState: number;
  send(data: string): void;
  close(): void;
  addEventListener(type: "open" | "close" | "error" | "message", listener: (event: any) => void): void;
};

type WebSocketConstructor = new (url: string, protocols?: string | string[]) => RuntimeWebSocket;

declare const WebSocket: WebSocketConstructor & { OPEN: number };

export type RuntimeWebSocketClientOptions = {
  url: string;
  token: string;
  reconnectDelayMs?: number;
  logger: Logger;
};

export class RuntimeWebSocketClient extends EventEmitter {
  private socket: RuntimeWebSocket | null = null;
  private authenticated = false;
  private shouldReconnect = true;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly reconnectDelayMs: number;
  private readonly options: RuntimeWebSocketClientOptions;

  constructor(options: RuntimeWebSocketClientOptions) {
    super();
    this.options = options;
    this.reconnectDelayMs = options.reconnectDelayMs ?? 2_000;
  }

  async start(): Promise<void> {
    this.shouldReconnect = true;
    this.clearReconnectTimer();
    this.connect();
  }

  async stop(): Promise<void> {
    this.shouldReconnect = false;
    this.authenticated = false;
    this.clearReconnectTimer();
    const socket = this.socket;
    this.socket = null;
    socket?.close();
  }

  reconnect(): void {
    const socket = this.socket;
    this.socket = null;
    this.authenticated = false;
    socket?.close();
    this.emit("close");
    this.scheduleReconnect();
  }

  send(message: RuntimeMessage): void {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN || !this.authenticated) {
      throw new Error("WebSocket is not connected");
    }

    this.socket.send(JSON.stringify(message));
  }

  private connect(): void {
    if (!this.shouldReconnect || this.socket) {
      return;
    }

    const url = new URL(this.options.url);
    url.searchParams.set("token", this.options.token);
    const socket = new WebSocket(url.toString());
    this.socket = socket;
    this.authenticated = false;

    // A socket that was replaced or stopped may still deliver what was on its way: nobody listens to it any more.
    socket.addEventListener("open", () => {
      if (this.socket !== socket) return;
      this.options.logger.info("local runtime websocket connected; waiting for backend authentication");
    });

    socket.addEventListener("message", (event: { data: string }) => {
      if (this.socket !== socket) return;
      try {
        const message: unknown = JSON.parse(event.data);
        this.options.logger.info("received websocket message", { inbound: loggedInbound(message) });
        if (!this.authenticated && isAuthAcknowledgementMessage(message)) {
          this.authenticated = true;
          this.options.logger.info("local runtime websocket authenticated");
          this.emit("open");
        }
        this.emit("message", message);
      } catch (error: unknown) {
        // The texts of these errors quote the message, which can have anything in it.
        this.options.logger.warn("failed to parse websocket message", { error: error instanceof Error ? error.name : "unknown" });
      }
    });

    socket.addEventListener("close", (event: { code?: number; reason?: string; wasClean?: boolean }) => {
      if (this.socket !== socket) {
        return;
      }
      this.socket = null;
      this.authenticated = false;
      this.options.logger.warn("local runtime websocket closed", {
        code: event.code,
        reason: event.reason,
        wasClean: event.wasClean
      });
      this.emit("close");
      this.scheduleReconnect();
    });

    socket.addEventListener("error", (event: unknown) => {
      if (this.socket !== socket) {
        return;
      }
      this.options.logger.error("local runtime websocket error", { event: websocketEventDetail(event) });
      this.socket = null;
      this.authenticated = false;
      this.emit("close");
      socket.close();
      this.scheduleReconnect();
    });
  }

  private scheduleReconnect(): void {
    this.clearReconnectTimer();
    if (this.shouldReconnect) {
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        this.connect();
      }, this.reconnectDelayMs);
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
  }
}

function isAuthAcknowledgementMessage(value: unknown): value is { type: string } {
  return isRecord(value) && (value.type === "auth_ack" || value.type === "authenticated" || value.type === "connected");
}

/** What the log may hold of an inbound message. */
function loggedInbound(message: unknown): unknown {
  const skills = loggedSkillsRequest(message);
  if (skills) return skills;
  // A sign-in's arguments hold the person's authorization code.
  if (isRecord(message) && message.type === "control_request" && message.action === "harness_login") {
    return { type: message.type, request_id: message.request_id, action: message.action };
  }
  return redactTurnImagePayloads(isRecord(message) && "stagehand_token" in message ? { ...message, stagehand_token: "[redacted]" } : message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Whether this names something about skills: a control action, or by mistake a tool. */
export function isAboutSkills(name: unknown): boolean {
  return typeof name === "string" && /harness[._-]?skills/i.test(name);
}

const SKILLS_ACTIONS = new Set(["list", "kept", "compare", "apply", "status"].map(name => `harness_skills.${name}`));

/** The id of a request, when it is one as Clero's server makes them. Anything else could be a name. */
export function serverRequestId(id: unknown): string | undefined {
  return typeof id === "string" && /^lrt_(control_|private_)?[0-9a-f]{32}$/.test(id) ? id : undefined;
}

/** Of anything about skills, right or wrong, only what it is: the rest can have names and texts of skills. */
function loggedSkillsRequest(message: unknown): Record<string, unknown> | undefined {
  if (!isRecord(message) || ![message.type, message.action, message.tool, message.requested_action_key].some(isAboutSkills)) return undefined;
  const named = message.action ?? message.tool;
  const id = serverRequestId(message.request_id);
  return {
    type: message.type === "control_request" || message.type === "tool_call" ? message.type : "other",
    ...(id ? { request_id: id } : {}),
    action: typeof named === "string" && SKILLS_ACTIONS.has(named) ? named : "harness_skills"
  };
}

function websocketEventDetail(event: unknown): string {
  if (!isRecord(event)) {
    return String(event);
  }

  const detail = [event.message, event.error, event.reason, event.type]
    .map((value) => {
      if (typeof value === "string") return value;
      if (value instanceof Error) return value.message;
      return "";
    })
    .find((value) => value.trim().length > 0);
  return detail ?? "WebSocket error";
}
