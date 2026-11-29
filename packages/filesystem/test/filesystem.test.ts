import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile, symlink } from "node:fs/promises";
import { existsSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { CodexCliAdapter } from "@clero-local-agent/coding-agents";
import {
  FilesystemTools,
  OfficialFilesystemMcpClient,
  type FilesystemMcpClient
} from "@clero-local-agent/filesystem";
import { ToolRegistry } from "@clero-local-agent/mcp-runtime";
import type { JsonObject, JsonValue } from "@clero-local-agent/protocol";
import {
  withBackendAuthorizedDirectories,
  WorkspacePolicy,
  WorkspaceTools
} from "@clero-local-agent/workspace";
import { LeaseManager } from "../../daemon/src/lease-manager.ts";

test("filesystem-root policy accepts any accessible folder and keeps discovery home-based", async () => {
  const project = await mkdtemp(path.join(os.tmpdir(), "clero-any-folder-test-"));
  const filesystemRoot = path.parse(os.homedir()).root;
  const workspacePolicy = new WorkspacePolicy({ allowedDirectories: [filesystemRoot] });
  const client = new OfficialFilesystemMcpClient({
    allowedDirectories: workspacePolicy.listAllowedDirectories()
  });
  const definitions = new FilesystemTools({ workspacePolicy, client }).definitions();

  try {
    await writeFile(path.join(project, "outside-projects.txt"), "available anywhere\n");
    assert.equal(workspacePolicy.resolveProjectDirectory(project), realpathSync(project));
    assert.deepEqual(workspacePolicy.listAllowedDirectories(), [realpathSync(filesystemRoot)]);
    assert.deepEqual(workspacePolicy.listDiscoveryDirectories(), [realpathSync(os.homedir())]);
    assert.equal(workspacePolicy.defaultDirectory(), realpathSync(os.homedir()));
    const readResult = await callTool(definitions, "filesystem.read_text_file", {
      project,
      path: "outside-projects.txt"
    });
    assert.equal(resultContent(readResult), "available anywhere\n");
  } finally {
    await client.dispose();
    await rm(project, { recursive: true, force: true });
  }
});

test("filesystem tools call the official MCP server inside allowed roots", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "clero-filesystem-test-"));
  await writeFile(path.join(root, "package.json"), '{"name":"filesystem-test"}\n');
  await writeFile(path.join(root, "example.txt"), "hello world\n");

  const workspacePolicy = new WorkspacePolicy({ allowedDirectories: [root] });
  const client = new OfficialFilesystemMcpClient({
    allowedDirectories: workspacePolicy.listAllowedDirectories()
  });
  const definitions = new FilesystemTools({ workspacePolicy, client }).definitions();

  try {
    const readResult = await callTool(definitions, "filesystem.read_text_file", {
      project: root,
      path: "example.txt"
    });
    assert.equal(resultContent(readResult), "hello world\n");

    const writeDefinition = definitions.find((item) => item.name === "filesystem.write_file");
    const editDefinition = definitions.find((item) => item.name === "filesystem.edit_file");
    assert.equal(writeDefinition?.requiresLease, true);
    assert.equal(editDefinition?.requiresLease, true);

    await callTool(definitions, "filesystem.write_file", {
      project: root,
      path: "created.txt",
      content: "first version\n"
    });
    await callTool(definitions, "filesystem.edit_file", {
      project: root,
      path: "created.txt",
      edits: [{ oldText: "first version", newText: "second version" }]
    });
    assert.equal(await readFile(path.join(root, "created.txt"), "utf8"), "second version\n");

    await assert.rejects(
      () => callTool(definitions, "filesystem.read_text_file", {
        project: root,
        path: "../outside.txt"
      }),
      /outside allowed workspaces/
    );
  } finally {
    await client.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test("filesystem MCP follows backend-authorized project roots per call", async () => {
  const parent = await mkdtemp(path.join(os.tmpdir(), "clero-filesystem-backend-root-"));
  const configuredRoot = path.join(parent, "configured");
  const projectRoot = path.join(parent, "server-project");
  await mkdir(configuredRoot);
  await mkdir(projectRoot);
  await writeFile(path.join(projectRoot, "README.md"), "backend authorized\n");
  const workspacePolicy = new WorkspacePolicy({
    allowedDirectories: [configuredRoot]
  });
  const client = new OfficialFilesystemMcpClient({
    allowedDirectories: () => workspacePolicy.listAllowedDirectories()
  });
  const definitions = new FilesystemTools({ workspacePolicy, client }).definitions();

  try {
    await withBackendAuthorizedDirectories([projectRoot], async () => {
      const result = await callTool(definitions, "filesystem.read_text_file", {
        path: path.join(projectRoot, "README.md")
      });
      assert.equal(resultContent(result), "backend authorized\n");
    });
    await assert.rejects(
      () => callTool(definitions, "filesystem.read_text_file", {
        path: path.join(projectRoot, "README.md")
      }),
      /outside allowed workspaces/
    );
  } finally {
    await client.dispose();
    await rm(parent, { recursive: true, force: true });
  }
});

test("filesystem MCP serializes concurrent calls with different authorized roots", async () => {
  const parent = await mkdtemp(path.join(os.tmpdir(), "clero-filesystem-concurrent-roots-"));
  const configuredRoot = path.join(parent, "configured");
  const firstProject = path.join(parent, "first-project");
  const secondProject = path.join(parent, "second-project");
  await mkdir(configuredRoot);
  await mkdir(firstProject);
  await mkdir(secondProject);
  await writeFile(path.join(firstProject, "README.md"), "first project\n");
  await writeFile(path.join(secondProject, "README.md"), "second project\n");
  const workspacePolicy = new WorkspacePolicy({
    allowedDirectories: [configuredRoot]
  });
  const client = new OfficialFilesystemMcpClient({
    allowedDirectories: () => workspacePolicy.listAllowedDirectories()
  });
  const definitions = new FilesystemTools({ workspacePolicy, client }).definitions();

  try {
    const [first, second] = await Promise.all([
      withBackendAuthorizedDirectories([firstProject], () =>
        callTool(definitions, "filesystem.read_text_file", {
          path: path.join(firstProject, "README.md")
        })
      ),
      withBackendAuthorizedDirectories([secondProject], () =>
        callTool(definitions, "filesystem.read_text_file", {
          path: path.join(secondProject, "README.md")
        })
      )
    ]);
    assert.equal(resultContent(first), "first project\n");
    assert.equal(resultContent(second), "second project\n");
  } finally {
    await client.dispose();
    await rm(parent, { recursive: true, force: true });
  }
});

test("filesystem MCP requests fail locally before the backend timeout", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "clero-filesystem-timeout-test-"));
  const serverEntrypoint = path.join(root, "silent-server.mjs");
  await writeFile(
    serverEntrypoint,
    'process.stdin.resume();\nprocess.stdin.on("data", () => {});\n'
  );
  const client = new OfficialFilesystemMcpClient({
    allowedDirectories: [root],
    serverEntrypoint,
    requestTimeoutMs: 1_000
  });

  try {
    await assert.rejects(
      () => client.callTool("read_text_file", { path: path.join(root, "missing.txt") }),
      /timed out after 1000ms/
    );
  } finally {
    await client.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test("filesystem defaults to clero while allowing the rest of the user directory", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "clero-home-test-"));
  const cleroDirectory = path.join(home, "clero");
  const outsideClero = path.join(home, "Documents");
  await mkdir(cleroDirectory, { recursive: true });
  await mkdir(outsideClero, { recursive: true });
  const workspacePolicy = new WorkspacePolicy({
    allowedDirectories: [home],
    defaultDirectory: cleroDirectory
  });

  try {
    assert.equal(workspacePolicy.defaultDirectory(), realpathSync(cleroDirectory));
    assert.equal(workspacePolicy.resolveProjectDirectory(), realpathSync(cleroDirectory));
    assert.deepEqual(workspacePolicy.listAllowedDirectories(), [realpathSync(home)]);
    assert.equal(
      workspacePolicy.resolveAllowedPath("dashboard.html"),
      path.join(realpathSync(cleroDirectory), "dashboard.html")
    );
    assert.equal(
      workspacePolicy.resolveAllowedPath(path.join(outsideClero, "notes.txt")),
      path.join(realpathSync(outsideClero), "notes.txt")
    );
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("leases are scoped by the actual tool rather than the shared backend action", () => {
  let leaseNumber = 0;
  const leaseManager = new LeaseManager({
    maxAgentSlots: 3,
    leaseIdFactory: () => `lease-${++leaseNumber}`
  });

  const filesystemLease = leaseManager.ensureLeaseForToolCall({
    requestId: "filesystem-request",
    agentId: "filesystem-agent",
    taskId: "filesystem-task",
    requestedActionKey: "local_runtime_181.shell",
    toolName: "filesystem.write_file",
    workspaceKey: "/Users/example/clero"
  });
  const browserLease = leaseManager.ensureLeaseForToolCall({
    requestId: "browser-request",
    agentId: "browser-agent",
    taskId: "browser-task",
    requestedActionKey: "local_runtime_181.shell",
    toolName: "browser.screenshot"
  });

  assert.equal(filesystemLease.status, "ok");
  assert.equal(browserLease.status, "ok");
  assert.equal(leaseManager.getStatus().active_leases?.length, 2);
});

test("tool registry releases an automatically acquired lease after the call", async () => {
  const released: string[] = [];
  const registry = new ToolRegistry();
  registry.register({
    name: "filesystem.write_file",
    description: "write",
    inputSchema: { type: "object", properties: {} },
    requiresLease: true,
    handler: () => ({ written: true })
  });

  const result = await registry.execute(
    {
      type: "tool_call",
      request_id: "write-request",
      tool: "filesystem.write_file",
      arguments: {}
    },
    {
      hasActiveLease: () => false,
      ensureLeaseForToolCall: () => ({ status: "ok", leaseId: "implicit-lease" }),
      releaseLease: (leaseId) => released.push(leaseId)
    }
  );

  assert.equal(result.status, "ok");
  assert.deepEqual(released, ["implicit-lease"]);
});

test("filesystem search rejects home and applies safe default exclusions", async () => {
  const project = await mkdtemp(path.join(os.tmpdir(), "clero-search-test-"));
  const workspacePolicy = new WorkspacePolicy({
    allowedDirectories: [path.parse(os.homedir()).root]
  });
  const calls: Array<{ name: string; args: JsonObject }> = [];
  const client: FilesystemMcpClient = {
    callTool: (name, args) => {
      calls.push({ name, args });
      return Promise.resolve({ matches: [] });
    }
  };
  const definitions = new FilesystemTools({ workspacePolicy, client }).definitions();

  try {
    await assert.rejects(
      () => callTool(definitions, "filesystem.search_files", {
        project: os.homedir(),
        path: ".",
        pattern: "**/*.ts"
      }),
      /Search root is too broad/
    );

    await callTool(definitions, "filesystem.search_files", {
      project,
      path: ".",
      pattern: "**/*.ts",
      excludePatterns: ["fixtures/**"]
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.name, "search_files");
    const excludePatterns = calls[0]?.args.excludePatterns;
    assert.ok(Array.isArray(excludePatterns));
    assert.ok(excludePatterns.includes("**/node_modules/**"));
    assert.ok(excludePatterns.includes("**/.git/**"));
    assert.ok(excludePatterns.includes("fixtures/**"));
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});

test("workspace resolves markerless project folders and skips hidden discovery trees", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "clero-workspace-test-"));
  const markerlessProject = path.join(root, "hackaton");
  const visibleProject = path.join(root, "visible-project");
  const hiddenProject = path.join(root, ".antigravity", "extensions", "hidden-project");
  await mkdir(markerlessProject, { recursive: true });
  await mkdir(visibleProject, { recursive: true });
  await mkdir(hiddenProject, { recursive: true });
  await writeFile(path.join(visibleProject, "package.json"), '{"name":"visible-project"}\n');
  await writeFile(path.join(hiddenProject, "package.json"), '{"name":"hidden-project"}\n');
  const workspacePolicy = new WorkspacePolicy({ allowedDirectories: [root] });
  const workspaceTools = new WorkspaceTools(workspacePolicy);

  try {
    assert.equal(
      workspacePolicy.resolveProjectDirectory("hackaton"),
      realpathSync(markerlessProject)
    );
    const result = await workspaceTools.listProjects({ max_depth: 4 });
    const projects = Array.isArray(result.projects) ? result.projects : [];
    assert.equal(projects.length, 1);
    assert.equal(
      projects[0] && typeof projects[0] === "object" && !Array.isArray(projects[0])
        ? projects[0].name
        : null,
      "visible-project"
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Codex tasks bypass the git repository check for markerless workspaces", async () => {
  const project = await mkdtemp(path.join(os.tmpdir(), "clero-codex-markerless-test-"));
  const workspacePolicy = new WorkspacePolicy({ allowedDirectories: [project] });
  let startedArgs: JsonValue[] = [];
  let resolveTerminal: (() => void) | undefined;
  const terminal = new Promise<void>((resolve) => {
    resolveTerminal = resolve;
  });
  const adapter = new CodexCliAdapter({
    workspacePolicy,
    command: "/usr/bin/true",
    defaultSandbox: "read-only",
    onTaskEvent: (_task, event) => {
      if (event.type === "process.started" && Array.isArray(event.data?.args)) {
        startedArgs = event.data.args;
      }
    },
    onTaskTerminal: () => resolveTerminal?.()
  });

  try {
    await adapter.startTask(
      {
        prompt: "Inspect this markerless workspace.",
        cwd: project
      },
      { requestId: "markerless-codex-test" }
    );
    await terminal;
    assert.ok(startedArgs.includes("--skip-git-repo-check"));
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});

async function callTool(
  definitions: ReturnType<FilesystemTools["definitions"]>,
  name: string,
  args: JsonObject
): Promise<JsonValue> {
  const definition = definitions.find((item) => item.name === name);
  assert.ok(definition, `Missing tool definition: ${name}`);
  return definition.handler(args, { requestId: `test-${name}` });
}

function resultContent(result: JsonValue): string | undefined {
  return result && typeof result === "object" && !Array.isArray(result) && typeof result.content === "string"
    ? result.content
    : undefined;
}


test("mounted operations enforce the specific root even under a broad workspace policy", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "clero-mount-"));
  const sibling = await mkdtemp(path.join(os.tmpdir(), "clero-mount-private-"));
  const client: FilesystemMcpClient = { async callTool() { return {}; } };
  const tools = new FilesystemTools({ workspacePolicy: new WorkspacePolicy({ allowedDirectories: [path.parse(root).root] }), client }).definitions();
  try {
    await writeFile(path.join(root, "notes.md"), "# Notes\n");
    await writeFile(path.join(sibling, "secret.txt"), "secret");
    await symlink(path.join(sibling, "secret.txt"), path.join(root, "escape.txt"));
    const listing = await callTool(tools, "filesystem.list_entries", { root, path: "." }) as JsonObject;
    assert.ok(Array.isArray(listing.entries));
    await assert.rejects(callTool(tools, "filesystem.read_mounted_text", { root, path: "../secret.txt" }), /relative path/);
    await assert.rejects(callTool(tools, "filesystem.read_mounted_text", { root, path: "escape.txt" }), /escapes the mounted folder/);
    const initial = await callTool(tools, "filesystem.read_mounted_text", { root, path: "notes.md" }) as JsonObject;
    assert.equal(initial.content, "# Notes\n");
    const saves = await Promise.allSettled([
      callTool(tools, "filesystem.write_text_file", { root, path: "notes.md", content: "first", expected_sha256: initial.sha256 }),
      callTool(tools, "filesystem.write_text_file", { root, path: "notes.md", content: "second", expected_sha256: initial.sha256 })
    ]);
    assert.equal(saves.filter(result => result.status === "fulfilled").length, 1);
    assert.equal(await readFile(path.join(root, "notes.md"), "utf8"), "first");
    const binary = await callTool(tools, "filesystem.read_binary_file", { root, path: "notes.md" }) as JsonObject;
    assert.equal(Buffer.from(String(binary.data), "base64").toString(), "first");
  } finally { await rm(root, { recursive: true, force: true }); await rm(sibling, { recursive: true, force: true }); }
});

