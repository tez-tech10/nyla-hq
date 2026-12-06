import { query } from "./db.js";
import { om, type OmAccount, type Platform } from "./onlymonster.js";
import { config } from "./config.js";

/**
 * Pulls OnlyMonster data into Postgres so agents answer from the database instead of
 * hammering the API: accounts hourly, transactions every 30 min, subscriptions every 6 h,
 * fan segments nightly. The first run backfills BACKFILL_DAYS (default 90).
 */

type Log = { info: (o: unknown, m?: string) => void; error: (o: unknown, m?: string) => void };

const BACKFILL_DAYS = Number(process.env.BACKFILL_DAYS ?? "90");
const WINDOW_DAYS = 7; // transactions are fetched in 7-day slices
const OVERLAP_MS = 60 * 60 * 1000; // re-read the last hour each run; upserts make it harmless
/** Transaction statuses that do not count as money earned. */
const NOT_EARNED = ["refunded", "refund", "chargeback", "failed", "pending", "cancelled", "canceled", "declined"];

export interface PlatformAccountRow {
  om_account_id: string;
  platform: Platform;
  platform_account_id: string;
  name: string | null;
  username: string | null;
}

async function markState(key: string, patch: { ok?: boolean; error?: string | null; cursor?: Date; rows?: number }) {
  await query(
    `INSERT INTO sync_state (key, last_run_at, last_ok_at, cursor_time, last_error, rows_last)
     VALUES ($1, now(), CASE WHEN $2 THEN now() END, $3, $4, COALESCE($5, 0))
     ON CONFLICT (key) DO UPDATE SET
       last_run_at = now(),
       last_ok_at = CASE WHEN $2 THEN now() ELSE sync_state.last_ok_at END,
       cursor_time = COALESCE($3, sync_state.cursor_time),
       last_error = $4,
       rows_last = COALESCE($5, sync_state.rows_last)`,
    [key, Boolean(patch.ok), patch.cursor ?? null, patch.error ?? null, patch.rows ?? null],
  );
}

async function cursorFor(key: string): Promise<Date> {
  const [row] = await query<{ cursor_time: Date | null }>(`SELECT cursor_time FROM sync_state WHERE key = $1`, [key]);
  if (row?.cursor_time) return new Date(row.cursor_time.getTime() - OVERLAP_MS);
  return new Date(Date.now() - BACKFILL_DAYS * 86_400_000);
}

export async function syncAccounts(): Promise<PlatformAccountRow[]> {
  const all: OmAccount[] = [];
  let cursor: string | undefined;
  do {
    const page = await om.accounts({ limit: 1000, cursor });
    all.push(...(page.accounts ?? []));
    cursor = page.nextCursor || undefined;
  } while (cursor);

  for (const a of all) {
    await query(
      `INSERT INTO platform_accounts (platform, om_account_id, platform_account_id, username, name, raw, synced_at)
       VALUES ($1,$2,$3,$4,$5,$6, now())
       ON CONFLICT (om_account_id) DO UPDATE
         SET platform = EXCLUDED.platform, platform_account_id = EXCLUDED.platform_account_id,
             username = EXCLUDED.username, name = EXCLUDED.name, raw = EXCLUDED.raw, synced_at = now()`,
      [a.platform, String(a.id), String(a.platform_account_id), a.username ?? null, a.name ?? null, JSON.stringify(a)],
    );
  }
  await markState("accounts", { ok: true, rows: all.length });
  return listAccounts();
}

export async function listAccounts(): Promise<PlatformAccountRow[]> {
  return query<PlatformAccountRow>(
    `SELECT om_account_id, platform, platform_account_id, name, username FROM platform_accounts ORDER BY platform, name`,
  );
}

function normType(t: unknown): string {
  const s = String(t ?? "other").toLowerCase();
  if (s.includes("sub")) return "subscription";
  if (s.includes("tip")) return "tip";
  if (s.includes("message") || s.includes("ppv") || s.includes("chat")) return "message";
  if (s.includes("post")) return "post";
  if (s.includes("stream")) return "stream";
  return s.replace(/[^a-z_]/g, "_").slice(0, 30) || "other";
}

