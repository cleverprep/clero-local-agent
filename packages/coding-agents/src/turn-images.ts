import { lstat, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { RUN_INBOX_PREFIX, inboxOwnerHasExited } from "./live-input.ts";
import { ToolExecutionError } from "@clero-local-agent/mcp-runtime";
import {
  CODING_TURN_IMAGE_MAX_BASE64_LENGTH,
  CODING_TURN_IMAGE_MAX_BYTES,
  CODING_TURN_IMAGE_MAX_COUNT,
  CODING_TURN_IMAGE_MAX_NAME_LENGTH,
  CODING_TURN_IMAGE_MIME_TYPES,
  CODING_TURN_IMAGE_PROVIDERS,
  isJsonObject,
  type CodingTurnImageMimeType,
  type JsonObject,
  type JsonValue
} from "@clero-local-agent/protocol";

/**
 * Images attached to one coding turn (coding_agent.start_task `images`):
 * validation, the private per-turn directory Codex reads them from, the
 * Claude Code stream-json message that carries them, and the redaction that
 * keeps their bytes out of events, logs and results.
 */

/**
 * Stable codes in a refused call's `details.code`. The error_code is
 * invalid_arguments, except tool_failed for images_write_failed.
 */
export type TurnImageErrorCode =
  | "images_invalid"
  | "images_too_many"
  | "images_too_large"
  | "images_empty"
  | "images_unsupported_type"
  | "images_bad_base64"
  | "images_content_mismatch"
  | "images_unsupported_provider"
  | "images_unsupported_path"
  | "images_write_failed";

export type TurnImage = {
  /** Display name, sanitized; never used as a path. */
  name: string;
  mimeType: CodingTurnImageMimeType;
  data: Buffer;
};

export type TurnImageSummary = { name: string; mime_type: CodingTurnImageMimeType; bytes: number };

export type TurnImageFiles = {
  directory: string;
  /** Absolute paths, in the order of the images. */
  paths: string[];
};

/** Prefix of every per-turn image directory, directly inside the temp directory. */
export const TURN_IMAGE_DIRECTORY_PREFIX = "clero-turn-images-";
/** Leftover per-turn directories older than this are removed when the daemon starts. */
export const TURN_IMAGE_STALE_AFTER_MS = 24 * 60 * 60 * 1000;

const EXTENSIONS: Readonly<Record<CodingTurnImageMimeType, string>> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp"
};

const TYPE_LABELS: Readonly<Record<CodingTurnImageMimeType, string>> = {
  "image/png": "PNG",
  "image/jpeg": "JPEG",
  "image/gif": "GIF",
  "image/webp": "WebP"
};

export function turnImageError(code: TurnImageErrorCode, message: string, details: JsonObject = {}): ToolExecutionError {
  return new ToolExecutionError("invalid_arguments", message, { code, ...details });
}

export function harnessAcceptsTurnImages(provider: string): boolean {
  return (CODING_TURN_IMAGE_PROVIDERS as readonly string[]).includes(provider);
}

/** True when the call carries at least one image (an empty list or null is no image). */
export function hasTurnImages(args: JsonObject): boolean {
  const images = args.images;
  if (images === undefined || images === null) return false;
  return !Array.isArray(images) || images.length > 0;
}

/** Refuses a call with images on a harness that cannot pass them to its model. */
export function refuseTurnImages(args: JsonObject, provider: string, label: string): void {
  if (!hasTurnImages(args)) return;
  throw turnImageError(
    "images_unsupported_provider",
    `The ${label} harness cannot receive images; only ${CODING_TURN_IMAGE_PROVIDERS.join(" and ")} can. Start the turn on one of those, or without images.`,
    { provider, supported_providers: [...CODING_TURN_IMAGE_PROVIDERS] }
  );
}

/**
 * The validated images of a start_task call; [] when there are none. Refuses
 * the whole call when the shape, a type, a size or the count is wrong, or the
 * bytes do not look like the declared image type (magic bytes; the name and
 * the declared type are never trusted on their own).
 */
export function parseTurnImages(args: JsonObject): TurnImage[] {
  const raw = args.images;
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw turnImageError("images_invalid", "images must be a list of { name, mime_type, data_base64 } objects.");
  }
  if (raw.length > CODING_TURN_IMAGE_MAX_COUNT) {
    throw turnImageError(
      "images_too_many",
      `At most ${CODING_TURN_IMAGE_MAX_COUNT} images can be attached to one turn; this call has ${raw.length}.`,
      { count: raw.length, max_count: CODING_TURN_IMAGE_MAX_COUNT }
    );
  }
  return raw.map((entry, index) => parseTurnImage(entry, index));
}

