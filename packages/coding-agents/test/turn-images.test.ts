import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { ToolExecutionError, ToolRegistry } from "@clero-local-agent/mcp-runtime";
import {
  CODING_TURN_IMAGE_MAX_BYTES,
  codingTurnImageLimits,
  inputSchemaForTool,
  isJsonObject,
  redactTurnImagePayloads,
  type JsonObject
} from "@clero-local-agent/protocol";
import { WorkspacePolicy } from "@clero-local-agent/workspace";
import {
  AntigravityCliAdapter,
  ClaudeCodeAdapter,
  CodexCliAdapter,
  CodingAgentTools,
  CursorCliAdapter,
  TURN_IMAGE_DIRECTORY_PREFIX,
  TurnImageStore,
  auditedToolArguments,
  claudeStreamJsonUserMessage,
  codexImageArgs,
  detectImageType,
  parseTurnImages,
  redactHarnessEventImages,
  refuseTurnImages,
  sweepStaleTurnImageDirectories,
  turnImageFilePaths,
  turnImagesNote,
  writeTurnImages,
  type CodingAgentAdapter
} from "@clero-local-agent/coding-agents";

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("png-body-PNGMARKER")]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("jpeg-body-JPEGMARKER")]);
const GIF = Buffer.from("GIF89a-gif-body");
const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.from([1, 2, 3, 4]), Buffer.from("WEBPVP8 body")]);
const POSIX = process.platform !== "win32";

function image(name: string, mimeType: string, data: Buffer): JsonObject {
  return { name, mime_type: mimeType, data_base64: data.toString("base64") };
}

function imageErrorCode(fn: () => unknown): string {
  try {
    fn();
  } catch (error: unknown) {
    assert.ok(error instanceof ToolExecutionError, `expected ToolExecutionError, got ${String(error)}`);
    assert.equal(error.errorCode, "invalid_arguments");
    assert.ok(error.message.length > 10);
    return String(error.details?.code);
  }
  assert.fail("expected the call to be refused");
}

async function rejectedCode(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error: unknown) {
    assert.ok(error instanceof ToolExecutionError, `expected ToolExecutionError, got ${String(error)}`);
    return String(error.details?.code);
  }
  assert.fail("expected the call to be refused");
}

async function waitForEnd(adapter: CodingAgentAdapter, taskId: string): Promise<JsonObject> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const status = await adapter.getStatus(taskId);
    if (status.status !== "running") {
      await delay(50);
      return status;
    }
    await delay(25);
  }
  assert.fail("task did not finish");
}

async function waitUntilGone(directory: string): Promise<void> {
  for (let attempt = 0; attempt < 100 && existsSync(directory); attempt += 1) {
    await delay(20);
  }
  assert.equal(existsSync(directory), false, `${directory} should have been removed`);
}

/** A fake harness: records its arguments, stdin and the images it was given, then prints `lines`. */
async function fakeHarness(directory: string, name: string, lines: string[], options: { exitCode?: number; sleep?: number } = {}): Promise<{ command: string; runs: string }> {
  const runs = path.join(directory, `${name}-runs`);
  await mkdir(runs, { recursive: true });
  const command = path.join(directory, name);
  const quoted = lines.map(line => `printf '%s\\n' '${line.replace(/'/g, "'\\''")}'`).join("\n");
  await writeFile(command, `#!/bin/sh
runs='${runs}'
n=$(ls "$runs" | wc -l | tr -d ' ')
run="$runs/run-$n"
mkdir -p "$run"
i=0
for a in "$@"; do
  printf '%s\\n' "$a" >> "$run/args"
  case "$a" in
    --image=*) i=$((i+1)); cp "\${a#--image=}" "$run/image-$i" ;;
  esac
done
cat > "$run/stdin"
${quoted}
${options.sleep ? `sleep ${options.sleep}` : ""}
exit ${options.exitCode ?? 0}
`);
  await chmod(command, 0o755);
  return { command, runs };
}

/** Waits until run `index` of a fake harness has recorded its arguments and opened stdin. */
async function waitForRun(runs: string, index: number): Promise<void> {
  const marker = path.join(runs, `run-${index}`, "stdin");
  for (let attempt = 0; attempt < 400 && !existsSync(marker); attempt += 1) {
    await delay(25);
  }
  assert.ok(existsSync(marker), `fake harness run ${index} did not start`);
}

async function run(runs: string, index: number) {
  const directory = path.join(runs, `run-${index}`);
  const args = (await readFile(path.join(directory, "args"), "utf8")).trimEnd().split("\n");
  const stdin = await readFile(path.join(directory, "stdin"), "utf8");
  return { directory, args, stdin };
}

function imageDirectoryOf(args: string[]): string {
  const flag = args.find(arg => arg.startsWith("--image="));
  assert.ok(flag, "an --image flag");
  return path.dirname(flag.slice("--image=".length));
}

// ---------------------------------------------------------------- validation

