import { config, type ModelPrice } from "./config.js";
import { query } from "./db.js";
import { defaultCapCents, type ModelKind } from "./agents.js";

export interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export const emptyUsage = (): Usage => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);

/**
 * Merge one decoded JSON object (a whole response, or one streaming event) into the
 * running usage. Covers Anthropic Messages, OpenAI-style chat completions and the
 * Responses API that Hermes uses for xAI. Values are cumulative, so we keep the max.
 */
export function absorbUsage(acc: Usage, obj: unknown): void {
  if (!obj || typeof obj !== "object") return;
  const o = obj as Record<string, any>;
  const candidates = [o.usage, o.message?.usage, o.response?.usage].filter((u) => u && typeof u === "object");
  for (const u of candidates) {
    acc.input = Math.max(acc.input, num(u.input_tokens), num(u.prompt_tokens));
    acc.output = Math.max(acc.output, num(u.output_tokens), num(u.completion_tokens));
    acc.cacheRead = Math.max(
      acc.cacheRead,
      num(u.cache_read_input_tokens),
      num(u.input_tokens_details?.cached_tokens),
      num(u.prompt_tokens_details?.cached_tokens),
    );
    acc.cacheWrite = Math.max(acc.cacheWrite, num(u.cache_creation_input_tokens));
  }
}

/** Incremental parser that accepts response chunks (SSE or plain JSON) and finds usage. */
export class UsageSniffer {
  readonly usage = emptyUsage();
  model: string | undefined;
  private buffer = "";
  private whole = "";
  private sse = false;
  private static readonly MAX_WHOLE = 4 * 1024 * 1024;

  constructor(private readonly contentType: string) {
    this.sse = contentType.includes("text/event-stream");
  }

  push(chunk: Buffer | string): void {
    const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    if (!this.sse) {
      if (this.whole.length < UsageSniffer.MAX_WHOLE) this.whole += text;
      return;
    }
    this.buffer += text;
    let idx: number;
    while ((idx = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      this.line(line);
    }
  }

  finish(): Usage {
    if (this.sse && this.buffer.trim()) this.line(this.buffer.trim());
    if (!this.sse && this.whole) {
      try {
        const obj = JSON.parse(this.whole);
        absorbUsage(this.usage, obj);
        if (typeof obj?.model === "string") this.model ??= obj.model;
      } catch {
        /* not JSON: nothing to record */
      }
    }
    return this.usage;
  }

  private line(line: string): void {
    if (!line.startsWith("data:")) return;
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") return;
    try {
      const obj = JSON.parse(data);
      absorbUsage(this.usage, obj);
      const model = obj?.model ?? obj?.message?.model ?? obj?.response?.model;
      if (typeof model === "string") this.model ??= model;
    } catch {
      /* partial or non-JSON event */
    }
  }
}

export function costCents(kind: ModelKind | "router", usage: Usage): number {
  const price: ModelPrice | undefined = config.pricing[kind === "router" ? "haiku" : kind];
  if (!price) return 0;
  const uncachedInput = Math.max(0, usage.input - (kind === "grok" ? usage.cacheRead : 0));
  const dollars =
    (uncachedInput * price.input +
      usage.output * price.output +
      usage.cacheRead * (price.cacheRead ?? price.input) +
      usage.cacheWrite * (price.cacheWrite ?? price.input)) /
    1_000_000;
  return Math.round(dollars * 100 * 10_000) / 10_000;
}

export async function recordUsage(entry: {
  agent: string;
  provider: string;
  model?: string;
  usage: Usage;
  cost: number;
  status: number;
}): Promise<void> {
  await query(
    `INSERT INTO llm_usage (agent, provider, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_cents, status_code)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [
      entry.agent,
      entry.provider,
      entry.model ?? null,
      entry.usage.input,
      entry.usage.output,
      entry.usage.cacheRead,
      entry.usage.cacheWrite,
      entry.cost,
      entry.status,
    ],
  );
}

export interface BudgetState {
  spentCents: number;
  capCents: number;
  blocked: boolean;
  /** All agents together today, against the global daily cap (keeps the monthly bill predictable). */
  globalSpentCents: number;
  globalCapCents: number;
  globalBlocked: boolean;
}

/** Today's spend (UTC day) against the agent's cap. A disabled budget row blocks the agent. */
export async function budgetFor(agent: string): Promise<BudgetState> {
  const [row] = await query<{ spent: string | null; cap: number | null; enabled: boolean | null; all_spent: string | null; global_cap: string | null }>(
    `SELECT
       (SELECT COALESCE(SUM(cost_cents), 0) FROM llm_usage
         WHERE agent = $1 AND created_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') AS spent,
       (SELECT daily_cap_cents FROM agent_budgets WHERE agent = $1) AS cap,
       (SELECT enabled FROM agent_budgets WHERE agent = $1) AS enabled,
       (SELECT COALESCE(SUM(cost_cents), 0) FROM llm_usage
         WHERE created_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') AS all_spent,
       (SELECT value FROM settings WHERE key = 'global_daily_cap_usd') AS global_cap`,
    [agent],
  );
  const spentCents = Number(row?.spent ?? 0);
  const capCents = row?.cap ?? defaultCapCents(agent);
  const disabled = row?.enabled === false;
  const globalSpentCents = Number(row?.all_spent ?? 0);
  const globalCapCents = Math.round(Number(row?.global_cap ?? 2) * 100);
  const globalBlocked = globalCapCents > 0 && globalSpentCents >= globalCapCents;
  return {
    spentCents,
    capCents,
    blocked: disabled || (capCents > 0 && spentCents >= capCents) || globalBlocked,
    globalSpentCents,
    globalCapCents,
    globalBlocked,
  };
}

export async function usageSummary(days: number) {
  return query(
    `SELECT agent, provider, COUNT(*)::int AS calls,
            SUM(input_tokens)::bigint AS input_tokens, SUM(output_tokens)::bigint AS output_tokens,
            ROUND(SUM(cost_cents) / 100.0, 4) AS cost_usd
       FROM llm_usage
      WHERE created_at >= now() - ($1 || ' days')::interval
      GROUP BY agent, provider
      ORDER BY cost_usd DESC`,
    [String(Math.max(1, Math.min(days, 90)))],
  );
}
