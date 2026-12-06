import { pool, withWorkspace } from "./db.js";
import { config } from "./config.js";
import { deriveToken, mentionFor } from "./agents.js";
import { notify } from "./guard.js";
import { targetPace } from "./tools/payroll.js";

type Log = { info: (o: unknown, m?: string) => void; error: (o: unknown, m?: string) => void };

/** Wakes the worker (leo-render). It sleeps on Railway Serverless until there is work. */
export async function kickWorker(log?: Log): Promise<boolean> {
  try {
    const res = await fetch(`${config.workerUrl}/kick`, {
      method: "POST",
      headers: { "x-worker-token": deriveToken("worker", "leo-render") },
      signal: AbortSignal.timeout(20_000),
    });
    return res.ok;
  } catch (err) {
    log?.error({ err: String(err) }, "worker kick failed (it retries on the next check)");
    return false;
  }
}

/** Local hour and weekday in the HQ timezone. */
function localNow() {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: config.timezone, hour: "2-digit", weekday: "short", year: "numeric", month: "2-digit", day: "2-digit", hourCycle: "h23" }).formatToParts(new Date());
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return { hour: Number(get("hour")), weekday: get("weekday"), date: `${get("year")}-${get("month")}-${get("day")}` };
}

async function onceFor(key: string): Promise<boolean> {
  const { rowCount } = await pool.query(
    `INSERT INTO settings (key, value) VALUES ($1, 'done') ON CONFLICT (key) DO NOTHING`,
    [`once:${key}`],
  );
  return rowCount === 1;
}

/** Behind-target alert (MAX-02 / workflow 11), checked daily at 10:00 local, 3-day cooldown per creator. */
async function targetCheck(log: Log) {
  const { hour, date } = localNow();
  if (hour < 10 || !(await onceFor(`target-check:${date}`))) return;
  const { rows } = await pool.query<{ id: string; name: string }>(
    `SELECT id, name FROM workspaces WHERE status = 'active' AND kind = 'creator' AND (targets->>'monthly_revenue_usd') IS NOT NULL`,
  );
  for (const ws of rows) {
    try {
      const pace = await withWorkspace(ws.id, () => targetPace(ws.id));
      if (pace.status !== "behind" && pace.status !== "slightly_behind") continue;
      const bucket = Math.floor(Date.now() / (3 * 86_400_000));
      await notify(
        "exec",
        `${mentionFor("atlas")} ${mentionFor("max")} ${ws.name} is projected at $${pace.projected_month_usd} vs the $${pace.target_usd} target ` +
          `(${pace.pace_pct}% pace, gap $${pace.gap_usd}). Start the recovery: Max diagnoses revenue, renewals and fan lists; Penny checks shifts; Maya checks content and pricing; Victor proposes recovery options. Workspace: ${ws.id}.`,
        { dedupeKey: `target:${ws.id}:${bucket}` },
      );
    } catch (err) {
      log.error({ err, ws: ws.id }, "target check failed");
    }
  }
}

/** Monday 10:00: Cara Academy summary for the team group (no AI cost). */
async function trainingReport(log: Log) {
  const { hour, weekday, date } = localNow();
  if (weekday !== "Mon" || hour < 10 || !(await onceFor(`training-report:${date}`))) return;
  try {
    const { rows } = await pool.query<{ name: string; sessions: number; avg: string; last: number; last_band: string | null; fails: number }>(
      `SELECT name, COUNT(*)::int AS sessions, ROUND(AVG(score)) AS avg,
              (ARRAY_AGG(score ORDER BY created_at DESC))[1] AS last,
              (ARRAY_AGG(band ORDER BY created_at DESC))[1] AS last_band,
              COUNT(*) FILTER (WHERE band = 'fail')::int AS fails
         FROM training_sessions WHERE created_at >= now() - interval '7 days'
        GROUP BY name ORDER BY avg DESC`,
    );
    const lines = rows.length
      ? rows.map((r) => `• ${r.name}: ${r.sessions} session${r.sessions === 1 ? "" : "s"}, avg ${r.avg}, last ${r.last}${r.last_band ? ` (${r.last_band})` : ""}${r.fails ? `, ${r.fails} fail` : ""}`)
      : ["No practice sessions this week."];
    await notify("team", `Cara Academy — last 7 days\n${lines.join("\n")}`);
  } catch (err) {
    log.error({ err }, "training report failed");
  }
}

/** Queued or stuck video jobs: wake the worker. */
async function workerCheck(log: Log) {
  const { rows } = await pool.query<{ n: number }>(
    `SELECT COUNT(*)::int AS n FROM video_jobs
      WHERE status = 'queued' OR (status IN ('downloading','transcribing','rendering','uploading') AND locked_at < now() - interval '15 minutes')`,
  );
  if (rows[0]!.n > 0) await kickWorker(log);
}

export function startReports(log: Log): () => void {
  const tick = () => {
    void targetCheck(log);
    void trainingReport(log);
    void workerCheck(log).catch(() => undefined);
  };
  const first = setTimeout(tick, 20_000);
  const timer = setInterval(tick, 2 * 60_000);
  return () => {
    clearTimeout(first);
    clearInterval(timer);
  };
}
