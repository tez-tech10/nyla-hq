import { z } from "zod";
import { query } from "../db.js";
import { om } from "../onlymonster.js";
import { listAccounts } from "../sync.js";
import { createApproval } from "../approvals.js";
import { optionalDate, period, periodBounds, updateSet, usd, type ToolSet } from "./common.js";
import { revenueBetween } from "./money.js";

const money = (v: number | undefined) => (v === undefined ? undefined : Math.round(v * 100));

export const businessTools: ToolSet = {
  // ── Jade: links and campaigns ───────────────────────────────────────
  hq_link_performance: {
    description:
      "Tracking and trial links on every account for a period, ranked: clicks, subscribers/claims, conversion %, and revenue where OnlyMonster reports it.",
    input: { period },
    run: async ({ period: p }) => {
      const b = await periodBounds(p);
      const start = b.start.toISOString();
      const end = b.end.toISOString();
      const out: any[] = [];
      for (const acc of await listAccounts()) {
        const plat = acc.platform as "onlyfans" | "fansly";
        const [tracking, trial] = await Promise.all([
          om.trackingLinks(plat, acc.platform_account_id, { start, end, limit: 1000 }).catch((e) => ({ error: String(e.message) })),
          om.trialLinks(plat, acc.platform_account_id, { start, end, limit: 1000 }).catch((e) => ({ error: String(e.message) })),
        ]);
        for (const l of ((tracking as any).items ?? []) as any[]) {
          const clicks = Number(l.clicks_count ?? l.clicks ?? 0);
          const subs = Number(l.subscribers_count ?? l.subscribers ?? 0);
          out.push({
            account: acc.name ?? acc.username,
            kind: "tracking",
            id: l.id,
            name: l.name,
            url: l.url,
            clicks,
            subscribers: subs,
            conversion_pct: clicks ? Math.round((subs / clicks) * 1000) / 10 : null,
            revenue_usd: l.revenue ?? l.revenue_total ?? null,
          });
        }
        for (const l of ((trial as any).items ?? []) as any[]) {
          const clicks = Number(l.clicks_count ?? l.clicks ?? 0);
          const claims = Number(l.claims_count ?? l.claims ?? 0);
          out.push({
            account: acc.name ?? acc.username,
            kind: "trial",
            id: l.id,
            name: l.name,
            url: l.url,
            clicks,
            claims,
            claims_limit: l.claims_limit,
            conversion_pct: clicks ? Math.round((claims / clicks) * 1000) / 10 : null,
          });
        }
        if ((tracking as any).error || (trial as any).error) {
          out.push({ account: acc.name ?? acc.username, error: (tracking as any).error ?? (trial as any).error });
        }
      }
      return out.sort((a, b) => (b.subscribers ?? b.claims ?? 0) - (a.subscribers ?? a.claims ?? 0));
    },
  },
  hq_campaign_add: {
    description: "Plan a promo campaign (X ads, Reddit, shoutouts…). Spending money needs hq_campaign_submit and Nyla's approval.",
    input: {
      name: z.string().min(3).max(120),
      channel: z.enum(["x_ads", "reddit", "shoutout", "organic", "other"]),
      budget_usd: z.number().min(0).max(100000).optional(),
      tracking_link_id: z.string().optional(),
      start_at: optionalDate,
      end_at: optionalDate,
      notes: z.string().max(2000).optional(),
    },
    run: async (a, ctx) => {
      const [row] = await query(
        `INSERT INTO campaigns (name, channel, budget_cents, tracking_link_id, start_at, end_at, notes, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
        [a.name, a.channel, money(a.budget_usd) ?? null, a.tracking_link_id ?? null, a.start_at ?? null, a.end_at ?? null, a.notes ?? null, ctx.agent],
      );
      return row;
    },
  },
  hq_campaign_submit: {
    description: "Ask Nyla to approve a campaign (and its budget) before it goes live.",
    input: { id: z.coerce.number().int() },
    run: async ({ id }, ctx) => {
      const [c] = await query<any>(`SELECT * FROM campaigns WHERE id = $1`, [id]);
      if (!c) return { error: "not found" };
      const budget = c.budget_cents != null ? `$${usd(c.budget_cents)}` : "no budget";
      const approval = await createApproval(ctx.agent, "manual", `Run campaign "${c.name}" on ${c.channel} with ${budget}.`, {
        campaign_id: id,
        channel: c.channel,
        budget_usd: c.budget_cents != null ? usd(c.budget_cents) : null,
        notes: c.notes,
      });
      await query(`UPDATE campaigns SET status = 'awaiting_approval', approval_id = $2, updated_at = now() WHERE id = $1`, [id, approval.id]);
      return { approval_id: approval.id, status: "awaiting_approval" };
    },
  },
  hq_campaign_update: {
    description: "Update a campaign: status (live only after approval), spend so far, link, notes.",
    input: {
      id: z.coerce.number().int(),
      status: z.enum(["planned", "live", "paused", "ended"]).optional(),
      spend_usd: z.number().min(0).max(100000).optional(),
      tracking_link_id: z.string().optional(),
      notes: z.string().max(2000).optional(),
    },
    run: async (a) => {
      if (a.status === "live") {
        const [c] = await query<{ approval_status: string | null }>(
          `SELECT ap.status AS approval_status FROM campaigns c LEFT JOIN approvals ap ON ap.id = c.approval_id WHERE c.id = $1`,
          [a.id],
        );
        if (!c || !["approved", "executed"].includes(c.approval_status ?? "")) {
          return { error: "Not approved yet. Use hq_campaign_submit and wait for Nyla." };
        }
      }
      const fields = { ...a, spend_cents: money(a.spend_usd) };
      const set = updateSet(fields, ["status", "spend_cents", "tracking_link_id", "notes"]);
      if (!set.any) return { error: "nothing to update" };
      const [row] = await query(`UPDATE campaigns SET ${set.sql}, updated_at = now() WHERE id = $1 RETURNING *`, [a.id, ...set.values]);
      return row ?? { error: "not found" };
    },
  },
  hq_campaign_list: {
    description: "Campaigns with budget, spend and approval status.",
    input: { status: z.string().optional() },
    run: ({ status }) =>
      query(
        `SELECT c.id, c.name, c.channel, c.status, ROUND(c.budget_cents / 100.0, 2) AS budget_usd, ROUND(c.spend_cents / 100.0, 2) AS spend_usd,
                c.tracking_link_id, c.start_at, c.end_at, c.notes, ap.status AS approval_status
           FROM campaigns c LEFT JOIN approvals ap ON ap.id = c.approval_id
          WHERE ($1::text IS NULL OR c.status = $1) ORDER BY c.updated_at DESC LIMIT 50`,
        [status ?? null],
      ),
  },

  // ── Bella: CRM ──────────────────────────────────────────────────────
  hq_crm_add: {
    description: "Add a business lead: brand deal, sponsorship, partnership, management or consulting enquiry, press.",
    input: {
      contact_name: z.string().min(1).max(120),
      company: z.string().max(120).optional(),
      contact: z.string().max(200).optional().describe("Email, handle or phone"),
      kind: z.enum(["management", "consulting", "sponsorship", "partnership", "press", "other"]).default("sponsorship"),
      value_usd: z.number().min(0).max(10_000_000).optional(),
      next_step: z.string().max(300).optional(),
      next_step_at: optionalDate,
      notes: z.string().max(2000).optional(),
    },
    run: async (a) => {
      const [row] = await query(
        `INSERT INTO crm_leads (contact_name, company, contact, kind, value_cents, next_step, next_step_at, notes)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
        [a.contact_name, a.company ?? null, a.contact ?? null, a.kind, money(a.value_usd) ?? null, a.next_step ?? null, a.next_step_at ?? null, a.notes ?? null],
      );
      return row;
    },
  },
  hq_crm_update: {
    description: "Move a lead through the pipeline, set the next step, value or notes.",
    input: {
      id: z.coerce.number().int(),
      stage: z.enum(["new", "qualified", "contacted", "call_booked", "proposal", "negotiation", "won", "lost"]).optional(),
      value_usd: z.number().min(0).max(10_000_000).optional(),
      next_step: z.string().max(300).optional(),
      next_step_at: optionalDate,
      notes: z.string().max(2000).optional(),
    },
    run: async (a) => {
      const set = updateSet({ ...a, value_cents: money(a.value_usd) }, ["stage", "value_cents", "next_step", "next_step_at", "notes"]);
      if (!set.any) return { error: "nothing to update" };
      const [row] = await query(`UPDATE crm_leads SET ${set.sql}, updated_at = now() WHERE id = $1 RETURNING *`, [a.id, ...set.values]);
      return row ?? { error: "not found" };
    },
  },
  hq_crm_list: {
    description: "The sales pipeline: totals per stage plus leads (open ones by next step).",
    input: { stage: z.string().optional(), include_closed: z.boolean().default(false) },
    run: async ({ stage, include_closed }) => ({
      by_stage: await query(
        `SELECT stage, COUNT(*)::int AS n, ROUND(COALESCE(SUM(value_cents), 0) / 100.0, 2) AS value_usd FROM crm_leads GROUP BY stage`,
      ),
      leads: await query(
        `SELECT id, contact_name, company, contact, kind, stage, ROUND(value_cents / 100.0, 2) AS value_usd, next_step, next_step_at, notes
           FROM crm_leads
          WHERE ($1::text IS NULL OR stage = $1) AND ($2 OR stage NOT IN ('won','lost'))
          ORDER BY next_step_at NULLS LAST, updated_at DESC LIMIT 50`,
        [stage ?? null, include_closed],
      ),
    }),
  },

  // ── Ella: reminders ─────────────────────────────────────────────────
  hq_reminder_add: {
    description: "Add a reminder for Nyla. Ella posts due reminders in her check-ins.",
    input: { text: z.string().min(2).max(500), due_at: z.string().describe("ISO date-time") },
    run: async ({ text, due_at }, ctx) => {
      const [row] = await query(`INSERT INTO reminders (text, due_at, created_by) VALUES ($1,$2,$3) RETURNING *`, [text, due_at, ctx.agent]);
      return row;
    },
  },
  hq_reminder_list: {
    description: "Open reminders due within N hours (overdue included).",
    input: { hours: z.number().int().min(1).max(24 * 31).default(24) },
    run: ({ hours }) =>
      query(
        `SELECT id, text, due_at, (due_at < now()) AS overdue FROM reminders
          WHERE NOT done AND due_at < now() + ($1 || ' hours')::interval ORDER BY due_at`,
        [String(hours)],
      ),
  },
  hq_reminder_done: {
    description: "Mark a reminder done.",
    input: { id: z.coerce.number().int() },
    run: async ({ id }) => {
      const [row] = await query(`UPDATE reminders SET done = true WHERE id = $1 RETURNING id, text, done`, [id]);
      return row ?? { error: "not found" };
    },
  },

  // ── Oscar: money in and out, documents ──────────────────────────────
  hq_expense_add: {
    description: "Log a business expense (tools, ads, editors, equipment…).",
    input: {
      spent_on: z.string().describe("YYYY-MM-DD"),
      category: z.enum(["ads", "software", "contractors", "equipment", "content", "travel", "fees", "other"]),
      amount: z.number().positive().max(1_000_000),
      currency: z.string().length(3).default("USD"),
      vendor: z.string().max(120).optional(),
      notes: z.string().max(1000).optional(),
    },
    run: async (a, ctx) => {
      const [row] = await query(
        `INSERT INTO expenses (spent_on, category, vendor, amount_cents, currency, notes, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
        [a.spent_on, a.category, a.vendor ?? null, money(a.amount), a.currency.toUpperCase(), a.notes ?? null, ctx.agent],
      );
      return row;
    },
  },
  hq_expense_list: {
    description: "Expenses in a period with totals per category and currency.",
    input: { period },
    run: async ({ period: p }) => {
      const b = await periodBounds(p);
      return {
        totals: await query(
          `SELECT category, currency, ROUND(SUM(amount_cents) / 100.0, 2) AS total FROM expenses
            WHERE spent_on >= $1::date AND spent_on < $2::date GROUP BY category, currency ORDER BY total DESC`,
          [b.start, b.end],
        ),
        items: await query(
          `SELECT id, spent_on, category, vendor, ROUND(amount_cents / 100.0, 2) AS amount, currency, notes FROM expenses
            WHERE spent_on >= $1::date AND spent_on < $2::date ORDER BY spent_on DESC LIMIT 100`,
          [b.start, b.end],
        ),
      };
    },
  },
  hq_invoice_add: {
    description: "Record an invoice: incoming (a bill Nyla must pay) or outgoing (money owed to Nyla, e.g. a brand deal).",
    input: {
      direction: z.enum(["incoming", "outgoing"]),
      counterparty: z.string().min(1).max(160),
      amount: z.number().positive().max(10_000_000),
      currency: z.string().length(3).default("USD"),
      number: z.string().max(60).optional(),
      issued_on: z.string().optional().describe("YYYY-MM-DD"),
      due_on: z.string().optional().describe("YYYY-MM-DD"),
      notes: z.string().max(1000).optional(),
    },
    run: async (a, ctx) => {
      const [row] = await query(
        `INSERT INTO invoices (direction, counterparty, number, amount_cents, currency, issued_on, due_on, notes, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
        [a.direction, a.counterparty, a.number ?? null, money(a.amount), a.currency.toUpperCase(), a.issued_on ?? null, a.due_on ?? null, a.notes ?? null, ctx.agent],
      );
      return row;
    },
  },
  hq_invoice_update: {
    description: "Update an invoice's status (paid, void…), due date or notes. Recording a payment does not move money.",
    input: {
      id: z.coerce.number().int(),
      status: z.enum(["draft", "open", "paid", "overdue", "void"]).optional(),
      due_on: z.string().optional(),
      notes: z.string().max(1000).optional(),
    },
    run: async (a) => {
      const set = updateSet(a, ["status", "due_on", "notes"]);
      if (!set.any) return { error: "nothing to update" };
      const [row] = await query(`UPDATE invoices SET ${set.sql}, updated_at = now() WHERE id = $1 RETURNING *`, [a.id, ...set.values]);
      return row ?? { error: "not found" };
    },
  },
  hq_invoice_list: {
    description: "Invoices: open/overdue first (overdue is computed from due date).",
    input: { direction: z.enum(["incoming", "outgoing"]).optional(), include_closed: z.boolean().default(false) },
    run: ({ direction, include_closed }) =>
      query(
        `SELECT id, direction, counterparty, number, ROUND(amount_cents / 100.0, 2) AS amount, currency, issued_on, due_on,
                CASE WHEN status = 'open' AND due_on < current_date THEN 'overdue' ELSE status END AS status, notes
           FROM invoices
          WHERE ($1::text IS NULL OR direction = $1) AND ($2 OR status IN ('draft','open','overdue'))
          ORDER BY due_on NULLS LAST LIMIT 100`,
        [direction ?? null, include_closed],
      ),
  },
  hq_finance_summary: {
    allWorkspaces: true,
    description:
      "Profit picture for a period: platform revenue (synced, USD), agency commission, expenses by currency, invoices paid in/out, and what is still open.",
    input: { period },
    run: async ({ period: p }) => {
      const b = await periodBounds(p);
      const rev = await revenueBetween(b.start, b.end);
      const [pct] = await query<{ value: string }>(`SELECT value FROM settings WHERE key = 'agency_commission_pct'`);
      const commissionPct = Number(pct?.value ?? 0);
      const expenses = await query<{ currency: string; total: string }>(
        `SELECT currency, ROUND(SUM(amount_cents) / 100.0, 2) AS total FROM expenses
          WHERE spent_on >= $1::date AND spent_on < $2::date GROUP BY currency`,
        [b.start, b.end],
      );
      const invoices = await query(
        `SELECT direction, status, currency, COUNT(*)::int AS n, ROUND(SUM(amount_cents) / 100.0, 2) AS total FROM invoices
          WHERE (issued_on >= $1::date AND issued_on < $2::date) OR status IN ('open','overdue')
          GROUP BY direction, status, currency ORDER BY direction, status`,
        [b.start, b.end],
      );
      const usdExpenses = Number(expenses.find((e) => e.currency === "USD")?.total ?? 0);
      const revenue = usd(rev.total_cents);
      const commission = Math.round(revenue * commissionPct) / 100;
      return {
        period: p,
        platform_revenue_usd: revenue,
        revenue_by_type: rev.by_type,
        agency_commission_pct: commissionPct,
        agency_commission_usd: commission,
        expenses,
        invoices,
        rough_net_usd: Math.round((revenue - commission - usdExpenses) * 100) / 100,
        note: "rough_net_usd uses USD expenses only and platform revenue as OnlyMonster reports it. Not tax or accounting advice.",
      };
    },
  },
  hq_document_save: {
    description: "Save a draft document (contract draft, policy, note, report). Drafts only: a lawyer reviews contracts before anyone signs.",
    input: {
      id: z.coerce.number().int().optional().describe("Pass to update an existing document"),
      kind: z.enum(["contract_draft", "policy", "note", "report", "other"]),
      title: z.string().min(3).max(200),
      body: z.string().min(10).max(60000),
      status: z.enum(["draft", "final", "archived"]).default("draft"),
    },
    run: async (a, ctx) => {
      if (a.id) {
        const [row] = await query(
          `UPDATE documents SET kind=$2, title=$3, body=$4, status=$5, updated_at=now() WHERE id=$1 RETURNING id, kind, title, status, updated_at`,
          [a.id, a.kind, a.title, a.body, a.status],
        );
        return row ?? { error: "not found" };
      }
      const [row] = await query(
        `INSERT INTO documents (kind, title, body, status, created_by) VALUES ($1,$2,$3,$4,$5) RETURNING id, kind, title, status, created_at`,
        [a.kind, a.title, a.body, a.status, ctx.agent],
      );
      return row;
    },
  },
  hq_document_list: {
    description: "Saved documents (titles), or one document in full when id is given.",
    input: { id: z.coerce.number().int().optional(), kind: z.string().optional() },
    run: ({ id, kind }) =>
      id
        ? query(`SELECT * FROM documents WHERE id = $1`, [id])
        : query(
            `SELECT id, kind, title, status, created_by, updated_at FROM documents WHERE ($1::text IS NULL OR kind = $1) ORDER BY updated_at DESC LIMIT 50`,
            [kind ?? null],
          ),
  },
};
