import { pool } from "./db.js";

/** Active emergency pauses ('all' or agent ids), cached for 5 seconds. */
let cache: { at: number; scopes: Set<string> } = { at: 0, scopes: new Set() };

export async function activePauses(): Promise<Set<string>> {
  if (Date.now() - cache.at < 5000) return cache.scopes;
  const { rows } = await pool.query<{ scope: string }>(`SELECT DISTINCT scope FROM pauses WHERE resumed_at IS NULL`);
  cache = { at: Date.now(), scopes: new Set(rows.map((r) => r.scope)) };
  return cache.scopes;
}

export function clearPauseCache(): void {
  cache.at = 0;
}

export async function isPaused(agent: string): Promise<boolean> {
  const p = await activePauses();
  return p.has("all") || p.has(agent);
}

const SECRET_KEY = /token|secret|password|api[_-]?key|authorization|cookie/i;

/** Copy of a tool input that is safe to keep in the audit log. */
export function redact(value: unknown, depth = 0): unknown {
  if (depth > 6 || value === null || value === undefined) return value;
  if (typeof value === "string") return value.length > 2000 ? value.slice(0, 2000) + "…" : value;
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => redact(v, depth + 1));
  if (typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, SECRET_KEY.test(k) ? "[redacted]" : redact(v, depth + 1)]),
    );
  }
  return value;
}

export async function audit(entry: {
  workspace?: string | null;
  actor: string;
  action: string;
  input?: unknown;
  approvalId?: string | number | null;
  outcome: "ok" | "error" | "denied";
  error?: string | null;
  durationMs?: number;
}): Promise<void> {
  await pool
    .query(
      `INSERT INTO audit_log (workspace_id, actor, action, input, approval_id, outcome, error, duration_ms)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [
        entry.workspace ?? null,
        entry.actor,
        entry.action,
        entry.input === undefined ? null : JSON.stringify(redact(entry.input)),
        entry.approvalId ?? null,
        entry.outcome,
        entry.error ? entry.error.slice(0, 2000) : null,
        entry.durationMs ?? null,
      ],
    )
    .catch(() => undefined);
}

/** Queue a Telegram message for the HQ bot to deliver (exec, team, social, business, chatters or dm:<id>). */
export async function notify(chatKey: string, text: string, opts: { priority?: "urgent" | "normal"; dedupeKey?: string } = {}) {
  await pool.query(
    `INSERT INTO notifications (chat_key, text, priority, dedupe_key) VALUES ($1,$2,$3,$4)
     ON CONFLICT (dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING`,
    [chatKey, text.slice(0, 4000), opts.priority ?? "normal", opts.dedupeKey ?? null],
  );
}