test("mounted listings page large directories and text reads refuse binary data", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "clero-mount-page-"));
  const client: FilesystemMcpClient = { async callTool() { return {}; } };
  const tools = new FilesystemTools({ workspacePolicy: new WorkspacePolicy({ allowedDirectories: [root] }), client }).definitions();
  try {
    await Promise.all(Array.from({ length: 205 }, (_, i) => writeFile(path.join(root, `note-${i}.txt`), "text")));
    await writeFile(path.join(root, "binary.dat"), Buffer.from([0, 1, 2]));
    const first = await callTool(tools, "filesystem.list_entries", { root, path: "." }) as JsonObject;
    assert.equal((first.entries as JsonValue[]).length, 200);
    assert.equal(first.next_offset, 200);
    const second = await callTool(tools, "filesystem.list_entries", { root, path: ".", offset: 200 }) as JsonObject;
    assert.equal((second.entries as JsonValue[]).length, 6);
    assert.equal(second.next_offset, null);
    await assert.rejects(callTool(tools, "filesystem.read_mounted_text", { root, path: "binary.dat" }), /Binary files/);
    await assert.rejects(callTool(tools, "filesystem.open_file", { root, path: "binary.dat" }), /cannot be opened/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("mounted paths are used exactly as listed: a name with a trailing space is its own file", { skip: process.platform === "win32" }, async () => {
  const root = realpathSync(await mkdtemp(path.join(os.tmpdir(), "clero-mount-exact-")));
  const sibling = await mkdtemp(path.join(os.tmpdir(), "clero-mount-exact-private-"));
  const client: FilesystemMcpClient = { async callTool() { return {}; } };
  const tools = new FilesystemTools({ workspacePolicy: new WorkspacePolicy({ allowedDirectories: [path.parse(root).root] }), client }).definitions();
  try {
    await writeFile(path.join(root, "a.txt"), "plain\n");
    await writeFile(path.join(root, "a.txt "), "spaced\n");
    await mkdir(path.join(root, " dir"));
    await writeFile(path.join(root, " dir", "b.txt"), "in a spaced folder\n");
    const listing = await callTool(tools, "filesystem.list_entries", { root, path: "." }) as JsonObject;
    const listed = (listing.entries as JsonObject[]).map((entry) => entry.path);
    assert.ok(listed.includes("a.txt") && listed.includes("a.txt ") && listed.includes(" dir"));

    const spaced = await callTool(tools, "filesystem.read_mounted_text", { root, path: "a.txt " }) as JsonObject;
    assert.equal(spaced.content, "spaced\n", "the space-suffixed name reads its own file");
    await callTool(tools, "filesystem.write_text_file", { root, path: "a.txt ", content: "spaced, saved\n", expected_sha256: spaced.sha256 });
    assert.equal(await readFile(path.join(root, "a.txt "), "utf8"), "spaced, saved\n");
    assert.equal(await readFile(path.join(root, "a.txt"), "utf8"), "plain\n", "its sibling is untouched");
    const nested = await callTool(tools, "filesystem.read_mounted_text", { root, path: " dir/b.txt" }) as JsonObject;
    assert.equal(nested.content, "in a spaced folder\n");
    const inFolder = await callTool(tools, "filesystem.list_entries", { root, path: " dir" }) as JsonObject;
    assert.deepEqual((inFolder.entries as JsonObject[]).map((entry) => entry.path), [" dir/b.txt"]);

    // Only an empty or whitespace-only path is the mounted folder itself.
    for (const rootPath of ["", "  "]) {
      const top = await callTool(tools, "filesystem.list_entries", { root, path: rootPath }) as JsonObject;
      assert.ok((top.entries as JsonObject[]).some((entry) => entry.path === "a.txt "));
    }
    // Containment is unchanged.
    await writeFile(path.join(sibling, "secret.txt"), "secret");
    await symlink(path.join(sibling, "secret.txt"), path.join(root, "escape.txt "));
    await symlink(sibling, path.join(root, "out "));
    await assert.rejects(callTool(tools, "filesystem.read_mounted_text", { root, path: "../secret.txt" }), /relative path/);
    await assert.rejects(callTool(tools, "filesystem.read_mounted_text", { root, path: " ../secret.txt" }), /escapes the mounted folder|no such file/i);
    await assert.rejects(callTool(tools, "filesystem.read_mounted_text", { root, path: "escape.txt " }), /escapes the mounted folder/);
    await assert.rejects(callTool(tools, "filesystem.read_mounted_text", { root, path: "out /secret.txt" }), /escapes the mounted folder/);
    await assert.rejects(callTool(tools, "filesystem.read_mounted_text", { root, path: path.join(sibling, "secret.txt") }), /relative path/);
  } finally { await rm(root, { recursive: true, force: true }); await rm(sibling, { recursive: true, force: true }); }
});

test("a mounted save is refused when the file changes between its hash check and the replacement", async () => {
  const root = realpathSync(await mkdtemp(path.join(os.tmpdir(), "clero-mount-race-")));
  const client: FilesystemMcpClient = { async callTool() { return {}; } };
  let meanwhile: ((target: string) => Promise<void> | void) | null = null;
  const tools = new FilesystemTools({
    workspacePolicy: new WorkspacePolicy({ allowedDirectories: [root] }),
    client,
    beforeMountedReplace: (target) => meanwhile?.(target)
  }).definitions();
  const temporaryFiles = async () => (await readdir(root)).filter((name) => name.startsWith(".clero-"));
  try {
    const file = path.join(root, "notes.md");
    await writeFile(file, "# Notes\n");
    const read = async () => (await callTool(tools, "filesystem.read_mounted_text", { root, path: "notes.md" }) as JsonObject).sha256;

    // An editor saves in place after the hash check.
    meanwhile = (target) => writeFile(target, "# Notes\nsaved by the editor\n");
    await assert.rejects(
      callTool(tools, "filesystem.write_text_file", { root, path: "notes.md", content: "mine", expected_sha256: await read() }),
      /File changed on disk/
    );
    assert.equal(await readFile(file, "utf8"), "# Notes\nsaved by the editor\n", "the editor's save is kept");
    assert.deepEqual(await temporaryFiles(), [], "no temporary file is left");

    // An editor saves atomically (a new file renamed over it).
    meanwhile = async (target) => { await writeFile(`${target}.editor`, "# Notes\nreplaced by the editor\n"); await rename(`${target}.editor`, target); };
    await assert.rejects(
      callTool(tools, "filesystem.write_text_file", { root, path: "notes.md", content: "mine", expected_sha256: await read() }),
      /File changed on disk/
    );
    assert.equal(await readFile(file, "utf8"), "# Notes\nreplaced by the editor\n");
    // The file is deleted meanwhile.
    meanwhile = (target) => rm(target);
    await assert.rejects(
      callTool(tools, "filesystem.write_text_file", { root, path: "notes.md", content: "mine", expected_sha256: await read() }),
      /File changed on disk/
    );
    assert.equal(existsSync(file), false);
    assert.deepEqual(await temporaryFiles(), []);

    // A failure while replacing also leaves no temporary file.
    await writeFile(file, "# Notes\n");
    meanwhile = () => { throw new Error("disk went away"); };
    await assert.rejects(
      callTool(tools, "filesystem.write_text_file", { root, path: "notes.md", content: "mine", expected_sha256: await read() }),
      /disk went away/
    );
    assert.equal(await readFile(file, "utf8"), "# Notes\n");
    assert.deepEqual(await temporaryFiles(), []);

    // Nothing happens meanwhile: saved.
    meanwhile = null;
    const saved = await callTool(tools, "filesystem.write_text_file", { root, path: "notes.md", content: "mine", expected_sha256: await read() }) as JsonObject;
    assert.equal(saved.saved, true);
    assert.equal(await readFile(file, "utf8"), "mine");
    assert.deepEqual(await temporaryFiles(), []);
  } finally { await rm(root, { recursive: true, force: true }); }
});