test("parses PNG, JPEG, GIF and WebP images and treats missing or empty lists as none", () => {
  assert.deepEqual(parseTurnImages({}), []);
  assert.deepEqual(parseTurnImages({ images: null }), []);
  assert.deepEqual(parseTurnImages({ images: [] }), []);
  const images = parseTurnImages({
    images: [
      image("shot.png", "image/png", PNG),
      image("photo.jpg", "image/jpeg", JPEG),
      image("anim.gif", "image/gif", GIF),
      image("pic.webp", "image/webp", WEBP)
    ]
  });
  assert.deepEqual(images.map(item => item.mimeType), ["image/png", "image/jpeg", "image/gif", "image/webp"]);
  assert.deepEqual(images[0]!.data, PNG);
  // Whitespace inside base64 (line-wrapped encoders) is accepted.
  const wrapped = PNG.toString("base64").replace(/(.{8})/g, "$1\n");
  assert.deepEqual(parseTurnImages({ images: [{ name: "a", mime_type: "image/png", data_base64: wrapped }] })[0]!.data, PNG);
  // Names are display text only: control characters are flattened.
  assert.equal(parseTurnImages({ images: [image("a\nb\u0007.png", "image/png", PNG)] })[0]!.name, "a b .png");
});

test("refuses the whole call for a wrong shape, count, type, size, base64 or content", () => {
  const six = Array.from({ length: 6 }, (_, index) => image(`${index}.png`, "image/png", PNG));
  assert.equal(imageErrorCode(() => parseTurnImages({ images: six })), "images_too_many");
  assert.equal(imageErrorCode(() => parseTurnImages({ images: "x" })), "images_invalid");
  assert.equal(imageErrorCode(() => parseTurnImages({ images: ["x"] })), "images_invalid");
  assert.equal(imageErrorCode(() => parseTurnImages({ images: [{ mime_type: "image/png", data_base64: PNG.toString("base64") }] })), "images_invalid");
  assert.equal(imageErrorCode(() => parseTurnImages({ images: [{ ...image("a.png", "image/png", PNG), path: "/etc/passwd" }] })), "images_invalid");
  assert.equal(imageErrorCode(() => parseTurnImages({ images: [image("a.bmp", "image/bmp", PNG)] })), "images_unsupported_type");
  assert.equal(imageErrorCode(() => parseTurnImages({ images: [image("a.svg", "image/svg+xml", PNG)] })), "images_unsupported_type");
  assert.equal(imageErrorCode(() => parseTurnImages({ images: [{ name: "a.png", mime_type: "image/png", data_base64: "" }] })), "images_empty");
  assert.equal(imageErrorCode(() => parseTurnImages({ images: [{ name: "a.png", mime_type: "image/png", data_base64: "abc$" }] })), "images_bad_base64");
  assert.equal(imageErrorCode(() => parseTurnImages({ images: [{ name: "a.png", mime_type: "image/png", data_base64: "abcde" }] })), "images_bad_base64");
  assert.equal(
    imageErrorCode(() => parseTurnImages({ images: [{ name: "a.png", mime_type: "image/png", data_base64: `data:image/png;base64,${PNG.toString("base64")}` }] })),
    "images_bad_base64"
  );
  assert.equal(imageErrorCode(() => parseTurnImages({ images: [{ name: "a.png", mime_type: "image/png", data_base64: 12 }] })), "images_bad_base64");
  // Declared PNG, really a JPEG; declared JPEG, not an image at all.
  assert.equal(imageErrorCode(() => parseTurnImages({ images: [image("a.png", "image/png", JPEG)] })), "images_content_mismatch");
  assert.equal(imageErrorCode(() => parseTurnImages({ images: [image("a.jpg", "image/jpeg", Buffer.from("#!/bin/sh\necho hi\n"))] })), "images_content_mismatch");
  // The name and type never override the bytes.
  assert.equal(imageErrorCode(() => parseTurnImages({ images: [image("really.png", "image/webp", PNG)] })), "images_content_mismatch");
});

test("refuses an image over the size limit, and accepts one exactly at it", () => {
  const atLimit = Buffer.alloc(CODING_TURN_IMAGE_MAX_BYTES);
  PNG.copy(atLimit);
  assert.equal(parseTurnImages({ images: [image("big.png", "image/png", atLimit)] })[0]!.data.length, CODING_TURN_IMAGE_MAX_BYTES);
  const overLimit = Buffer.alloc(CODING_TURN_IMAGE_MAX_BYTES + 1);
  PNG.copy(overLimit);
  assert.equal(imageErrorCode(() => parseTurnImages({ images: [image("big.png", "image/png", overLimit)] })), "images_too_large");
});

test("detects image types by magic bytes only", () => {
  assert.equal(detectImageType(PNG), "image/png");
  assert.equal(detectImageType(JPEG), "image/jpeg");
  assert.equal(detectImageType(Buffer.from("GIF87a....")), "image/gif");
  assert.equal(detectImageType(GIF), "image/gif");
  assert.equal(detectImageType(WEBP), "image/webp");
  assert.equal(detectImageType(Buffer.from("RIFF1234WAVE")), undefined);
  assert.equal(detectImageType(Buffer.from([0x89, 0x50])), undefined);
});

test("harnesses that cannot take images refuse them; an empty list is no image", () => {
  assert.equal(imageErrorCode(() => refuseTurnImages({ images: [image("a.png", "image/png", PNG)] }, "cursor", "Cursor")), "images_unsupported_provider");
  assert.equal(imageErrorCode(() => refuseTurnImages({ images: "junk" }, "antigravity", "Antigravity")), "images_unsupported_provider");
  refuseTurnImages({ images: [] }, "cursor", "Cursor");
  refuseTurnImages({ images: null }, "cursor", "Cursor");
  refuseTurnImages({}, "cursor", "Cursor");
});