function parseTurnImage(entry: JsonValue, index: number): TurnImage {
  const at = { index };
  if (!isJsonObject(entry)) {
    throw turnImageError("images_invalid", `Image ${index + 1} must be an object with name, mime_type and data_base64.`, at);
  }
  const unknownKeys = Object.keys(entry).filter(key => key !== "name" && key !== "mime_type" && key !== "data_base64");
  if (unknownKeys.length > 0) {
    throw turnImageError("images_invalid", `Image ${index + 1} has unexpected fields: ${unknownKeys.slice(0, 5).map(key => key.slice(0, 40)).join(", ")}.`, at);
  }
  const { name, mime_type: mimeType, data_base64: encoded } = entry;
  if (typeof name !== "string" || name.trim().length === 0 || name.length > CODING_TURN_IMAGE_MAX_NAME_LENGTH) {
    throw turnImageError("images_invalid", `Image ${index + 1} needs a name of 1 to ${CODING_TURN_IMAGE_MAX_NAME_LENGTH} characters.`, at);
  }
  const displayName = sanitizeImageName(name);
  if (typeof mimeType !== "string" || !(CODING_TURN_IMAGE_MIME_TYPES as readonly string[]).includes(mimeType)) {
    throw turnImageError(
      "images_unsupported_type",
      `Image ${index + 1} (${displayName}) has type ${typeof mimeType === "string" ? mimeType.slice(0, 100) : "none"}; supported types are ${CODING_TURN_IMAGE_MIME_TYPES.join(", ")}.`,
      { ...at, supported_types: [...CODING_TURN_IMAGE_MIME_TYPES] }
    );
  }
  const declared = mimeType as CodingTurnImageMimeType;
  if (typeof encoded !== "string") {
    throw turnImageError("images_bad_base64", `Image ${index + 1} (${displayName}) needs data_base64 as a base64 string.`, at);
  }
  const compact = encoded.replace(/[\t\n\r ]/g, "");
  if (compact.length > CODING_TURN_IMAGE_MAX_BASE64_LENGTH) {
    throw tooLarge(index, displayName, Math.floor((compact.length * 3) / 4));
  }
  if (compact.length === 0) {
    throw turnImageError("images_empty", `Image ${index + 1} (${displayName}) is empty.`, at);
  }
  if (compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) {
    throw turnImageError(
      "images_bad_base64",
      `Image ${index + 1} (${displayName}) is not valid standard base64 (padded, no data: URL prefix).`,
      at
    );
  }
  const data = Buffer.from(compact, "base64");
  if (data.length > CODING_TURN_IMAGE_MAX_BYTES) {
    throw tooLarge(index, displayName, data.length);
  }
  const detected = detectImageType(data);
  if (detected !== declared) {
    throw turnImageError(
      "images_content_mismatch",
      detected
        ? `Image ${index + 1} (${displayName}) is declared as ${declared} but its bytes are a ${TYPE_LABELS[detected]} image.`
        : `Image ${index + 1} (${displayName}) is declared as ${declared} but its bytes are not a ${TYPE_LABELS[declared]} image.`,
      { ...at, declared_type: declared, detected_type: detected ?? null }
    );
  }
  return { name: displayName, mimeType: declared, data };
}

function tooLarge(index: number, name: string, bytes: number): ToolExecutionError {
  return turnImageError(
    "images_too_large",
    `Image ${index + 1} (${name}) is ${bytes} bytes; each image may be at most ${CODING_TURN_IMAGE_MAX_BYTES} bytes.`,
    { index, bytes, max_bytes: CODING_TURN_IMAGE_MAX_BYTES }
  );
}

