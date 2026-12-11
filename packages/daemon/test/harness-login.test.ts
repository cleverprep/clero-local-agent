import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { HarnessLogins } from "../../coding-agents/src/harness-login.ts";
import type { CodingAgentProvider } from "../../coding-agents/src/index.ts";

test("provider sign-in keeps each challenge bound to its initiating owner and flow", { skip: process.platform === "win32" }, async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "clero-login-test-"));
  const cli = path.join(dir, "provider");
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(cli, `#!/usr/bin/env node
import { createInterface } from "node:readline";
const args = process.argv.slice(2);
if (args[0] === "--help") { console.log(" login    Sign in"); process.exit(0); }
if (args[0] === "help") { console.log("--no-browser"); process.exit(0); }
if (args[0] === "login") {
  if (args.includes("--no-browser")) {
    console.log("https://accounts.google.com/o/oauth2/auth?test=1");
    for await (const code of createInterface({input:process.stdin})) process.exit(code === "valid" ? 0 : 1);
  } else {
    console.log(args.includes("--device-auth") ? "https://auth.openai.com/codex/device\\nABCD-1234" :
      "https://cursor.com/loginDeepControl?challenge=abc&uuid=123&mode=login&redirec\\n tTarget=cli");
    setTimeout(() => process.exit(0), 300);
  }
} else {
  for await (const line of createInterface({input:process.stdin})) {
    const {request, request_id} = JSON.parse(line);
    const begin = request.subtype === "claude_authenticate";
    const success = begin || (request.subtype === "claude_oauth_callback" && request.authorizationCode === "valid" && request.state === "abc");
    console.log(JSON.stringify({type:"control_response",response:{request_id, subtype:success?"success":"error",
      response:{manualUrl:"https://claude.com/cai/oauth/authorize?state=abc",access_token:"private"}}}));
  }
}
`, { mode: 0o700 });
  const logins = new HarnessLogins();
  t.after(() => logins.clear());
  for (const provider of ["claude-code", "codex", "cursor", "antigravity"] as CodingAgentProvider[]) {
    const flow_id = randomUUID();
    const request = (operation: string, code?: string, owner = 1) => logins.request(provider, owner, { operation, flow_id, ...(code ? { code } : {}) }, cli);
    async function waitFor(state: string) {
      for (let i = 0; i < 200; i++) {
        const reply = request("status");
        if (reply.state === state) return reply;
        await sleep(10);
      }
      assert.fail("did not reach " + state);
    }
    assert.equal(request("start").state, "starting");
    assert.equal(request("status", undefined, 2).state, "expired");
    assert.equal(logins.request(provider, 1, {operation:"start", flow_id:randomUUID()}, cli).state, "busy");
    const reply = await waitFor("authorize");
    assert.ok(!JSON.stringify(reply).includes("private"));
    if (provider === "claude-code") {
      assert.equal(request("submit", "valid#other").state, "invalid_code");
      assert.equal(request("submit", "valid#abc").state, "verifying");
    } else if (provider === "antigravity") {
      assert.equal(request("submit", "valid").state, "verifying");
    } else if (provider === "codex") {
      assert.equal(reply.device_code, "ABCD-1234");
    } else {
      assert.match(String(reply.url), /redirectTarget=cli$/);
    }
    await waitFor("complete");
  }
  const flow = { flow_id: randomUUID(), operation: "start" };
  logins.request("codex", 1, flow, cli);
  assert.equal(logins.request("codex", 1, { ...flow, operation: "cancel" }, cli).state, "cancelled");
  logins.clear();
  assert.equal(logins.request("codex", 1, { ...flow, operation: "status" }, cli).state, "expired");
});
