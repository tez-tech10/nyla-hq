import { pool, query, withWorkspace } from "./db.js";
import { getAgent, mentionFor } from "./agents.js";
import { notify } from "./guard.js";
import { targetPace } from "./tools/payroll.js";
import { inventoryDays } from "./health.js";
import { rerank } from "./ranking.js";

/**
 * Trigger register (SYS-03). Each trigger is a rule with thresholds, the workspace(s) it watches,
 * the agents who own the follow-up, a cooldown and an escalation target. When a rule fires it
 * creates one task for the owner agent, records the evidence, and tells the agents in their group.
 * It does not fire again while its last event is open or within the cooldown (no duplicate alerts),
 * and the event closes when the task is done (closed loop). All checks are plain SQL: no AI cost.
 */
export interface TriggerRow {
  id: string;
  workspace_id: string | null;
  kind: string;
  name: string;
  params: Record<string, any>;
  owner_agents: string[];
  escalate_to: string;
  cooldown_hours: number;
  enabled: boolean;
}

interface Check {
  fired: boolean;
  summary?: string;
  evidence?: Record<string, unknown>;
  skipped?: string;
  taskKind?: string;
}

const CREATOR_ONLY = new Set(["revenue_below_pace", "inventory_low", "renewals_drop", "engagement_decline"]);

