import { z } from "zod";
import { query } from "../db.js";
import { APPROVAL_ACTIONS, createApproval, decide, execute, getApproval, recordReview, reviewQueue } from "../approvals.js";
import { usageSummary } from "../usage.js";
import { notify } from "../guard.js";
import { getAgent, mentionFor } from "../agents.js";
import { revenueSummary } from "./money.js";
import { type ToolSet } from "./common.js";

const LINK_DURATIONS = [1, 3, 7, 14, 30, 90, 180, 360] as const;

export const execTools: ToolSet = {
  // ── Approvals (everyone who acts outside HQ) ────────────────────────
  hq_request_approval: {
    description:
      "Ask before doing anything external, public, money-related or outside your standing permissions. Give the owner what they need to decide: rationale, evidence, cost, risk, alternatives, recommendation. " +
      "level 2 = internal workflow change Atlas may approve; level 3 = owner (always for spending, staff, contracts, pricing, accounts, links). " +
      "Actions: 'manual' (you do it yourself after approval); 'om.create_tracking_link' {platform, platform_account_id, name}; 'om.create_trial_link' {platform, platform_account_id, duration_days 1/3/7/14/30/90/180/360, expiration_days 0-30, claims_limit, name?}; " +
      "'standing.grant' {agent, action, limits:{max_per_day?, max_budget_usd?, platforms?, categories?}, days} to ask for a standing permission; 'payroll.approve' {payroll_run_id}; 'staff.set_pay' {staff_id, pay_type, hourly_rate_cents?, commission_pct?, fixed_pay_cents?}. " +
      "Approvals expire (default 72 h): no answer means no. A standing permission may pre-approve it instantly.",
    input: {
      action: z.enum(APPROVAL_ACTIONS),
      summary: z.string().min(5).max(2000).describe("Exactly what will happen, in one or two plain sentences"),
      payload: z.record(z.string(), z.unknown()).default({}),
      level: z.union([z.literal(2), z.literal(3)]).default(3),
      rationale: z.string().max(1000).optional(),
      evidence: z.string().max(1000).optional(),
      cost_usd: z.number().min(0).max(1_000_000).optional(),
      risk: z.string().max(500).optional(),
      alternatives: z.string().max(500).optional(),
      recommendation: z.string().max(500).optional(),
      expires_hours: z.number().int().min(1).max(336).default(72),
    },
    run: async (a, ctx) => {
      const { action, summary, payload } = a;
      if (action === "test.echo") return { error: "test.echo is for system tests only" };
      if (action === "om.create_tracking_link" && (!payload.platform_account_id || !payload.name)) {
        return { error: "payload needs platform_account_id and name" };
      }
      if (action === "om.create_trial_link") {
        const d = Number(payload.duration_days);
        const e = Number(payload.expiration_days ?? 0);
        const c = Number(payload.claims_limit);
        if (!payload.platform_account_id) return { error: "payload needs platform_account_id" };
        if (!LINK_DURATIONS.includes(d as any)) return { error: `duration_days must be one of ${LINK_DURATIONS.join(", ")}` };
        if (!(e >= 0 && e <= 30)) return { error: "expiration_days must be 0-30" };
        if (!(c >= 1)) return { error: "claims_limit must be at least 1" };
      }
      if (action === "standing.grant") {
        if (!payload.agent || !payload.action) return { error: "payload needs agent and action" };
        if (!APPROVAL_ACTIONS.includes(payload.action as any) || payload.action === "standing.grant") return { error: "invalid action to pre-approve" };
      }
      if (action === "staff.set_pay" && (!payload.staff_id || !payload.pay_type)) return { error: "payload needs staff_id and pay_type" };
      if (action === "payroll.approve" && !payload.payroll_run_id) return { error: "payload needs payroll_run_id" };
      const row = await createApproval(ctx.agent, action, summary, payload, {
        level: a.level,
        expiresHours: a.expires_hours,
        details: {
          rationale: a.rationale,
          evidence: a.evidence,
          cost_usd: a.cost_usd,
          risk: a.risk,
          alternatives: a.alternatives,
          recommendation: a.recommendation,
        },
      });
      return {
        approval_id: row.id,
        status: row.status,
        level: row.level,
        expires_at: row.expires_at,
        note:
          row.status === "approved"
            ? `Pre-approved by standing permission #${row.standing_permission_id}.`
            : row.level === 2
              ? "Level 2: Atlas or the owner decides. Wait for the answer."
              : "Level 3: posted to the owner after Audrey's review. Wait for the answer; no answer means no.",
      };
    },
  },
  hq_approval_status: {
    description: "Status of an approval: pending, approved, denied, changes_requested (with notes), expired, executed or failed.",
    input: { approval_id: z.union([z.string(), z.number()]) },
    run: async ({ approval_id }) => {
      const row = await getApproval(approval_id);
      if (!row) return { error: "not found" };
      const { id, agent, action, summary, status, level, expires_at, changes_notes, decided_by, decided_at, executed_at, result, review_status, review_notes } = row;
      return { id, agent, action, summary, status, level, expires_at, changes_notes, review_status, review_notes, decided_by, decided_at, executed_at, result };
    },
  },
  hq_approval_decide: {
    description:
      "Atlas only: approve or deny a pending LEVEL-2 approval (bounded internal workflow change, delegation or recovery). Level 3 is the owner's; you cannot decide it or expand your own authority.",
    input: { approval_id: z.union([z.string(), z.number()]), approve: z.boolean(), reason: z.string().min(3).max(500) },
    run: async ({ approval_id, approve, reason }, ctx) => {
      if (ctx.agent !== "atlas") return { error: "Only Atlas can decide level-2 approvals." };
      const current = await getApproval(approval_id);
      if (!current) return { error: "not found" };
      if (current.level !== 2) return { error: "This is level 3: only the owner can decide it." };
      if (current.agent === "atlas" && /authority|permission|budget/i.test(current.summary)) return { error: "Atlas cannot approve changes to its own authority." };
      const row = await decide(String(approval_id), approve, `Atlas: ${reason}`, { maxLevel: 2 });
      if (!row) return { error: `Already ${current.status} or expired.` };
      const final = approve ? await execute(row) : row;
      const requester = getAgent(final.agent);
      if (requester) {
        await notify(requester.home, `${mentionFor(requester.id)} Atlas ${approve ? "approved" : "denied"} #${final.id} (${final.summary.slice(0, 100)}): ${reason}`);
      }
      return { id: final.id, status: final.status };
    },
  },

  // ── Audrey ──────────────────────────────────────────────────────────
  hq_review_queue: {
    description: "Pending approvals Audrey has not reviewed yet, oldest first, with the full payload to check.",
    input: {},
    run: async () =>
      (await reviewQueue()).map(({ id, agent, action, summary, payload, requested_at }) => ({ id, agent, action, summary, payload, requested_at })),
  },
  hq_review_record: {
    description:
      "Record Audrey's verdict on a pending approval: approved (looks right), changes (fixable issues, list them), blocked (must not go ahead, say why). Shown on Nyla's approval card; Nyla still decides.",
    input: {
      approval_id: z.union([z.string(), z.number()]),
      verdict: z.enum(["approved", "changes", "blocked"]),
      notes: z.string().min(3).max(2000),
    },
    run: async ({ approval_id, verdict, notes }) => {
      const row = await recordReview(approval_id, verdict, notes);
      if (!row) return { error: "not found" };
      return { id: row.id, review_status: row.review_status, status: row.status };
    },
  },

  // ── Rounds and usage ────────────────────────────────────────────────
  hq_room_round: {
    description: "Read one question round: Nyla's question and every agent's answer, in order. Atlas uses this to summarise.",
    input: { round_id: z.union([z.string(), z.number()]) },
    run: async ({ round_id }) => {
      const [round] = await query(
        `SELECT id, chat_id, question, asked_by, expected_agents, status, created_at FROM rounds WHERE id = $1`,
        [round_id],
      );
      if (!round) return { error: "round not found" };
      const answers = await query(
        `SELECT sender, text, created_at FROM room_messages
          WHERE round_id = $1 AND sender NOT IN ('hq','nyla','tez','other') ORDER BY created_at`,
        [round_id],
      );
      return { round, answers };
    },
  },
  hq_usage_summary: {
    allWorkspaces: true,
    description: "AI spend per agent and provider over the last N days (default 1), in USD.",
    input: { days: z.number().int().min(1).max(90).default(1) },
    run: ({ days }) => usageSummary(days),
  },

  // ── Atlas ───────────────────────────────────────────────────────────
  hq_daily_brief: {
    allWorkspaces: true,
    description:
      "Everything Atlas needs for the morning brief in one call: yesterday's revenue vs the day before, pending approvals, overdue and due-today tasks, reminders due, shifts and handovers in the last 24h, video jobs, posts scheduled today, CRM next steps, open invoices due this week, AI spend, sync health.",
    input: {},
    run: async () => {
      const [rev, approvals, tasks, reminders, shifts, handovers, videos, posts, crm, invoices, spend, sync] = await Promise.all([
        revenueSummary("yesterday"),
        query(`SELECT id, agent, action, summary, review_status, requested_at FROM approvals WHERE status = 'pending' ORDER BY requested_at`),
        query(
          `SELECT id, title, owner, due_at, (due_at < now()) AS overdue FROM tasks
            WHERE status = 'open' AND due_at < now() + interval '1 day' ORDER BY due_at`,
        ),
        query(`SELECT id, text, due_at FROM reminders WHERE NOT done AND due_at < now() + interval '1 day' ORDER BY due_at`),
        query(
          `SELECT name, COUNT(*)::int AS shifts,
                  ROUND(SUM(EXTRACT(EPOCH FROM (COALESCE(ended_at, now()) - started_at))) / 3600.0, 1) AS hours
             FROM shifts WHERE started_at >= now() - interval '24 hours' GROUP BY name`,
        ),
        query(`SELECT name, creator, LEFT(note, 300) AS note, created_at FROM handovers WHERE created_at >= now() - interval '24 hours' ORDER BY created_at`),
        query(`SELECT status, COUNT(*)::int AS n FROM video_jobs WHERE created_at >= now() - interval '7 days' GROUP BY status`),
        query(
          `SELECT id, platform, scheduled_at, LEFT(caption, 120) AS caption, status FROM calendar_posts
            WHERE scheduled_at BETWEEN now() AND now() + interval '24 hours' ORDER BY scheduled_at`,
        ),
        query(
          `SELECT id, contact_name, company, stage, next_step, next_step_at FROM crm_leads
            WHERE stage NOT IN ('won','lost') AND next_step_at < now() + interval '1 day' ORDER BY next_step_at`,
        ),
        query(
          `SELECT id, direction, counterparty, ROUND(amount_cents / 100.0, 2) AS amount, currency, due_on FROM invoices
            WHERE status IN ('open','overdue') AND due_on <= current_date + 7 ORDER BY due_on`,
        ),
        usageSummary(1),
        query(`SELECT key, last_ok_at, last_error FROM sync_state`),
      ]);
      return {
        revenue_yesterday: { total_usd: rev.total_usd, previous_day_usd: rev.previous_period_usd, change_pct: rev.change_pct, by_type: rev.by_type },
        pending_approvals: approvals,
        tasks_due: tasks,
        reminders_due: reminders,
        shifts_24h: shifts,
        handovers_24h: handovers,
        video_jobs_7d: videos,
        posts_next_24h: posts,
        crm_next_steps: crm,
        invoices_due_7d: invoices,
        ai_spend_24h: spend,
        sync: sync,
      };
    },
  },
};
