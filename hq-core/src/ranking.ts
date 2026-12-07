import { pool } from "./db.js";

/**
 * Business-impact task ranking (SYS-11).
 *
 * - Security, compliance and hard deadlines inside 48 h always sit above ordinary work.
 * - Everything else scores 0–100 from configurable weights: revenue potential, risk, urgency,
 *   growth, time saved, and age (so routine work never starves; recurring work ages twice as fast).
 * - A task blocked by an open dependency drops to 20% of its score and says why.
 * - An owner pin overrides the score.
 * Speculative revenue is an input, never presented as a promise.
 */
export interface RankWeights {
  revenue: number;
  risk: number;
  urgency: number;
  growth: number;
  time_saved: number;
  age: number;
}

export const DEFAULT_WEIGHTS: RankWeights = { revenue: 30, risk: 20, urgency: 25, growth: 10, time_saved: 10, age: 5 };

export interface RankInput {
  id: string | number;
  kind: string;
  revenue_potential_usd: number | string | null;
  risk: number;
  due_at: Date | string | null;
  hard_deadline: boolean;
  time_saved_hours: number | string | null;
  recurring: boolean;
  created_at: Date | string;
  pinned_priority: number | string | null;
  open_dependencies: number;
}

const clamp = (n: number) => Math.max(0, Math.min(1, n));

export function urgencyOf(due: Date | null, now: number): number {
  if (!due) return 0.05;
  const hours = (due.getTime() - now) / 3_600_000;
  if (hours < 0) return 1;
  if (hours <= 24) return 0.9;
  if (hours <= 72) return 0.6;
  if (hours <= 168) return 0.3;
  return 0.1;
}

export function scoreTask(t: RankInput, w: RankWeights = DEFAULT_WEIGHTS, now = Date.now()): { priority: number; reason: string } {
  if (t.pinned_priority !== null && t.pinned_priority !== undefined) {
    return { priority: Number(t.pinned_priority), reason: "Pinned by the owner" };
  }
  const due = t.due_at ? new Date(t.due_at) : null;
  const hoursToDue = due ? (due.getTime() - now) / 3_600_000 : Infinity;

  const parts = {
    revenue: clamp(Number(t.revenue_potential_usd ?? 0) / 5000),
    risk: clamp(t.risk / 3),
    urgency: urgencyOf(due, now),
    growth: t.kind === "growth" ? 1 : t.kind === "revenue" ? 0.5 : 0,
    time_saved: clamp(Number(t.time_saved_hours ?? 0) / 10),
    age: clamp(((now - new Date(t.created_at).getTime()) / 86_400_000 / 14) * (t.recurring ? 2 : 1)),
  };
  const total = Object.values(w).reduce((s, x) => s + x, 0) || 1;
  let score = (Object.keys(parts) as (keyof RankWeights)[]).reduce((s, k) => s + parts[k] * w[k], 0) / total * 100;

  const reasons: string[] = [];
  let floor = 0;
  if (t.kind === "security") {
    floor = 300;
    reasons.push("security comes first");
  } else if (t.kind === "compliance") {
    floor = 250;
    reasons.push("compliance comes first");
  } else if (t.hard_deadline && hoursToDue <= 48) {
    floor = 200;
    reasons.push(hoursToDue < 0 ? "hard deadline missed" : "hard deadline within 48 h");
  }
  const top = (Object.keys(parts) as (keyof RankWeights)[])
    .map((k) => [k, parts[k] * w[k]] as const)
    .sort((a, b) => b[1] - a[1])
    .filter(([, v]) => v > 0)
    .slice(0, 2)
    .map(([k]) => ({ revenue: "revenue potential", risk: "risk", urgency: hoursToDue < 0 ? "overdue" : "due soon", growth: "growth", time_saved: "time saved", age: "waiting long" })[k]);
  reasons.push(...top);

  if (t.open_dependencies > 0) {
    score *= 0.2;
    floor = 0;
    reasons.push(`blocked by ${t.open_dependencies} open task${t.open_dependencies === 1 ? "" : "s"}`);
  }
  return { priority: Math.round((floor + score) * 100) / 100, reason: reasons.join(", ") || "routine" };
}

export async function rankWeights(): Promise<RankWeights> {
  const { rows } = await pool.query<{ value: string }>(`SELECT value FROM settings WHERE key = 'rank_weights'`);
  try {
    return { ...DEFAULT_WEIGHTS, ...(rows[0] ? JSON.parse(rows[0].value) : {}) };
  } catch {
    return DEFAULT_WEIGHTS;
  }
}

/** Recomputes every open task's priority; records changes bigger than 5 points. Admin (all workspaces). */
export async function rerank(changedBy = "system", taskIds?: (string | number)[]): Promise<number> {
  const w = await rankWeights();
  const { rows } = await pool.query<RankInput & { priority: string; workspace_id: string }>(
    `SELECT t.id, t.workspace_id, t.kind, t.revenue_potential_usd, t.risk, t.due_at, t.hard_deadline, t.time_saved_hours,
            t.recurring, t.created_at, t.pinned_priority, t.priority,
            (SELECT COUNT(*)::int FROM tasks d WHERE d.id = ANY(t.depends_on) AND d.status = 'open') AS open_dependencies
       FROM tasks t WHERE t.status = 'open' AND ($1::bigint[] IS NULL OR t.id = ANY($1::bigint[]))`,
    [taskIds ?? null],
  );
  let changed = 0;
  for (const t of rows) {
    const { priority, reason } = scoreTask(t, w);
    const old = Number(t.priority);
    await pool.query(`UPDATE tasks SET priority = $2, priority_reason = $3 WHERE id = $1`, [t.id, priority, reason]);
    if (Math.abs(priority - old) >= 5) {
      changed++;
      await pool.query(
        `INSERT INTO task_rank_history (task_id, workspace_id, old_priority, new_priority, reason, changed_by) VALUES ($1,$2,$3,$4,$5,$6)`,
        [t.id, t.workspace_id, old, priority, reason, changedBy],
      );
    }
  }
  return changed;
}
