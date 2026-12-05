import { randomUUID } from "node:crypto";
import { mkdtemp, open, rm, type FileHandle } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";

/** One private input channel per process. Hooks take pending messages before the
 * next model step. Older CLIs can read the same messages with their file tool. */
export class RunInbox {
  private readonly token = randomUUID();
  private readonly pending: string[] = [];
  private conversation = "";
  private server?: Server;
  hookUrl = "";
  private closed = false;

  readonly directory: string;
  private readonly file: FileHandle;

  private constructor(directory: string, file: FileHandle) {
    this.directory = directory;
    this.file = file;
  }

  static async create() {
    const directory = await mkdtemp(path.join(os.tmpdir(), "clero-run-inbox-"));
    try {
      const inbox = new RunInbox(directory, await open(path.join(directory, "messages.jsonl"), "ax", 0o600));
      await inbox.listen();
      return inbox;
    } catch (error) {
      await rm(directory, { recursive: true, force: true });
      throw error;
    }
  }

  private async listen() {
    const server = createServer((req, res) => {
      const conversation = req.headers["x-clero-conversation"];
      if (req.method !== "GET" || req.url !== "/" + this.token || typeof conversation !== "string" || !conversation
        || (this.conversation && conversation !== this.conversation)) {
        res.writeHead(404).end();
        return;
      }
      this.conversation = conversation;
      res.setHeader("Cache-Control", "no-store");
      res.end(JSON.stringify(this.pending.splice(0)));
    });
    await new Promise<void>(resolve => {
      // Environments that disallow loopback still have the per-run file.
      server.once("error", () => resolve());
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        if (address && typeof address !== "string") this.hookUrl = "http://127.0.0.1:" + address.port + "/" + this.token;
        this.server = server;
        server.unref();
        resolve();
      });
    });
  }

  prompt(initial: string) {
    return initial + "\n\nThe Clero sidebar can send user messages during this run. "
      + "Between work steps and before your final response, read new entries from "
      + JSON.stringify(path.join(this.directory, "messages.jsonl"))
      + " with your file tool. Each line is a user message in arrival order. Skip entries you already received from a sidebar hook. Keep working when there is no new input.";
  }

  async send(text: string) {
    if (this.closed) throw new Error("This run has finished.");
    await this.file.appendFile(JSON.stringify({ text }) + "\n");
    if (this.closed) throw new Error("The run ended during delivery.");
    if (this.hookUrl) this.pending.push(text);
  }

  async close() {
    this.closed = true;
    this.server?.close();
    this.server?.closeAllConnections();
    try {
      await this.file.close();
    } finally {
      await rm(this.directory, { recursive: true, force: true });
    }
  }
}
