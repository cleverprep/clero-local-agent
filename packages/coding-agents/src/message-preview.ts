// The connector and timeline use the same UTF-8 boundary to identify a clipped message.
const MESSAGE_PREVIEW_BYTES = 20_000;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });

export function codingMessagePreview(text: string, maxBytes = MESSAGE_PREVIEW_BYTES): string {
  const limit = Math.min(maxBytes, MESSAGE_PREVIEW_BYTES);
  if (text.length * 3 <= limit) return text;
  const bytes = encoder.encode(text);
  if (bytes.length <= limit) return text;
  let end = limit - 3; // Reserve three UTF-8 bytes for the ellipsis.
  if (end < 0) return "";
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
  return decoder.decode(bytes.subarray(0, end)) + "…";
}
