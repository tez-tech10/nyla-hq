import { query } from "./db.js";
import { om } from "./onlymonster.js";

/**
 * Every action that changes something outside Nyla HQ, spends money or changes authority
 * becomes an approval row first (manual pp. 2–3, workflow 9).
 *
 * Levels
 * - 2: Atlas may decide (bounded internal workflow changes, delegation, recovery). The owner can too.
 * - 3: owner only (spending, ads, payments, staff decisions, contracts, pricing/branding, public
 *      statements, account access, integrations, deletion, new workspaces, standing permissions).
 *
 * Rules
 * - Silence is never approval: pending approvals expire (default 72 h) and must be asked again.
 * - The decision binds the exact payload; a changed scope needs a new approval.
 * - A standing permission can pre-approve a level-3 action within its limits until it expires
 *   or is revoked.
 */
export const APPROVAL_ACTIONS = [
  "manual",
  "om.create_tracking_link",
  "om.create_trial_link",
  "workspace.activate",
  "standing.grant",
  "payroll.approve",
  "staff.set_pay",
  "test.echo",
] as const;
export type ApprovalAction = (typeof APPROVAL_ACTIONS)[number];

/** Actions that are always level 3, whatever the agent asks for. */
const OWNER_ONLY: ReadonlySet<ApprovalAction> = new Set([
  "om.create_tracking_link",
  "om.create_trial_link",
  "workspace.activate",
  "standing.grant",
  "payroll.approve",
  "staff.set_pay",
]);

export type ApprovalStatus = "pending" | "approved" | "denied" | "changes_requested" | "expired" | "executed" | "failed";

export interface ApprovalDetails {
  rationale?: string;
  evidence?: string;
  cost_usd?: number;
  risk?: string;
  alternatives?: string;
  recommendation?: string;
}

export interface ApprovalRow {
  id: string;
  workspace_id: string;
  agent: string;
  action: ApprovalAction;
  summary: string;
  payload: Record<string, any>;
  details: ApprovalDetails;
  level: 2 | 3;
  status: ApprovalStatus;
  requested_at: string;
  expires_at: string | null;
  tg_chat_id: string | null;
  tg_message_id: string | null;
  decided_by: string | null;
  decided_at: string | null;
  executed_at: string | null;
  result: unknown;
  changes_notes: string | null;
  standing_permission_id: string | null;
  review_status?: "approved" | "changes" | "blocked" | null;
  review_notes?: string | null;
  reviewed_at?: string | null;
}

export function levelFor(action: ApprovalAction, requested: 2 | 3 | undefined, details: ApprovalDetails): 2 | 3 {
  if (OWNER_ONLY.has(action)) return 3;
  if ((details.cost_usd ?? 0) > 0) return 3; // any spending is the owner's call
  return requested === 2 ? 2 : 3;
}

/** A standing permission that covers this request, if any. */
async function matchingPermission(agent: string, action: ApprovalAction, payload: Record<string, any>, details: ApprovalDetails) {
  const perms = await query<{ id: string; limits: Record<string, any> }>(
    `SELECT id, limits FROM standing_permissions
      WHERE agent = $1 AND action = $2 AND revoked_at IS NULL AND expires_at > now()
      ORDER BY created_at DESC`,
    [agent, action],
  );
  for (const p of perms) {
    const l = p.limits ?? {};
    const cost = Number(details.cost_usd ?? payload.budget_usd ?? 0);
    if (l.max_budget_usd !== undefined && cost > Number(l.max_budget_usd)) continue;
    if (Array.isArray(l.platforms) && payload.platform && !l.platforms.includes(payload.platform)) continue;
    if (Array.isArray(l.categories) && payload.category && !l.categories.includes(payload.category)) continue;
    if (l.max_per_day !== undefined) {
      const [{ n }] = await query<{ n: number }>(
        `SELECT COUNT(*)::int AS n FROM approvals WHERE standing_permission_id = $1 AND requested_at > now() - interval '1 day'`,
        [p.id],
      );
      if (n >= Number(l.max_per_day)) continue;
    }
    return p;
  }
  return undefined;
}

