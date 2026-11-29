import { createRequire } from "node:module";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, constants, realpathSync } from "node:fs";
import { readdir, open, stat, rename, unlink } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { ToolExecutionError, type ToolDefinition } from "@clero-local-agent/mcp-runtime";
import { isJsonObject, type JsonObject, type JsonValue, type ToolName } from "@clero-local-agent/protocol";
import type { WorkspacePolicy } from "@clero-local-agent/workspace";

const FILESYSTEM_TOOL_PREFIX = "filesystem.";
const DEFAULT_MAX_RESULT_BYTES = 200_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_SEARCH_EXCLUDE_PATTERNS = [
  ".git",
  "**/.git",
  "**/.git/**",
  "node_modules",
  "**/node_modules",
  "**/node_modules/**",
  ".venv",
  "**/.venv",
  "**/.venv/**",
  "__pycache__",
  "**/__pycache__",
  "**/__pycache__/**",
  ".next",
  "**/.next",
  "**/.next/**",
  ".nuxt",
  "**/.nuxt",
  "**/.nuxt/**",
  "build",
  "**/build",
  "**/build/**",
  "coverage",
  "**/coverage",
  "**/coverage/**",
  "dist",
  "**/dist",
  "**/dist/**",
  "target",
  "**/target",
  "**/target/**",
  "vendor",
  "**/vendor",
  "**/vendor/**"
];

type JsonRpcResponse = {
  id?: number | string | null;
  result?: JsonValue;
  error?: {
    message?: string;
  };
};

type PendingRequest = {
  resolve: (value: JsonValue) => void;
  reject: (error: Error) => void;
  timeout: ReturnType<typeof setTimeout>;
};

type FilesystemToolName =
  | "filesystem.read_text_file"
  | "filesystem.read_multiple_files"
  | "filesystem.list_directory"
  | "filesystem.directory_tree"
  | "filesystem.search_files"
  | "filesystem.create_directory"
  | "filesystem.write_file"
  | "filesystem.edit_file";

const TOOL_DEFINITIONS: Array<{
  name: FilesystemToolName;
  mcpName: string;
  description: string;
  requiresLease: boolean;
}> = [
  {
    name: "filesystem.read_text_file",
    mcpName: "read_text_file",
    description:
      "Read a text file in a local project through the MCP Filesystem server. Use project with a relative path; head and tail can bound large reads.",
    requiresLease: false
  },
  {
    name: "filesystem.read_multiple_files",
    mcpName: "read_multiple_files",
    description:
      "Read several text files from one local project through the MCP Filesystem server.",
    requiresLease: false
  },
  {
    name: "filesystem.list_directory",
    mcpName: "list_directory",
    description:
      "List files and directories at a path in a local project through the MCP Filesystem server.",
    requiresLease: false
  },
  {
    name: "filesystem.directory_tree",
    mcpName: "directory_tree",
    description:
      "Return a recursive JSON directory tree for a local project through the MCP Filesystem server. Exclude generated or dependency directories when possible.",
    requiresLease: false
  },
  {
    name: "filesystem.search_files",
    mcpName: "search_files",
    description:
      "Find files and directories by glob pattern inside a selected local project through the MCP Filesystem server. Filesystem-root and home-directory searches are rejected; choose a project or narrower directory.",
    requiresLease: false
  },
  {
    name: "filesystem.create_directory",
    mcpName: "create_directory",
    description:
      "Create a directory inside a local project through the MCP Filesystem server.",
    requiresLease: true
  },
  {
    name: "filesystem.write_file",
    mcpName: "write_file",
    description:
      "Create or completely overwrite a text file inside a local project through the MCP Filesystem server. Prefer filesystem.edit_file for existing files.",
    requiresLease: true
  },
  {
    name: "filesystem.edit_file",
    mcpName: "edit_file",
    description:
      "Apply exact oldText-to-newText edits to a text file inside a local project through the MCP Filesystem server and return a git-style diff.",
    requiresLease: true
  }
];

export interface FilesystemMcpClient {
  callTool(name: string, args: JsonObject): Promise<JsonValue>;
  dispose?(): Promise<void>;
}

