import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { capabilityGroups, defaultCapabilities, toolCapabilityAccess, toolRequiresLease } from "@clero-local-agent/protocol";
import { LocalRuntimeDaemon } from "../src/daemon.ts";
import { capabilitiesFromConfig, capabilityOptionsFromConfig, defaultRuntimeConfig } from "../src/runtime-config.ts";

const WORKTREE_TOOLS = ["git.fetch", "git.worktree_list", "git.worktree_add", "git.worktree_remove"] as const;
const quiet = { debug() {}, info() {}, warn() {}, error() {} };

test("worktree tools are listed as git write tools, except worktree_list", () => {
  const capabilities = new Map(defaultCapabilities().map((capability) => [capability.name, capability]));
  for (const name of WORKTREE_TOOLS) {
    assert.ok(capabilities.has(name), `${name} is a default capability`);
  }
  assert.deepEqual(capabilityGroups("git.fetch"), ["git_write"]);
  assert.deepEqual(capabilityGroups("git.worktree_add"), ["git_write"]);
  assert.deepEqual(capabilityGroups("git.worktree_remove"), ["git_write"]);
  assert.deepEqual(capabilityGroups("git.worktree_list"), ["git_read"]);
  assert.equal(toolRequiresLease("git.worktree_list"), false);
  assert.equal(toolRequiresLease("git.worktree_add"), true);
  assert.equal(toolCapabilityAccess("git.worktree_add"), "lease_required");
  assert.equal(toolCapabilityAccess("git.fetch"), "lease_required");
  assert.equal(toolCapabilityAccess("git.worktree_remove"), "approval_required");
  assert.deepEqual(capabilities.get("git.worktree_add")?.inputSchema?.required, ["branch", "path"]);
  assert.deepEqual(capabilities.get("git.worktree_remove")?.inputSchema?.required, ["path"]);
});

test("the daemon reports worktrees_supported from the git write setting", async () => {
  const repository = realpathSync(await mkdtemp(path.join(os.tmpdir(), "clero-worktree-capability-")));
  const environment = { ...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: "1" };
  const git = (args: string[]) => {
    const result = spawnSync("git", args, { cwd: repository, encoding: "utf8", env: environment });
    assert.equal(result.status, 0, result.stderr);
  };
  try {
    git(["init", "-q", "--initial-branch=main"]);
    await writeFile(path.join(repository, "README.md"), "# Test\n");
    git(["add", "README.md"]);
    git(["-c", "user.email=test@clero.local", "-c", "user.name=Clero Test", "commit", "-q", "-m", "Initial commit"]);

    for (const writeEnabled of [true, false]) {
      const daemon = new LocalRuntimeDaemon({
        wsUrl: "wss://example.invalid/runtime",
        token: "synthetic",
        allowedDirectories: [repository],
        logger: quiet,
        auditLogger: { record() {} },
        capabilities: { browser: { enabled: false }, codex: { enabled: false }, git: { writeEnabled } }
      });
      const runtime = daemon as any;
      for (const name of WORKTREE_TOOLS) {
        assert.equal(runtime.registry.has(name), name === "git.worktree_list" || writeEnabled, `${name} with writeEnabled=${writeEnabled}`);
      }
      const result = await runtime.registry.execute(
        { type: "tool_call", request_id: `status-${writeEnabled}`, tool: "git.status", arguments: { cwd: repository } },
        runtime.leaseManager
      );
      assert.equal(result.status, "ok");
      assert.equal(result.result.is_repository, true);
      assert.equal(result.result.root, repository);
      assert.equal(result.result.worktree, false);
      assert.equal(result.result.managed_directory, path.join(path.dirname(repository), ".clero-worktrees", path.basename(repository)));
      assert.equal(result.result.worktrees_supported, writeEnabled);
    }
  } finally {
    await rm(repository, { recursive: true, force: true });
  }
});

test("the configured capabilities follow git write_enabled, and the standalone override enables them", () => {
  const config = defaultRuntimeConfig();
  config.capabilities!.git!.write_enabled = false;
  const disabled = capabilitiesFromConfig(config).map((capability) => capability.name);
  assert.equal(disabled.includes("git.worktree_list"), true);
  for (const name of ["git.fetch", "git.worktree_add", "git.worktree_remove"] as const) {
    assert.equal(disabled.includes(name), false, name);
  }
  assert.equal(capabilityOptionsFromConfig(config).git?.writeEnabled, false);

  const standalone = capabilitiesFromConfig(config, { gitWriteEnabled: true }).map((capability) => capability.name);
  for (const name of WORKTREE_TOOLS) {
    assert.equal(standalone.includes(name), true, name);
  }

  config.capabilities!.git!.write_enabled = true;
  const enabled = capabilitiesFromConfig(config).map((capability) => capability.name);
  for (const name of WORKTREE_TOOLS) {
    assert.equal(enabled.includes(name), true, name);
  }
});
