import { SkillProblem } from "./disk.ts";
import { isContentOf } from "./files.ts";
import type { PackageFile } from "./request.ts";

/*
 * The files of a package, from Clero's own server and no other. The server
 * gives no address, only a token: the address is the one this program is
 * connected to. The answer is the contents of the files, one after another in
 * the order of the package's list, without names or lengths between them.
 */

const PATH = "/api/v1/integrations/local-runtime/skill-package/";
const TIME_LIMIT_MS = 60_000;
const REFUSED = new Set([401, 403, 404, 410]);

export type DownloadOptions = { serverUrl: string; stop?: AbortSignal; timeLimitMs?: number };

/** By path. Everything is held in memory, at most 5 MB, and checked before a byte of it is written. */
export async function downloadPackage(files: readonly PackageFile[], token: string, options: DownloadOptions): Promise<Map<string, Buffer>> {
  const address = packageAddress(options.serverUrl);
  if (!address) throw new SkillProblem("download_failed");
  const cancel = new AbortController();
  const signals = [cancel.signal, AbortSignal.timeout(options.timeLimitMs ?? TIME_LIMIT_MS), ...(options.stop ? [options.stop] : [])];
  try {
    const answer = await fetch(address, {
      headers: { authorization: `Bearer ${token}`, "accept-encoding": "identity" },
      // Another address would get the token, and could send what it likes.
      redirect: "manual",
      credentials: "omit",
      cache: "no-store",
      signal: AbortSignal.any(signals)
    });
    if (REFUSED.has(answer.status)) throw new SkillProblem("download_refused");
    if (answer.status !== 200 || !answer.body) throw new SkillProblem("download_failed");
    // Packed data could grow without end.
    if (!["", "identity"].includes(answer.headers.get("content-encoding")?.trim().toLowerCase() ?? "")) throw new SkillProblem("package_wrong");
    return split(files, await readExactly(answer.body, files.reduce((sum, file) => sum + file.size, 0)));
  } catch (error: unknown) {
    if (options.stop?.aborted) throw new SkillProblem("stopped");
    // The texts of these errors can have the address in them.
    throw error instanceof SkillProblem ? error : new SkillProblem("download_failed");
  } finally {
    // Also ends an answer that would go on.
    cancel.abort();
  }
}

/** Null when it is not safe: without TLS only on this computer, where nobody else can listen. */
export function packageAddress(serverUrl: string): string | null {
  let server: URL;
  try {
    server = new URL(serverUrl);
  } catch {
    return null;
  }
  const isHere = ["127.0.0.1", "[::1]", "localhost"].includes(server.hostname);
  if (server.protocol !== "wss:" && !(server.protocol === "ws:" && isHere)) return null;
  return `${server.protocol === "wss:" ? "https" : "http"}://${server.host}${PATH}`;
}

async function readExactly(body: ReadableStream<Uint8Array>, size: number): Promise<Buffer> {
  const content = Buffer.alloc(size);
  let length = 0;
  for await (const part of body) {
    if (length + part.length > size) throw new SkillProblem("package_wrong");
    content.set(part, length);
    length += part.length;
  }
  if (length < size) throw new SkillProblem("package_wrong");
  return content;
}

function split(files: readonly PackageFile[], content: Buffer): Map<string, Buffer> {
  const contents = new Map<string, Buffer>();
  let start = 0;
  for (const file of files) {
    const part = content.subarray(start, start += file.size);
    if (!isContentOf(file, part)) throw new SkillProblem("package_wrong");
    contents.set(file.path, part);
  }
  return contents;
}