/** The image type the bytes start with, by magic number; undefined when none matches. */
export function detectImageType(data: Uint8Array): CodingTurnImageMimeType | undefined {
  const startsWith = (bytes: number[], offset = 0) =>
    data.length >= offset + bytes.length && bytes.every((byte, index) => data[offset + index] === byte);
  if (startsWith([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (startsWith([0xff, 0xd8, 0xff])) return "image/jpeg";
  if (startsWith([0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) || startsWith([0x47, 0x49, 0x46, 0x38, 0x39, 0x61])) return "image/gif";
  if (startsWith([0x52, 0x49, 0x46, 0x46]) && startsWith([0x57, 0x45, 0x42, 0x50], 8)) return "image/webp";
  return undefined;
}

/** A display name without control characters or line breaks. */
export function sanitizeImageName(name: string): string {
  const cleaned = name.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ").replace(/\s+/g, " ").trim();
  return (cleaned || "image").slice(0, CODING_TURN_IMAGE_MAX_NAME_LENGTH);
}

export function summarizeTurnImages(images: readonly TurnImage[]): TurnImageSummary[] {
  return images.map(image => ({ name: image.name, mime_type: image.mimeType, bytes: image.data.length }));
}

/** One line a reader of a prompt preview sees for the attached images, e.g. `[2 images attached: a.png, b.png]`. */
export function turnImagesNote(images: readonly TurnImage[]): string {
  if (images.length === 0) return "";
  const names = images.map(image => image.name).join(", ");
  return `[${images.length} image${images.length === 1 ? "" : "s"} attached: ${names}]`;
}

/**
 * The file name the Connector gives image `index` (zero-based): generated,
 * never the given name, so it is safe on every platform.
 */
export function turnImageFileName(index: number, mimeType: CodingTurnImageMimeType): string {
  return `image-${index + 1}${EXTENSIONS[mimeType]}`;
}

/** The absolute paths the images get inside `directory`; `paths` is path.win32 or path.posix in tests. */
export function turnImageFilePaths(
  directory: string,
  images: readonly Pick<TurnImage, "mimeType">[],
  paths: typeof path.posix = path
): string[] {
  return images.map((image, index) => paths.join(directory, turnImageFileName(index, image.mimeType)));
}

/**
 * Writes the images to a new private directory inside `baseDirectory` (the
 * user's temp directory by default, outside any repository): the directory is
 * created by mkdtemp with owner-only access (0700 on POSIX; on Windows the
 * per-user temp directory's ACL applies) and each file is created exclusively
 * with mode 0600. On any failure the directory is removed again.
 */
export async function writeTurnImages(images: readonly TurnImage[], baseDirectory: string = os.tmpdir()): Promise<TurnImageFiles> {
  let directory: string | undefined;
  try {
    directory = await mkdtemp(path.join(baseDirectory, TURN_IMAGE_DIRECTORY_PREFIX));
    const filePaths = turnImageFilePaths(directory, images);
    for (const [index, image] of images.entries()) {
      await writeFile(filePaths[index]!, image.data, { mode: 0o600, flag: "wx" });
    }
    return { directory, paths: filePaths };
  } catch (error: unknown) {
    if (directory) await removeTurnImageDirectory(directory);
    const reason = error instanceof Error && "code" in error ? String((error as NodeJS.ErrnoException).code) : "unknown";
    throw new ToolExecutionError("tool_failed", "The attached images could not be saved for the harness on this computer.", {
      code: "images_write_failed",
      reason
    });
  }
}

export async function removeTurnImageDirectory(directory: string): Promise<void> {
  await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => undefined);
}

/**
 * The per-turn image directories of one adapter, by task id. `release` is
 * idempotent and called on every way a turn ends; `releaseAll` on dispose.
 */
export class TurnImageStore {
  private readonly directories = new Map<string, string>();
  private readonly baseDirectory: () => string;

  constructor(options: { baseDirectory?: () => string } = {}) {
    this.baseDirectory = options.baseDirectory ?? (() => os.tmpdir());
  }

  async write(taskId: string, images: readonly TurnImage[]): Promise<TurnImageFiles | undefined> {
    if (images.length === 0) return undefined;
    const files = await writeTurnImages(images, this.baseDirectory());
    this.directories.set(taskId, files.directory);
    return files;
  }

  has(taskId: string): boolean {
    return this.directories.has(taskId);
  }

  release(taskId: string): Promise<void> {
    const directory = this.directories.get(taskId);
    if (!directory) return Promise.resolve();
    this.directories.delete(taskId);
    return removeTurnImageDirectory(directory);
  }

  async releaseAll(): Promise<void> {
    await Promise.all([...this.directories.keys()].map(taskId => this.release(taskId)));
  }
}

/**
 * Remove old per-turn image directories and inboxes whose owning process has exited.
 * Only real directories owned by this user (on POSIX) qualify. Return the removal count.
 */
export async function sweepStaleTurnImageDirectories(options: {
  baseDirectory?: string;
  maxAgeMs?: number;
  now?: number;
} = {}): Promise<number> {
  const baseDirectory = options.baseDirectory ?? os.tmpdir();
  const maxAgeMs = options.maxAgeMs ?? TURN_IMAGE_STALE_AFTER_MS;
  const now = options.now ?? Date.now();
  let entries: string[];
  try {
    entries = await readdir(baseDirectory);
  } catch {
    return 0;
  }
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  let removed = 0;
  for (const entry of entries) {
    const inbox = entry.startsWith(RUN_INBOX_PREFIX);
    if (!entry.startsWith(TURN_IMAGE_DIRECTORY_PREFIX) && !inbox) continue;
    const directory = path.join(baseDirectory, entry);
    try {
      const info = await lstat(directory);
      if (!info.isDirectory() || info.isSymbolicLink()) continue;
      if (uid !== undefined && info.uid !== uid) continue;
      if (now - info.mtimeMs < maxAgeMs) continue;
      if (inbox && !inboxOwnerHasExited(entry)) continue;
      await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      removed += 1;
    } catch {
      // Gone already, or not ours to remove.
    }
  }
  return removed;
}

/**
 * Codex CLI image flags: one `--image=<path>` per image. The `=` form keeps a
 * path from being read as a prompt or session id; the flags must be followed
 * by another option (not a positional) because `exec --image` takes several
 * values. Codex splits an --image value at commas, so a path with a comma
 * cannot be passed and the turn is refused instead of losing the image.
 */
export function codexImageArgs(paths: readonly string[]): string[] {
  for (const imagePath of paths) {
    if (imagePath.includes(",")) {
      throw turnImageError(
        "images_unsupported_path",
        "Codex cannot receive images saved under a folder whose path contains a comma; this computer's temp folder has one.",
        {}
      );
    }
  }
  return paths.map(imagePath => `--image=${imagePath}`);
}

/**
 * The single stream-json user message Claude Code reads on stdin
 * (`claude -p --input-format stream-json`): the images as base64 image
 * blocks, then the prompt text. The images travel inside the message, so
 * Claude sees them whatever its permission mode or tools.
 */
export function claudeStreamJsonUserMessage(prompt: string, images: readonly TurnImage[], uuid?: string): string {
  const content: JsonValue[] = images.map(image => ({
    type: "image",
    source: { type: "base64", media_type: image.mimeType, data: image.data.toString("base64") }
  }));
  content.push({ type: "text", text: prompt });
  return `${JSON.stringify({ type: "user", uuid, message: { role: "user", content } })}\n`;
}

/**
 * A harness event safe to keep and forward: base64 image blocks
 * (`{ type: "image", source: { type: "base64", data } }`, and MCP's
 * `{ type: "image", data, mimeType }`) and `data_base64` strings lose their
 * bytes. Returns the event itself when nothing matched.
 */
export function redactHarnessEventImages(event: JsonObject): JsonObject {
  const redacted = redactImageValue(event, 0);
  return redacted.changed ? (redacted.value as JsonObject) : event;
}

function redactImageValue(value: JsonValue, depth: number): { value: JsonValue; changed: boolean } {
  if (depth > 40 || value === null || typeof value !== "object") {
    return { value, changed: false };
  }
  if (Array.isArray(value)) {
    let changed = false;
    const items = value.map(item => {
      const result = redactImageValue(item, depth + 1);
      changed ||= result.changed;
      return result.value;
    });
    return changed ? { value: items, changed } : { value, changed: false };
  }
  let changed = false;
  const out: JsonObject = {};
  for (const [key, item] of Object.entries(value)) {
    if (key === "data_base64" && typeof item === "string" && item.length > 0) {
      out[key] = `[image bytes omitted: ${item.length} base64 chars]`;
      changed = true;
      continue;
    }
    // Anthropic image source blocks ({ type: "base64", data }) and MCP image content ({ type: "image", data, mimeType }).
    if (key === "data" && typeof item === "string" && (value.type === "base64" || value.type === "image") && item.length > 0) {
      out[key] = `[image bytes omitted: ${item.length} base64 chars]`;
      changed = true;
      continue;
    }
    if ((key === "image_url" || (key === "url" && value.type === "image")) && typeof item === "string" && /^data:/i.test(item)) {
      out[key] = "[image bytes omitted]";
      changed = true;
      continue;
    }
    const result = redactImageValue(item, depth + 1);
    changed ||= result.changed;
    out[key] = result.value;
  }
  return changed ? { value: out, changed } : { value, changed: false };
}
