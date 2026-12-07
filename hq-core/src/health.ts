import { pool, withWorkspace, query } from "./db.js";
import { targetPace } from "./tools/payroll.js";
import { NOT_EARNED } from "./tools/common.js";

/**
 * Creator and business health score (SYS-12). Each component is normalised to 0–100; the score is
 * the weighted average of the components that have data. Missing components are excluded and shown;
 * below 50% coverage the score is withheld rather than presented as complete. Never use the score
 * alone for employment or major financial decisions.
 */
export const COMPONENTS = ["revenue", "staff", "inventory", "social", "profitability", "efficiency"] as const;
type Component = (typeof COMPONENTS)[number];

export interface ComponentResult {
  score: number | null;
  weight: number;
  value: unknown;
  note: string;
  stale?: boolean;
}

export async function healthWeights(): Promise<Record<Component, number>> {
  const { rows } = await pool.query<{ value: string }>(`SELECT value FROM settings WHERE key = 'health_weights'`);
  const def = { revenue: 30, staff: 15, inventory: 15, social: 10, profitability: 20, efficiency: 10 };
  try {
    return { ...def, ...(rows[0] ? JSON.parse(rows[0].value) : {}) };
  } catch {
    return def;
  }
}

const clamp = (n: number) => Math.round(Math.max(0, Math.min(100, n)) * 10) / 10;

/** Inventory days left: unused items ÷ items used per day over the window. */
export async function inventoryDays(windowDays = 30) {
  const [r] = await query<{ unused: number; used: number }>(
    `SELECT COUNT(*) FILTER (WHERE status = 'unused')::int AS unused,
            COUNT(*) FILTER (WHERE status = 'used' AND used_at > now() - ($1 || ' days')::interval)::int AS used
       FROM content_items`,
    [String(windowDays)],
  );
  const perDay = (r?.used ?? 0) / windowDays;
  return { unused: r?.unused ?? 0, used_in_window: r?.used ?? 0, per_day: Math.round(perDay * 100) / 100, days_left: perDay > 0 ? Math.round(((r?.unused ?? 0) / perDay) * 10) / 10 : null };
}

