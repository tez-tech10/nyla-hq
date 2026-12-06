import { z } from "zod";
import { query } from "../db.js";
import { APPROVAL_ACTIONS, createApproval, getApproval, recordReview, reviewQueue } from "../approvals.js";
import { usageSummary } from "../usage.js";
import { revenueSummary } from "./money.js";
import { type ToolSet } from "./common.js";

const LINK_DURATIONS = [1, 3, 7, 14, 30, 90, 180, 360] as const;

export const execTools: ToolSet = {
  // ── Approvals (everyone who acts outside HQ) ────────────────────────
  hq_request_approval: {
    description:
      "Ask Nyla/Tez to approve something before it happens. action 'manual' = a go-ahead for something you will do yourself (publish a post, send outreach, sign off a document). 'om.create_tracking_link' payload {platform, platform_account_id, name}. 'om.create_trial_link' payload {platform, platform_account_id, duration_days (1,3,7,14,30,90,180,360), expiration_days (0-30), claims_limit, name?}. Audrey reviews it first; Nyla presses Approve/Deny.",
    input: {
      action: z.enum(APPROVAL_ACTIONS),
      summary: z.string().min(5).max(2000).describe("What will happen, in one or two plain sentences for Nyla"),
      payload: z.record(z.string(), z.unknown()).default({}),
    },
    run: async ({ action, summary, payload }, ctx) => {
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
      const row = await createApproval(ctx.agent, action, summary, payload);
      return { approval_id: row.id, status: row.status, note: "Posted to Nyla in the Executive group after Audrey's review." };
    },
  },
  hq_approval_status: {
    description: "Status of an approval: pending, approved, denied, executed or failed, with Audrey's review and the result.",
    input: { approval_id: z.union([z.string(), z.number()]) },
    run: async ({ approval_id }) => {
      const row = await getApproval(approval_id);
      if (!row) return { error: "not found" };
      const { id, agent, action, summary, status, decided_by, decided_at, executed_at, result, review_status, review_notes } = row;
      return { id, agent, action, summary, status, review_status, review_notes, decided_by, decided_at, executed_at, result };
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
    description: "AI spend per agent and provider over the last N days (default 1), in USD.",
    input: { days: z.number().int().min(1).max(90).default(1) },
    run: ({ days }) => usageSummary(days),
  },

  // ── Atlas ───────────────────────────────────────────────────────────
  hq_daily_brief: {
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
