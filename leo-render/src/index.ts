import { createServer } from "node:http";
import pg from "pg";
import { JobRunner, type JobRow } from "./job.js";

const env = (k: string, d = "") => process.env[k] ?? d;
const log = (msg: string, extra?: unknown) => console.log(JSON.stringify({ t: new Date().toISOString(), msg, ...(extra ? { extra } : {}) }));

const MAX_ATTEMPTS = Number(env("MAX_ATTEMPTS", "2"));
const STALE_MIN = Number(env("STALE_MINUTES", "15"));
const POLL_MS = Number(env("POLL_MS", "5000"));
const CONCURRENCY = Math.max(1, Number(env("WORKER_CONCURRENCY", "1")));

if (!env("DATABASE_URL")) {
  console.error("DATABASE_URL is required");
  process.exit(1);
}
const db = new pg.Pool({ connectionString: env("DATABASE_URL"), max: 4 });
const runner = new JobRunner(db, log);

/** Claim the oldest queued job, or one a crashed worker left behind (no heartbeat for STALE_MIN). */
async function claim(): Promise<JobRow | undefined> {
  const { rows } = await db.query<JobRow>(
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
  await db.query(
    `UPDATE video_jobs SET status = 'failed', error = COALESCE(error, 'The worker stopped repeatedly on this video.'), locked_at = NULL, updated_at = now()
      WHERE status IN ('downloading','transcribing','rendering','uploading') AND locked_at < now() - ($1 || ' minutes')::interval
        AND attempts >= $2`,
    [String(STALE_MIN), MAX_ATTEMPTS],
  );
}

let running = 0;
let stopping = false;

async function tick(): Promise<void> {
  if (stopping) return;
  await failAbandoned().catch((err) => log("sweep failed", String(err)));
  while (running < CONCURRENCY && !stopping) {
    const job = await claim().catch((err) => (log("claim failed", String(err)), undefined));
    if (!job) return;
    running++;
    log(`job ${job.id}: start (attempt ${job.attempts})`);
    runner
      .run(job)
      .catch(async (err) => {
        const message = String((err as Error).message ?? err).slice(0, 1000);
        log(`job ${job.id}: failed`, message);
        await db
          .query(`UPDATE video_jobs SET status = 'failed', error = $2, locked_at = NULL, updated_at = now() WHERE id = $1`, [job.id, message])
          .catch(() => undefined);
      })
      .finally(() => {
        running--;
      });
  }
}

const timer = setInterval(() => void tick(), POLL_MS);
void tick();

// Railway health check.
const server = createServer((req, res) => {
  if (req.url === "/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, running }));
    return;
  }
  res.writeHead(404).end();
});
server.listen(Number(env("PORT", "8080")), "::", () => log("leo-render up"));
server.on("error", () => server.listen(Number(env("PORT", "8080")), "0.0.0.0"));

const shutdown = async () => {
  stopping = true;
  clearInterval(timer);
  server.close();
  // A job cut off here is picked up again after STALE_MINUTES by the next worker.
  await db.end().catch(() => undefined);
  process.exit(0);
};
process.on("SIGTERM", () => void shutdown());
process.on("SIGINT", () => void shutdown());
