import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { extname, resolve } from "node:path";
import { config } from "./config.js";
import { pool, withWorkspace } from "./db.js";
import { agents, getAgent } from "./agents.js";
import { audit, clearPauseCache } from "./guard.js";
import { decide, execute, getApproval, requestChanges, revokePermission, type ApprovalRow } from "./approvals.js";
import { agentModelOverrides, redeployHermes, setAgentModel } from "./models.js";
import { computeHealth, snapshotHealth, COMPONENTS } from "./health.js";
import { previewTriggers, runTriggers } from "./triggers.js";
import { rerank } from "./ranking.js";
import { revenueSummary } from "./tools/money.js";
import { targetPace } from "./tools/payroll.js";
import { defaultCapCents } from "./agents.js";
import { notify } from "./guard.js";
import { mentionFor } from "./agents.js";

/**
 * Owner dashboard (SYS-01): a small single-page app in /public served by hq-core, plus a JSON API.
 * Login: the owner sends /dashboard to the HQ bot in a private chat and gets a one-time link
 * (10 minutes). That sets a signed, HttpOnly session cookie for 30 days. Only owner Telegram ids
 * get in. Every change made here is written to the audit log as "owner:<id> (dashboard)".
 */
const SESSION_DAYS = 30;
const COOKIE = "hq_session";

const owners = () => new Set(config.ownerTgIds.length ? config.ownerTgIds : [config.nylaTgId, config.adminTgId]);
const ownerName = (id: string) => (id === config.nylaTgId ? "Nyla" : id === config.adminTgId ? "Tez" : `owner ${id}`);
const sign = (payload: string) => createHmac("sha256", config.sharedSecret).update(`session:${payload}`).digest("hex");

export function makeSession(uid: string, now = Date.now()): string {
  const exp = Math.floor(now / 1000) + SESSION_DAYS * 86400;
  return `${uid}.${exp}.${sign(`${uid}.${exp}`)}`;
}

export function readSession(value: string | undefined, now = Date.now()): string | undefined {
  if (!value) return undefined;
  const [uid, exp, sig] = value.split(".");
  if (!uid || !exp || !sig) return undefined;
  const good = Buffer.from(sign(`${uid}.${exp}`));
  const given = Buffer.from(sig);
  if (good.length !== given.length || !timingSafeEqual(good, given)) return undefined;
  if (Number(exp) * 1000 < now) return undefined;
  return owners().has(uid) ? uid : undefined;
}

function cookieValue(req: FastifyRequest, name: string): string | undefined {
  const raw = req.headers.cookie ?? "";
  for (const part of raw.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return decodeURIComponent(v.join("="));
  }
  return undefined;
}

/** One-time login link for an owner (called by the HQ bot's /dashboard command). */
export async function createLoginLink(tgUserId: string): Promise<string | undefined> {
  const base = (config.dashboardUrl || config.publicUrl).replace(/\/$/, "");
  if (!owners().has(tgUserId) || !base) return undefined;
  const nonce = randomBytes(24).toString("hex");
  await pool.query(`INSERT INTO dashboard_logins (nonce, tg_user_id, expires_at) VALUES ($1,$2, now() + interval '10 minutes')`, [nonce, tgUserId]);
  return `${base}/auth?n=${nonce}`;
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};

function publicDir(): string {
  const candidates = [process.env.PUBLIC_DIR, "/app/public", resolve(process.cwd(), "public")].filter(Boolean) as string[];
  return candidates.find((p) => existsSync(p)) ?? resolve(process.cwd(), "public");
}

type Req = FastifyRequest & { owner?: string };

/** CSRF check: a change must come from this host or from the dashboard's own address (Netlify). */
export function originAllowed(origin: string, host: string): boolean {
  if (!origin) return false;
  let o: URL;
  try {
    o = new URL(origin);
  } catch {
    return false;
  }
  if (host && o.host === host) return true;
  return [config.dashboardUrl, config.publicUrl].filter(Boolean).some((u) => {
    try {
      return new URL(u).host === o.host;
    } catch {
      return false;
    }
  });
}

