import { query } from "./db.js";
import { om } from "./onlymonster.js";

/**
 * Every action that changes something outside Nyla HQ becomes an approval row first.
 * The HQ bot posts it with Approve / Deny buttons; nothing runs until Nyla or Tez approves.
 *
 * - "manual": a go-ahead for something the agent (or a human) does with its own tools,
 *   e.g. publishing a post. Approving marks it executed; the agent checks the status.
 * - "om.create_tracking_link" / "om.create_trial_link": hq-core performs the OnlyMonster write.
 * - "test.echo": used by the Phase 0 acceptance test.
 */
export const APPROVAL_ACTIONS = ["manual", "om.create_tracking_link", "om.create_trial_link", "test.echo"] as const;
export type ApprovalAction = (typeof APPROVAL_ACTIONS)[number];

export interface ApprovalRow {
  id: string;
  agent: string;
  action: ApprovalAction;
  summary: string;
  payload: Record<string, any>;
  status: "pending" | "approved" | "denied" | "executed" | "failed";
  requested_at: string;
  tg_chat_id: string | null;
  tg_message_id: string | null;
  decided_by: string | null;
  decided_at: string | null;
  executed_at: string | null;
  result: unknown;
  review_status?: "approved" | "changes" | "blocked" | null;
  review_notes?: string | null;
  reviewed_at?: string | null;
}

/** Audrey's verdict, shown on the approval card. Does not decide the approval. */
export async function recordReview(
  id: string | number,
  status: "approved" | "changes" | "blocked",
  notes: string,
): Promise<ApprovalRow | undefined> {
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

/** Approvals reviewed since they were posted, whose Telegram card needs refreshing. */
export async function reviewedSincePosted(): Promise<ApprovalRow[]> {
  return query<ApprovalRow>(
    `SELECT * FROM approvals WHERE status = 'pending' AND tg_message_id IS NOT NULL
       AND reviewed_at IS NOT NULL AND reviewed_at > COALESCE(card_updated_at, 'epoch'::timestamptz)
     LIMIT 20`,
  );
}

export async function markCardUpdated(id: string): Promise<void> {
  await query(`UPDATE approvals SET card_updated_at = now() WHERE id = $1`, [id]);
}

export async function createApproval(
  agent: string,
  action: ApprovalAction,
  summary: string,
  payload: Record<string, unknown>,
): Promise<ApprovalRow> {
  const [row] = await query<ApprovalRow>(
    `INSERT INTO approvals (agent, action, summary, payload) VALUES ($1,$2,$3,$4) RETURNING *`,
    [agent, action, summary.slice(0, 2000), JSON.stringify(payload ?? {})],
  );
  return row;
}

export async function getApproval(id: string | number): Promise<ApprovalRow | undefined> {
  const [row] = await query<ApprovalRow>(`SELECT * FROM approvals WHERE id = $1`, [id]);
  return row;
}

export async function unpostedApprovals(): Promise<ApprovalRow[]> {
  return query<ApprovalRow>(
    `SELECT * FROM approvals WHERE status = 'pending' AND tg_message_id IS NULL ORDER BY requested_at LIMIT 20`,
  );
}

export async function markPosted(id: string, chatId: string, messageId: number): Promise<void> {
  await query(`UPDATE approvals SET tg_chat_id = $2, tg_message_id = $3 WHERE id = $1`, [id, chatId, messageId]);
}

/** Atomically moves a pending approval to approved/denied; returns undefined if already decided. */
export async function decide(id: string, approve: boolean, by: string): Promise<ApprovalRow | undefined> {
  const [row] = await query<ApprovalRow>(
    `UPDATE approvals SET status = $2, decided_by = $3, decided_at = now()
      WHERE id = $1 AND status = 'pending' RETURNING *`,
    [id, approve ? "approved" : "denied", by],
  );
  return row;
}

async function runAction(row: ApprovalRow): Promise<unknown> {
  const p = row.payload ?? {};
  switch (row.action) {
    case "test.echo":
      return { echoed: p };
    case "manual":
      return { note: "Approved. The requesting agent may go ahead." };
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
