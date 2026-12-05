import { z } from "zod";
import { query } from "./db.js";
import { om } from "./onlymonster.js";
import { APPROVAL_ACTIONS, createApproval, getApproval } from "./approvals.js";
import { usageSummary } from "./usage.js";

export interface ToolContext {
  agent: string;
}

export interface ToolDef {
  description: string;
  input: z.ZodRawShape;
  run: (args: any, ctx: ToolContext) => Promise<unknown>;
}

const isoDate = z.string().describe("ISO 8601 date-time, e.g. 2026-12-01T00:00:00Z");
const platform = z.enum(["onlyfans", "fansly"]);
const limit = (max: number) => z.number().int().min(1).max(max).optional();
const tgUser = {
  telegram_user_id: z.string().describe("Telegram numeric user id of the chatter, from the [name|id] tag"),
  name: z.string().min(1).max(80),
};

async function syncAccounts() {
  const { accounts } = await om.accounts({ limit: 1000 });
  for (const a of accounts) {
    await query(
      `INSERT INTO platform_accounts (platform, om_account_id, platform_account_id, username, name, raw, synced_at)
       VALUES ($1,$2,$3,$4,$5,$6, now())
       ON CONFLICT (om_account_id) DO UPDATE
         SET platform = EXCLUDED.platform, platform_account_id = EXCLUDED.platform_account_id,
             username = EXCLUDED.username, name = EXCLUDED.name, raw = EXCLUDED.raw, synced_at = now()`,
      [a.platform, String(a.id), String(a.platform_account_id), a.username ?? null, a.name ?? null, JSON.stringify(a)],
    );
  }
  return accounts.map((a) => ({
    om_account_id: a.id,
    platform: a.platform,
    platform_account_id: a.platform_account_id,
    name: a.name,
    username: a.username,
    subscribe_price: a.subscribe_price,
    custom_label: a.custom_label,
  }));
}