export async function registerDashboard(app: FastifyInstance): Promise<void> {
  const dir = publicDir();

  // ── Static app ──────────────────────────────────────────────────────
  const sendFile = (reply: FastifyReply, file: string) => {
    const path = resolve(dir, file);
    if (!path.startsWith(dir) || !existsSync(path)) return reply.code(404).send("not found");
    return reply
      .header("content-type", MIME[extname(path)] ?? "application/octet-stream")
      .header("cache-control", "no-cache")
      .header("x-frame-options", "DENY")
      .header("referrer-policy", "no-referrer")
      .send(readFileSync(path));
  };
  app.get("/", (_req, reply) => reply.redirect("/app/"));
  app.get("/app/", (_req, reply) => sendFile(reply, "index.html"));
  app.get("/app/:file", (req, reply) => sendFile(reply, (req.params as { file: string }).file));

  // ── Login / logout ─────────────────────────────────────────────────
  app.get("/auth", async (req, reply) => {
    const nonce = String((req.query as { n?: string }).n ?? "");
    const { rows } = await pool.query<{ tg_user_id: string }>(
      `UPDATE dashboard_logins SET used_at = now() WHERE nonce = $1 AND used_at IS NULL AND expires_at > now() RETURNING tg_user_id`,
      [nonce],
    );
    const uid = rows[0]?.tg_user_id;
    if (!uid || !owners().has(uid)) return reply.code(401).type("text/html").send("<p>This login link has expired or was already used. Send /dashboard to the HQ bot for a new one.</p>");
    await audit({ actor: `owner:${uid}`, action: "dashboard.login", outcome: "ok" });
    return reply
      .header("set-cookie", `${COOKIE}=${makeSession(uid)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}`)
      .redirect(config.dashboardUrl ? "/" : "/app/");
  });
  app.post("/logout", (_req, reply) => reply.header("set-cookie", `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`).send({ ok: true }));

  // ── API (owner only) ───────────────────────────────────────────────
  app.register(async (api) => {
    api.addHook("onRequest", async (req: Req, reply) => {
      const uid = readSession(cookieValue(req, COOKIE));
      if (!uid) return reply.code(401).send({ error: "login required" });
      if (req.method !== "GET") {
        // CSRF: mutations must come from this site.
        const origin = String(req.headers.origin ?? req.headers.referer ?? "");
        if (!originAllowed(origin, String(req.headers["x-forwarded-host"] ?? req.headers.host ?? ""))) {
          return reply.code(403).send({ error: "bad origin" });
        }
      }
      req.owner = uid;
    });
    const by = (req: Req) => `owner:${req.owner} (dashboard)`;
    const log = (req: Req, action: string, input?: unknown) => audit({ actor: by(req), action, input, outcome: "ok" });

    api.get("/api/me", async (req: Req) => ({ id: req.owner, name: ownerName(req.owner!) }));

    api.get("/api/workspaces", async () => (await pool.query(`SELECT id, name, kind, status, services, targets, profile FROM workspaces ORDER BY kind, name`)).rows);

    api.get("/api/overview", async () => {
      const { rows: wss } = await pool.query<{ id: string; name: string; kind: string; status: string }>(
        `SELECT id, name, kind, status FROM workspaces WHERE status IN ('active','onboarding') ORDER BY kind, name`,
      );
      const per = [];
      for (const ws of wss) {
        const [rev7, revToday, pace, health] = await Promise.all([
          withWorkspace(ws.id, () => revenueSummary("last_7_days")),
          withWorkspace(ws.id, () => revenueSummary("today")),
          withWorkspace(ws.id, () => targetPace(ws.id)),
          pool.query(`SELECT score, coverage_pct, day FROM health_scores WHERE workspace_id = $1 ORDER BY day DESC LIMIT 1`, [ws.id]).then((r) => r.rows[0] ?? null),
        ]);
        const [tasks] = (
          await pool.query(
            `SELECT COUNT(*)::int AS open, COUNT(*) FILTER (WHERE due_at < now())::int AS overdue FROM tasks WHERE workspace_id = $1 AND status = 'open'`,
            [ws.id],
          )
        ).rows;
        per.push({ ...ws, revenue_today_usd: revToday.total_usd, revenue_7d_usd: rev7.total_usd, revenue_7d_change_pct: rev7.change_pct, pace, health, tasks });
      }
      const [approvals, spend, events, sync, paused] = await Promise.all([
        pool.query(`SELECT COUNT(*)::int AS n FROM approvals WHERE status = 'pending' AND expires_at > now()`).then((r) => r.rows[0].n),
        pool.query(
          `SELECT ROUND(COALESCE(SUM(cost_cents) FILTER (WHERE created_at > date_trunc('day', now())),0)/100.0, 2) AS today,
                  ROUND(COALESCE(SUM(cost_cents) FILTER (WHERE created_at > now() - interval '30 days'),0)/100.0, 2) AS last_30d
             FROM llm_usage`,
        ).then((r) => r.rows[0]),
        pool.query(`SELECT COUNT(*)::int AS n FROM trigger_events WHERE status = 'open'`).then((r) => r.rows[0].n),
        pool.query(`SELECT MIN(last_ok_at) AS oldest_ok, COUNT(*) FILTER (WHERE last_error IS NOT NULL)::int AS errors FROM sync_state`).then((r) => r.rows[0]),
        pool.query(`SELECT scope, reason, paused_by, paused_at FROM pauses WHERE resumed_at IS NULL`).then((r) => r.rows),
      ]);
      return { workspaces: per, pending_approvals: approvals, ai_spend_usd: spend, open_alerts: events, sync, paused, as_of: new Date().toISOString() };
    });

    api.get("/api/revenue", async (req) => {
      const { ws = "nyla", days = "30" } = req.query as { ws?: string; days?: string };
      return (
        await pool.query(
          `SELECT d::date AS day, COALESCE(SUM(t.amount_cents) FILTER (WHERE t.status IS NULL OR t.status NOT IN ('refunded','refund','chargeback','failed','pending','cancelled','canceled','declined')),0)/100.0 AS usd
             FROM generate_series(current_date - ($2::int - 1), current_date, interval '1 day') d
             LEFT JOIN transactions t ON t.workspace_id = $1 AND t.occurred_at >= d AND t.occurred_at < d + interval '1 day'
            GROUP BY d ORDER BY d`,
          [ws, Math.max(7, Math.min(180, Number(days)))],
        )
      ).rows;
    });

    // Approvals
    api.get("/api/approvals", async (req) => {
      const { status = "pending" } = req.query as { status?: string };
      return (
        await pool.query(
          `SELECT * FROM approvals WHERE ($1 = 'all' OR status = $1) AND ($1 <> 'pending' OR expires_at > now()) ORDER BY requested_at DESC LIMIT 100`,
          [status],
        )
      ).rows;
    });
    api.post("/api/approvals/:id", async (req: Req, reply) => {
      const id = (req.params as { id: string }).id;
      const { verdict, notes, confirm_blocked } = (req.body ?? {}) as { verdict?: string; notes?: string; confirm_blocked?: boolean };
      const current = await getApproval(id);
      if (!current) return reply.code(404).send({ error: "not found" });
      let row: ApprovalRow | undefined;
      if (verdict === "changes") {
        if (!notes?.trim()) return reply.code(400).send({ error: "say what should change" });
        row = await requestChanges(id, notes, ownerName(req.owner!));
      } else if (verdict === "approve" || verdict === "deny") {
        if (verdict === "approve" && current.review_status === "blocked" && !confirm_blocked) {
          return reply.code(409).send({ error: "Audrey blocked this. Confirm only if it is lawful and within platform rules.", needs_confirmation: true });
        }
        row = await decide(id, verdict === "approve", ownerName(req.owner!));
        if (row && verdict === "approve") row = await execute(row);
      } else return reply.code(400).send({ error: "verdict must be approve, deny or changes" });
      if (!row) return reply.code(409).send({ error: `Already ${current.status} or expired.` });
      await log(req, `approval.${verdict}`, { id });
      const agent = getAgent(row.agent);
      if (agent) {
        const words = row.status === "changes_requested" ? `sent back for changes: "${notes}"` : row.status === "denied" ? "denied. Do not do it." : `approved${row.status === "executed" ? " and done" : ""}. Go ahead with exactly what was approved.`;
        await notify(agent.home, `${mentionFor(agent.id)} approval #${row.id} (${row.summary.slice(0, 120)}) was ${words}`);
      }
      return row;
    });

    // Tasks and ranking
    api.get("/api/tasks", async (req) => {
      const { ws } = req.query as { ws?: string };
      await rerank("dashboard");
      return (
        await pool.query(
          `SELECT id, workspace_id, title, details, owner, kind, due_at, status, priority, priority_reason, pinned_priority, depends_on, revenue_potential_usd, risk, created_at
             FROM tasks WHERE status = 'open' AND ($1::text IS NULL OR workspace_id = $1) ORDER BY priority DESC, due_at NULLS LAST LIMIT 200`,
          [ws ?? null],
        )
      ).rows;
    });
    api.post("/api/tasks/:id", async (req: Req) => {
      const id = (req.params as { id: string }).id;
      const { pin, status } = (req.body ?? {}) as { pin?: number | null; status?: string };
      if (pin !== undefined) await pool.query(`UPDATE tasks SET pinned_priority = $2 WHERE id = $1`, [id, pin]);
      if (status && ["open", "done", "cancelled"].includes(status)) await pool.query(`UPDATE tasks SET status = $2, updated_at = now() WHERE id = $1`, [id, status]);
      await rerank(by(req), [id]);
      await log(req, "task.update", { id, pin, status });
      return (await pool.query(`SELECT * FROM tasks WHERE id = $1`, [id])).rows[0];
    });
    api.get("/api/tasks/history", async () =>
      (await pool.query(`SELECT h.*, t.title FROM task_rank_history h JOIN tasks t ON t.id = h.task_id ORDER BY h.at DESC LIMIT 50`)).rows,
    );

    // Triggers
    api.get("/api/triggers", async () => ({
      rules: (await pool.query(`SELECT * FROM triggers ORDER BY id`)).rows,
      preview: await previewTriggers(),
      events: (
        await pool.query(
          `SELECT e.*, t.name FROM trigger_events e JOIN triggers t ON t.id = e.trigger_id ORDER BY fired_at DESC LIMIT 50`,
        )
      ).rows,
    }));
    api.patch("/api/triggers/:id", async (req: Req, reply) => {
      const id = (req.params as { id: string }).id;
      const b = (req.body ?? {}) as { enabled?: boolean; params?: Record<string, unknown>; cooldown_hours?: number; owner_agents?: string[] };
      if (b.owner_agents && !b.owner_agents.every((a) => getAgent(a))) return reply.code(400).send({ error: "unknown agent" });
      const { rows } = await pool.query(
        `UPDATE triggers SET enabled = COALESCE($2, enabled), params = COALESCE($3, params), cooldown_hours = COALESCE($4, cooldown_hours),
                owner_agents = COALESCE($5, owner_agents), updated_at = now() WHERE id = $1 RETURNING *`,
        [id, b.enabled ?? null, b.params ? JSON.stringify(b.params) : null, b.cooldown_hours ?? null, b.owner_agents ?? null],
      );
      await log(req, "trigger.update", { id, ...b });
      return rows[0];
    });
    api.post("/api/triggers/run", async (req: Req) => {
      await log(req, "trigger.run");
      return runTriggers();
    });
    api.post("/api/trigger-events/:id", async (req: Req) => {
      const id = (req.params as { id: string }).id;
      const { status } = (req.body ?? {}) as { status?: string };
      await pool.query(`UPDATE trigger_events SET status = $2, resolved_at = now(), outcome = $3 WHERE id = $1`, [id, status === "dismissed" ? "dismissed" : "resolved", `Marked ${status} by ${ownerName(req.owner!)}`]);
      await log(req, "trigger_event.update", { id, status });
      return { ok: true };
    });

    // Health
    api.get("/api/health", async (req) => {
      const { ws = "nyla" } = req.query as { ws?: string };
      const [now, trend] = await Promise.all([
        computeHealth(ws),
        pool.query(`SELECT day, score, coverage_pct FROM health_scores WHERE workspace_id = $1 AND day > current_date - 90 ORDER BY day`, [ws]).then((r) => r.rows),
      ]);
      return { ...now, trend, components_order: COMPONENTS };
    });
    api.post("/api/health/snapshot", async (req: Req) => {
      const { ws = "nyla" } = (req.body ?? {}) as { ws?: string };
      await log(req, "health.snapshot", { ws });
      return snapshotHealth(ws);
    });

    // Costs and budgets
    api.get("/api/costs", async (req) => {
      const { days = "30" } = req.query as { days?: string };
      const d = Math.max(1, Math.min(90, Number(days)));
      const [byAgent, byDay, budgets] = await Promise.all([
        pool.query(
          `SELECT agent, provider, COUNT(*)::int AS calls, ROUND(SUM(cost_cents)/100.0, 2) AS usd FROM llm_usage
            WHERE created_at > now() - ($1 || ' days')::interval GROUP BY agent, provider ORDER BY usd DESC`,
          [String(d)],
        ).then((r) => r.rows),
        pool.query(
          `SELECT date_trunc('day', created_at)::date AS day, ROUND(SUM(cost_cents)/100.0, 2) AS usd FROM llm_usage
            WHERE created_at > now() - ($1 || ' days')::interval GROUP BY 1 ORDER BY 1`,
          [String(d)],
        ).then((r) => r.rows),
        pool.query(`SELECT agent, daily_cap_cents, enabled FROM agent_budgets`).then((r) => r.rows),
      ]);
      const caps = Object.fromEntries(budgets.map((b: any) => [b.agent, b]));
      return {
        by_agent: byAgent,
        by_day: byDay,
        budgets: [...agents.map((a) => a.id), "router"].map((id) => ({
          agent: id,
          name: getAgent(id)?.name ?? "Router",
          cap_usd: (caps[id]?.daily_cap_cents ?? defaultCapCents(id)) / 100,
          enabled: caps[id]?.enabled ?? true,
          overridden: Boolean(caps[id]),
        })),
      };
    });
    api.patch("/api/budgets/:agent", async (req: Req, reply) => {
      const agent = (req.params as { agent: string }).agent;
      const { cap_usd, enabled } = (req.body ?? {}) as { cap_usd?: number; enabled?: boolean };
      if (agent !== "router" && !getAgent(agent)) return reply.code(404).send({ error: "unknown agent" });
      if (cap_usd !== undefined && !(cap_usd >= 0 && cap_usd <= 100)) return reply.code(400).send({ error: "cap must be $0–100 a day" });
      await pool.query(
        `INSERT INTO agent_budgets (agent, daily_cap_cents, enabled) VALUES ($1, $2, COALESCE($3, true))
         ON CONFLICT (agent) DO UPDATE SET daily_cap_cents = COALESCE($2, agent_budgets.daily_cap_cents), enabled = COALESCE($3, agent_budgets.enabled), updated_at = now()`,
        [agent, cap_usd !== undefined ? Math.round(cap_usd * 100) : defaultCapCents(agent), enabled ?? null],
      );
      await log(req, "budget.update", { agent, cap_usd, enabled });
      return { ok: true };
    });

    // Agents: models, pause, schedules
    api.get("/api/agents", async () => {
      const [models, pauses, overrides] = await Promise.all([
        agentModelOverrides(),
        pool.query<{ scope: string }>(`SELECT scope FROM pauses WHERE resumed_at IS NULL`).then((r) => new Set(r.rows.map((x) => x.scope))),
        pool.query(`SELECT * FROM schedule_overrides`).then((r) => r.rows),
      ]);
      return {
        all_paused: pauses.has("all"),
        agents: agents.map((a) => ({
          id: a.id,
          name: a.name,
          title: a.title,
          model: models[a.id] ?? a.model,
          default_model: a.model,
          switchable: Boolean(a.model_switchable),
          paused: pauses.has(a.id),
          schedules: ((a as any).schedules ?? []).map((s: any) => {
            const o = overrides.find((x: any) => x.agent === a.id && x.schedule_id === s.id);
            return { id: s.id, name: s.name, cron: o?.cron ?? s.cron, default_cron: s.cron, enabled: o ? o.enabled : true };
          }),
        })),
      };
    });
    api.post("/api/agents/:id/model", async (req: Req, reply) => {
      const id = (req.params as { id: string }).id;
      const { model } = (req.body ?? {}) as { model?: "haiku" | "grok" };
      const agent = getAgent(id);
      if (!agent?.model_switchable || (model !== "haiku" && model !== "grok")) return reply.code(400).send({ error: "invalid" });
      await setAgentModel(id, model, by(req));
      const restarted = await redeployHermes().catch(() => false);
      return { ok: true, restarted };
    });
    api.post("/api/pause", async (req: Req, reply) => {
      const { scope = "all", reason } = (req.body ?? {}) as { scope?: string; reason?: string };
      if (scope !== "all" && !getAgent(scope)) return reply.code(400).send({ error: "unknown agent" });
      await pool.query(`INSERT INTO pauses (scope, reason, paused_by) VALUES ($1,$2,$3)`, [scope, reason ?? null, ownerName(req.owner!)]);
      clearPauseCache();
      await log(req, "pause", { scope, reason });
      await notify("exec", `⏸ ${ownerName(req.owner!)} paused ${scope === "all" ? "every agent" : getAgent(scope)!.name} from the dashboard.`, { priority: "urgent" });
      return { ok: true };
    });
    api.post("/api/resume", async (req: Req) => {
      const { scope = "all" } = (req.body ?? {}) as { scope?: string };
      await pool.query(`UPDATE pauses SET resumed_at = now(), resumed_by = $2 WHERE resumed_at IS NULL AND ($1 = 'all' OR scope = $1)`, [scope, ownerName(req.owner!)]);
      clearPauseCache();
      await log(req, "resume", { scope });
      return { ok: true };
    });
    api.patch("/api/schedules/:agent/:id", async (req: Req, reply) => {
      const { agent, id } = req.params as { agent: string; id: string };
      const { cron, enabled } = (req.body ?? {}) as { cron?: string; enabled?: boolean };
      const a: any = getAgent(agent);
      if (!a || !(a.schedules ?? []).some((s: any) => s.id === id)) return reply.code(404).send({ error: "unknown schedule" });
      if (cron !== undefined && !/^(\S+\s+){4}\S+$/.test(cron.trim())) return reply.code(400).send({ error: "cron needs 5 fields, e.g. 0 9 * * *" });
      await pool.query(
        `INSERT INTO schedule_overrides (agent, schedule_id, cron, enabled, updated_by) VALUES ($1,$2,$3,COALESCE($4,true),$5)
         ON CONFLICT (agent, schedule_id) DO UPDATE SET cron = COALESCE($3, schedule_overrides.cron), enabled = COALESCE($4, schedule_overrides.enabled), updated_by = $5, updated_at = now()`,
        [agent, id, cron?.trim() ?? null, enabled ?? null, by(req)],
      );
      await log(req, "schedule.update", { agent, id, cron, enabled });
      const restarted = await redeployHermes().catch(() => false);
      return { ok: true, restarted };
    });

    // Permissions
    api.get("/api/permissions", async () =>
      (await pool.query(`SELECT * FROM standing_permissions WHERE revoked_at IS NULL ORDER BY created_at DESC`)).rows,
    );
    api.post("/api/permissions/:id/revoke", async (req: Req) => {
      const id = (req.params as { id: string }).id;
      const row = await revokePermission(id, ownerName(req.owner!));
      await log(req, "standing.revoke", { id });
      return row ?? { error: "already revoked" };
    });

    // Preferences
    api.get("/api/preferences", async () =>
      (await pool.query(`SELECT * FROM owner_preferences WHERE status <> 'removed' ORDER BY status = 'needs_confirmation' DESC, category, updated_at DESC`)).rows,
    );
    api.post("/api/preferences", async (req: Req, reply) => {
      const { category, text, workspace_id } = (req.body ?? {}) as { category?: string; text?: string; workspace_id?: string | null };
      if (!category || !text?.trim()) return reply.code(400).send({ error: "category and text are required" });
      const { rows } = await pool.query(
        `INSERT INTO owner_preferences (workspace_id, category, text, kind, status, source, created_by) VALUES ($1,$2,$3,'explicit','active','Dashboard',$4) RETURNING *`,
        [workspace_id ?? null, category, text.trim().slice(0, 1000), by(req)],
      );
      await log(req, "preference.create", rows[0]);
      return rows[0];
    });
    api.patch("/api/preferences/:id", async (req: Req) => {
      const id = (req.params as { id: string }).id;
      const { action, text } = (req.body ?? {}) as { action?: "confirm" | "remove" | "edit"; text?: string };
      if (action === "edit" && text?.trim()) {
        const { rows } = await pool.query<any>(`UPDATE owner_preferences SET status = 'removed', updated_at = now() WHERE id = $1 RETURNING *`, [id]);
        const old = rows[0];
        if (old) {
          await pool.query(
            `INSERT INTO owner_preferences (workspace_id, category, text, kind, status, source, version, supersedes, created_by)
             VALUES ($1,$2,$3,'explicit','active','Dashboard edit',$4,$5,$6)`,
            [old.workspace_id, old.category, text.trim().slice(0, 1000), old.version + 1, id, by(req)],
          );
        }
      } else {
        await pool.query(`UPDATE owner_preferences SET status = $2, kind = CASE WHEN $2 = 'active' THEN 'explicit' ELSE kind END, confidence = CASE WHEN $2 = 'active' THEN 1 ELSE confidence END, updated_at = now() WHERE id = $1`, [
          id,
          action === "confirm" ? "active" : "removed",
        ]);
      }
      await log(req, `preference.${action}`, { id });
      return { ok: true };
    });

    // Settings (thresholds, weights, targets)
    const EDITABLE = [
      "cara_band_excellent",
      "cara_band_pass",
      "cara_band_retrain",
      "cara_repeat_fail_count",
      "cara_repeat_fail_days",
      "agency_commission_pct",
      "vip_threshold_cents",
      "high_spender_threshold_cents",
      "rank_weights",
      "health_weights",
      "health_alert_below",
      "default_workspace",
      "global_daily_cap_usd",
    ];
    api.get("/api/settings", async () => {
      const { rows } = await pool.query<{ key: string; value: string }>(`SELECT key, value FROM settings WHERE key = ANY($1)`, [EDITABLE]);
      return Object.fromEntries(rows.map((r) => [r.key, r.value]));
    });
    api.patch("/api/settings", async (req: Req, reply) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      for (const [k, v] of Object.entries(body)) {
        if (!EDITABLE.includes(k)) return reply.code(400).send({ error: `${k} is not editable` });
        const value = typeof v === "string" ? v : JSON.stringify(v);
        if (k.endsWith("_weights")) {
          try {
            const o = JSON.parse(value);
            if (typeof o !== "object" || Object.values(o).some((x) => typeof x !== "number" || x < 0)) throw new Error();
          } catch {
            return reply.code(400).send({ error: `${k} must be JSON of non-negative numbers` });
          }
        } else if (k !== "default_workspace" && !(Number(value) >= 0)) return reply.code(400).send({ error: `${k} must be a number` });
        await pool.query(`INSERT INTO settings (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [k, value]);
      }
      await log(req, "settings.update", body);
      return { ok: true };
    });
    api.patch("/api/workspaces/:id", async (req: Req, reply) => {
      const id = (req.params as { id: string }).id;
      const { monthly_revenue_usd, services, status } = (req.body ?? {}) as { monthly_revenue_usd?: number | null; services?: string[] | null; status?: string };
      if (status && !["active", "paused", "offboarded"].includes(status)) return reply.code(400).send({ error: "bad status" });
      await pool.query(
        `UPDATE workspaces SET targets = CASE WHEN $2::boolean THEN jsonb_strip_nulls(targets || jsonb_build_object('monthly_revenue_usd', $3::numeric)) ELSE targets END,
                services = CASE WHEN $4::boolean THEN $5::text[] ELSE services END, status = COALESCE($6, status), updated_at = now() WHERE id = $1`,
        [id, monthly_revenue_usd !== undefined, monthly_revenue_usd ?? null, services !== undefined, services ?? null, status ?? null],
      );
      await log(req, "workspace.update", { id, monthly_revenue_usd, services, status });
      return (await pool.query(`SELECT * FROM workspaces WHERE id = $1`, [id])).rows[0];
    });

    // Audit
    api.get("/api/audit", async (req) => {
      const { actor, ws, limit = "100" } = req.query as { actor?: string; ws?: string; limit?: string };
      return (
        await pool.query(
          `SELECT id, at, workspace_id, actor, action, outcome, error, duration_ms, input FROM audit_log
            WHERE ($1::text IS NULL OR actor ILIKE $1 || '%') AND ($2::text IS NULL OR workspace_id = $2)
            ORDER BY at DESC LIMIT $3`,
          [actor || null, ws || null, Math.min(500, Number(limit))],
        )
      ).rows;
    });
  });
}

/** For hermes/render.py: schedule overrides at boot. */
export async function scheduleOverrides() {
  return (await pool.query(`SELECT agent, schedule_id, cron, enabled FROM schedule_overrides`)).rows;
}
