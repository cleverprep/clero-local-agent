import { isJsonObject, type JsonObject, type RunTokenUsage } from "@clero-local-agent/protocol";

// Allowlist: only the named counts are read. Never keep cost, balances or the raw usage envelope.
const tokens = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : 0;

function tokenUsage(scope: RunTokenUsage["scope"], sessionId: unknown, input: number, cached: number, output: number): RunTokenUsage | undefined {
  const counts = [input, cached, output];
  if (!counts.every(n => Number.isSafeInteger(n) && n >= 0) || counts.every(n => n === 0)) return;
  const id = typeof sessionId === "string" ? sessionId.trim().slice(0, 200) : "";
  return { scope, ...(id ? { session_id: id } : {}), input_tokens: input, cached_input_tokens: cached, output_tokens: output };
}

/** Claude stream-json `result`: `modelUsage` is the session's running total, `usage` this turn only. */
export function claudeTokenUsage(result: JsonObject): RunTokenUsage | undefined {
  const models = isJsonObject(result.modelUsage) ? Object.values(result.modelUsage).filter(isJsonObject) : [];
  const sum = (key: string) => models.reduce((total, model) => total + tokens(model[key]), 0);
  const turn = isJsonObject(result.usage) ? result.usage : {};
  return tokenUsage("session", result.session_id, sum("inputTokens") + sum("cacheCreationInputTokens"), sum("cacheReadInputTokens"), sum("outputTokens")) ??
    tokenUsage("turn", result.session_id, tokens(turn.input_tokens) + tokens(turn.cache_creation_input_tokens), tokens(turn.cache_read_input_tokens), tokens(turn.output_tokens));
}

/** Codex `exec --json` `turn.completed.usage`: the thread's running total; its input includes the cached part. */
export function codexTokenUsage(usage: unknown, threadId: unknown): RunTokenUsage | undefined {
  if (!isJsonObject(usage)) return;
  const cached = tokens(usage.cached_input_tokens);
  return tokenUsage("session", threadId, Math.max(0, tokens(usage.input_tokens) - cached), cached, tokens(usage.output_tokens));
}

/** Codex app-server `thread/tokenUsage/updated` params: `tokenUsage.total` is the thread's running total. */
export function codexLiveTokenUsage(params: JsonObject): RunTokenUsage | undefined {
  const total = isJsonObject(params.tokenUsage) ? params.tokenUsage.total : undefined;
  if (!isJsonObject(total)) return;
  const cached = tokens(total.cachedInputTokens);
  return tokenUsage("session", params.threadId, Math.max(0, tokens(total.inputTokens) - cached), cached, tokens(total.outputTokens));
}

/** A session snapshot replaces earlier counts. Later turn deltas extend that snapshot. */
export function addTokenUsage(previous: RunTokenUsage | undefined, next: RunTokenUsage): RunTokenUsage {
  if (!previous || next.scope === "session") return next;
  if (previous.session_id && next.session_id && previous.session_id !== next.session_id) return next;
  return tokenUsage(previous.scope, next.session_id ?? previous.session_id, previous.input_tokens + next.input_tokens,
    previous.cached_input_tokens + next.cached_input_tokens, previous.output_tokens + next.output_tokens) ?? next;
}