test("Antigravity and Cursor adapters refuse a turn with images before running anything", async (t) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "clero-images-test-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const workspacePolicy = new WorkspacePolicy({ allowedDirectories: [workspace] });
  const missing = path.join(workspace, "no-such-harness");
  const args = { prompt: "look", cwd: workspace, images: [image("a.png", "image/png", PNG)] };
  const context = { requestId: "r", taskId: "t" };
  assert.equal(await rejectedCode(new AntigravityCliAdapter({ workspacePolicy, command: missing }).startTask(args, context)), "images_unsupported_provider");
  assert.equal(await rejectedCode(new CursorCliAdapter({ workspacePolicy, command: missing }).startTask(args, context)), "images_unsupported_provider");
});

// ---------------------------------------------------------------- files

test("image paths are generated, never taken from the given name, on POSIX and Windows", () => {
  const images = parseTurnImages({ images: [image("..\\..\\Windows\\evil.png", "image/png", PNG), image("../../etc/x.jpg", "image/jpeg", JPEG)] });
  const windowsDirectory = "C:\\Users\\Ann Lee\\AppData\\Local\\Temp\\clero-turn-images-a1B2c3";
  assert.deepEqual(turnImageFilePaths(windowsDirectory, images, path.win32), [
    "C:\\Users\\Ann Lee\\AppData\\Local\\Temp\\clero-turn-images-a1B2c3\\image-1.png",
    "C:\\Users\\Ann Lee\\AppData\\Local\\Temp\\clero-turn-images-a1B2c3\\image-2.jpg"
  ]);
  assert.deepEqual(turnImageFilePaths("/tmp/clero-turn-images-x", images, path.posix), [
    "/tmp/clero-turn-images-x/image-1.png",
    "/tmp/clero-turn-images-x/image-2.jpg"
  ]);
  assert.deepEqual(codexImageArgs(turnImageFilePaths(windowsDirectory, images, path.win32)), [
    "--image=C:\\Users\\Ann Lee\\AppData\\Local\\Temp\\clero-turn-images-a1B2c3\\image-1.png",
    "--image=C:\\Users\\Ann Lee\\AppData\\Local\\Temp\\clero-turn-images-a1B2c3\\image-2.jpg"
  ]);
  // Codex splits --image values at commas: such a path is refused, not mangled.
  assert.equal(imageErrorCode(() => codexImageArgs(["C:\\Users\\Lee, Ann\\Temp\\x\\image-1.png"])), "images_unsupported_path");
  assert.equal(turnImagesNote(images), "[2 images attached: ..\\..\\Windows\\evil.png, ../../etc/x.jpg]");
});