export async function syncTransactions(acc: PlatformAccountRow, until = new Date()): Promise<number> {
  const key = `tx:${acc.platform}:${acc.platform_account_id}`;
  let from = await cursorFor(key);
  let total = 0;
  try {
    while (from < until) {
      const to = new Date(Math.min(until.getTime(), from.getTime() + WINDOW_DAYS * 86_400_000));
      let cursor: string | undefined;
      do {
        const page = await om.transactions(acc.platform, acc.platform_account_id, {
          start: from.toISOString(),
          end: to.toISOString(),
          limit: 1000,
          cursor,
        });
        for (const t of page.items ?? []) {
          const cents = Math.round(Number(t.amount ?? 0) * 100);
          await query(
            `INSERT INTO transactions (id, platform, platform_account_id, fan_id, type, status, amount_cents, occurred_at, raw)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
             ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, amount_cents = EXCLUDED.amount_cents, raw = EXCLUDED.raw`,
            [
              `${acc.platform}:${t.id}`,
              acc.platform,
              acc.platform_account_id,
              t.fan?.id != null ? String(t.fan.id) : null,
              normType(t.type),
              t.status ? String(t.status).toLowerCase() : null,
              cents,
              new Date(t.timestamp),
              JSON.stringify(t),
            ],
          );
          total++;
        }
        cursor = page.cursor || undefined;
      } while (cursor);
      from = to;
      await markState(key, { ok: true, cursor: to, rows: total });
    }
    await refreshFanTotals(acc);
    return total;
  } catch (err) {
    await markState(key, { error: (err as Error).message });
    throw err;
  }
}

/** Recomputes spend, purchases and last purchase for every fan of an account from transactions. */
export async function refreshFanTotals(acc: PlatformAccountRow): Promise<void> {
  await query(
    `INSERT INTO fans (platform_account_id, fan_id, platform, lifetime_spend_cents, purchases, last_purchase_at, updated_at)
     SELECT platform_account_id, fan_id, $2,
            COALESCE(SUM(amount_cents), 0),
            COUNT(*) FILTER (WHERE type <> 'subscription'),
            MAX(occurred_at),
            now()
       FROM transactions
      WHERE platform_account_id = $1 AND fan_id IS NOT NULL
        AND (status IS NULL OR status <> ALL($3::text[]))
      GROUP BY platform_account_id, fan_id
     ON CONFLICT (platform_account_id, fan_id) DO UPDATE SET
       platform = EXCLUDED.platform,
       lifetime_spend_cents = EXCLUDED.lifetime_spend_cents,
       purchases = EXCLUDED.purchases,
       last_purchase_at = EXCLUDED.last_purchase_at,
       updated_at = now()`,
    [acc.platform_account_id, acc.platform, NOT_EARNED],
  );
}

export async function syncSubscriptions(acc: PlatformAccountRow, until = new Date()): Promise<number> {
  if (acc.platform !== "onlyfans") return 0; // OnlyMonster only offers this for OnlyFans
  const key = `subs:onlyfans:${acc.platform_account_id}`;
  let from = await cursorFor(key);
  let total = 0;
  try {
    while (from < until) {
      const to = new Date(Math.min(until.getTime(), from.getTime() + 30 * 86_400_000));
      let cursor: string | undefined;
      do {
        const page = await om.subscriptions(acc.platform_account_id, { start: from.toISOString(), end: to.toISOString(), limit: 1000, cursor });
        for (const s of page.items ?? []) {
          if (s.fan?.id == null) continue;
          const expires = s.expires_at ? new Date(s.expires_at) : null;
          await query(
            `INSERT INTO fans (platform_account_id, fan_id, platform, subscribed_at, renews_at, sub_status, updated_at)
             VALUES ($1,$2,'onlyfans',$3,$4,$5, now())
             ON CONFLICT (platform_account_id, fan_id) DO UPDATE SET
               subscribed_at = LEAST(COALESCE(fans.subscribed_at, EXCLUDED.subscribed_at), EXCLUDED.subscribed_at),
               renews_at = GREATEST(COALESCE(fans.renews_at, EXCLUDED.renews_at), EXCLUDED.renews_at),
               sub_status = CASE WHEN GREATEST(COALESCE(fans.renews_at, EXCLUDED.renews_at), EXCLUDED.renews_at) > now()
                                 THEN 'active' ELSE 'expired' END,
               updated_at = now()`,
            [
              acc.platform_account_id,
              String(s.fan.id),
              s.subscribed_at ? new Date(s.subscribed_at) : null,
              expires,
              expires && expires > new Date() ? "active" : "expired",
            ],
          );
          total++;
        }
        cursor = page.cursor || undefined;
      } while (cursor);
      from = to;
      await markState(key, { ok: true, cursor: to, rows: total });
    }
    return total;
  } catch (err) {
    await markState(key, { error: (err as Error).message });
    throw err;
  }
}