async function evaluate(t: TriggerRow, ws: string): Promise<Check> {
  const p = t.params ?? {};
  switch (t.kind) {
    case "revenue_below_pace": {
      const pace = await targetPace(ws);
      if (pace.target_usd === null) return { fired: false, skipped: "no target" };
      const below = Number(p.pace_pct_below ?? 95);
      return {
        fired: (pace.pace_pct ?? 100) < below,
        summary:
          (pace.gap_usd ?? 0) > 0
            ? `Projected $${Math.round(pace.projected_month_usd)} vs $${pace.target_usd} target (${pace.pace_pct}% pace, $${Math.round(pace.gap_usd!)} short)`
            : `Projected $${Math.round(pace.projected_month_usd)} vs $${pace.target_usd} target (${pace.pace_pct}% pace, ahead)`,
        evidence: pace,
        taskKind: "revenue",
      };
    }
    case "inventory_low": {
      const inv = await inventoryDays(Number(p.usage_window_days ?? 30));
      if (inv.days_left === null) return { fired: false, skipped: "no usage data" };
      return {
        fired: inv.days_left < Number(p.days_below ?? 7),
        summary: `${inv.unused} unused items ≈ ${inv.days_left} days at ${inv.per_day}/day`,
        evidence: inv,
        taskKind: "revenue",
      };
    }
    case "staff_underperformance": {
      const rows = await query<{ name: string; telegram_user_id: string; fails: number; sessions: number; avg: string }>(
        `SELECT name, telegram_user_id, COUNT(*) FILTER (WHERE band = 'fail')::int AS fails, COUNT(*)::int AS sessions, AVG(score) AS avg
           FROM training_sessions WHERE created_at > now() - ($1 || ' days')::interval
          GROUP BY name, telegram_user_id`,
        [String(p.window_days ?? 30)],
      );
      const flagged = rows.filter((r) => r.fails >= Number(p.fails ?? 2) || (r.sessions >= 3 && Number(r.avg) < Number(p.avg_score_below ?? 60)));
      return {
        fired: flagged.length > 0,
        summary: flagged.map((r) => `${r.name}: ${r.fails} fails, avg ${Math.round(Number(r.avg))}`).join("; "),
        evidence: { chatters: flagged },
        taskKind: "routine",
      };
    }
    case "sync_stale": {
      const rows = await query<{ key: string; last_ok_at: Date | null; last_error: string | null }>(
        `SELECT 'tx:' || p.platform || ':' || p.platform_account_id AS key, s.last_ok_at, s.last_error
           FROM platform_accounts p LEFT JOIN sync_state s ON s.key = 'tx:' || p.platform || ':' || p.platform_account_id`,
      );
      if (!rows.length) return { fired: false, skipped: "no accounts" };
      const limit = Number(p.hours ?? 3) * 3_600_000;
      const stale = rows.filter((r) => !r.last_ok_at || Date.now() - new Date(r.last_ok_at).getTime() > limit);
      return { fired: stale.length > 0, summary: `${stale.length} account(s) not synced for ${p.hours ?? 3}h+`, evidence: { stale }, taskKind: "compliance" };
    }
    case "approval_backlog": {
      const [r] = await query<{ n: number }>(
        `SELECT COUNT(*)::int AS n FROM approvals WHERE status = 'pending' AND requested_at < now() - ($1 || ' hours')::interval`,
        [String(p.hours ?? 24)],
      );
      return { fired: (r?.n ?? 0) >= Number(p.count ?? 5), summary: `${r?.n} approvals waiting over ${p.hours ?? 24}h`, evidence: { waiting: r?.n }, taskKind: "routine" };
    }
    case "tasks_overdue": {
      const [r] = await query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM tasks WHERE status = 'open' AND due_at < now()`);
      return { fired: (r?.n ?? 0) >= Number(p.count ?? 5), summary: `${r?.n} overdue tasks`, evidence: { overdue: r?.n }, taskKind: "routine" };
    }
    case "renewals_drop": {
      const days = Number(p.window_days ?? 7);
      const [r] = await query<{ now_n: number; prev_n: number }>(
        `SELECT COUNT(*) FILTER (WHERE occurred_at > now() - ($1 || ' days')::interval)::int AS now_n,
                COUNT(*) FILTER (WHERE occurred_at <= now() - ($1 || ' days')::interval)::int AS prev_n
           FROM transactions WHERE type = 'subscription' AND occurred_at > now() - (($1::int * 2) || ' days')::interval`,
        [String(days)],
      );
      if (!r || r.prev_n < Number(p.min_previous ?? 10)) return { fired: false, skipped: "not enough history" };
      const drop = ((r.prev_n - r.now_n) / r.prev_n) * 100;
      return {
        fired: drop >= Number(p.drop_pct ?? 25),
        summary: `Subscription payments down ${Math.round(drop)}% (${r.now_n} vs ${r.prev_n} the ${days} days before)`,
        evidence: { ...r, drop_pct: Math.round(drop) },
        taskKind: "revenue",
      };
    }
    case "engagement_decline":
      return { fired: false, skipped: "no social analytics source connected" };
    default:
      return { fired: false, skipped: "unknown kind" };
  }
}

async function workspacesFor(t: TriggerRow): Promise<string[]> {
  const { rows } = await pool.query<{ id: string }>(
    `SELECT id FROM workspaces WHERE status = 'active' AND ($1::text IS NULL OR id = $1) AND ($2 = false OR kind = 'creator')`,
    [t.workspace_id, CREATOR_ONLY.has(t.kind)],
  );
  return rows.map((r) => r.id);
}

/** Closes open events whose task is done. */
async function closeLoops(): Promise<void> {
  await pool.query(
    `UPDATE trigger_events e SET status = 'resolved', resolved_at = now(), outcome = 'Task ' || t.id || ' ' || t.status
       FROM tasks t WHERE e.task_id = t.id AND e.status = 'open' AND t.status IN ('done', 'cancelled')`,
  );
}

export async function runTriggers(log?: { error: (o: unknown, m?: string) => void }): Promise<{ fired: number; checked: number }> {
  await closeLoops();
  const { rows: triggers } = await pool.query<TriggerRow>(`SELECT * FROM triggers WHERE enabled ORDER BY id`);
  let fired = 0;
  let checked = 0;
  for (const t of triggers) {
    for (const ws of await workspacesFor(t)) {
      checked++;
      try {
        const { rows: recent } = await pool.query(
          `SELECT 1 FROM trigger_events WHERE trigger_id = $1 AND workspace_id = $2
             AND (status = 'open' OR fired_at > now() - ($3 || ' hours')::interval) LIMIT 1`,
          [t.id, ws, String(t.cooldown_hours)],
        );
        if (recent.length) continue; // dedupe and cooldown
        const check = await withWorkspace(ws, () => evaluate(t, ws));
        if (!check.fired) continue;
        fired++;
        const owner = t.owner_agents[0] ?? t.escalate_to;
        const [task] = await withWorkspace(ws, () =>
          query<{ id: string }>(
            `INSERT INTO tasks (title, details, owner, created_by, kind, due_at, risk) VALUES ($1,$2,$3,'trigger',$4, now() + interval '2 days', 2) RETURNING id`,
            [`${t.name}`, `${check.summary}\nEvidence: ${JSON.stringify(check.evidence).slice(0, 1500)}`, owner, check.taskKind ?? "routine"],
          ),
        );
        const [ev] = (
          await pool.query<{ id: string }>(
            `INSERT INTO trigger_events (trigger_id, workspace_id, evidence, task_id) VALUES ($1,$2,$3,$4) RETURNING id`,
            [t.id, ws, JSON.stringify({ summary: check.summary, ...check.evidence }), task!.id],
          )
        ).rows;
        await pool.query(`UPDATE tasks SET trigger_event_id = $2 WHERE id = $1`, [task!.id, ev!.id]);
        await rerank("trigger", [task!.id]);
        const home = getAgent(owner)?.home ?? "exec";
        const who = [...t.owner_agents, t.escalate_to].filter((a, i, all) => all.indexOf(a) === i).map(mentionFor).join(" ");
        await notify(home, `${who} ⚠️ ${t.name} (${ws}): ${check.summary}. Task #${task!.id} is assigned to ${getAgent(owner)?.name ?? owner}. Check the data before acting.`);
      } catch (err) {
        log?.error({ err, trigger: t.id, ws }, "trigger check failed");
      }
    }
  }
  return { fired, checked };
}

/** Dry run for the dashboard: what each rule sees right now, without firing anything. */
export async function previewTriggers() {
  const { rows: triggers } = await pool.query<TriggerRow>(`SELECT * FROM triggers ORDER BY id`);
  const out: unknown[] = [];
  for (const t of triggers) {
    for (const ws of await workspacesFor(t)) {
      const check = await withWorkspace(ws, () => evaluate(t, ws)).catch((err) => ({ fired: false, skipped: String((err as Error).message) }) as Check);
      out.push({ trigger_id: t.id, name: t.name, workspace: ws, enabled: t.enabled, would_fire: check.fired, summary: check.summary ?? null, skipped: check.skipped ?? null });
    }
  }
  return out;
}
