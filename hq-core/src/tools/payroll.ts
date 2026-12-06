import { z } from "zod";
import { query } from "../db.js";
import { om } from "../onlymonster.js";
import { listAccounts } from "../sync.js";
import { createApproval } from "../approvals.js";
import { NOT_EARNED, tz, usd, type ToolSet } from "./common.js";

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "YYYY-MM-DD");

/**
 * Money attributed to each chatter by OnlyMonster's team metrics. The metric field names are not
 * documented in one place, so this sums every amount-like field and reports which fields it used.
 */
const AMOUNT_FIELD = /(amount|revenue|earning|sales).*(sum|total)?$/i;

export async function chatterSales(fromIso: string, toIso: string) {
  const accounts = await listAccounts(); // workspace-scoped by row-level security
  const creatorIds = accounts.map((a) => a.om_account_id);
  if (!creatorIds.length) return { per_user: new Map<string, number>(), fields: [] as string[], accounts: 0 };
  const perUser = new Map<string, number>();
  const fields = new Set<string>();
  for (let offset = 0; offset < 2000; offset += 100) {
    const page = await om.userMetrics({ from: fromIso, to: toIso, offset, limit: 100, creator_ids: creatorIds });
    const items = ((page.items ?? (page as any).users ?? []) as any[]) ?? [];
    for (const it of items) {
      let total = 0;
      for (const [k, v] of Object.entries(it)) {
        if (typeof v === "number" && AMOUNT_FIELD.test(k) && !/count/i.test(k)) {
          total += v;
          fields.add(k);
        }
      }
      const id = String(it.user_id ?? it.id);
      perUser.set(id, (perUser.get(id) ?? 0) + total);
    }
    if (items.length < 100) break;
  }
  return { per_user: perUser, fields: [...fields], accounts: creatorIds.length };
}

async function revenueCents(startIso: string, endIso: string): Promise<number> {
  const [r] = await query<{ cents: string }>(
    `SELECT COALESCE(SUM(amount_cents), 0) AS cents FROM transactions
      WHERE occurred_at >= $1 AND occurred_at < $2 AND (status IS NULL OR status <> ALL($3::text[]))`,
    [startIso, endIso, NOT_EARNED],
  );
  return Number(r?.cents ?? 0);
}

/** Month-to-date pace against the workspace's monthly target (MAX-02, the $15k-vs-$12k example). */
export async function targetPace(workspace: string) {
  const [ws] = await query<{ targets: any }>(`SELECT targets FROM workspaces WHERE id = $1`, [workspace]);
  const target = Number(ws?.targets?.monthly_revenue_usd ?? 0);
  const [b] = await query<{ month_start: Date; today_start: Date; next_month: Date; days_in_month: number; day_of_month: number }>(
    `SELECT (date_trunc('month', now() AT TIME ZONE $1) AT TIME ZONE $1) AS month_start,
            (date_trunc('day', now() AT TIME ZONE $1) AT TIME ZONE $1) AS today_start,
            ((date_trunc('month', now() AT TIME ZONE $1) + interval '1 month') AT TIME ZONE $1) AS next_month,
            extract(day FROM (date_trunc('month', now() AT TIME ZONE $1) + interval '1 month - 1 day'))::int AS days_in_month,
            extract(day FROM now() AT TIME ZONE $1)::int AS day_of_month`,
    [tz()],
  );
  const mtd = await revenueCents(b.month_start.toISOString(), new Date().toISOString());
  const last7Start = new Date(b.today_start.getTime() - 7 * 86_400_000);
  const last7 = await revenueCents(last7Start.toISOString(), b.today_start.toISOString());
  const dailyAvg = last7 / 7;
  const completedDays = b.day_of_month - 1;
  const daysLeft = b.days_in_month - completedDays; // includes today
  const todaySoFar = await revenueCents(b.today_start.toISOString(), new Date().toISOString());
  const projected = mtd - todaySoFar + dailyAvg * daysLeft;
  const gap = target ? target * 100 - projected : 0;
  return {
    workspace,
    target_usd: target || null,
    month_to_date_usd: usd(mtd),
    daily_average_last_7_days_usd: usd(dailyAvg),
    days_left_including_today: daysLeft,
    projected_month_usd: usd(projected),
    gap_usd: target ? usd(gap) : null,
    pace_pct: target ? Math.round((projected / (target * 100)) * 1000) / 10 : null,
    status: !target ? "no_target_set" : projected >= target * 100 ? "on_track" : projected >= target * 95 ? "slightly_behind" : "behind",
    method: "Projection = month to date (excluding today) + last-7-day daily average × days left. An estimate, not a guarantee.",
  };
}