export type OfficialFilesystemMcpClientOptions = {
  allowedDirectories: string[] | (() => string[]);
  serverEntrypoint?: string;
  maxResultBytes?: number;
  requestTimeoutMs?: number;
};

export class OfficialFilesystemMcpClient implements FilesystemMcpClient {
  private readonly options: OfficialFilesystemMcpClientOptions;
  private child: ChildProcessWithoutNullStreams | null = null;
  private initializePromise: Promise<void> | null = null;
  private stdoutBuffer = "";
  private stderrTail = "";
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private activeAllowedDirectories: string[] = [];
  private callQueue: Promise<void> = Promise.resolve();

  constructor(options: OfficialFilesystemMcpClientOptions) {
    this.options = options;
  }

  callTool(name: string, args: JsonObject): Promise<JsonValue> {
    const allowedDirectories = this.configuredAllowedDirectories();
    const operation = this.callQueue.then(
      () => this.callToolWithDirectories(name, args, allowedDirectories)
    );
    this.callQueue = operation.then(
      () => undefined,
      () => undefined
    );
    return operation;
  }

  private async callToolWithDirectories(
    name: string,
    args: JsonObject,
    allowedDirectories: string[]
  ): Promise<JsonValue> {
    try {
      this.refreshAllowedDirectories(allowedDirectories);
      await this.ensureInitialized();
      const result = await this.request("tools/call", { name, arguments: args });
      if (isJsonObject(result) && result.isError === true) {
        throw new Error(mcpResultText(result) || `MCP Filesystem tool failed: ${name}`);
      }
      return normalizedMcpResult(result, this.options.maxResultBytes ?? DEFAULT_MAX_RESULT_BYTES);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      const stderr = this.stderrTail.trim();
      throw new ToolExecutionError(
        "tool_failed",
        stderr && !message.includes(stderr) ? `${message}: ${stderr}` : message
      );
    }
  }

  async dispose(): Promise<void> {
    const child = this.child;
    this.child = null;
    this.initializePromise = null;
    this.rejectPending(new Error("MCP Filesystem client was disposed"));
    child?.kill();
  }

