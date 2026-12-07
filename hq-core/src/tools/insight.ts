import { z } from "zod";
import { pool, query } from "../db.js";
import { computeHealth, snapshotHealth } from "../health.js";
import { previewTriggers } from "../triggers.js";
import { rerank } from "../ranking.js";
import { type ToolSet } from "./common.js";

const CATEGORIES = ["communication", "reporting", "risk", "quality", "decisions", "instructions", "other"] as const;

export const insightTools: ToolSet = {
  // ── Owner preferences (SYS-10) ─────────────────────────────────────
  hq_preferences_get: {
    description:
      "The owner's active preferences (how they like reports, risk tolerance, quality bar, standing instructions), general and for this workspace. Read before writing reports or recommendations. A preference never counts as an approval.",
    input: { category: z.enum(CATEGORIES).optional() },
    run: async ({ category }, ctx) =>
      pool
        .query(
          `SELECT id, workspace_id, category, text, kind, status, confidence, source, version, updated_at FROM owner_preferences
            WHERE status <> 'removed' AND (workspace_id IS NULL OR workspace_id = $1) AND ($2::text IS NULL OR category = $2)
            ORDER BY status = 'active' DESC, category, updated_at DESC`,
          [ctx.workspace, category ?? null],
        )
        .then((r) => r.rows),
  },
  hq_preference_record: {
    description:
      "Record an owner preference. explicit = the owner said it (quote the message as source); inferred = you noticed a pattern (saved as needs_confirmation until the owner confirms it in the dashboard). Use replaces_id to update an existing one (keeps the old version). Never record a preference that asks agents to skip reviews, hide problems or treat something as pre-approved.",
    input: {
      category: z.enum(CATEGORIES),
      text: z.string().min(5).max(1000),
      kind: z.enum(["explicit", "inferred"]),
      source: z.string().min(3).max(500).describe("Where it came from, e.g. 'Nyla in Executive, 2026-12-07: \"keep briefings under 10 lines\"'"),
      confidence: z.number().min(0).max(1).default(1),
      workspace_specific: z.boolean().default(false),
      replaces_id: z.coerce.number().int().optional(),
    },
    run: async (a, ctx) => {
      if (/pre-?approv|auto-?approv|skip (the )?(review|approval)|don'?t ask|no need to ask/i.test(a.text)) {
        return { error: "Preferences cannot replace approvals or reviews. Ask the owner for a standing permission instead (hq_request_approval, action standing.grant)." };
      }
      let version = 1;
      if (a.replaces_id) {
        const { rows } = await pool.query<{ version: number }>(
          `UPDATE owner_preferences SET status = 'removed', updated_at = now() WHERE id = $1 AND status <> 'removed' RETURNING version`,
          [a.replaces_id],
        );
        if (!rows.length) return { error: "preference to replace not found" };
        version = rows[0]!.version + 1;
      }
      const status = a.kind === "explicit" ? "active" : "needs_confirmation";
      const { rows } = await pool.query(
        `INSERT INTO owner_preferences (workspace_id, category, text, kind, status, confidence, source, version, supersedes, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id, status, version`,
        [a.workspace_specific ? ctx.workspace : null, a.category, a.text, a.kind, status, a.kind === "explicit" ? 1 : Math.min(a.confidence, 0.9), a.source, version, a.replaces_id ?? null, ctx.agent],
      );
      return { ...rows[0], note: status === "needs_confirmation" ? "Saved as a suggestion: the owner confirms it in the dashboard before agents rely on it." : undefined };
    },
  },

  // ── Health (SYS-12) ─────────────────────────────────────────────────
  hq_health_score: {
    description:
      "Health score 0–100 for this creator or business: revenue pace, staff training, content inventory, social, profitability, efficiency, each with its own score, the weights, coverage and missing or stale data. Not for employment or major financial decisions on its own.",
    input: { save_snapshot: z.boolean().default(false), trend_days: z.number().int().min(0).max(180).default(30) },
    run: async ({ save_snapshot, trend_days }, ctx) => {
      const now = save_snapshot ? await snapshotHealth(ctx.workspace) : await computeHealth(ctx.workspace);
      const trend = trend_days
        ? (
            await pool.query(`SELECT day, score, coverage_pct FROM health_scores WHERE workspace_id = $1 AND day > current_date - $2::int ORDER BY day`, [
              ctx.workspace,
              trend_days,
            ])
          ).rows
        : [];
      return { ...now, trend };
    },
  },

  // ── Triggers (SYS-03) ──────────────────────────────────────────────
  hq_triggers_status: {
    description: "The alert rules (low inventory, behind target, staff underperformance, stale data…), what each sees right now, and recent alerts with their outcome.",
    input: {},
    allWorkspaces: true,
    run: async () => ({
      rules: await previewTriggers(),
      recent_events: (
        await pool.query(
          `SELECT e.id, t.name, e.workspace_id, e.fired_at, e.status, e.task_id, e.outcome, e.evidence->>'summary' AS summary
             FROM trigger_events e JOIN triggers t ON t.id = e.trigger_id ORDER BY e.fired_at DESC LIMIT 20`,
        )
      ).rows,
    }),
  },

  // ── Ranking (SYS-11) ────────────────────────────────────────────────
  hq_task_queue: {
    description:
      "The ranked task queue: highest business impact first, with the reason for each position (security/compliance/hard deadlines first, then revenue, risk, urgency, growth, time saved, waiting time). Blocked tasks show what blocks them.",
    input: { owner: z.string().optional(), limit: z.number().int().min(1).max(100).default(25) },
    allWorkspaces: true,
    run: async ({ owner, limit }, ctx) => {
      await rerank("on-read");
      return query(
        `SELECT id, workspace_id, title, owner, kind, due_at, priority, priority_reason, pinned_priority IS NOT NULL AS pinned, depends_on,
                revenue_potential_usd, risk FROM tasks
          WHERE status = 'open' AND ($1::text IS NULL OR owner ILIKE $1)
          ORDER BY priority DESC, due_at NULLS LAST LIMIT $2`,
        [owner ?? null, limit],
      ).then((rows) => ({ workspace: ctx.workspace, tasks: rows, note: "Revenue figures are estimates used for ranking, not forecasts." }));
    },
  },
};
