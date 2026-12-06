import type { FastifyInstance } from "fastify";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { config } from "./config.js";
import { query } from "./db.js";
import { requestAccountSync } from "./sync.js";

type Log = { info: (o: unknown, m?: string) => void; error: (o: unknown, m?: string) => void };

const MAX_AGE_MS = 60 * 60 * 1000; // OnlyMonster retries quickly; anything older is refused.

/** HMAC-SHA256 over `${timestamp}.${rawBody}` with the webhook secret, hex-encoded. */
export function expectedSignature(secret: string, timestamp: string, rawBody: Buffer): string {
  return createHmac("sha256", secret).update(`${timestamp}.`).update(rawBody).digest("hex");
}

export function signatureValid(secret: string, timestamp: string, rawBody: Buffer, presented: string): boolean {
  if (!secret || !timestamp || !presented) return false;
  const expected = Buffer.from(expectedSignature(secret, timestamp, rawBody));
  const given = Buffer.from(presented.trim().toLowerCase());
  return expected.length === given.length && timingSafeEqual(expected, given);
}

async function processEvent(eventId: string, payload: any, log: Log): Promise<void> {
  // Phase 0: keep connected accounts in sync from any event that carries one.
  // Phase 1 maps transactions, PPV, tips and subscriptions into their tables.
  const account = payload?.account;
  if (account?.account_id && account?.platform_account_id && account?.platform) {
    await query(
      `INSERT INTO platform_accounts (platform, om_account_id, platform_account_id)
       VALUES ($1,$2,$3) ON CONFLICT (om_account_id) DO NOTHING`,
      [account.platform, String(account.account_id), String(account.platform_account_id)],
    );
    // A sale, tip or new sub just happened: pull that account's transactions soon (debounced),
    // instead of waiting for the 30-minute sync.
    requestAccountSync(String(account.account_id), log);
  }
  await query(`UPDATE webhook_events SET processed_at = now() WHERE id = $1`, [eventId]);
}

export async function registerWebhooks(app: FastifyInstance): Promise<void> {
  app.removeAllContentTypeParsers();
  app.addContentTypeParser("*", { parseAs: "buffer", bodyLimit: 5 * 1024 * 1024 }, (_req, body, done) => done(null, body));

  app.post("/webhooks/onlymonster", async (req, reply) => {
    const raw = req.body instanceof Buffer ? req.body : Buffer.alloc(0);
    const timestamp = String(req.headers["x-om-webhook-timestamp"] ?? "");
    const signature = String(req.headers["x-om-webhook-signature"] ?? "");
    const deliveryId = String(req.headers["x-om-webhook-id"] ?? "");

    if (!signatureValid(config.omWebhookSecret, timestamp, raw, signature)) {
      req.log.warn({ deliveryId }, "onlymonster webhook rejected: bad signature");
      return reply.code(401).send({ ok: false });
    }
    const sentAt = Date.parse(timestamp);
    if (Number.isFinite(sentAt) && Math.abs(Date.now() - sentAt) > MAX_AGE_MS) {
      return reply.code(401).send({ ok: false, error: "stale" });
    }

    let body: any;
    try {
      body = JSON.parse(raw.toString("utf8"));
    } catch {
      return reply.code(400).send({ ok: false, error: "invalid json" });
    }
    const type = typeof body?.type === "string" ? body.type : "unknown";
    const sha = createHash("sha256").update(raw).digest("hex");

    const [row] = await query<{ id: string }>(
      `INSERT INTO webhook_events (body_sha256, delivery_id, event_type, signature_ok, payload)
       VALUES ($1,$2,$3,true,$4) ON CONFLICT (body_sha256) DO NOTHING RETURNING id`,
      [sha, deliveryId || null, type, JSON.stringify(body)],
    );
    // Answer fast (OnlyMonster times out after 15 s); process after replying.
    reply.code(200).send({ ok: true, duplicate: !row });
    if (row) {
      processEvent(row.id, body?.payload, req.log).catch(async (err) => {
        req.log.error({ err, type }, "webhook processing failed");
        await query(`UPDATE webhook_events SET error = $2 WHERE id = $1`, [row.id, String(err?.message ?? err)]);
      });
    }
  });
}
