import { spawn, execFile } from "node:child_process";
import { homedir } from "node:os";
import { stripVTControlCharacters, promisify } from "node:util";
import { probeEnvironment, signalProcessTree } from "./detection.ts";
import { harnessEnvironment } from "./harness-path.ts";
import type { CodingAgentProvider } from "./index.ts";
import type { JsonObject } from "@clero-local-agent/protocol";

const args = {
  "claude-code": ["--safe-mode", "--no-session-persistence", "--strict-mcp-config", "--tools", "", "-p",
    "--verbose", "--input-format", "stream-json", "--output-format", "stream-json"],
  antigravity: ["login", "--no-browser"],
  cursor: ["login"],
  codex: ["login", "--device-auth"],
};
const destinations = {
  "claude-code": /^https:\/\/(?:claude\.ai\/oauth\/authorize|claude\.com\/cai\/oauth\/authorize)\?/,
  antigravity: /^https:\/\/accounts\.google\.com\/o\/oauth2\/(?:v2\/)?auth\?/,
  codex: /^https:\/\/auth\.openai\.com\/(?:codex\/)?device\/?$/,
  cursor: /^https:\/\/(?:www\.)?cursor\.com\/loginDeepControl\?/,
};

/** Ink wraps Cursor's URL to terminal width even when stdout is a pipe. */
function cursorLink(output: string): string | undefined {
  const match = output.match(/https:\/\/(?:www\.)?cursor\.com\/loginDeepControl\?[^\s<>"]+(?:\r?\n[ \t]+[A-Za-z0-9%&=+_./?-]+)*/);
  if (!match) return;
  const link = match[0].replace(/\s+/g, "");
  const query = new URL(link).searchParams;
  if (query.get("redirectTarget") === "cli" && query.has("uuid") && query.has("challenge")) return link;
}

class Login {
  readonly id: string;
  readonly owner: number;
  readonly provider: CodingAgentProvider;
  private readonly controller = new AbortController();
  private child?: ReturnType<typeof spawn>;
  result: JsonObject = { state: "starting" };

  constructor(id: string, owner: number, provider: CodingAgentProvider) {
    this.id = id;
    this.owner = owner;
    this.provider = provider;
  }

  async run(command: string) {
    const provider = this.provider;
    const env = probeEnvironment(harnessEnvironment());
    // A setup token can run Claude tasks but cannot authorize a subscription login.
    if (provider === "claude-code") delete env.CLAUDE_CODE_OAUTH_TOKEN;
    // Cursor's Ink renderer suppresses the authorization link entirely in CI mode.
    if (provider === "cursor") env.CI = "false";
    const options = { cwd: homedir(), env, windowsHide: true };
    try {
      if (provider === "antigravity") {
        // Older builds interpret unknown subcommands as prompts.
        const help = async (argv: string[]) => {
          const out = await promisify(execFile)(command, argv, { ...options, timeout: 3000,
            maxBuffer: 128 * 1024, signal: this.controller.signal });
          return out.stdout + out.stderr;
        };
        if (!/^\s*login\s+Sign in\b/im.test(await help(["--help"])) ||
            !(await help(["help", "login"])).includes("--no-browser")) return this.end("unsupported");
      }
      if (this.controller.signal.aborted) return;
      const child = spawn(command, args[provider], { ...options, detached: process.platform !== "win32", stdio: "pipe" });
      this.child = child;
      let bytes = 0;
      const listen = (stream: typeof child.stdout) => {
        let buffer = "";
        stream.setEncoding("utf8").on("data", (chunk: string) => {
          if (this.controller.signal.aborted) return;
          bytes += Buffer.byteLength(chunk);
          if (bytes > 256 * 1024) return this.end("failed");
          buffer += chunk;
          if (provider === "claude-code") {
            const lines = buffer.split("\n");
            buffer = lines.pop() ?? "";
            for (const line of lines) this.claudeResponse(line);
          } else {
            const output = stripVTControlCharacters(buffer);
            if (provider === "cursor" && /failed to store authentication tokens|login failed or timed out/i.test(output)) return this.end("failed");
            const url = provider === "cursor" ? cursorLink(output) : output.match(/https:\/\/[^\s<>"']+(?=\s)/g)?.find(link => destinations[provider].test(link));
            const device = provider === "codex" ? output.match(/\b[A-Z0-9]{4,5}-[A-Z0-9]{4,5}\b/)?.[0] : undefined;
            if (this.result.state === "starting" && url && (provider !== "codex" || device)) {
              this.result = { state: "authorize", url, ...(device ? { device_code: device } : {}) };
            }
          }
        });
      };
      listen(child.stdout);
      listen(child.stderr);
      child.stdin.on("error", () => this.end("failed"));
      child.once("error", () => this.end("failed"));
      child.once("close", code => {
        if (this.controller.signal.aborted) return;
        this.child = undefined;
        this.end(provider !== "claude-code" && code === 0 && this.result.state !== "starting" ? "complete" : "failed");
      });
      if (provider === "claude-code") this.control("begin", { subtype: "claude_authenticate", loginWithClaudeAi: true });
    } catch {
      this.end("failed");
    }
  }

  private control(id: string, request: JsonObject) {
    this.child?.stdin?.write(JSON.stringify({ type: "control_request", request_id: id, request }) + "\n");
  }

  private claudeResponse(line: string) {
    let event;
    try { event = JSON.parse(line); } catch { return; }
    if (event?.type !== "control_response") return;
    const reply = event.response;
    if (reply?.request_id === "begin") {
      const url = reply.response?.manualUrl;
      if (reply.subtype !== "success" || typeof url !== "string" || !destinations["claude-code"].test(url)) {
        return this.end("unsupported");
      }
      this.result = { state: "authorize", url };
    } else if (reply?.request_id === "finish") {
      this.end(reply.subtype === "success" ? "complete" : "failed");
    }
  }

  submit(code: unknown): JsonObject {
    if (this.result.state !== "authorize" || typeof code !== "string" || !/^[\x21-\x7e]{1,4096}$/.test(code)) return { state: "invalid_code" };
    if (this.provider === "claude-code") {
      const [authorizationCode, state, extra] = code.split("#");
      if (!authorizationCode || !state || extra !== undefined || state !== new URL(String(this.result.url)).searchParams.get("state")) {
        return { state: "invalid_code" };
      }
      this.control("finish", { subtype: "claude_oauth_callback", authorizationCode, state });
    } else if (this.provider === "antigravity") {
      this.child?.stdin?.end(code + "\n");
    } else return { state: "invalid_code" };
    this.result = { state: "verifying" };
    return this.result;
  }

  end(state: string) {
    if (this.controller.signal.aborted) return;
    this.controller.abort();
    if (this.child?.pid && this.child.exitCode === null && this.child.signalCode === null) signalProcessTree(this.child, "SIGKILL");
    this.result = { state, ...(state === "complete" && this.provider === "claude-code" && process.env.CLAUDE_CODE_OAUTH_TOKEN
      ? { setup_token_override: true } : {}) };
  }
}

/** Login handles and provider challenges exist only for the life of this socket. */
export class HarnessLogins {
  private flows = new Map<CodingAgentProvider, { login: Login; timer: NodeJS.Timeout }>();

  request(provider: CodingAgentProvider, owner: number, input: JsonObject, command: string | null): JsonObject {
    const id = input.flow_id;
    if (typeof id !== "string" || !/^[a-f0-9-]{36}$/.test(id)) return { state: "failed" };
    const entry = this.flows.get(provider);
    if (entry && entry.login.owner === owner && entry.login.id === id) {
      if (input.operation === "cancel") entry.login.end("cancelled");
      if (input.operation === "submit") return entry.login.submit(input.code);
      return entry.login.result;
    }
    if (input.operation !== "start") return { state: "expired" };
    if (!command) return { state: "unavailable" };
    if (entry) {
      if (["starting", "authorize", "verifying"].includes(String(entry.login.result.state))) return { state: "busy" };
      clearTimeout(entry.timer);
    }
    const login = new Login(id, owner, provider);
    const timer = setTimeout(() => {
      login.end("expired");
      this.flows.delete(provider);
    }, 10 * 60_000);
    timer.unref();
    this.flows.set(provider, { login, timer });
    const startup = setTimeout(() => {
      if (login.result.state === "starting") login.end("unsupported");
    }, 30_000);
    startup.unref();
    void login.run(command);
    return login.result;
  }

  clear() {
    for (const { login, timer } of this.flows.values()) {
      clearTimeout(timer);
      login.end("cancelled");
    }
    this.flows.clear();
  }
}