async function setting(key: string, fallback: number): Promise<number> {
  const [row] = await query<{ value: string }>(`SELECT value FROM settings WHERE key = $1`, [key]);
  const n = Number(row?.value);
  return Number.isFinite(n) && row ? n : fallback;
}

/**
 * Fan lists (one segment per fan, first rule that matches wins):
 * vip ≥ vip threshold · inactive_spender: spent before, nothing in 30 days · high_spender ≥ high threshold ·
 * repeat_buyer: 2+ purchases · new_subscriber: subscribed in the last 7 days, no purchases · non_buyer: the rest.
 * "Renewing soon" is a filter on renews_at, not a segment.
 */
export async function rebuildSegments(): Promise<number> {
  const vip = await setting("vip_threshold_cents", 50_000);
  const high = await setting("high_spender_threshold_cents", 10_000);
  const rows = await query<{ n: number }>(
    `WITH upd AS (
       UPDATE fans SET segment = CASE
         WHEN lifetime_spend_cents >= $1 THEN 'vip'
         WHEN lifetime_spend_cents > 0 AND last_purchase_at < now() - interval '30 days' THEN 'inactive_spender'
         WHEN lifetime_spend_cents >= $2 THEN 'high_spender'
         WHEN purchases >= 2 THEN 'repeat_buyer'
         WHEN subscribed_at >= now() - interval '7 days' AND purchases = 0 THEN 'new_subscriber'
         ELSE 'non_buyer' END,
       updated_at = now()
       RETURNING 1)
     SELECT COUNT(*)::int AS n FROM upd`,
    [vip, high],
  );
  await markState("segments", { ok: true, rows: rows[0]?.n ?? 0 });
  return rows[0]?.n ?? 0;
}

export async function syncAll(log: Log): Promise<void> {
  if (!config.omToken) return;
  const accounts = await syncAccounts();
  for (const acc of accounts) {
    try {
      const n = await syncTransactions(acc);
      log.info({ account: acc.platform_account_id, platform: acc.platform, rows: n }, "transactions synced");
    } catch (err) {
      log.error({ err, account: acc.platform_account_id }, "transaction sync failed");
    }
  }
}

export async function syncAllSubscriptions(log: Log): Promise<void> {
  if (!config.omToken) return;
  for (const acc of await listAccounts()) {
    try {
      await syncSubscriptions(acc);
    } catch (err) {
      log.error({ err, account: acc.platform_account_id }, "subscription sync failed");
    }
  }
}

// ── Scheduler ──────────────────────────────────────────────────────────
const running = new Set<string>();
async function once(name: string, log: Log, fn: () => Promise<unknown>) {
  if (running.has(name)) return;
  running.add(name);
  try {
    await fn();
  } catch (err) {
    log.error({ err, job: name }, "sync job failed");
  } finally {
    running.delete(name);
  }
}

const pendingAccounts = new Set<string>();
let accountTimer: NodeJS.Timeout | undefined;

/** Called by the webhook receiver: sync that account's transactions within a minute. */
export function requestAccountSync(omAccountId: string, log: Log): void {
  pendingAccounts.add(omAccountId);
  if (accountTimer) return;
  accountTimer = setTimeout(async () => {
    accountTimer = undefined;
    const ids = [...pendingAccounts];
    pendingAccounts.clear();
    await once("webhook-sync", log, async () => {
      for (const acc of await listAccounts()) if (ids.includes(acc.om_account_id)) await syncTransactions(acc);
    });
  }, 60_000);
}

export function startSyncScheduler(log: Log): () => void {
  if (!config.omToken) {
    log.info({}, "OM_API_TOKEN not set: OnlyMonster sync disabled");
    return () => undefined;
  }
  const timers = [
    setInterval(() => void once("transactions", log, () => syncAll(log)), 30 * 60_000),
    setInterval(() => void once("subscriptions", log, () => syncAllSubscriptions(log)), 6 * 60 * 60_000),
    setInterval(() => {
      if (new Date().getUTCHours() === 3) void once("segments", log, () => rebuildSegments());
    }, 60 * 60_000),
  ];
  // First run shortly after boot.
  const first = setTimeout(() => {
    void once("transactions", log, async () => {
      await syncAll(log);
      await syncAllSubscriptions(log);
      await rebuildSegments();
    });
  }, 15_000);
  return () => {
    clearTimeout(first);
    timers.forEach(clearInterval);
  };
}