export async function computeHealth(workspace: string): Promise<{ workspace: string; score: number | null; coverage_pct: number; components: Record<string, ComponentResult>; warnings: string[] }> {
  const weights = await healthWeights();
  const c: Record<string, ComponentResult> = {};
  const warnings: string[] = [];

  await withWorkspace(workspace, async () => {
    const [sync] = await query<{ last_ok_at: Date | null }>(
      `SELECT MIN(s.last_ok_at) AS last_ok_at FROM platform_accounts p
         LEFT JOIN sync_state s ON s.key = 'tx:' || p.platform || ':' || p.platform_account_id`,
    );
    const stale = !sync?.last_ok_at || Date.now() - new Date(sync.last_ok_at).getTime() > 6 * 3_600_000;
    const [{ accounts }] = await query<{ accounts: number }>(`SELECT COUNT(*)::int AS accounts FROM platform_accounts`);

    // Revenue: projected month vs target.
    const pace = await targetPace(workspace);
    c.revenue = pace.target_usd
      ? { score: clamp(pace.pace_pct ?? 0), weight: weights.revenue, value: { pace_pct: pace.pace_pct, projected_usd: pace.projected_month_usd, target_usd: pace.target_usd }, note: "Projected month vs target", stale: accounts > 0 && stale }
      : { score: null, weight: weights.revenue, value: null, note: "No monthly target set" };

    // Staff: average Cara score in the last 30 days.
    const [staff] = await query<{ avg: string | null; n: number }>(
      `SELECT AVG(score) AS avg, COUNT(*)::int AS n FROM training_sessions WHERE created_at > now() - interval '30 days'`,
    );
    c.staff = staff && staff.n > 0
      ? { score: clamp(Number(staff.avg)), weight: weights.staff, value: { sessions: staff.n, avg_score: Math.round(Number(staff.avg)) }, note: "Average training score, last 30 days" }
      : { score: null, weight: weights.staff, value: null, note: "No training sessions in 30 days" };

    // Inventory: days of unused content (14 days or more = 100).
    const inv = await inventoryDays();
    c.inventory = inv.days_left !== null
      ? { score: clamp((inv.days_left / 14) * 100), weight: weights.inventory, value: inv, note: "Days of unused content at the current pace" }
      : { score: null, weight: weights.inventory, value: inv, note: inv.unused ? "No content used in 30 days: pace unknown" : "No content logged by Maya yet" };

    // Social: no analytics source connected yet.
    c.social = { score: null, weight: weights.social, value: null, note: "No social analytics source connected" };

    // Profitability: margin after commission and expenses, last 30 days (80% margin or more = 100).
    const [rev] = await query<{ cents: string }>(
      `SELECT COALESCE(SUM(amount_cents),0) AS cents FROM transactions WHERE occurred_at > now() - interval '30 days' AND (status IS NULL OR status <> ALL($1::text[]))`,
      [NOT_EARNED],
    );
    const [exp] = await query<{ cents: string }>(`SELECT COALESCE(SUM(amount_cents),0) AS cents FROM expenses WHERE spent_on > current_date - 30 AND currency = 'USD'`);
    const [pct] = await pool.query<{ value: string }>(`SELECT value FROM settings WHERE key = 'agency_commission_pct'`).then((r) => r.rows);
    const revenue = Number(rev?.cents ?? 0);
    if (revenue > 0) {
      const net = revenue * (1 - Number(pct?.value ?? 0) / 100) - Number(exp?.cents ?? 0);
      const margin = net / revenue;
      c.profitability = { score: clamp((margin / 0.8) * 100), weight: weights.profitability, value: { margin_pct: Math.round(margin * 1000) / 10, revenue_usd: revenue / 100 }, note: "Margin after commission and USD expenses, last 30 days", stale: stale && accounts > 0 };
    } else {
      c.profitability = { score: null, weight: weights.profitability, value: null, note: "No revenue in 30 days" };
    }

    // Efficiency: share of open tasks that are not overdue.
    const [t] = await query<{ open: number; overdue: number }>(
      `SELECT COUNT(*)::int AS open, COUNT(*) FILTER (WHERE due_at < now())::int AS overdue FROM tasks WHERE status = 'open'`,
    );
    c.efficiency = t && t.open > 0
      ? { score: clamp((1 - t.overdue / t.open) * 100), weight: weights.efficiency, value: t, note: "Open tasks that are on time" }
      : { score: null, weight: weights.efficiency, value: t, note: "No open tasks" };

    if (stale && accounts > 0) warnings.push("OnlyMonster data is more than 6 hours old: revenue and profit may be out of date.");
  });

  const total = COMPONENTS.reduce((s, k) => s + (weights[k] ?? 0), 0) || 1;
  const present = COMPONENTS.filter((k) => c[k]!.score !== null);
  const covered = present.reduce((s, k) => s + (weights[k] ?? 0), 0);
  const coverage = Math.round((covered / total) * 1000) / 10;
  const score = coverage >= 50 && covered > 0 ? clamp(present.reduce((s, k) => s + c[k]!.score! * weights[k], 0) / covered) : null;
  if (score === null) warnings.push(`Only ${coverage}% of the score has data: shown per component, no overall score.`);
  for (const k of COMPONENTS) if (c[k]!.score === null) warnings.push(`${k}: ${c[k]!.note}`);
  return { workspace, score, coverage_pct: coverage, components: c, warnings };
}

export async function snapshotHealth(workspace: string) {
  const h = await computeHealth(workspace);
  await pool.query(
    `INSERT INTO health_scores (workspace_id, day, score, coverage_pct, components) VALUES ($1, current_date, $2, $3, $4)
     ON CONFLICT (workspace_id, day) DO UPDATE SET score = EXCLUDED.score, coverage_pct = EXCLUDED.coverage_pct, components = EXCLUDED.components, computed_at = now()`,
    [workspace, h.score, h.coverage_pct, JSON.stringify({ ...h.components, _warnings: h.warnings })],
  );
  return h;
}
