// Extracts usage, session id and quota errors from a provider's JSONL events.
import type { ProviderName, Usage } from "../types.ts";
import type { ProviderEvent } from "./events.ts";

const QUOTA_MESSAGE =
  /usage limit|rate.limit|quota exceeded|insufficient.quota|too many requests|\b429\b|hit your limit/i;

export interface QuotaHit {
  /** Reset time in ms, or null when unknown. */
  until: number | null;
  reason: string;
}

/** Detects a quota or rate-limit failure, from structured events or (heuristically) from error text. */
export function detectQuota(events: ProviderEvent[], stderr: string): QuotaHit | null {
  const rejected = events.filter(
    (e) => e.type === "rate_limit_event" && ["rejected", "blocked"].includes(e.rate_limit_info?.status),
  );
  const info = rejected.at(-1)?.rate_limit_info;
  const errors = events
    .filter((e) => ["error", "turn.failed"].includes(e.type) || e.is_error || e.error)
    .map((e) => JSON.stringify(e))
    .join("\n");

  if (!info && !QUOTA_MESSAGE.test(stderr + "\n" + errors)) return null;

  const rawReset = info?.resetsAt ?? info?.resets_at;
  const reset = typeof rawReset === "number" ? rawReset * 1000 : Date.parse(rawReset ?? "");
  return {
    until: Number.isFinite(reset) && reset > Date.now() ? reset : null,
    reason: "quota or rate limit",
  };
}

export function normalizeUsage(
  provider: ProviderName,
  events: ProviderEvent[],
  result: ProviderEvent | undefined,
): Usage | null {
  if (provider === "codex") {
    const turns = events.filter((e) => e.type === "turn.completed" && e.usage).map((e) => e.usage);
    if (!turns.length) return null;
    const sum = (key: string): number => turns.reduce((total, usage) => total + (usage[key] ?? 0), 0);
    return {
      input: sum("input_tokens"),
      cached: sum("cached_input_tokens"),
      cacheWrite: sum("cache_write_input_tokens"),
      output: sum("output_tokens"),
      reasoning: sum("reasoning_output_tokens"),
      turns: turns.length,
    };
  }

  const usage = result?.usage;
  if (!usage) return partialClaudeUsage(events);
  const cached = usage.cache_read_input_tokens ?? 0;
  const cacheWrite = usage.cache_creation_input_tokens ?? 0;
  return {
    input: (usage.input_tokens ?? 0) + cached + cacheWrite,
    cached,
    cacheWrite,
    output: usage.output_tokens ?? 0,
    turns: result.num_turns,
    costUsd: invocationCost(events) ?? result.total_cost_usd,
  };
}

/**
 * Cost of this invocation only. `total_cost_usd` covers the whole session, so a resumed session
 * (--resume) would count its earlier invocations again; `model_usage_since_last_result` does not.
 */
function invocationCost(events: ProviderEvent[]): number | null {
  let cost: number | null = null;
  for (const e of events) {
    if (e.type !== "result" || !e.model_usage_since_last_result) continue;
    for (const model of Object.values<any>(e.model_usage_since_last_result)) {
      if (typeof model?.costUSD === "number") cost = (cost ?? 0) + model.costUSD;
    }
  }
  return cost;
}

/** USD per million tokens (input, output); cache reads cost 0.1x input, cache writes 1.25x. */
const CLAUDE_PRICES: [prefix: string, input: number, output: number][] = [
  ["claude-haiku", 0.1, 0.5],
  ["claude-sonnet", 2, 10],
  ["claude-opus", 4, 20],
  ["claude-fable", 8, 40],
];

/**
 * Lower bound of the usage of a Claude session that never emitted its final result (output tokens
 * are under-reported by stream events): the sum of the usage of each
 * response (stream events repeat a response once per content block, so the last copy per id counts).
 */
function partialClaudeUsage(events: ProviderEvent[]): Usage | null {
  const responses = new Map<string, any>();
  let model: string | undefined;
  for (const e of events) {
    if (e.type !== "assistant" || !e.message?.usage) continue;
    responses.set(e.message.id ?? String(responses.size), e.message.usage);
    model ??= e.message.model;
  }
  if (!responses.size) return null;
  let fresh = 0, cached = 0, cacheWrite = 0, output = 0;
  for (const u of responses.values()) {
    fresh += u.input_tokens ?? 0;
    cached += u.cache_read_input_tokens ?? 0;
    cacheWrite += u.cache_creation_input_tokens ?? 0;
    output += u.output_tokens ?? 0;
  }
  const price = CLAUDE_PRICES.find(([prefix]) => model?.startsWith(prefix));
  const costUsd = price
    ? ((fresh + cached * 0.1 + cacheWrite * 1.25) * price[1] + output * price[2]) / 1e6
    : undefined;
  return { input: fresh + cached + cacheWrite, cached, cacheWrite, output, turns: responses.size, ...(costUsd != null ? { costUsd } : {}), partial: true };
}

export function findSessionId(
  provider: ProviderName,
  events: ProviderEvent[],
  result: ProviderEvent | undefined,
): string | null {
  if (provider === "codex") return events.find((e) => e.type === "thread.started")?.thread_id ?? null;
  return result?.session_id ?? events.find((e) => e.session_id)?.session_id ?? null;
}
