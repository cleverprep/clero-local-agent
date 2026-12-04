import type { JsonObject, JsonValue } from "./index.ts";

/**
 * Images attached to one coding turn: the optional `images` argument of
 * coding_agent.start_task. Advertising the property in the start_task input
 * schema is the capability flag (the server sends an argument only when the
 * advertised schema has it); the limits are also advertised as
 * `settings.coding_agent.turn_images` in hello/heartbeat capabilities.
 */
export const CODING_TURN_IMAGE_MIME_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;
export type CodingTurnImageMimeType = (typeof CODING_TURN_IMAGE_MIME_TYPES)[number];
/** Images per turn. */
export const CODING_TURN_IMAGE_MAX_COUNT = 5;
/** Decoded bytes per image. */
export const CODING_TURN_IMAGE_MAX_BYTES = 8 * 1024 * 1024;
/** Characters of standard base64 (padding included) that encode CODING_TURN_IMAGE_MAX_BYTES. */
export const CODING_TURN_IMAGE_MAX_BASE64_LENGTH = Math.ceil(CODING_TURN_IMAGE_MAX_BYTES / 3) * 4;
export const CODING_TURN_IMAGE_MAX_NAME_LENGTH = 255;
/** Harnesses that really pass images to the model; the others refuse a turn with images. */
export const CODING_TURN_IMAGE_PROVIDERS = ["codex", "claude-code"] as const;

export type CodingTurnImageLimits = {
  max_count: number;
  max_bytes: number;
  mime_types: string[];
  /** Enabled harnesses that accept images (a subset of CODING_TURN_IMAGE_PROVIDERS). */
  providers: string[];
};

export function codingTurnImageLimits(enabledProviders?: readonly string[]): CodingTurnImageLimits {
  const supported: readonly string[] = CODING_TURN_IMAGE_PROVIDERS;
  return {
    max_count: CODING_TURN_IMAGE_MAX_COUNT,
    max_bytes: CODING_TURN_IMAGE_MAX_BYTES,
    mime_types: [...CODING_TURN_IMAGE_MIME_TYPES],
    providers: enabledProviders ? enabledProviders.filter(provider => supported.includes(provider)) : [...supported]
  };
}

/** The `images` property of the coding_agent.start_task input schema. */
export function codingTurnImagesSchema(): JsonObject {
  return {
    type: "array",
    description:
      `Images attached to this turn, for example a pasted screenshot; the harness receives them with the prompt. ` +
      `Only the ${CODING_TURN_IMAGE_PROVIDERS.join(" and ")} harnesses accept images: any other harness refuses the call. ` +
      `At most ${CODING_TURN_IMAGE_MAX_COUNT} images, each at most ${CODING_TURN_IMAGE_MAX_BYTES} bytes decoded, ` +
      `of type ${CODING_TURN_IMAGE_MIME_TYPES.join(", ")}; the bytes must be an image of the declared type. ` +
      `Supply these from the person's attachments; never invent them.`,
    maxItems: CODING_TURN_IMAGE_MAX_COUNT,
    items: {
      type: "object",
      additionalProperties: false,
      properties: {
        name: {
          type: "string",
          description: "Display name of the image, e.g. its original file name. Never used as a path.",
          maxLength: CODING_TURN_IMAGE_MAX_NAME_LENGTH
        },
        mime_type: {
          type: "string",
          description: "Declared image type; checked against the bytes.",
          enum: [...CODING_TURN_IMAGE_MIME_TYPES]
        },
        data_base64: {
          type: "string",
          description: "The image bytes, standard base64 (RFC 4648 section 4, padded), no data: URL prefix.",
          maxLength: CODING_TURN_IMAGE_MAX_BASE64_LENGTH
        }
      },
      required: ["name", "mime_type", "data_base64"]
    }
  };
}

/** Decoded byte count of a standard base64 string (whitespace ignored), without decoding it. */
export function base64DecodedLength(value: string): number {
  let length = 0;
  let padding = 0;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) continue;
    length += 1;
    if (code === 0x3d) padding += 1;
  }
  return Math.max(0, Math.floor((length * 3) / 4) - padding);
}

/**
 * A copy of `value` safe to log or store: every `images` array of
 * `{ name, mime_type, data_base64 }` items becomes `{ name, mime_type, bytes }`,
 * and any other `data_base64` string becomes a short "[redacted …]" marker.
 * A string that mentions data_base64 (tool arguments may arrive as a
 * JSON-encoded string) is redacted as the JSON it holds; when it is not valid
 * JSON, its long base64 runs are.
 */
export function redactTurnImagePayloads(value: unknown, depth = 0): unknown {
  if (typeof value === "string") {
    return depth <= 32 && value.includes("data_base64") ? redactTurnImagePayloadText(value, depth) : value;
  }
  if (depth > 32 || value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(item => redactTurnImagePayloads(item, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (key === "images" && Array.isArray(item)) {
      out[key] = item.map(image => summarizeImageEntry(image));
    } else if (key === "data_base64" && typeof item === "string") {
      out[key] = `[redacted ${item.length} base64 chars]`;
    } else {
      out[key] = redactTurnImagePayloads(item, depth + 1);
    }
  }
  return out;
}

/** A JSON text with its image bytes redacted; the text itself when it holds none. */
function redactTurnImagePayloadText(text: string, depth: number): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return text.replace(/[A-Za-z0-9+/]{64,}={0,2}/g, run => `[redacted ${run.length} base64 chars]`);
  }
  const redacted = JSON.stringify(redactTurnImagePayloads(parsed, depth + 1));
  return redacted === JSON.stringify(parsed) ? text : redacted;
}

/** `{ name, mime_type, bytes }` of one `images` entry, never its bytes. */
export function codingTurnImageSummary(image: unknown): JsonObject {
  return summarizeImageEntry(image) as JsonObject;
}

function summarizeImageEntry(image: unknown): JsonValue {
  if (image === null || typeof image !== "object" || Array.isArray(image)) {
    return { invalid: true };
  }
  const entry = image as Record<string, unknown>;
  const summary: JsonObject = {
    name: typeof entry.name === "string" ? entry.name.slice(0, CODING_TURN_IMAGE_MAX_NAME_LENGTH) : null,
    mime_type: typeof entry.mime_type === "string" ? entry.mime_type.slice(0, 100) : null
  };
  summary.bytes = typeof entry.data_base64 === "string"
    ? base64DecodedLength(entry.data_base64)
    : typeof entry.bytes === "number" && Number.isFinite(entry.bytes) ? entry.bytes : null;
  return summary;
}
