import { z } from "zod";
import { query } from "../db.js";
import { NOT_EARNED, period, periodBounds, usd, type ToolSet } from "./common.js";

const SEGMENTS = ["vip", "high_spender", "repeat_buyer", "new_subscriber", "non_buyer", "inactive_spender", "renewing_soon"] as const;

export async function revenueBetween(start: Date, end: Date, accountId?: string) {
  const rows = await query<{ type: string; n: number; cents: string }>(
    `SELECT type, COUNT(*)::int AS n, COALESCE(SUM(amount_cents), 0) AS cents
       FROM transactions
      WHERE occurred_at >= $1 AND occurred_at < $2
        AND (status IS NULL OR status <> ALL($3::text[]))
        AND ($4::text IS NULL OR platform_account_id = $4)
      GROUP BY type ORDER BY cents DESC`,
    [start, end, NOT_EARNED, accountId ?? null],
  );
  const total = rows.reduce((s, r) => s + Number(r.cents), 0);
  return { total_cents: total, by_type: rows.map((r) => ({ type: r.type, count: r.n, usd: usd(r.cents) })) };
}

export async function revenueSummary(p: (typeof import("./common.js").PERIODS)[number], accountId?: string) {
  const b = await periodBounds(p);
  const now = await revenueBetween(b.start, b.end, accountId);
  const prev = await revenueBetween(b.prevStart, b.start, accountId);
  const byAccount = await query<{ platform: string; name: string | null; platform_account_id: string; cents: string }>(
    `SELECT t.platform, a.name, t.platform_account_id, COALESCE(SUM(t.amount_cents), 0) AS cents
       FROM transactions t LEFT JOIN platform_accounts a ON a.platform_account_id = t.platform_account_id
      WHERE t.occurred_at >= $1 AND t.occurred_at < $2 AND (t.status IS NULL OR t.status <> ALL($3::text[]))
      GROUP BY t.platform, a.name, t.platform_account_id ORDER BY cents DESC`,
    [b.start, b.end, NOT_EARNED],
  );
  const change = prev.total_cents ? Math.round(((now.total_cents - prev.total_cents) / prev.total_cents) * 1000) / 10 : null;
  return {
    period: p,
    from: b.start,
    to: b.end,
    total_usd: usd(now.total_cents),
    previous_period_usd: usd(prev.total_cents),
    change_pct: change,
    by_type: now.by_type,
    by_account: accountId ? undefined : byAccount.map((r) => ({ ...r, cents: undefined, usd: usd(r.cents) })),
    note: "Amounts as OnlyMonster reports them for each transaction. Refunds, chargebacks and failed payments are excluded.",
  };
}