  private async ensureInitialized(): Promise<void> {
    this.initializePromise ??= (async () => {
      await this.request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: {
          name: "clero-local-agent-filesystem",
          version: "0.1.0"
        }
      });
      this.notify("notifications/initialized", {});
    })();
    try {
      await this.initializePromise;
    } catch (error) {
      this.initializePromise = null;
      throw error;
    }
  }

  private request(method: string, params: JsonObject): Promise<JsonValue> {
    const id = this.nextId;
    this.nextId += 1;

    return new Promise<JsonValue>((resolve, reject) => {
      const timeout = setTimeout(() => {
        if (!this.pending.has(id)) {
          return;
        }
        const error = new Error(
          `MCP Filesystem request timed out after ${this.requestTimeoutMs()}ms: ${method}${this.stderrSummary()}`
        );
        this.resetChild(error);
      }, this.requestTimeoutMs());
      timeout.unref?.();

      this.pending.set(id, { resolve, reject, timeout });
      try {
        this.write({ jsonrpc: "2.0", id, method, params });
      } catch (error: unknown) {
        clearTimeout(timeout);
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private notify(method: string, params: JsonObject): void {
    this.write({ jsonrpc: "2.0", method, params });
  }

  private write(payload: JsonObject): void {
    this.ensureChild().stdin.write(`${JSON.stringify(payload)}\n`);
  }

  private ensureChild(): ChildProcessWithoutNullStreams {
    if (this.child) {
      return this.child;
    }

    const serverEntrypoint = resolveFilesystemServerEntrypoint(this.options.serverEntrypoint);
    this.stdoutBuffer = "";
    this.stderrTail = "";
    const child = spawn(process.execPath, [serverEntrypoint, ...this.activeAllowedDirectories], {
      env: process.env,
      stdio: "pipe"
    });
    this.child = child;

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.handleStdout(chunk));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      this.stderrTail = `${this.stderrTail}${chunk}`.slice(-4_000);
    });
    child.on("error", (error) => {
      if (this.child !== child) {
        return;
      }
      this.child = null;
      this.initializePromise = null;
      this.rejectPending(new Error(`Failed to start MCP Filesystem server: ${error.message}`));
    });
    child.on("close", (code, signal) => {
      if (this.child !== child) {
        return;
      }
      this.child = null;
      this.initializePromise = null;
      this.rejectPending(
        new Error(
          `MCP Filesystem server exited with code ${code ?? "null"} signal ${signal ?? "null"}${this.stderrSummary()}`
        )
      );
    });

    return child;
  }

  private configuredAllowedDirectories(): string[] {
    const configured = typeof this.options.allowedDirectories === "function"
      ? this.options.allowedDirectories()
      : this.options.allowedDirectories;
    return uniqueStrings(
      configured
        .map((directory) => String(directory ?? "").trim())
        .filter(Boolean)
    );
  }

  private refreshAllowedDirectories(next: string[]): void {
    if (
      next.length === this.activeAllowedDirectories.length &&
      next.every((directory, index) => directory === this.activeAllowedDirectories[index])
    ) {
      return;
    }
    const child = this.child;
    this.child = null;
    this.initializePromise = null;
    this.stdoutBuffer = "";
    this.rejectPending(new Error("MCP Filesystem roots changed"));
    child?.kill();
    this.activeAllowedDirectories = next;
  }

  private handleStdout(chunk: string): void {
    this.stdoutBuffer += chunk;
    let newlineIndex = this.stdoutBuffer.indexOf("\n");
    while (newlineIndex >= 0) {
      const line = this.stdoutBuffer.slice(0, newlineIndex).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(newlineIndex + 1);
      if (line) {
        this.handleStdoutLine(line);
      }
      newlineIndex = this.stdoutBuffer.indexOf("\n");
    }
  }

  private handleStdoutLine(line: string): void {
    let parsed: JsonValue;
    try {
      parsed = JSON.parse(line) as JsonValue;
    } catch {
      this.stderrTail = `${this.stderrTail}\n${line}`.slice(-4_000);
      return;
    }

    if (!isJsonObject(parsed) || parsed.id === undefined || parsed.id === null) {
      return;
    }

    const id = Number(parsed.id);
    const pending = this.pending.get(id);
    if (!pending) {
      return;
    }

    this.pending.delete(id);
    clearTimeout(pending.timeout);
    const response = parsed as JsonRpcResponse;
    if (response.error) {
      pending.reject(new Error(response.error.message ?? `MCP Filesystem request failed: ${id}`));
      return;
    }
    pending.resolve(response.result ?? null);
  }

  private rejectPending(error: Error): void {
    for (const [id, pending] of this.pending) {
      this.pending.delete(id);
      clearTimeout(pending.timeout);
      pending.reject(error);
    }
  }

  private resetChild(error: Error): void {
    const child = this.child;
    this.child = null;
    this.initializePromise = null;
    this.stdoutBuffer = "";
    this.rejectPending(error);
    child?.kill();
  }

  private requestTimeoutMs(): number {
    return Math.max(
      1_000,
      Math.floor(this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS)
    );
  }

  private stderrSummary(): string {
    const detail = this.stderrTail.trim();
    return detail ? `: ${detail}` : "";
  }
}

export type FilesystemToolsOptions = {
  /**
   * Test seam: runs in write_text_file after the new content is in its
   * temporary file, right before the destination is checked again and replaced.
   */
  beforeMountedReplace?: (target: string) => Promise<void> | void;
  workspacePolicy: WorkspacePolicy;
  client: FilesystemMcpClient;
};

export class FilesystemTools {
  private readonly options: FilesystemToolsOptions;
  private mountWrites: Promise<void> = Promise.resolve();

  constructor(options: FilesystemToolsOptions) {
    this.options = options;
  }

  definitions(): ToolDefinition[] {
    return [...TOOL_DEFINITIONS.map((definition) => ({
      name: definition.name,
      description: definition.description,
      groups: ["shell"],
      requiresLease: definition.requiresLease,
      handler: (args: JsonObject) => this.call(definition.name, definition.mcpName, args)
    })), ...this.mountDefinitions()];
  }