test("writes images to a private directory outside the project and removes it on release", async (t) => {
  const base = await mkdtemp(path.join(os.tmpdir(), "clero-images-base-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const images = parseTurnImages({ images: [image("a.png", "image/png", PNG), image("b.gif", "image/gif", GIF)] });
  const files = await writeTurnImages(images, base);
  assert.equal(path.dirname(files.directory), base);
  assert.ok(path.basename(files.directory).startsWith(TURN_IMAGE_DIRECTORY_PREFIX));
  assert.deepEqual(files.paths.map(file => path.basename(file)), ["image-1.png", "image-2.gif"]);
  assert.deepEqual(await readFile(files.paths[0]!), PNG);
  assert.deepEqual(await readFile(files.paths[1]!), GIF);
  if (POSIX) {
    assert.equal((await stat(files.directory)).mode & 0o777, 0o700);
    for (const file of files.paths) assert.equal((await stat(file)).mode & 0o777, 0o600);
  }

  const store = new TurnImageStore({ baseDirectory: () => base });
  assert.equal(await store.write("task_none", []), undefined);
  const stored = await store.write("task_1", images);
  assert.ok(stored && existsSync(stored.directory));
  await store.release("task_1");
  await store.release("task_1");
  assert.equal(existsSync(stored.directory), false);
  const a = await store.write("task_a", images);
  const b = await store.write("task_b", images);
  await store.releaseAll();
  assert.equal(existsSync(a!.directory) || existsSync(b!.directory), false);
});

test("a failed write leaves no directory behind", async (t) => {
  const base = await mkdtemp(path.join(os.tmpdir(), "clero-images-base-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  try {
    await writeTurnImages(parseTurnImages({ images: [image("a.png", "image/png", PNG)] }), path.join(base, "missing", "deeper"));
    assert.fail("expected a failure");
  } catch (error: unknown) {
    assert.ok(error instanceof ToolExecutionError);
    assert.equal(error.errorCode, "tool_failed");
    assert.equal(error.details?.code, "images_write_failed");
  }
  assert.deepEqual(await readdir(base), []);
});

test("the start-up sweep removes only this user's image directories older than a day", async (t) => {
  const base = await mkdtemp(path.join(os.tmpdir(), "clero-images-sweep-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const old = path.join(base, `${TURN_IMAGE_DIRECTORY_PREFIX}old`);
  const recent = path.join(base, `${TURN_IMAGE_DIRECTORY_PREFIX}recent`);
  const unrelated = path.join(base, "something-else");
  for (const directory of [old, recent, unrelated]) {
    await mkdir(directory);
    await writeFile(path.join(directory, "image-1.png"), PNG);
  }
  const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
  await utimes(old, twoDaysAgo, twoDaysAgo);
  await utimes(unrelated, twoDaysAgo, twoDaysAgo);
  if (POSIX) {
    const target = path.join(base, "target");
    await mkdir(target);
    await symlink(target, path.join(base, `${TURN_IMAGE_DIRECTORY_PREFIX}link`));
  }
  assert.equal(await sweepStaleTurnImageDirectories({ baseDirectory: base }), 1);
  assert.equal(existsSync(old), false);
  assert.equal(existsSync(recent), true);
  assert.equal(existsSync(unrelated), true);
  if (POSIX) assert.equal(existsSync(path.join(base, "target")), true);
  assert.equal(await sweepStaleTurnImageDirectories({ baseDirectory: path.join(base, "missing") }), 0);
});

test("the sweep preserves active and ownerless inboxes and removes an exited owner's inbox", async (t) => {
  const base = await mkdtemp(path.join(os.tmpdir(), "clero-inbox-sweep-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const exited = spawnSync(process.execPath, ["-e", ""]);
  assert.equal(exited.status, 0);
  const active = await mkdtemp(path.join(base, `clero-run-inbox-${process.pid}-`));
  const orphan = await mkdtemp(path.join(base, `clero-run-inbox-${exited.pid}-`));
  const legacy = await mkdtemp(path.join(base, "clero-run-inbox-"));
  assert.equal(await sweepStaleTurnImageDirectories({ baseDirectory: base, now: Date.now() + 2 * 86400000 }), 1);
  assert.ok(existsSync(active));
  assert.ok(existsSync(legacy));
  assert.equal(existsSync(orphan), false);
});

// ---------------------------------------------------------------- Claude message, redaction, schema

test("Claude receives the images as base64 blocks before the prompt in one stream-json user message", () => {
  const images = parseTurnImages({ images: [image("a.png", "image/png", PNG), image("b.jpg", "image/jpeg", JPEG)] });
  const line = claudeStreamJsonUserMessage("What is in the picture?", images);
  assert.ok(line.endsWith("\n"));
  assert.equal(line.trimEnd().includes("\n"), false);
  const message = JSON.parse(line);
  assert.equal(message.type, "user");
  assert.equal(message.message.role, "user");
  assert.deepEqual(message.message.content, [
    { type: "image", source: { type: "base64", media_type: "image/png", data: PNG.toString("base64") } },
    { type: "image", source: { type: "base64", media_type: "image/jpeg", data: JPEG.toString("base64") } },
    { type: "text", text: "What is in the picture?" }
  ]);
});

test("harness events lose base64 image bytes; other events are kept as they are", () => {
  const data = PNG.toString("base64");
  const event: JsonObject = {
    type: "user",
    message: {
      content: [{ type: "tool_result", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data } }, { type: "text", text: "ok" }] }]
    },
    extra: { data_base64: data, image_url: `data:image/png;base64,${data}` },
    // An MCP tool result as Codex reports it: image content carries its bytes in `data`.
    item: { type: "mcp_tool_call", result: { content: [{ type: "image", data, mimeType: "image/png" }] } }
  };
  const redacted = redactHarnessEventImages(event);
  const text = JSON.stringify(redacted);
  assert.equal(text.includes(data), false);
  assert.match(text, /image bytes omitted/);
  assert.match(text, /"text":"ok"/);
  assert.equal(JSON.stringify(event).includes(data), true, "the input is not modified");
  const plain: JsonObject = { type: "item.completed", item: { type: "agent_message", text: "hi", data: "not-an-image" } };
  assert.equal(redactHarnessEventImages(plain), plain);
});

test("audited arguments and logs keep only name, type and size of attached images", () => {
  const data = PNG.toString("base64");
  const args: JsonObject = { prompt: "look", images: [image("shot.png", "image/png", PNG)] };
  const audited = auditedToolArguments("coding_agent.start_task", args);
  assert.deepEqual(audited, { prompt: "look", images: [{ name: "shot.png", mime_type: "image/png", bytes: PNG.length }] });
  assert.equal(JSON.stringify(redactTurnImagePayloads({ type: "tool_call", arguments: args })).includes(data), false);
  assert.match(JSON.stringify(redactTurnImagePayloads({ result: { data_base64: data } })), /redacted \d+ base64 chars/);
  // Summaries stay summaries.
  assert.deepEqual(redactTurnImagePayloads({ images: [{ name: "a", mime_type: "image/png", bytes: 7 }] }), { images: [{ name: "a", mime_type: "image/png", bytes: 7 }] });
  // Arguments sent as a JSON-encoded string (a form the registry accepts), at any alias, even encoded twice.
  for (const message of [
    { type: "tool_call", arguments: JSON.stringify(args) },
    { type: "tool_call", input: { arguments: JSON.stringify(args) } },
    { type: "tool_call", arguments: JSON.stringify(JSON.stringify(args)) }
  ]) {
    const redacted = JSON.stringify(redactTurnImagePayloads(message));
    assert.equal(redacted.includes(data), false);
    assert.match(redacted, /shot\.png/);
  }
  const parsed = redactTurnImagePayloads({ arguments: JSON.stringify(args) }) as { arguments: string };
  assert.deepEqual(JSON.parse(parsed.arguments), audited);
  // Text that is not JSON loses its long base64 runs; other text is kept as it is.
  const long = Buffer.concat([PNG, Buffer.alloc(300, 7)]).toString("base64");
  const broken = String(redactTurnImagePayloads(`{"images":[{"name":"a.png","data_base64":"${long}"`));
  assert.equal(broken.includes(long.slice(0, 64)), false);
  assert.match(broken, /^\{"images":\[\{"name":"a\.png","data_base64":"\[redacted \d+ base64 chars\]"$/);
  assert.equal(redactTurnImagePayloads("what does data_base64 mean?"), "what does data_base64 mean?");
  assert.equal(redactTurnImagePayloads('{"a": 1, "note": "data_base64"}'), '{"a": 1, "note": "data_base64"}');
});

test("the registry refuses a start_task whose images is not a list with images_invalid, like the adapter", async () => {
  const registry = new ToolRegistry();
  const adapter = new CodexCliAdapter({ workspacePolicy: new WorkspacePolicy({ allowedDirectories: [os.tmpdir()] }), command: "no-such-codex" });
  for (const definition of new CodingAgentTools(adapter).definitions()) registry.register(definition);
  const leaseGuard = { hasActiveLease: () => true };
  const call = (images: JsonObject["images"]) =>
    registry.execute({ type: "tool_call", request_id: "r", lease_id: "l", tool: "coding_agent.start_task", arguments: { prompt: "look", images } }, leaseGuard);
  for (const images of ["x", { name: "a.png" }, 3]) {
    const result = await call(images);
    assert.ok(result.status === "error");
    assert.equal(result.error_code, "invalid_arguments");
    assert.equal(result.details?.code, "images_invalid");
  }
  // A list reaches the adapter, which refuses a bad item with the same code.
  const item = await call(["x"]);
  assert.ok(item.status === "error");
  assert.equal(item.error_code, "invalid_arguments");
  assert.equal(item.details?.code, "images_invalid");
  // Other refused arguments keep no details.
  const prompt = await registry.execute({ type: "tool_call", request_id: "r", lease_id: "l", tool: "coding_agent.start_task", arguments: { prompt: 3 } }, leaseGuard);
  assert.ok(prompt.status === "error");
  assert.equal(prompt.error_code, "invalid_arguments");
  assert.equal(prompt.details, undefined);
});

test("start_task advertises the images property with its limits; settings list the harnesses that take images", () => {
  const schema = inputSchemaForTool("coding_agent.start_task");
  assert.ok(isJsonObject(schema.properties));
  const images = schema.properties.images;
  assert.ok(isJsonObject(images));
  assert.equal(images.type, "array");
  assert.equal(images.maxItems, 5);
  assert.ok(isJsonObject(images.items) && isJsonObject(images.items.properties));
  const properties = images.items.properties;
  assert.deepEqual((properties.mime_type as JsonObject).enum, ["image/png", "image/jpeg", "image/gif", "image/webp"]);
  assert.equal((properties.data_base64 as JsonObject).maxLength, Math.ceil(CODING_TURN_IMAGE_MAX_BYTES / 3) * 4);
  assert.deepEqual(images.items.required, ["name", "mime_type", "data_base64"]);
  assert.deepEqual(schema.required, ["prompt"]);
  assert.deepEqual(codingTurnImageLimits(["cursor", "codex", "antigravity", "claude-code"]), {
    max_count: 5,
    max_bytes: 8 * 1024 * 1024,
    mime_types: ["image/png", "image/jpeg", "image/gif", "image/webp"],
    providers: ["codex", "claude-code"]
  });
  assert.deepEqual(codingTurnImageLimits(["cursor"]).providers, []);
});

// ---------------------------------------------------------------- adapters (fake harness CLIs)

test("Codex gets --image flags on a first turn and on resume; the files are gone when the turn ends", { skip: !POSIX }, async (t) => {
  const workspace = await realpath(await mkdtemp(path.join(os.tmpdir(), "clero-images-test-")));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const echoed = PNG.toString("base64");
  const { command, runs } = await fakeHarness(workspace, "codex", [
    '{"type":"thread.started","thread_id":"thread_img"}',
    `{"type":"item.completed","item":{"id":"i0","type":"mcp_tool_call","result":{"content":[{"type":"image","source":{"type":"base64","media_type":"image/png","data":"${echoed}"}}]}}}`,
    '{"type":"item.completed","item":{"id":"i1","type":"agent_message","text":"saw it"}}'
  ]);
  const events: string[] = [];
  const adapter = new CodexCliAdapter({
    workspacePolicy: new WorkspacePolicy({ allowedDirectories: [workspace] }),
    command,
    onTaskEvent: (_task, event) => events.push(JSON.stringify(event))
  });
  const images = [image("screen shot.png", "image/png", PNG), image("photo.jpg", "image/jpeg", JPEG)];
  const first = await adapter.startTask(
    { prompt: "what is shown?", cwd: workspace, continue_session: true, session_key: "k", images },
    { requestId: "r1", agentId: "a", taskId: "t1" }
  );
  assert.deepEqual(first.images, [
    { name: "screen shot.png", mime_type: "image/png", bytes: PNG.length },
    { name: "photo.jpg", mime_type: "image/jpeg", bytes: JPEG.length }
  ]);
  const firstStatus = await waitForEnd(adapter, String(first.task_id));
  assert.equal(firstStatus.status, "completed");
  const firstRun = await run(runs, 0);
  const directory = imageDirectoryOf(firstRun.args);
  assert.equal(firstRun.args.indexOf("exec") + 1, firstRun.args.findIndex(arg => arg.startsWith("--image=")));
  assert.deepEqual(firstRun.args.slice(3, 5), [`--image=${path.join(directory, "image-1.png")}`, `--image=${path.join(directory, "image-2.jpg")}`]);
  assert.equal(firstRun.args[5], "--json");
  assert.equal(firstRun.args.at(-1), "-");
  assert.ok(!directory.startsWith(workspace), "images are written outside the project");
  assert.deepEqual(await readFile(path.join(firstRun.directory, "image-1")), PNG);
  assert.deepEqual(await readFile(path.join(firstRun.directory, "image-2")), JPEG);
  assert.equal(firstRun.stdin, "what is shown?");
  await waitUntilGone(directory);

  const second = await adapter.startTask(
    { prompt: "and now?", cwd: workspace, continue_session: true, session_key: "k", images: [image("next.png", "image/png", PNG)] },
    { requestId: "r2", agentId: "a", taskId: "t2" }
  );
  assert.equal(second.resumed_session, true);
  await waitForEnd(adapter, String(second.task_id));
  const secondRun = await run(runs, 1);
  const resumeAt = secondRun.args.indexOf("resume");
  assert.equal(secondRun.args[resumeAt - 1], "exec");
  assert.ok(secondRun.args[resumeAt + 1]!.startsWith("--image="));
  assert.equal(secondRun.args[resumeAt + 2], "--json");
  assert.deepEqual(secondRun.args.slice(-2), ["thread_img", "-"]);
  assert.deepEqual(await readFile(path.join(secondRun.directory, "image-1")), PNG);
  await waitUntilGone(imageDirectoryOf(secondRun.args));

  // Nothing kept or reported carries the bytes, raw stdout included; the start event names the images.
  const raw = await adapter.getOutput(String(first.task_id), { include_raw: true });
  assert.match(String(raw.stdout), /image bytes omitted/);
  assert.match(String(raw.stdout), /"thread_id":"thread_img"/);
  const kept = JSON.stringify([
    events,
    await adapter.getOutput(String(first.task_id)),
    raw,
    await adapter.getOutput(String(first.task_id), { debug: true }),
    await adapter.getStatus(String(first.task_id))
  ]);
  assert.equal(kept.includes(PNG.toString("base64")), false);
  assert.equal(kept.includes(JPEG.toString("base64")), false);
  const started = events.map(event => JSON.parse(event)).find(event => event.type === "process.started");
  assert.deepEqual(started.data.images.map((item: JsonObject) => item.name), ["screen shot.png", "photo.jpg"]);

  // Without images nothing changes.
  const plain = await adapter.startTask({ prompt: "plain", cwd: workspace }, { requestId: "r3", taskId: "t3" });
  await waitForEnd(adapter, String(plain.task_id));
  const plainRun = await run(runs, 2);
  assert.equal(plainRun.args.some(arg => arg.startsWith("--image")), false);
  assert.equal("images" in plain, false);
});

test("Codex image files are removed when the turn fails, is cancelled, cannot start, or the adapter is disposed", { skip: !POSIX }, async (t) => {
  const workspace = await realpath(await mkdtemp(path.join(os.tmpdir(), "clero-images-test-")));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const workspacePolicy = new WorkspacePolicy({ allowedDirectories: [workspace] });
  const args = { prompt: "look", cwd: workspace, images: [image("a.png", "image/png", PNG)] };

  const failing = await fakeHarness(workspace, "codex-fail", ['{"type":"thread.started","thread_id":"t"}'], { exitCode: 1 });
  const failAdapter = new CodexCliAdapter({ workspacePolicy, command: failing.command });
  const failed = await failAdapter.startTask(args, { requestId: "r1", taskId: "t1" });
  assert.equal((await waitForEnd(failAdapter, String(failed.task_id))).status, "failed");
  await waitUntilGone(imageDirectoryOf((await run(failing.runs, 0)).args));

  const slow = await fakeHarness(workspace, "codex-slow", ['{"type":"thread.started","thread_id":"t"}'], { sleep: 30 });
  const slowAdapter = new CodexCliAdapter({ workspacePolicy, command: slow.command });
  const cancelled = await slowAdapter.startTask(args, { requestId: "r2", taskId: "t2" });
  await waitForRun(slow.runs, 0);
  await slowAdapter.cancel(String(cancelled.task_id));
  assert.equal((await slowAdapter.getStatus(String(cancelled.task_id))).status, "cancelled");
  await waitUntilGone(imageDirectoryOf((await run(slow.runs, 0)).args));

  const disposed = await slowAdapter.startTask(args, { requestId: "r3", taskId: "t3" });
  await waitForRun(slow.runs, 1);
  const disposedDirectory = imageDirectoryOf((await run(slow.runs, 1)).args);
  assert.equal(existsSync(disposedDirectory), true);
  await slowAdapter.dispose();
  assert.equal(existsSync(disposedDirectory), false);
  await slowAdapter.cancel(String(disposed.task_id));

  const startedArgs: string[][] = [];
  const missingAdapter = new CodexCliAdapter({
    workspacePolicy,
    command: path.join(workspace, "no-such-codex"),
    onTaskEvent: (_task, event) => {
      if (event.type === "process.started") startedArgs.push(event.data?.args as string[]);
    }
  });
  const missing = await missingAdapter.startTask(args, { requestId: "r4", taskId: "t4" });
  assert.equal((await waitForEnd(missingAdapter, String(missing.task_id))).status, "failed");
  await waitUntilGone(imageDirectoryOf(startedArgs[0]!));
});

test("Codex refuses invalid images before running anything", { skip: !POSIX }, async (t) => {
  const workspace = await realpath(await mkdtemp(path.join(os.tmpdir(), "clero-images-test-")));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const { command, runs } = await fakeHarness(workspace, "codex", []);
  const adapter = new CodexCliAdapter({ workspacePolicy: new WorkspacePolicy({ allowedDirectories: [workspace] }), command });
  const six = Array.from({ length: 6 }, (_, index) => image(`${index}.png`, "image/png", PNG));
  assert.equal(await rejectedCode(adapter.startTask({ prompt: "x", cwd: workspace, images: six }, { requestId: "r", taskId: "t" })), "images_too_many");
  assert.equal(await rejectedCode(adapter.startTask({ prompt: "x", cwd: workspace, images: [image("a.png", "image/png", JPEG)] }, { requestId: "r", taskId: "t" })), "images_content_mismatch");
  assert.deepEqual(await readdir(runs), []);
});

test("Codex rejects invalid effort and ephemeral live resumes before staging images or spawning", { skip: !POSIX }, async (t) => {
  const workspace = await realpath(await mkdtemp(path.join(os.tmpdir(), "clero-images-test-")));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const { command, runs } = await fakeHarness(workspace, "codex", []);
  const adapter = new CodexCliAdapter({ workspacePolicy: new WorkspacePolicy({ allowedDirectories: [workspace] }), command });
  // The image directory goes to the temp directory, here a private one.
  const temp = path.join(workspace, "temp");
  await mkdir(temp);
  const originalTmpdir = process.env.TMPDIR;
  process.env.TMPDIR = temp;
  t.after(() => {
    if (originalTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = originalTmpdir;
  });
  assert.equal(os.tmpdir(), temp);
  // The shared schema allows "max"; Codex does not take it.
  const args = { prompt: "x", cwd: workspace, images: [image("a.png", "image/png", PNG)] };
  const context = { requestId: "r", taskId: "t" };
  for (const live_input of [false, true]) {
    await assert.rejects(adapter.startTask({ ...args, reasoning_effort: "max", live_input }, context), /reasoning_effort must be one of/);
  }
  await assert.rejects(adapter.startTask({
    ...args, live_input: true, continue_session: true, provider_session_id: "previous", ephemeral: true
  }, context), /cannot resume a sidebar session in ephemeral mode/);
  assert.deepEqual(await readdir(temp), []);
  assert.deepEqual(await readdir(runs), []);
});

test("approval previews keep the prompt visible however long the image names are", async (t) => {
  const workspace = await realpath(await mkdtemp(path.join(os.tmpdir(), "clero-images-test-")));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const workspacePolicy = new WorkspacePolicy({ allowedDirectories: [workspace] });
  const requests: JsonObject[] = [];
  const approvalProvider = {
    requestApproval: async (request: { metadata?: JsonObject }) => {
      requests.push(request.metadata ?? {});
      return { approved: false, reason: "no" };
    }
  };
  const missing = path.join(workspace, "no-such-harness");
  const prompt = "Please make the header match the screenshot.";
  const images = [image(`${"a".repeat(251)}.png`, "image/png", PNG), image(`${"b".repeat(251)}.png`, "image/png", PNG)];
  const context = { requestId: "r", taskId: "t" };
  const denied = { errorCode: "approval_denied" };
  await assert.rejects(
    new CodexCliAdapter({ workspacePolicy, command: missing, approvalProvider }).startTask({ prompt, cwd: workspace, sandbox: "workspace-write", images }, context),
    denied
  );
  await assert.rejects(
    new ClaudeCodeAdapter({ workspacePolicy, command: missing, approvalProvider }).startTask({ prompt, cwd: workspace, permission_mode: "acceptEdits", images }, context),
    denied
  );
  assert.equal(requests.length, 2);
  for (const metadata of requests) {
    const preview = String(metadata.prompt_preview);
    assert.ok(preview.length <= 500);
    assert.ok(preview.startsWith("[2 images attached: aaa"), preview.slice(0, 40));
    assert.ok(preview.endsWith(`\n${prompt}`), preview.slice(-80));
  }
  // A short note is shown whole.
  const shortRequests = requests.length;
  await assert.rejects(
    new CodexCliAdapter({ workspacePolicy, command: missing, approvalProvider }).startTask(
      { prompt, cwd: workspace, sandbox: "workspace-write", images: [image("shot.png", "image/png", PNG)] },
      context
    ),
    denied
  );
  assert.equal(requests[shortRequests]!.prompt_preview, `[1 image attached: shot.png]\n${prompt}`);
});

test("Claude waits indefinitely for background workers by default and honors a configured ceiling", { skip: !POSIX }, async (t) => {
  const workspace = await realpath(await mkdtemp(path.join(os.tmpdir(), "clero-claude-wait-")));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const command = path.join(workspace, "claude");
  await writeFile(command, `#!/bin/sh
printf '{"type":"result","result":"%s"}\\n' "$CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS"
if [ "$CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS" = "0" ]; then exec sleep 60; fi
`, { mode: 0o755 });
  const adapter = new ClaudeCodeAdapter({ workspacePolicy: new WorkspacePolicy({ allowedDirectories: [workspace] }), command });
  const key = "CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS";
  const original = process.env[key];
  t.after(() => {
    if (original === undefined) delete process.env[key];
    else process.env[key] = original;
  });
  delete process.env[key];
  const args = { prompt: "delegate", cwd: workspace };
  const task = await adapter.startTask(args, { requestId: "default" });
  const taskId = String(task.task_id);
  t.after(async () => { await adapter.cancel(taskId); });
  let status = await adapter.getStatus(taskId);
  for (let attempt = 0; attempt < 200 && status.final_message == null; attempt++) {
    await delay(25);
    status = await adapter.getStatus(taskId);
  }
  assert.equal(status.final_message, "0");
  assert.equal(status.status, "running");
  assert.equal((await adapter.cancel(taskId)).status, "cancelled");

  process.env[key] = "7200000";
  const custom = await adapter.startTask(args, { requestId: "custom" });
  assert.equal((await waitForEnd(adapter, String(custom.task_id))).final_message, "7200000");
});

test("Claude Code gets the images in a stream-json stdin message on a first turn and on resume", { skip: !POSIX }, async (t) => {
  const workspace = await realpath(await mkdtemp(path.join(os.tmpdir(), "clero-images-test-")));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const echoed = PNG.toString("base64");
  const { command, runs } = await fakeHarness(workspace, "claude", [
    '{"type":"system","subtype":"init","session_id":"sess_img"}',
    `{"type":"user","message":{"role":"user","content":[{"type":"tool_result","content":[{"type":"image","source":{"type":"base64","media_type":"image/png","data":"${echoed}"}}]}]},"session_id":"sess_img"}`,
    '{"type":"assistant","message":{"content":[{"type":"text","text":"a cat"}]},"session_id":"sess_img"}',
    '{"type":"result","subtype":"success","result":"a cat","session_id":"sess_img"}'
  ]);
  const events: string[] = [];
  const adapter = new ClaudeCodeAdapter({
    workspacePolicy: new WorkspacePolicy({ allowedDirectories: [workspace] }),
    command,
    permissionMode: "plan",
    onTaskEvent: (_task, event) => events.push(JSON.stringify(event))
  });
  const first = await adapter.startTask(
    { prompt: "what is shown?", cwd: workspace, continue_session: true, session_key: "k", images: [image("cat.png", "image/png", PNG)] },
    { requestId: "r1", agentId: "a", taskId: "t1" }
  );
  assert.deepEqual(first.images, [{ name: "cat.png", mime_type: "image/png", bytes: PNG.length }]);
  const firstStatus = await waitForEnd(adapter, String(first.task_id));
  assert.equal(firstStatus.status, "completed");
  assert.equal(firstStatus.final_message, "a cat");
  const firstRun = await run(runs, 0);
  assert.deepEqual(firstRun.args, ["-p", "--output-format", "stream-json", "--verbose", "--permission-mode", "plan", "--input-format", "stream-json"]);
  const message = JSON.parse(firstRun.stdin);
  assert.deepEqual(message.message.content, [
    { type: "image", source: { type: "base64", media_type: "image/png", data: PNG.toString("base64") } },
    { type: "text", text: "what is shown?" }
  ]);

  const second = await adapter.startTask(
    { prompt: "and this?", cwd: workspace, continue_session: true, session_key: "k", images: [image("dog.jpg", "image/jpeg", JPEG)] },
    { requestId: "r2", agentId: "a", taskId: "t2" }
  );
  assert.equal(second.resumed_session, true);
  await waitForEnd(adapter, String(second.task_id));
  const secondRun = await run(runs, 1);
  assert.deepEqual(secondRun.args.slice(6), ["--input-format", "stream-json", "--resume", "sess_img"]);
  assert.equal(JSON.parse(secondRun.stdin).message.content[0].source.media_type, "image/jpeg");

  // The echoed image block lost its bytes before it was kept or forwarded, raw stdout included.
  const raw = await adapter.getOutput(String(first.task_id), { include_raw: true });
  assert.match(String(raw.stdout), /image bytes omitted/);
  assert.match(String(raw.stdout), /"result":"a cat"/);
  const kept = JSON.stringify([events, await adapter.getOutput(String(first.task_id)), raw, await adapter.getOutput(String(first.task_id), { debug: true })]);
  assert.equal(kept.includes(echoed), false);

  // Without images the prompt stays plain text on stdin.
  const plain = await adapter.startTask({ prompt: "plain", cwd: workspace }, { requestId: "r3", taskId: "t3" });
  await waitForEnd(adapter, String(plain.task_id));
  const plainRun = await run(runs, 2);
  assert.equal(plainRun.args.includes("--input-format"), false);
  assert.equal(plainRun.stdin, "plain");

  assert.equal(
    await rejectedCode(adapter.startTask({ prompt: "x", cwd: workspace, images: [image("a.gif", "image/gif", PNG)] }, { requestId: "r4", taskId: "t4" })),
    "images_content_mismatch"
  );
  assert.equal((await readdir(runs)).length, 3);
});