/** Every tool hq-core can expose. Each agent only sees the ones listed under its "tools" in agents.json. */
export const TOOLS: Record<string, ToolDef> = {
  // ── OnlyMonster (read) ───────────────────────────────────────────────
  om_accounts: {
    description:
      "List Nyla's connected OnlyFans and Fansly accounts (OnlyMonster id, platform, platform_account_id, username). Use platform_account_id for the other om_* tools.",
    input: {},
    run: () => syncAccounts(),
  },
  om_account: {
    description: "Get one connected account by its OnlyMonster account id.",
    input: { account_id: z.string() },
    run: ({ account_id }) => om.account(account_id),
  },
  om_recent_fans: {
    description: "Fan ids that exchanged messages with an account in the last 2 days (OnlyMonster account id).",
    input: { account_id: z.string(), limit: limit(10000) },
    run: ({ account_id, limit }) => om.recentFans(account_id, limit),
  },
  om_transactions: {
    description:
      "Transactions (subscriptions, PPV, tips, messages) for a platform account in a date range. Amounts are as returned by OnlyMonster. Page with cursor.",
    input: { platform, platform_account_id: z.string(), start: isoDate, end: isoDate, limit: limit(1000), cursor: z.string().optional() },
    run: ({ platform, platform_account_id, ...q }) => om.transactions(platform, platform_account_id, q),
  },
  om_subscriptions: {
    description: "OnlyFans subscription records (new, renewed, expired) for a date range. Page with cursor.",
    input: { platform_account_id: z.string(), start: isoDate, end: isoDate, limit: limit(1000), cursor: z.string().optional() },
    run: ({ platform_account_id, ...q }) => om.subscriptions(platform_account_id, q),
  },
  om_overview: {
    description:
      "Revenue overview for a period: total, subs, tips, PPV, messages, posts, spenders, new fans, run rates, link revenue.",
    input: {
      platform,
      platform_account_id: z.string(),
      from: isoDate,
      to: isoDate,
      earnings_type: z.enum(["net", "gross"]).optional(),
      include_subscription_revenue: z.boolean().default(true),
    },
    run: ({ platform, platform_account_id, ...q }) => om.overview(platform, platform_account_id, q),
  },
  om_tracking_links: {
    description: "OnlyFans tracking links created in a date range, with clicks and subscribers.",
    input: { platform_account_id: z.string(), start: isoDate, end: isoDate, limit: limit(1000), cursor: z.string().optional() },
    run: ({ platform_account_id, ...q }) => om.trackingLinks(platform_account_id, q),
  },

  // ── Approvals ───────────────────────────────────────────────────────
  hq_request_approval: {
    description:
      "Ask Nyla/Tez to approve an action before it happens. action: 'manual' (go-ahead for something you will do, e.g. publish a post or send outreach), 'om.create_tracking_link' / 'om.create_trial_link' (payload {platform_account_id, body}). Returns the approval id; check it later with hq_approval_status.",
    input: {
      action: z.enum(APPROVAL_ACTIONS),
      summary: z.string().min(5).max(2000).describe("What will happen, in one or two plain sentences for Nyla"),
      payload: z.record(z.string(), z.unknown()).default({}),
    },
    run: async ({ action, summary, payload }, ctx) => {
      const row = await createApproval(ctx.agent, action, summary, payload);
      return { approval_id: row.id, status: row.status, note: "Posted to Nyla in the Executive group." };
    },
  },
  hq_approval_status: {
    description: "Status of an approval: pending, approved, denied, executed or failed, with the result.",
    input: { approval_id: z.union([z.string(), z.number()]) },
    run: async ({ approval_id }) => {
      const row = await getApproval(approval_id);
      if (!row) return { error: "not found" };
      const { id, agent, action, summary, status, decided_by, decided_at, executed_at, result } = row;
      return { id, agent, action, summary, status, decided_by, decided_at, executed_at, result };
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

  // ── People ──────────────────────────────────────────────────────────
  hq_staff_list: {
    description: "List staff (chatters, managers) with role, status and Telegram id.",
    input: { role: z.enum(["chatter", "manager", "other"]).optional() },
    run: ({ role }) =>
      query(
        `SELECT id, name, role, telegram_user_id, status, joined_at, notes FROM staff
          WHERE ($1::text IS NULL OR role = $1) ORDER BY name`,
        [role ?? null],
      ),
  },
  hq_staff_upsert: {
    description: "Create or update a staff member (matched by telegram_user_id when given, else by id).",
    input: {
      id: z.number().int().optional(),
      name: z.string().min(1).max(80),
      role: z.enum(["chatter", "manager", "other"]).default("chatter"),
      telegram_user_id: z.string().optional(),
      status: z.enum(["active", "paused", "left"]).default("active"),
      joined_at: z.string().optional().describe("YYYY-MM-DD"),
      notes: z.string().max(1000).optional(),
    },
    run: async (a) => {
      if (a.id) {
        const [row] = await query(
          `UPDATE staff SET name=$2, role=$3, telegram_user_id=COALESCE($4, telegram_user_id), status=$5,
                  joined_at=COALESCE($6::date, joined_at), notes=COALESCE($7, notes), updated_at=now()
            WHERE id=$1 RETURNING *`,
          [a.id, a.name, a.role, a.telegram_user_id ?? null, a.status, a.joined_at ?? null, a.notes ?? null],
        );
        return row ?? { error: "not found" };
      }
      const [row] = await query(
        `INSERT INTO staff (name, role, telegram_user_id, status, joined_at, notes) VALUES ($1,$2,$3,$4,$5::date,$6)
         ON CONFLICT (telegram_user_id) DO UPDATE SET name=EXCLUDED.name, role=EXCLUDED.role, status=EXCLUDED.status,
           joined_at=COALESCE(EXCLUDED.joined_at, staff.joined_at), notes=COALESCE(EXCLUDED.notes, staff.notes), updated_at=now()
         RETURNING *`,
        [a.name, a.role, a.telegram_user_id ?? null, a.status, a.joined_at ?? null, a.notes ?? null],
      );
      return row;
    },
  },
  hq_creators_list: {
    description: "List creators managed by Nyla HQ.",
    input: {},
    run: () => query(`SELECT id, display_name, status, notes FROM creators ORDER BY display_name`),
  },
  hq_creators_upsert: {
    description: "Create or update a creator record.",
    input: {
      id: z.number().int().optional(),
      display_name: z.string().min(1).max(120),
      status: z.enum(["active", "paused", "left"]).default("active"),
      notes: z.string().max(2000).optional(),
    },
    run: async (a) => {
      if (a.id) {
        const [row] = await query(
          `UPDATE creators SET display_name=$2, status=$3, notes=COALESCE($4, notes), updated_at=now() WHERE id=$1 RETURNING *`,
          [a.id, a.display_name, a.status, a.notes ?? null],
        );
        return row ?? { error: "not found" };
      }
      const [row] = await query(`INSERT INTO creators (display_name, status, notes) VALUES ($1,$2,$3) RETURNING *`, [
        a.display_name,
        a.status,
        a.notes ?? null,
      ]);
      return row;
    },
  },

  // ── Chatter Room (write-only for chatters) ──────────────────────────
  hq_check_in: {
    description: "Start a shift for a chatter. Closes any shift they left open.",
    input: tgUser,
    run: async ({ telegram_user_id, name }) => {
      await query(`UPDATE shifts SET ended_at = now() WHERE telegram_user_id = $1 AND ended_at IS NULL`, [telegram_user_id]);
      const [row] = await query(
        `INSERT INTO shifts (staff_id, telegram_user_id, name)
         VALUES ((SELECT id FROM staff WHERE telegram_user_id = $1), $1, $2) RETURNING id, started_at`,
        [telegram_user_id, name],
      );
      return { shift_id: row.id, started_at: row.started_at };
    },
  },
  hq_check_out: {
    description: "End a chatter's open shift.",
    input: tgUser,
    run: async ({ telegram_user_id }) => {
      const [row] = await query(
        `UPDATE shifts SET ended_at = now() WHERE telegram_user_id = $1 AND ended_at IS NULL
         RETURNING id, started_at, ended_at, ROUND(EXTRACT(EPOCH FROM (ended_at - started_at)) / 3600.0, 2) AS hours`,
        [telegram_user_id],
      );
      return row ?? { note: "No open shift found." };
    },
  },
  hq_handover_write: {
    description: "Save a handover note from a chatter (which creator, key fans or open sales, anything urgent).",
    input: { ...tgUser, creator: z.string().max(80).optional(), note: z.string().min(3).max(4000) },
    run: async ({ telegram_user_id, name, creator, note }) => {
      const [row] = await query(
        `INSERT INTO handovers (staff_id, shift_id, telegram_user_id, name, creator, note)
         VALUES ((SELECT id FROM staff WHERE telegram_user_id = $1),
                 (SELECT id FROM shifts WHERE telegram_user_id = $1 ORDER BY started_at DESC LIMIT 1),
                 $1, $2, $3, $4)
         RETURNING id, created_at`,
        [telegram_user_id, name, creator ?? null, note],
      );
      return { handover_id: row.id, saved_at: row.created_at };
    },
  },
  hq_handovers_recent: {
    description: "The latest handover notes (newest first).",
    input: { limit: z.number().int().min(1).max(30).default(5) },
    run: ({ limit }) =>
      query(`SELECT name, creator, note, created_at FROM handovers ORDER BY created_at DESC LIMIT $1`, [limit]),
  },
  hq_shifts_recent: {
    description: "Shifts in the last N days with hours worked, newest first.",
    input: { days: z.number().int().min(1).max(31).default(1) },
    run: ({ days }) =>
      query(
        `SELECT name, telegram_user_id, started_at, ended_at,
                ROUND(EXTRACT(EPOCH FROM (COALESCE(ended_at, now()) - started_at)) / 3600.0, 2) AS hours,
                ended_at IS NULL AS still_open
           FROM shifts WHERE started_at >= now() - ($1 || ' days')::interval ORDER BY started_at DESC`,
        [String(days)],
      ),
  },

  // ── Cara Academy (write-only) ───────────────────────────────────────
  hq_training_record: {
    description: "Record a practice or assessment result for a chatter or applicant. Cannot read results back.",
    input: {
      ...tgUser,
      kind: z.enum(["practice", "assessment"]),
      score: z.number().int().min(0).max(100),
      strengths: z.string().max(1000).optional(),
      improvements: z.string().max(1000).optional(),
      refresher_assigned: z.boolean().default(false),
    },
    run: async (a) => {
      const [row] = await query(
        `INSERT INTO training_sessions (telegram_user_id, name, kind, score, strengths, improvements, refresher_assigned)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
        [a.telegram_user_id, a.name, a.kind, a.score, a.strengths ?? null, a.improvements ?? null, a.refresher_assigned],
      );
      return { saved: true, id: row.id };
    },
  },
};