  private mountDefinitions(): ToolDefinition[] {
    return ["list_entries", "read_binary_file", "read_mounted_text", "write_text_file", "open_file", "search_mounted"].map((operation) => ({
      name: `filesystem.${operation}` as ToolName,
      description: "Access a mounted folder using an explicit root and a relative path. Writes require the last read SHA-256.",
      groups: ["shell"],
      requiresLease: operation === "write_text_file" || operation === "open_file",
      handler: (args: JsonObject) => {
        if (operation !== "write_text_file") return this.mountCall(operation, args);
        const write = this.mountWrites.then(() => this.mountCall(operation, args));
        this.mountWrites = write.then(() => undefined, () => undefined);
        return write;
      }
    }));
  }

  private async mountCall(operation: string, args: JsonObject): Promise<JsonValue> {
    const root = this.options.workspacePolicy.resolveAllowedDirectory(requiredString(args, "root"));
    // Used exactly as given (a listing's names are verbatim): only an empty or whitespace-only path is the folder itself.
    const relative = typeof args.path === "string" && args.path.trim().length > 0 ? args.path : ".";
    if (path.isAbsolute(relative) || relative.includes("\\") || relative.includes(":") || relative.split("/").includes("..")) {
      throw new ToolExecutionError("invalid_arguments", "Expected a relative path within the mounted folder");
    }
    const target = resolveMountedPath(root, relative);
    if (operation === "list_entries") {
      const entries = await readdir(target, { withFileTypes: true });
      const visible = entries.filter((entry) => ![".git", "node_modules", ".venv", "__pycache__"].includes(entry.name));
      visible.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
      const offset = Math.max(0, Math.floor(Number(args.offset) || 0));
      return { entries: visible.slice(offset, offset + 200).map((entry) => ({
        name: entry.name, kind: entry.isSymbolicLink() ? "symlink" : entry.isDirectory() ? "directory" : "file",
        path: path.relative(root, path.join(target, entry.name)).split(path.sep).join("/")
      })), next_offset: visible.length > offset + 200 ? offset + 200 : null };
    }
    if (operation === "search_mounted") {
      const result = await this.options.client.callTool("search_files", {
        path: target, pattern: requiredString(args, "pattern"), excludePatterns: DEFAULT_SEARCH_EXCLUDE_PATTERNS
      });
      // Do not expose desktop absolute roots in project chat references.
      return { content: JSON.stringify(result).split(root + path.sep).join("") };
    }
    if (!(await stat(target)).isFile()) throw new ToolExecutionError("invalid_arguments", "Select a regular file");
    if (operation === "open_file") {
      if (![".xlsx", ".xls", ".csv", ".docx", ".doc", ".pptx", ".pdf", ".txt", ".md"].includes(path.extname(target).toLowerCase())) {
        throw new ToolExecutionError("invalid_arguments", "This file type cannot be opened externally");
      }
      if (process.platform !== "darwin" && process.platform !== "linux") {
        throw new ToolExecutionError("tool_failed", "Open in default app is currently supported on macOS and Linux");
      }
      await new Promise<void>((resolve, reject) => {
        const child = spawn(process.platform === "darwin" ? "open" : "xdg-open", [target], { stdio: "ignore" });
        child.on("error", reject);
        child.on("exit", (code) => code === 0 ? resolve() : reject(new Error("Could not open this file")));
      });
      return { opened: true };
    }
    const handle = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
    let bytes: Buffer;
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > 10 * 1024 * 1024) throw new ToolExecutionError("invalid_arguments", "File exceeds the 10 MB limit");
      bytes = Buffer.alloc(info.size + 1);
      const read = await handle.read(bytes, 0, bytes.length, 0);
      bytes = bytes.subarray(0, read.bytesRead);
      if (bytes.length > 10 * 1024 * 1024) throw new ToolExecutionError("invalid_arguments", "File exceeds the 10 MB limit");
    } finally { await handle.close(); }
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    if (operation === "write_text_file") {
      if (args.expected_sha256 !== sha256) throw new ToolExecutionError("tool_failed", "File changed on disk. Reload before saving.");
      if (typeof args.content !== "string" || Buffer.byteLength(args.content) > 10 * 1024 * 1024) throw new ToolExecutionError("invalid_arguments", "Text must be at most 10 MB");
      const temporary = path.join(path.dirname(target), `.clero-${randomUUID()}.tmp`);
      try {
        const output = await open(temporary, "wx", (await stat(target)).mode);
        try { await output.writeFile(args.content, "utf8"); } finally { await output.close(); }
        await this.options.beforeMountedReplace?.(target);
        // Checked again right before the replacement, so a save by another
        // program since the hash check above is refused, not overwritten. A
        // save that lands between this read and the rename can still be lost:
        // without an atomic compare-and-replace from the OS that window
        // (the time of one rename call) cannot be closed.
        if ((await mountedFileSha256(target)) !== sha256) throw new ToolExecutionError("tool_failed", "File changed on disk. Reload before saving.");
        await rename(temporary, target);
      } finally { await unlink(temporary).catch(() => {}); }
      return { saved: true, sha256: createHash("sha256").update(args.content).digest("hex") };
    }
    if (operation === "read_binary_file") return { data: bytes.toString("base64"), bytes: bytes.length, sha256 };
    if (bytes.includes(0)) throw new ToolExecutionError("invalid_arguments", "Binary files cannot be edited as text");
    try { new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
    catch { throw new ToolExecutionError("invalid_arguments", "This file is not UTF-8 text"); }
    const limit = 200_000;
    return { content: bytes.subarray(0, limit).toString("utf8"), truncated: bytes.length > limit, bytes: bytes.length, sha256 };
  }

  private async call(toolName: FilesystemToolName, mcpName: string, args: JsonObject): Promise<JsonValue> {
    const mcpArgs = this.resolveArguments(toolName, args);
    return this.options.client.callTool(mcpName, mcpArgs);
  }

  private resolveArguments(toolName: FilesystemToolName, args: JsonObject): JsonObject {
    const project = optionalString(args, "project");
    const mcpArgs: JsonObject = { ...args };
    delete mcpArgs.project;

    if (toolName === "filesystem.read_multiple_files") {
      const paths = stringArray(args, "paths");
      if (paths.length === 0) {
        throw new ToolExecutionError("invalid_arguments", "paths must contain at least one file path");
      }
      mcpArgs.paths = paths.map((candidate) => this.resolvePath(candidate, project));
      return mcpArgs;
    }

    mcpArgs.path = this.resolvePath(requiredString(args, "path"), project);
    if (toolName === "filesystem.search_files") {
      const searchRoot = String(mcpArgs.path);
      if (isBroadSearchRoot(searchRoot)) {
        throw new ToolExecutionError(
          "invalid_arguments",
          `Search root is too broad: ${searchRoot}. Select a project or a narrower directory before calling filesystem.search_files.`
        );
      }
      mcpArgs.excludePatterns = uniqueStrings([
        ...DEFAULT_SEARCH_EXCLUDE_PATTERNS,
        ...stringArray(args, "excludePatterns")
      ]);
    }
    return mcpArgs;
  }

  private resolvePath(candidate: string, project?: string): string {
    if (path.isAbsolute(candidate)) {
      return this.options.workspacePolicy.resolveAllowedPath(candidate);
    }
    const projectDirectory = this.options.workspacePolicy.resolveProjectDirectory(project);
    return this.options.workspacePolicy.resolveAllowedPath(candidate, projectDirectory);
  }
}