export const payrollTools: ToolSet = {
  hq_target_pace: {
    description:
      "Is this creator on pace for the monthly revenue target? Month to date, daily average, projection, gap and status. If behind, tell Atlas and start the recovery (Max diagnoses; Penny, Maya and Victor investigate).",
    input: {},
    run: (_a, ctx) => targetPace(ctx.workspace),
  },
  hq_sales_attribution: {
    description:
      "Assigned vs unassigned sales for a period: total synced revenue, the part OnlyMonster attributes to chatters (per chatter), and the unassigned remainder. Flags missing or conflicting data instead of guessing.",
    input: { start: day, end: day.describe("Exclusive end date") },
    run: async ({ start, end }) => {
      const from = new Date(`${start}T00:00:00Z`).toISOString();
      const to = new Date(`${end}T00:00:00Z`).toISOString();
      const total = await revenueCents(from, to);
      const { per_user, fields, accounts } = await chatterSales(from, to);
      const names = new Map(
        (await query<{ om_member_id: string; name: string }>(`SELECT om_member_id, name FROM staff WHERE om_member_id IS NOT NULL`)).map((s) => [
          s.om_member_id,
          s.name,
        ]),
      );
      const assigned = [...per_user.values()].reduce((s, v) => s + v, 0) * 100;
      return {
        period: { start, end },
        accounts,
        total_revenue_usd: usd(total),
        assigned_usd: usd(assigned),
        unassigned_usd: usd(total - assigned),
        per_chatter: [...per_user.entries()]
          .map(([id, v]) => ({ om_member_id: id, chatter: names.get(id) ?? null, sales_usd: Math.round(v * 100) / 100 }))
          .sort((a, b) => b.sales_usd - a.sales_usd),
        fields_used: fields,
        warnings: [
          ...(fields.length ? [] : ["OnlyMonster returned no amount fields for chatters: attribution unknown, not zero."]),
          ...(assigned > total * 1.02 ? ["Attributed sales exceed synced revenue: check net vs gross and sync freshness (hq_sync_status)."] : []),
          ...([...per_user.keys()].some((id) => !names.has(id)) ? ["Some chatters have no staff record: link them with hq_staff_upsert (om_member_id)."] : []),
        ],
      };
    },
  },
  hq_payroll_calculate: {
    description:
      "Draft payroll for a pay period: hours from shifts × hourly rate, plus commission % on the chatter's attributed sales, plus fixed pay. Saves a draft and asks the owner to approve it. Agents never pay anyone.",
    input: { start: day, end: day.describe("Exclusive end date"), request_approval: z.boolean().default(true) },
    run: async ({ start, end, request_approval }, ctx) => {
      const from = new Date(`${start}T00:00:00Z`).toISOString();
      const to = new Date(`${end}T00:00:00Z`).toISOString();
      const staff = await query<any>(
        `SELECT id, name, telegram_user_id, om_member_id, pay_type, hourly_rate_cents, commission_pct, fixed_pay_cents
           FROM staff WHERE status = 'active' AND (workspaces IS NULL OR $1 = ANY(workspaces)) ORDER BY name`,
        [ctx.workspace],
      );
      const hours = new Map(
        (
          await query<{ telegram_user_id: string; hours: string }>(
            `SELECT telegram_user_id, SUM(EXTRACT(EPOCH FROM (LEAST(COALESCE(ended_at, now()), $2::timestamptz) - GREATEST(started_at, $1::timestamptz))) / 3600.0) AS hours
               FROM shifts WHERE started_at < $2 AND COALESCE(ended_at, now()) > $1 GROUP BY telegram_user_id`,
            [from, to],
          )
        ).map((r) => [r.telegram_user_id, Math.max(0, Number(r.hours))]),
      );
      const sales = await chatterSales(from, to).catch(() => ({ per_user: new Map<string, number>(), fields: [] as string[], accounts: 0 }));
      const issues: string[] = [];
      const lines = staff.map((s) => {
        const h = Math.round((hours.get(s.telegram_user_id) ?? 0) * 100) / 100;
        const soldUsd = s.om_member_id ? (sales.per_user.get(String(s.om_member_id)) ?? 0) : 0;
        if (!s.pay_type) issues.push(`${s.name}: no pay terms (owner sets them with staff.set_pay).`);
        if ((s.pay_type === "percent" || s.pay_type === "hourly_plus_percent") && !s.om_member_id) issues.push(`${s.name}: commission pay but no OnlyMonster id, sales unknown.`);
        const hourly = s.pay_type === "hourly" || s.pay_type === "hourly_plus_percent" ? (h * (s.hourly_rate_cents ?? 0)) / 100 : 0;
        const commission = s.pay_type === "percent" || s.pay_type === "hourly_plus_percent" ? (soldUsd * Number(s.commission_pct ?? 0)) / 100 : 0;
        const fixed = s.pay_type === "fixed" ? (s.fixed_pay_cents ?? 0) / 100 : 0;
        const total = Math.round((hourly + commission + fixed) * 100) / 100;
        return { staff_id: s.id, name: s.name, pay_type: s.pay_type, hours: h, attributed_sales_usd: Math.round(soldUsd * 100) / 100, hourly_usd: Math.round(hourly * 100) / 100, commission_usd: Math.round(commission * 100) / 100, fixed_usd: fixed, total_usd: total };
      });
      if (!sales.fields.length) issues.push("No chatter sales data from OnlyMonster for this period: commission lines may be 0.");
      const totals = { staff: lines.length, total_usd: Math.round(lines.reduce((s, l) => s + l.total_usd, 0) * 100) / 100 };
      const [run] = await query<{ id: string }>(
        `INSERT INTO payroll_runs (period_start, period_end, lines, totals, created_by) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
        [start, end, JSON.stringify(lines), JSON.stringify({ ...totals, issues }), ctx.agent],
      );
      let approval_id: string | undefined;
      if (request_approval && lines.length) {
        const ap = await createApproval(ctx.agent, "payroll.approve", `Payroll ${start} to ${end}: ${totals.staff} staff, $${totals.total_usd.toFixed(2)} total.`, { payroll_run_id: run.id }, {
          details: { cost_usd: totals.total_usd, evidence: `Hours from shifts; sales from OnlyMonster fields ${sales.fields.join(", ") || "none"}.`, risk: issues.join(" ") || undefined },
        });
        approval_id = ap.id;
      }
      return { payroll_run_id: run.id, lines, totals, issues, approval_id };
    },
  },
};