export async function createApproval(
  agent: string,
  action: ApprovalAction,
  summary: string,
  payload: Record<string, unknown>,
  opts: { level?: 2 | 3; details?: ApprovalDetails; expiresHours?: number; workspace?: string } = {},
): Promise<ApprovalRow> {
  const details = opts.details ?? {};
  const level = levelFor(action, opts.level, details);
  const hours = Math.max(1, Math.min(24 * 14, opts.expiresHours ?? 72));
  const perm = level === 3 && action !== "standing.grant" ? await matchingPermission(agent, action, payload as any, details) : undefined;
  const [row] = await query<ApprovalRow>(
    `INSERT INTO approvals (agent, action, summary, payload, details, level, expires_at, status, standing_permission_id, decided_by, decided_at, workspace_id)
     VALUES ($1,$2,$3,$4,$5,$6, now() + ($7 || ' hours')::interval, $8, $9, $10, CASE WHEN $9::bigint IS NULL THEN NULL ELSE now() END,
             COALESCE($11, NULLIF(hq_ws(), '*'), hq_default_ws()))
     RETURNING *`,
    [
      agent,
      action,
      summary.slice(0, 2000),
      JSON.stringify(payload ?? {}),
      JSON.stringify(details),
      level,
      String(hours),
      perm ? "approved" : "pending",
      perm?.id ?? null,
      perm ? `standing:${perm.id}` : null,
      opts.workspace ?? null,
    ],
  );
  return row;
}

export async function getApproval(id: string | number): Promise<ApprovalRow | undefined> {
  const [row] = await query<ApprovalRow>(`SELECT * FROM approvals WHERE id = $1`, [id]);
  return row;
}

/** Audrey's verdict, shown on the approval card. Does not decide the approval. */
export async function recordReview(id: string | number, status: "approved" | "changes" | "blocked", notes: string) {
  const [row] = await query<ApprovalRow>(
    `UPDATE approvals SET review_status = $2, review_notes = $3, reviewed_at = now() WHERE id = $1 RETURNING *`,
    [id, status, notes.slice(0, 2000)],
  );
  return row;
}

export async function reviewQueue(): Promise<ApprovalRow[]> {
  return query<ApprovalRow>(
    `SELECT * FROM approvals WHERE status = 'pending' AND review_status IS NULL ORDER BY requested_at LIMIT 20`,
  );
}

/** Approvals whose Telegram card is out of date (reviewed, decided elsewhere, or expired). */
export async function cardsToRefresh(): Promise<ApprovalRow[]> {
  return query<ApprovalRow>(
    `SELECT * FROM approvals WHERE tg_message_id IS NOT NULL
       AND GREATEST(COALESCE(reviewed_at, 'epoch'), COALESCE(decided_at, 'epoch')) > COALESCE(card_updated_at, 'epoch'::timestamptz)
     LIMIT 20`,
  );
}
/** @deprecated kept for older callers */
export const reviewedSincePosted = cardsToRefresh;

export async function markCardUpdated(id: string): Promise<void> {
  await query(`UPDATE approvals SET card_updated_at = now() WHERE id = $1`, [id]);
}

/** Level-3 approvals go to the owner; level-2 ones too (Atlas may also decide them with a tool). */
export async function unpostedApprovals(): Promise<ApprovalRow[]> {
  return query<ApprovalRow>(
    `SELECT * FROM approvals WHERE status = 'pending' AND tg_message_id IS NULL AND expires_at > now()
      ORDER BY level DESC, requested_at LIMIT 20`,
  );
}

export async function markPosted(id: string, chatId: string, messageId: number): Promise<void> {
  await query(`UPDATE approvals SET tg_chat_id = $2, tg_message_id = $3, card_updated_at = now() WHERE id = $1`, [id, chatId, messageId]);
}

/** Moves a live pending approval to approved/denied; undefined if it was already decided or has expired. */
export async function decide(id: string, approve: boolean, by: string, opts: { maxLevel?: 2 | 3 } = {}) {
  const [row] = await query<ApprovalRow>(
    `UPDATE approvals SET status = $2, decided_by = $3, decided_at = now()
      WHERE id = $1 AND status = 'pending' AND expires_at > now() AND level <= $4 RETURNING *`,
    [id, approve ? "approved" : "denied", by, opts.maxLevel ?? 3],
  );
  return row;
}

export async function requestChanges(id: string, notes: string, by: string) {
  const [row] = await query<ApprovalRow>(
    `UPDATE approvals SET status = 'changes_requested', changes_notes = $2, decided_by = $3, decided_at = now()
      WHERE id = $1 AND status = 'pending' AND expires_at > now() RETURNING *`,
    [id, notes.slice(0, 2000), by],
  );
  return row;
}