/**
 * `relative` (`/`-separated, already refused when absolute or holding `..`,
 * `\` or `:`) inside the mounted `root`, kept exactly as given: names are not
 * trimmed, so `a.txt ` and `a.txt` stay two files, as a listing shows them.
 * Symlinks are resolved through the nearest existing ancestor and a result
 * outside the mounted folder is refused, as before. On Windows a name ending
 * in a dot or a space is refused: Windows drops those characters, so the
 * name would reach its sibling.
 */
function resolveMountedPath(root: string, relative: string): string {
  const parts = relative.split("/").filter((part) => part !== "" && part !== ".");
  if (process.platform === "win32" && parts.some((part) => /[. ]$/.test(part))) {
    throw new ToolExecutionError("invalid_arguments", "Windows does not allow a name that ends in a dot or a space");
  }
  const lexical = path.join(root, ...parts);
  const missing: string[] = [];
  let existing = lexical;
  while (!existsSync(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing) throw new ToolExecutionError("invalid_arguments", "Path escapes the mounted folder");
    missing.unshift(path.basename(existing));
    existing = parent;
  }
  const resolved = path.join(realpathSync(existing), ...missing);
  const suffix = path.relative(realpathSync(root), resolved);
  if (suffix === ".." || suffix.startsWith(`..${path.sep}`) || path.isAbsolute(suffix)) {
    throw new ToolExecutionError("invalid_arguments", "Path escapes the mounted folder");
  }
  return resolved;
}