export const moneyTools: ToolSet = {
  hq_revenue_summary: {
    allWorkspaces: true,
    description:
      "Revenue for a period from the synced transactions: total, change vs the previous period of the same length, by type (subscription, message/PPV, tip, post…) and by account.",
    input: { period, platform_account_id: z.string().optional().describe("Limit to one account") },
    run: ({ period, platform_account_id }) => revenueSummary(period, platform_account_id),
  },
  hq_top_spenders: {
    description: "Fans who spent the most in a period.",
    input: { period, platform_account_id: z.string().optional(), limit: z.number().int().min(1).max(50).default(10) },
    run: async ({ period: p, platform_account_id, limit }) => {
      const b = await periodBounds(p);
      return query(
        `SELECT t.platform, t.platform_account_id, t.fan_id, COUNT(*)::int AS purchases,
                ROUND(SUM(t.amount_cents) / 100.0, 2) AS usd, f.segment
           FROM transactions t
           LEFT JOIN fans f ON f.platform_account_id = t.platform_account_id AND f.fan_id = t.fan_id
          WHERE t.occurred_at >= $1 AND t.occurred_at < $2 AND t.fan_id IS NOT NULL
            AND (t.status IS NULL OR t.status <> ALL($3::text[]))
            AND ($4::text IS NULL OR t.platform_account_id = $4)
          GROUP BY 1,2,3,f.segment ORDER BY usd DESC LIMIT $5`,
        [b.start, b.end, NOT_EARNED, platform_account_id ?? null, limit],
      );
    },
  },
  hq_fan_segments: {
    allWorkspaces: true,
    description:
      "How many fans are in each list per account: vip, high_spender, repeat_buyer, new_subscriber, non_buyer, inactive_spender, plus renewing in the next 7 days.",
    input: {},
    run: () =>
      query(
        `SELECT f.platform, a.name AS account, f.platform_account_id,
                COUNT(*) FILTER (WHERE segment = 'vip')::int AS vip,
                COUNT(*) FILTER (WHERE segment = 'high_spender')::int AS high_spender,
                COUNT(*) FILTER (WHERE segment = 'repeat_buyer')::int AS repeat_buyer,
                COUNT(*) FILTER (WHERE segment = 'new_subscriber')::int AS new_subscriber,
                COUNT(*) FILTER (WHERE segment = 'non_buyer')::int AS non_buyer,
                COUNT(*) FILTER (WHERE segment = 'inactive_spender')::int AS inactive_spender,
                COUNT(*) FILTER (WHERE renews_at BETWEEN now() AND now() + interval '7 days')::int AS renewing_soon
           FROM fans f LEFT JOIN platform_accounts a ON a.platform_account_id = f.platform_account_id
          GROUP BY f.platform, a.name, f.platform_account_id`,
      ),
  },
  hq_fan_list: {
    description: "The fans in one list, highest spend first. Use om_fan for a fan's username and notes.",
    input: {
      segment: z.enum(SEGMENTS),
      platform_account_id: z.string().optional(),
      limit: z.number().int().min(1).max(200).default(50),
    },
    run: ({ segment, platform_account_id, limit }) =>
      query(
        `SELECT platform, platform_account_id, fan_id, segment, ROUND(lifetime_spend_cents / 100.0, 2) AS lifetime_usd,
                purchases, last_purchase_at, subscribed_at, renews_at, sub_status
           FROM fans
          WHERE ($1 = 'renewing_soon' AND renews_at BETWEEN now() AND now() + interval '7 days' OR segment = $1)
            AND ($2::text IS NULL OR platform_account_id = $2)
          ORDER BY lifetime_spend_cents DESC LIMIT $3`,
        [segment, platform_account_id ?? null, limit],
      ),
  },
  hq_commission_estimate: {
    description:
      "Agency commission for a period: revenue × agency_commission_pct (per-account override: commission_pct:<platform_account_id> in settings).",
    input: { period },
    run: async ({ period: p }) => {
      const b = await periodBounds(p);
      const rows = await query<{ platform_account_id: string; name: string | null; cents: string; pct: string | null }>(
        `SELECT t.platform_account_id, a.name, SUM(t.amount_cents) AS cents,
                COALESCE((SELECT value FROM settings WHERE key = 'commission_pct:' || t.platform_account_id),
                         (SELECT value FROM settings WHERE key = 'agency_commission_pct'), '0') AS pct
           FROM transactions t LEFT JOIN platform_accounts a ON a.platform_account_id = t.platform_account_id
          WHERE t.occurred_at >= $1 AND t.occurred_at < $2 AND (t.status IS NULL OR t.status <> ALL($3::text[]))
          GROUP BY t.platform_account_id, a.name`,
        [b.start, b.end, NOT_EARNED],
      );
      const items = rows.map((r) => {
        const pct = Number(r.pct ?? 0);
        return { account: r.name ?? r.platform_account_id, revenue_usd: usd(r.cents), commission_pct: pct, commission_usd: usd((Number(r.cents) * pct) / 100) };
      });
      return {
        period: p,
        items,
        total_commission_usd: Math.round(items.reduce((s, i) => s + i.commission_usd, 0) * 100) / 100,
        note: items.every((i) => i.commission_pct === 0) ? "Commission % is 0: set agency_commission_pct in settings." : undefined,
      };
    },
  },
  hq_sync_status: {
    allWorkspaces: true,
    description: "When OnlyMonster data was last synced, and any sync errors. Check this before quoting numbers.",
    input: {},
    run: () => query(`SELECT key, last_ok_at, last_run_at, cursor_time, rows_last, last_error FROM sync_state ORDER BY key`),
  },
};
