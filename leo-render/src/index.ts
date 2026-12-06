import { createServer } from "node:http";
import { createHmac, timingSafeEqual } from "node:crypto";
import pg from "pg";
import { JobRunner, type JobRow } from "./job.js";

/**
 * On-demand worker. It does nothing until hq-core POSTs /kick (when Leo queues a video, or when
 * hq-core sees queued or stuck jobs). It then works through the queue and closes its database
 * connections, so Railway Serverless can put it to sleep: no outbound traffic means no cost.
 */
const env = (k: string, d = "") => process.env[k] ?? d;
const log = (msg: string, extra?: unknown) => console.log(JSON.stringify({ t: new Date().toISOString(), msg, ...(extra ? { extra } : {}) }));

const MAX_ATTEMPTS = Number(env("MAX_ATTEMPTS", "2"));
const STALE_MIN = Number(env("STALE_MINUTES", "15"));
const CONCURRENCY = Math.max(1, Number(env("WORKER_CONCURRENCY", "1")));

if (!env("DATABASE_URL")) {
  console.error("DATABASE_URL is required");
  process.exit(1);
}

let db: pg.Pool | undefined;
const pool = () => (db ??= new pg.Pool({ connectionString: env("DATABASE_URL"), max: 4, idleTimeoutMillis: 5_000, allowExitOnIdle: false }));

/** Token hq-core sends: HMAC of "worker:leo-render" with the shared secret. */
export function expectedToken(secret: string): string {
  return createHmac("sha256", secret).update("worker:leo-render").digest("hex");
}

function tokenOk(given: string | undefined): boolean {
  const secret = env("HQ_SHARED_SECRET");
  if (!secret) return true; // not configured: rely on the private network only
  if (!given) return false;
  const a = Buffer.from(expectedToken(secret));
  const b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Claim the oldest queued job, or one a crashed worker left behind (no heartbeat for STALE_MIN). */
async function claim(): Promise<JobRow | undefined> {
  const { rows } = await pool().query<JobRow>(
    `UPDATE video_jobs SET status = 'downloading', progress = 0, attempts = attempts + 1, locked_at = now(), updated_at = now()
      WHERE id = (
        SELECT id FROM video_jobs
         WHERE (status = 'queued'
                OR (status IN ('downloading','transcribing','rendering','uploading') AND locked_at < now() - ($1 || ' minutes')::interval))
           AND attempts < $2
         ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1)
      RETURNING id, source_url, plan, attempts`,
    [String(STALE_MIN), MAX_ATTEMPTS],
  );
  return rows[0];
}

/** Jobs that crashed MAX_ATTEMPTS times are marked failed so Leo hears about it. */
async function failAbandoned(): Promise<void> {
  await pool().query(
    `UPDATE video_jobs SET status = 'failed', error = COALESCE(error, 'The worker stopped repeatedly on this video.'), locked_at = NULL, updated_at = now()
      WHERE status IN ('downloading','transcribing','rendering','uploading') AND locked_at < now() - ($1 || ' minutes')::interval
        AND attempts >= $2`,
    [String(STALE_MIN), MAX_ATTEMPTS],
  );
}

let draining: Promise<void> | undefined;
let running = 0;
let stopping = false;

async function runOne(job: JobRow): Promise<void> {
  running++;
  log(`job ${job.id}: start (attempt ${job.attempts})`);
  try {
    await new JobRunner(pool(), log).run(job);
  } catch (err) {
    const message = String((err as Error).message ?? err).slice(0, 1000);
    log(`job ${job.id}: failed`, message);
    await pool()
      .query(`UPDATE video_jobs SET status = 'failed', error = $2, locked_at = NULL, updated_at = now() WHERE id = $1`, [job.id, message])
      .catch(() => undefined);
  } finally {
    running--;
  }
}

/** Works until the queue is empty, then releases the database so the service can sleep. */
export function drain(): Promise<void> {
  draining ??= (async () => {
    try {
      await failAbandoned();
      const active: Promise<void>[] = [];
      for (;;) {
        if (stopping) break;
        while (active.length < CONCURRENCY) {
          const job = await claim();
          if (!job) break;
          const p = runOne(job).finally(() => active.splice(active.indexOf(p), 1));
          active.push(p);
        }
        if (!active.length) break;
        await Promise.race(active);
      }
      await Promise.all(active);
    } catch (err) {
      log("drain failed", String(err));
    } finally {
      const p = db;
      db = undefined;
      draining = undefined;
      await p?.end().catch(() => undefined);
      log("queue empty: idle");
    }
  })();
  return draining;
}

const server = createServer((req, res) => {
  if (req.url === "/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, running, draining: Boolean(draining) }));
    return;
  }
  if (req.url === "/kick" && req.method === "POST") {
    if (!tokenOk(req.headers["x-worker-token"] as string | undefined)) {
      res.writeHead(401).end();
      return;
    }
    void drain();
    res.writeHead(202, { "content-type": "application/json" });
    res.end(JSON.stringify({ accepted: true }));
    return;
  }
  res.writeHead(404).end();
});

server.listen(Number(env("PORT", "8080")), "::", () => log("leo-render up (on demand)"));
server.on("error", () => server.listen(Number(env("PORT", "8080")), "0.0.0.0"));

// A boot is usually caused by a kick (Railway wakes the service on the request), but also drain once
// in case it was redeployed with work waiting.
void drain();

const shutdown = async () => {
  stopping = true;
  server.close();
  // A job cut off here is picked up again after STALE_MINUTES by the next run.
  await db?.end().catch(() => undefined);
  process.exit(0);
};
process.on("SIGTERM", () => void shutdown());
process.on("SIGINT", () => void shutdown());