/** SHA-256 of the regular file at `target` (a final symlink is not followed), or null when it is gone, not a regular file or over 10 MB. */
async function mountedFileSha256(target: string): Promise<string | null> {
  const handle = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW || 0)).catch((error: NodeJS.ErrnoException) => {
    if (["ENOENT", "ENOTDIR", "ELOOP"].includes(error.code || "")) return null;
    throw error;
  });
  if (!handle) return null;
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > 10 * 1024 * 1024) return null;
    const bytes = await handle.readFile();
    return bytes.length > 10 * 1024 * 1024 ? null : createHash("sha256").update(bytes).digest("hex");
  } finally { await handle.close(); }
}

function resolveFilesystemServerEntrypoint(configured?: string): string {
  const explicit = configured?.trim() || process.env.CLERO_FILESYSTEM_MCP_ENTRYPOINT?.trim();
  if (explicit) {
    if (!existsSync(explicit)) {
      throw new ToolExecutionError("tool_failed", `MCP Filesystem server entrypoint does not exist: ${explicit}`);
    }
    return explicit;
  }

  const daemonEntrypoint = process.argv[1];
  if (daemonEntrypoint) {
    const bundled = path.resolve(path.dirname(daemonEntrypoint), "../filesystem-server/index.mjs");
    if (existsSync(bundled)) {
      return bundled;
    }
  }

  try {
    const require = createRequire(import.meta.url);
    const packageJson = require.resolve("@modelcontextprotocol/server-filesystem/package.json");
    const installed = path.join(path.dirname(packageJson), "dist/index.js");
    if (existsSync(installed)) {
      return installed;
    }
  } catch {
    // The packaged desktop runtime uses the bundled entrypoint above.
  }

  throw new ToolExecutionError(
    "tool_failed",
    "The official MCP Filesystem server is unavailable. Rebuild or reinstall the Clero desktop runtime."
  );
}

function normalizedMcpResult(result: unknown, maxBytes: number): JsonValue {
  if (isJsonObject(result) && isJsonObject(result.structuredContent)) {
    const content = result.structuredContent.content;
    if (typeof content === "string") {
      return boundedContent(content, maxBytes);
    }
    return jsonValue(result.structuredContent);
  }

  const text = mcpResultText(result);
  if (text) {
    return boundedContent(text, maxBytes);
  }
  return jsonValue(result);
}

function boundedContent(content: string, maxBytes: number): JsonObject {
  const limit = Math.max(4_096, Math.floor(maxBytes));
  const bytes = Buffer.byteLength(content);
  if (bytes <= limit) {
    return { content, truncated: false, bytes };
  }

  const buffer = Buffer.from(content);
  return {
    content: buffer.subarray(0, limit).toString("utf8"),
    truncated: true,
    bytes,
    retained_bytes: limit
  };
}

function mcpResultText(result: unknown): string {
  if (!isJsonObject(result) || !Array.isArray(result.content)) {
    return "";
  }
  return result.content
    .map((item) => isJsonObject(item) && item.type === "text" && typeof item.text === "string" ? item.text : "")
    .filter(Boolean)
    .join("\n");
}

function jsonValue(value: unknown): JsonValue {
  if (value === undefined) {
    return null;
  }
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

function requiredString(args: JsonObject, key: string): string {
  const value = args[key];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new ToolExecutionError("invalid_arguments", `${key} is required`);
  }
  return value.trim();
}

function optionalString(args: JsonObject, key: string): string | undefined {
  const value = args[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function stringArray(args: JsonObject, key: string): string[] {
  const value = args[key];
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    : [];
}

function isBroadSearchRoot(candidate: string): boolean {
  const resolved = path.resolve(candidate);
  return resolved === path.parse(resolved).root || resolved === path.resolve(os.homedir());
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values)];
}

export function isFilesystemTool(tool: ToolName | string): boolean {
  return tool.startsWith(FILESYSTEM_TOOL_PREFIX);
}