/** Silence never approves: pending approvals past their expiry become 'expired'. */
export async function expireStale(): Promise<ApprovalRow[]> {
  return query<ApprovalRow>(
    `UPDATE approvals SET status = 'expired', decided_at = now(), decided_by = 'expiry'
      WHERE status = 'pending' AND expires_at <= now() RETURNING *`,
  );
}

export async function revokePermission(id: string | number, by: string) {
  const [row] = await query(
    `UPDATE standing_permissions SET revoked_at = now(), revoked_by = $2 WHERE id = $1 AND revoked_at IS NULL RETURNING *`,
    [id, by],
  );
  return row;
}

async function runAction(row: ApprovalRow): Promise<unknown> {
  const p = row.payload ?? {};
  switch (row.action) {
    case "test.echo":
      return { echoed: p };
    case "manual":
      return { note: "Approved. The requesting agent may go ahead with exactly what was described." };
    case "om.create_tracking_link": {
      if (!p.platform_account_id || !p.name) throw new Error("payload needs platform_account_id and name");
      return om.createTrackingLink(p.platform === "fansly" ? "fansly" : "onlyfans", String(p.platform_account_id), {
        name: String(p.name).slice(0, 100),
      });
    }
    case "om.create_trial_link": {
      if (!p.platform_account_id) throw new Error("payload needs platform_account_id");
      return om.createTrialLink(p.platform === "fansly" ? "fansly" : "onlyfans", String(p.platform_account_id), {
        duration_days: Number(p.duration_days),
        expiration_days: Number(p.expiration_days ?? 0),
        claims_limit: Number(p.claims_limit),
        ...(p.name ? { name: String(p.name) } : {}),
      });
    }
    case "workspace.activate": {
      const [ws] = await query(`UPDATE workspaces SET status = 'active', updated_at = now() WHERE id = $1 RETURNING id, name, status`, [
        String(p.workspace_id ?? row.workspace_id),
      ]);
      if (!ws) throw new Error("workspace not found");
      return ws;
    }
    case "standing.grant": {
      const days = Math.max(1, Math.min(365, Number(p.days ?? 30)));
      const [perm] = await query(
        `INSERT INTO standing_permissions (workspace_id, agent, action, limits, note, granted_by, approval_id, expires_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7, now() + ($8 || ' days')::interval) RETURNING *`,
        [row.workspace_id, String(p.agent), String(p.action), JSON.stringify(p.limits ?? {}), p.note ?? null, row.decided_by ?? "owner", row.id, String(days)],
      );
      return perm;
    }
    case "payroll.approve": {
      const [run] = await query(`UPDATE payroll_runs SET status = 'approved' WHERE id = $1 RETURNING id, status, totals`, [p.payroll_run_id]);
      if (!run) throw new Error("payroll run not found");
      return { ...run, note: "Approved for payment. Agents do not pay anyone; record the payment once it is made." };
    }
    case "staff.set_pay": {
      const [st] = await query(
        `UPDATE staff SET pay_type = $2, hourly_rate_cents = $3, commission_pct = $4, fixed_pay_cents = $5, updated_at = now()
          WHERE id = $1 RETURNING id, name, pay_type, hourly_rate_cents, commission_pct, fixed_pay_cents`,
        [p.staff_id, p.pay_type, p.hourly_rate_cents ?? null, p.commission_pct ?? null, p.fixed_pay_cents ?? null],
      );
      if (!st) throw new Error("staff member not found");
      return st;
    }
    default:
      throw new Error(`Unknown action ${(row as ApprovalRow).action}`);
  }
}

export async function execute(row: ApprovalRow): Promise<ApprovalRow> {
  try {
    const result = await runAction(row);
    const [done] = await query<ApprovalRow>(
      `UPDATE approvals SET status = 'executed', executed_at = now(), result = $2 WHERE id = $1 RETURNING *`,
      [row.id, JSON.stringify(result ?? null)],
    );
    return done;
  } catch (err) {
    const [failed] = await query<ApprovalRow>(
      `UPDATE approvals SET status = 'failed', executed_at = now(), result = $2 WHERE id = $1 RETURNING *`,
      [row.id, JSON.stringify({ error: (err as Error).message })],
    );
    return failed;
  }
}
