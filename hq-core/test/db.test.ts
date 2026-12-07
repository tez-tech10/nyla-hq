/**
 * Runs the migrations and every database-backed tool against a real Postgres.
 * Skipped unless TEST_DATABASE_URL points at an empty, throwaway database.
 *   TEST_DATABASE_URL=postgres://postgres@/nyla_it?host=/tmp&port=5433 npm test
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";

const url = process.env.TEST_DATABASE_URL;
const skip = !url && "set TEST_DATABASE_URL to run database tests";

process.env.DATABASE_URL = url ?? "postgres://unused@localhost/none";
process.env.HQ_SHARED_SECRET ??= "s3cret";
process.env.NYLA_TG_ID ??= "111";
process.env.ADMIN_TG_ID ??= "222";
process.env.HQ_TIMEZONE = "UTC";
process.env.AGENTS_FILE ??= resolve(import.meta.dirname, "../../agents.json");

const { migrate, pool, query } = await import("../src/db.js");
const { runTool } = await import("../src/mcp.js");
const { refreshFanTotals, rebuildSegments } = await import("../src/sync.js");
const { reviewedSincePosted, markPosted, markCardUpdated } = await import("../src/approvals.js");

/** Calls a tool exactly as an agent would (workspace, pause, audit, validation). Throws on tool errors. */
const call = async (name: string, args: Record<string, unknown> = {}, agent = "atlas"): Promise<any> => {
  const out = await runTool(agent, name, args);
  if (!out.ok) throw new Error(out.message);
  return out.result;
};
const callErr = async (name: string, args: Record<string, unknown>, agent: string): Promise<string> => {
  const out = await runTool(agent, name, args);
  assert.equal(out.ok, false, `${name} should have failed`);
  return (out as any).message;
};

before(async () => {
  if (!url) return;
  if (!/nyla_it|test/i.test(url)) throw new Error("TEST_DATABASE_URL must name a throwaway test database (it is wiped).");
  await query(`DROP SCHEMA public CASCADE`);
  await query(`CREATE SCHEMA public`);
  await migrate(() => undefined);
  await migrate(() => undefined); // idempotent
  const acc = { platform: "onlyfans", om_account_id: "om1", platform_account_id: "pa1", name: "Nyla", username: "nylagreen" };
  await query(`INSERT INTO platform_accounts (platform, om_account_id, platform_account_id, name, username) VALUES ($1,$2,$3,$4,$5)`, Object.values(acc));
  const ago = (d: number) => new Date(Date.now() - d * 86_400_000);
  const tx = [
    ["t1", "f1", "tip", "done", 60000, ago(1)],
    ["t2", "f2", "message", "done", 2500, ago(1)],
    ["t3", "f2", "message", "done", 2500, ago(2)],
    ["t4", "f3", "subscription", "done", 999, ago(1)],
    ["t5", "f4", "tip", "refunded", 9000, ago(1)],
    ["t6", "f5", "tip", "done", 20000, ago(45)],
  ];
  for (const [id, fan, type, status, cents, at] of tx) {
    await query(
      `INSERT INTO transactions (id, platform, platform_account_id, fan_id, type, status, amount_cents, occurred_at) VALUES ($1,'onlyfans','pa1',$2,$3,$4,$5,$6)`,
      [id, fan, type, status, cents, at],
    );
  }
  await refreshFanTotals(acc as any);
  await query(`UPDATE fans SET subscribed_at = now() - interval '2 days' WHERE fan_id = 'f3'`);
  await rebuildSegments();
});

after(async () => {
  if (url) await pool.end();
});

test("revenue, segments and commission come out right", { skip }, async () => {
  const rev = await call("hq_revenue_summary", { period: "last_7_days" }, "max");
  assert.equal(rev.total_usd, 659.99); // refund excluded, 45-day-old tip outside the period
  const seg = await call("hq_fan_segments", {}, "max");
  assert.deepEqual(
    { vip: seg[0].vip, repeat: seg[0].repeat_buyer, inactive: seg[0].inactive_spender },
    { vip: 1, repeat: 1, inactive: 1 },
  );
  const vips = await call("hq_fan_list", { segment: "vip" }, "max");
  assert.equal(vips[0].fan_id, "f1");
  const top = await call("hq_top_spenders", { period: "last_7_days" }, "max");
  assert.deepEqual(top.map((r: any) => r.fan_id), ["f1", "f2", "f3"]);
  await query(`UPDATE settings SET value = '30' WHERE key = 'agency_commission_pct'`);
  const com = await call("hq_commission_estimate", { period: "last_7_days" }, "oscar");
  assert.equal(com.total_commission_usd, 198);
});

test("tasks, staff, shifts and handovers", { skip }, async () => {
  const task = await call("hq_task_create", { title: "Send Nyla the shoot list", owner: "mia", due_at: new Date(Date.now() - 3600e3).toISOString() }, "mia");
  const list = await call("hq_tasks_list", { due_within_days: 1 }, "mia");
  assert.equal(list[0].id, task.id);
  assert.equal(list[0].overdue, true);
  await call("hq_task_update", { id: Number(task.id), status: "done" }, "mia");
  assert.equal((await call("hq_tasks_list", {}, "mia")).length, 0);

  await call("hq_staff_upsert", { name: "Sam", telegram_user_id: "900", role: "chatter" }, "mia");
  await call("hq_check_in", { telegram_user_id: "900", name: "Sam" }, "penny-desk");
  await call("hq_handover_write", { telegram_user_id: "900", name: "Sam", note: "f1 wants a custom, quoted $80" }, "penny-desk");
  const out = await call("hq_check_out", { telegram_user_id: "900", name: "Sam" }, "penny-desk");
  assert.ok(out.hours !== undefined);
  const shifts = await call("hq_shifts_recent", {}, "penny");
  assert.equal(shifts.shifts[0].name, "Sam");
  assert.equal((await call("hq_handovers_recent", {}, "penny"))[0].note, "f1 wants a custom, quoted $80");
});

test("approvals, Audrey's review and the card refresh queue", { skip }, async () => {
  const ap = await call("hq_request_approval", { action: "om.create_trial_link", summary: "7-day trial for X promo", payload: { platform_account_id: "pa1", duration_days: 5, claims_limit: 10 } }, "jade");
  assert.match(ap.error, /duration_days/);
  const ok = await call("hq_request_approval", { action: "manual", summary: "Post the teaser on X tonight" }, "luna");
  const queue = await call("hq_review_queue", {}, "audrey");
  assert.equal(queue[0].id, ok.approval_id);
  await markPosted(String(ok.approval_id), "-100", 5);
  await call("hq_review_record", { approval_id: ok.approval_id, verdict: "changes", notes: "Caption has a typo" }, "audrey");
  const refresh = await reviewedSincePosted();
  assert.equal(refresh.length, 1);
  await markCardUpdated(refresh[0]!.id);
  assert.equal((await reviewedSincePosted()).length, 0);
  const st = await call("hq_approval_status", { approval_id: ok.approval_id }, "luna");
  assert.equal(st.review_status, "changes");
});

test("calendar posts can't be marked posted without approval", { skip }, async () => {
  const post = await call("hq_calendar_add", { platform: "x", scheduled_at: new Date(Date.now() + 3600e3).toISOString(), caption: "New set tonight" }, "luna");
  const denied = await call("hq_calendar_update", { id: Number(post.id), status: "posted" }, "luna");
  assert.match(denied.error, /approved/);
  const sub = await call("hq_calendar_submit", { id: Number(post.id) }, "luna");
  await query(`UPDATE approvals SET status = 'approved' WHERE id = $1`, [sub.approval_id]);
  const done = await call("hq_calendar_update", { id: Number(post.id), status: "posted", post_url: "https://x.com/n/status/1" }, "luna");
  assert.equal(done.status, "posted");
  const list = await call("hq_calendar_list", { days: 1 }, "luna");
  assert.equal(list[0].approval_status, "approved");
});

test("content, research, briefs and video jobs", { skip }, async () => {
  await call("hq_content_log", { id: "m1", om_account_id: "om1", folder: "Lingerie", tags: ["red"], status: "unused" }, "maya");
  await call("hq_content_log", { id: "m1", status: "used", used_for: "ppv", price_usd: 25 }, "maya");
  const ov = await call("hq_content_overview", {}, "maya");
  assert.equal(ov.by_status[0].status, "used");
  assert.equal(Number(ov.prices_used[0].avg_price_usd), 25);

  await call("hq_research_save", { kind: "trend", title: "Mirror transition trend", score: 80 }, "nova");
  assert.equal((await call("hq_research_list", {}, "ruby"))[0].created_by, "nova");

  const brief = await call("hq_brief_create", { title: "Gym teaser", format: "reel" }, "ruby");
  const job = await call("hq_video_job_create", { source_url: "https://example.com/a.mp4", brief_id: Number(brief.id), plan: { aspect: "9:16", remove_silences: true } }, "leo");
  const [b] = await query(`SELECT status FROM briefs WHERE id = $1`, [brief.id]);
  assert.equal(b.status, "in_edit");
  const [j] = await query<any>(`SELECT plan FROM video_jobs WHERE id = $1`, [job.job_id]);
  assert.equal(j.plan.subtitles, "burned"); // defaults filled in
  await query(`UPDATE video_jobs SET transcript = $2 WHERE id = $1`, [job.job_id, JSON.stringify({ duration: 10, segments: Array.from({ length: 30 }, (_, i) => ({ start: i, end: i + 1, text: "x" })) })]);
  const st = await call("hq_video_job_status", { job_id: job.job_id }, "leo");
  assert.equal(st.transcript.segments, 30);
  assert.equal(st.transcript.preview.length, 20);
});

test("recruiting, CRM, reminders, campaigns, finance and documents", { skip }, async () => {
  const lead = await call("hq_recruit_add", { kind: "creator", name: "Ava", handle: "ava_x", followers: 12000 }, "sophie");
  await call("hq_recruit_add", { kind: "creator", name: "Ava B", handle: "ava_x", score: 70 }, "sophie"); // same handle: update
  await call("hq_recruit_update", { id: Number(lead.id), stage: "contacted" }, "sophie");
  const pipe = await call("hq_recruit_list", {}, "sophie");
  assert.equal(pipe.candidates.length, 1);
  assert.equal(pipe.candidates[0].name, "Ava B");

  const deal = await call("hq_crm_add", { contact_name: "Jo", company: "LingerieCo", value_usd: 1500, next_step_at: new Date().toISOString() }, "bella");
  await call("hq_crm_update", { id: Number(deal.id), stage: "proposal" }, "bella");
  assert.equal((await call("hq_crm_list", {}, "bella")).leads[0].stage, "proposal");

  const r = await call("hq_reminder_add", { text: "Call the accountant", due_at: new Date(Date.now() + 3600e3).toISOString() }, "ella");
  assert.equal((await call("hq_reminder_list", {}, "ella")).length, 1);
  await call("hq_reminder_done", { id: Number(r.id) }, "ella");
  assert.equal((await call("hq_reminder_list", {}, "ella")).length, 0);

  const c = await call("hq_campaign_add", { name: "Reddit push", channel: "reddit", budget_usd: 200 }, "jade");
  assert.match((await call("hq_campaign_update", { id: Number(c.id), status: "live" }, "jade")).error, /Not approved/);
  await call("hq_campaign_submit", { id: Number(c.id) }, "jade");
  await call("hq_campaign_update", { id: Number(c.id), spend_usd: 50 }, "jade");
  assert.equal(Number((await call("hq_campaign_list", {}, "jade"))[0].spend_usd), 50);

  await call("hq_expense_add", { spent_on: new Date(Date.now() - 86_400_000).toISOString().slice(0, 10), category: "software", amount: 60 }, "oscar");
  await call("hq_invoice_add", { direction: "outgoing", counterparty: "LingerieCo", amount: 1500, due_on: "2020-01-01" }, "oscar");
  const inv = await call("hq_invoice_list", {}, "oscar");
  assert.equal(inv[0].status, "overdue");
  const fin = await call("hq_finance_summary", { period: "last_7_days" }, "oscar");
  assert.equal(fin.platform_revenue_usd, 659.99);
  assert.equal(fin.rough_net_usd, Math.round((659.99 - 198 - 60) * 100) / 100);

  const doc = await call("hq_document_save", { kind: "contract_draft", title: "LingerieCo deal", body: "Draft terms go here." }, "oscar");
  assert.equal((await call("hq_document_list", { id: Number(doc.id) }, "audrey"))[0].body, "Draft terms go here.");
});

test("Atlas's daily brief and Cara's training tools", { skip }, async () => {
  const brief = await call("hq_daily_brief", {}, "atlas");
  for (const k of ["revenue_yesterday", "pending_approvals", "tasks_due", "shifts_24h", "posts_next_24h", "ai_spend_24h", "sync"]) {
    assert.ok(k in brief, k);
  }
  const sc = await call("hq_training_scenario", {}, "cara");
  assert.ok(sc.key && sc.how_to_play);
  assert.ok((await call("hq_training_playbook", {}, "cara")).playbook.length > 100);
  const rec = await call("hq_training_record", { telegram_user_id: "900", name: "Sam", kind: "practice", scenario: sc.key, score: 72 }, "cara");
  assert.equal(rec.saved, true);
});

// ───────────────────────── Phase 1 ─────────────────────────

test("workspaces: each creator only sees its own data, enforced by the database", { skip }, async () => {
  await query(`INSERT INTO workspaces (id, name, kind, services) VALUES ('lexi', 'Lexi', 'creator', ARRAY['max','atlas','mia'])`);
  await query(`INSERT INTO platform_accounts (platform, om_account_id, platform_account_id, name, username, workspace_id) VALUES ('onlyfans','om2','pa2','Lexi','lexi','lexi')`);
  await query(
    `INSERT INTO transactions (id, platform, platform_account_id, fan_id, type, status, amount_cents, occurred_at) VALUES ('lx1','onlyfans','pa2','g1','tip','done',100000, now() - interval '1 day')`,
  );
  const [t] = await query<{ workspace_id: string }>(`SELECT workspace_id FROM transactions WHERE id = 'lx1'`);
  assert.equal(t!.workspace_id, "lexi", "transaction inherits its account's workspace");

  const nyla = await call("hq_revenue_summary", { period: "last_7_days" }, "max");
  assert.equal(nyla.total_usd, 659.99);
  const lexi = await call("hq_revenue_summary", { period: "last_7_days", workspace: "lexi" }, "max");
  assert.equal(lexi.total_usd, 1000);
  const all = await call("hq_revenue_summary", { period: "last_7_days", workspace: "all" }, "max");
  assert.equal(all.total_usd, 1659.99);

  assert.match(await callErr("hq_revenue_summary", { period: "today", workspace: "all" }, "luna"), /one workspace/);
  assert.match(await callErr("hq_calendar_list", { workspace: "lexi" }, "luna"), /not active for workspace lexi/);
  assert.match(await callErr("hq_tasks_list", { workspace: "nope" }, "mia"), /Unknown workspace/);
  assert.match(await callErr("hq_fan_list", { segment: "vip", workspace: "all" }, "max"), /one workspace at a time/);

  // A Lexi task is invisible from Nyla's workspace, and can't be written there by mistake.
  await call("hq_task_create", { title: "Lexi shoot list", workspace: "lexi" }, "mia");
  const nylaTasks = await call("hq_tasks_list", {}, "mia");
  assert.ok(!nylaTasks.some((x: any) => x.title === "Lexi shoot list"));
  const { withWorkspace } = await import("../src/db.js");
  await assert.rejects(
    withWorkspace("nyla", () => query(`INSERT INTO tasks (title, workspace_id) VALUES ('sneaky', 'lexi')`)),
    /row-level security/,
  );
});

test("workspace onboarding: create, profile versioning, activation needs the owner", { skip }, async () => {
  const created = await call("hq_workspace_create", { id: "mira", name: "Mira", kind: "creator", reason: "Signed after trial", services: ["mia", "max"] }, "mia");
  assert.equal(created.status, "onboarding");
  const ap = await query<any>(`SELECT * FROM approvals WHERE id = $1`, [created.approval_id]);
  assert.equal(ap[0].level, 3);
  assert.equal(ap[0].workspace_id, "mira");
  assert.match(await call("hq_workspace_update", { workspace: "mira", status: "active" }, "mia").then((r) => r.error), /owner decisions/);
  await call("hq_workspace_update", { workspace: "mira", profile: { tone: "playful", boundaries: "no face" }, owner_said_so: true, source: "test" }, "mia");
  const prof = await call("hq_profile_get", { workspace: "mira" }, "mia");
  assert.equal(prof.profile.tone, "playful");
  assert.ok(prof.missing_fields.includes("pricing"));
  const [{ n }] = await query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM workspace_profile_versions WHERE workspace_id = 'mira'`);
  assert.equal(n, 1);
  const { decide, execute } = await import("../src/approvals.js");
  await execute((await decide(String(created.approval_id), true, "Nyla"))!);
  const [ws] = await query<{ status: string }>(`SELECT status FROM workspaces WHERE id = 'mira'`);
  assert.equal(ws!.status, "active");
});

test("approvals v2: levels, expiry, changes, standing permissions, Atlas level 2", { skip }, async () => {
  const { decide, expireStale, requestChanges, getApproval } = await import("../src/approvals.js");
  // Spending is always level 3, even if the agent asks for level 2.
  const spend = await call("hq_request_approval", { action: "manual", summary: "Boost the X post", level: 2, cost_usd: 20 }, "jade");
  assert.equal(spend.level, 3);
  assert.match(await call("hq_approval_decide", { approval_id: spend.approval_id, approve: true, reason: "fine" }, "atlas").then((r) => r.error), /only the owner/);

  const l2 = await call("hq_request_approval", { action: "manual", summary: "Move Luna's Monday report to 09:00", level: 2 }, "luna");
  assert.equal(l2.level, 2);
  assert.match(await call("hq_approval_decide", { approval_id: l2.approval_id, approve: true, reason: "looks fine" }, "max").then((r) => r.error), /Only Atlas/);
  const ok = await call("hq_approval_decide", { approval_id: l2.approval_id, approve: true, reason: "No conflicts" }, "atlas");
  assert.equal(ok.status, "executed");
  const [note] = await query<{ text: string }>(`SELECT text FROM notifications WHERE chat_key = 'social' ORDER BY id DESC LIMIT 1`);
  assert.match(note!.text, /Atlas approved/);

  // Silence never approves.
  const silent = await call("hq_request_approval", { action: "manual", summary: "Send outreach to LingerieCo", expires_hours: 1 }, "bella");
  await query(`UPDATE approvals SET expires_at = now() - interval '1 minute' WHERE id = $1`, [silent.approval_id]);
  assert.equal(await decide(String(silent.approval_id), true, "Nyla"), undefined, "expired approvals can't be approved");
  const expired = await expireStale();
  assert.ok(expired.some((r) => r.id === String(silent.approval_id)));

  const chg = await call("hq_request_approval", { action: "manual", summary: "Post the gym teaser" }, "luna");
  await requestChanges(String(chg.approval_id), "Use the second hook", "Nyla");
  const st = await call("hq_approval_status", { approval_id: chg.approval_id }, "luna");
  assert.equal(st.status, "changes_requested");
  assert.equal(st.changes_notes, "Use the second hook");

  // Standing permission: Luna may post on X up to 2 times a day.
  const grant = await call(
    "hq_request_approval",
    { action: "standing.grant", summary: "Luna may post approved captions on X", payload: { agent: "luna", action: "manual", limits: { max_per_day: 2, platforms: ["x"] }, days: 30 } },
    "luna",
  );
  const { execute } = await import("../src/approvals.js");
  await execute((await decide(String(grant.approval_id), true, "Nyla"))!);
  const p1 = await call("hq_request_approval", { action: "manual", summary: "Post 1", payload: { platform: "x" } }, "luna");
  const p2 = await call("hq_request_approval", { action: "manual", summary: "Post 2", payload: { platform: "x" } }, "luna");
  const p3 = await call("hq_request_approval", { action: "manual", summary: "Post 3", payload: { platform: "x" } }, "luna");
  const ig = await call("hq_request_approval", { action: "manual", summary: "Post IG", payload: { platform: "instagram" } }, "luna");
  assert.deepEqual([p1.status, p2.status, p3.status, ig.status], ["approved", "approved", "pending", "pending"]);
  assert.equal((await getApproval(p1.approval_id))!.decided_by?.startsWith("standing:"), true);
});

test("emergency pause stops tools; every call is audited without secrets", { skip }, async () => {
  const { clearPauseCache } = await import("../src/guard.js");
  await query(`INSERT INTO pauses (scope, paused_by) VALUES ('max', 'Nyla')`);
  clearPauseCache();
  assert.match(await callErr("hq_revenue_summary", { period: "today" }, "max"), /paused/);
  await call("hq_tasks_list", {}, "mia"); // others still work
  await query(`UPDATE pauses SET resumed_at = now() WHERE scope = 'max'`);
  clearPauseCache();
  await call("hq_revenue_summary", { period: "today" }, "max");
  await call("hq_crm_add", { contact_name: "Ana", contact: "ana@example.com", notes: "api_key=should-stay-in-notes" }, "bella");
  const rows = await query<any>(`SELECT actor, action, outcome, workspace_id, input FROM audit_log ORDER BY id`);
  assert.ok(rows.some((r) => r.actor === "max" && r.outcome === "denied"));
  assert.ok(rows.some((r) => r.actor === "bella" && r.action === "hq_crm_add" && r.workspace_id === "agency"));
  const { redact } = await import("../src/guard.js");
  assert.deepEqual(redact({ api_key: "x", nested: { token: "y", ok: 1 } }), { api_key: "[redacted]", nested: { token: "[redacted]", ok: 1 } });
});

test("Cara: four bands, reassessment task, repeated failure escalates to Atlas", { skip }, async () => {
  const rec = (score: number) =>
    call("hq_training_record", { telegram_user_id: "777", name: "Jo", kind: "assessment", score, skills: { grammar: score } }, "cara");
  assert.equal((await rec(95)).band, "excellent");
  assert.equal((await rec(85)).band, "pass");
  const r = await rec(70);
  assert.equal(r.band, "retrain");
  const tasks = await query<{ title: string }>(`SELECT title FROM tasks WHERE owner = 'cara'`);
  assert.ok(tasks.some((t) => t.title.startsWith("Reassess Jo")));
  assert.equal((await rec(40)).escalated_to_atlas, false);
  assert.equal((await rec(45)).escalated_to_atlas, true);
  const esc = await query<{ text: string }>(`SELECT text FROM notifications WHERE chat_key = 'exec' AND text LIKE '%Jo has failed%'`);
  assert.equal(esc.length, 1);
  const hist = await call("hq_training_history", { telegram_user_id: "777" }, "cara");
  assert.equal(hist.length, 5);
  assert.equal(hist[0].band, "fail");
});

test("Max: target pace and draft payroll that needs owner approval", { skip }, async () => {
  await query(`UPDATE workspaces SET targets = '{"monthly_revenue_usd": 15000}' WHERE id = 'nyla'`);
  const pace = await call("hq_target_pace", {}, "max");
  assert.equal(pace.target_usd, 15000);
  assert.ok(["behind", "slightly_behind", "on_track"].includes(pace.status));
  assert.ok(pace.projected_month_usd >= 0);

  const [st] = await query<{ id: string }>(`INSERT INTO staff (name, telegram_user_id, pay_type, hourly_rate_cents) VALUES ('Kai','888','hourly',1000) RETURNING id`);
  const start = new Date(Date.now() - 2 * 86_400_000);
  await query(`INSERT INTO shifts (staff_id, telegram_user_id, name, started_at, ended_at) VALUES ($1,'888','Kai',$2,$3)`, [
    st!.id,
    start,
    new Date(start.getTime() + 5 * 3_600_000),
  ]);
  const d = (x: number) => new Date(Date.now() + x * 86_400_000).toISOString().slice(0, 10);
  const run = await call("hq_payroll_calculate", { start: d(-5), end: d(1) }, "max");
  const kai = run.lines.find((l: any) => l.name === "Kai");
  assert.equal(kai.hours, 5);
  assert.equal(kai.total_usd, 50);
  assert.ok(run.approval_id, "payroll goes to the owner");
  assert.ok(run.issues.some((i: string) => /no pay terms/.test(i)), "staff without pay terms are flagged");
});

// ───────────────────────── Phase 2 ─────────────────────────

test("triggers: low inventory fires once, dedupes, closes the loop when the task is done", { skip }, async () => {
  const { runTriggers } = await import("../src/triggers.js");
  // 10 items used in the last 30 days (0.33/day) and 1 unused left ≈ 3 days of content.
  for (let i = 0; i < 10; i++) {
    await query(`INSERT INTO content_items (id, status, used_at, workspace_id) VALUES ($1, 'used', now() - interval '3 days', 'nyla')`, [`used-${i}`]);
  }
  await query(`INSERT INTO content_items (id, status, workspace_id) VALUES ('left-1', 'unused', 'nyla')`);
  const first = await runTriggers();
  assert.ok(first.fired >= 1);
  const [ev] = await query<any>(
    `SELECT e.*, t.kind FROM trigger_events e JOIN triggers t ON t.id = e.trigger_id WHERE t.kind = 'inventory_low' AND e.workspace_id = 'nyla'`,
  );
  assert.ok(ev, "inventory alert recorded");
  assert.match(ev.evidence.summary, /1 unused items/);
  const [task] = await query<any>(`SELECT * FROM tasks WHERE id = $1`, [ev.task_id]);
  assert.equal(task.owner, "maya");
  assert.equal(task.workspace_id, "nyla");
  const note = await query<any>(`SELECT text FROM notifications WHERE text LIKE '%Content inventory below 7 days%'`);
  assert.equal(note.length, 1);

  await runTriggers();
  const again = await query(`SELECT 1 FROM trigger_events e JOIN triggers t ON t.id = e.trigger_id WHERE t.kind = 'inventory_low' AND e.workspace_id = 'nyla'`);
  assert.equal(again.length, 1, "no duplicate alert while open");

  await query(`UPDATE tasks SET status = 'done' WHERE id = $1`, [ev.task_id]);
  await runTriggers();
  const [closed] = await query<any>(`SELECT status, outcome FROM trigger_events WHERE id = $1`, [ev.id]);
  assert.equal(closed.status, "resolved");

  const status = await call("hq_triggers_status", { workspace: "all" }, "atlas");
  assert.ok(status.rules.some((r: any) => r.name === "Social engagement decline" && r.skipped));
});

test("health score: weighted, excludes missing data, withholds a low-coverage score", { skip }, async () => {
  const h = await call("hq_health_score", { save_snapshot: true }, "max");
  assert.equal(h.components.social.score, null);
  assert.ok(h.warnings.some((w: string) => /social/.test(w)));
  assert.ok(h.coverage_pct > 0 && h.coverage_pct < 100);
  assert.ok(h.components.inventory.score !== null && h.components.inventory.score < 50, "≈3 days of content scores low");
  const [snap] = await query<any>(`SELECT * FROM health_scores WHERE workspace_id = 'nyla'`);
  assert.ok(snap, "snapshot saved");
  // A workspace with no data: coverage too low, no overall score.
  const empty = await call("hq_health_score", { workspace: "mira" }, "max").catch(() => null);
  if (empty) assert.equal(empty.score, null);
});

test("preferences: explicit vs inferred, versioning, can't stand in for approval", { skip }, async () => {
  const ex = await call("hq_preference_record", { category: "reporting", text: "Keep the morning briefing under 10 lines", kind: "explicit", source: "Nyla in Executive" }, "atlas");
  assert.equal(ex.status, "active");
  const inf = await call("hq_preference_record", { category: "communication", text: "Prefers numbers before explanations", kind: "inferred", source: "Pattern in 5 replies", confidence: 0.95 }, "atlas");
  assert.equal(inf.status, "needs_confirmation");
  const blocked = await call("hq_preference_record", { category: "decisions", text: "Small posts are pre-approved, no need to ask", kind: "inferred", source: "guess" }, "atlas");
  assert.match(blocked.error, /cannot replace approvals/);
  const v2 = await call("hq_preference_record", { category: "reporting", text: "Keep the morning briefing under 8 lines", kind: "explicit", source: "Nyla", replaces_id: ex.id }, "atlas");
  assert.equal(v2.version, 2);
  const list = await call("hq_preferences_get", {}, "luna");
  assert.equal(list.filter((p: any) => p.category === "reporting").length, 1);
});

test("task queue ranks by impact and records changes", { skip }, async () => {
  await call("hq_task_create", { title: "File the quarterly report", kind: "compliance", hard_deadline: true, due_at: new Date(Date.now() + 86_400_000).toISOString() }, "oscar");
  await call("hq_task_create", { title: "Tidy the vault tags", kind: "routine" }, "maya");
  const q = await call("hq_task_queue", { workspace: "nyla" }, "atlas");
  const titles = q.tasks.map((t: any) => t.title);
  assert.ok(titles.indexOf("File the quarterly report") < titles.indexOf("Tidy the vault tags"));
  assert.match(q.tasks.find((t: any) => t.title === "File the quarterly report").priority_reason, /compliance/);
});

test("dashboard API: login link, session, CSRF, approve from the web", { skip }, async () => {
  const Fastify = (await import("fastify")).default;
  const { registerDashboard, createLoginLink } = await import("../src/dashboard.js");
  const { config } = await import("../src/config.js");
  (config as any).publicUrl = "https://hq.example.com";
  const app = Fastify();
  await app.register(registerDashboard);

  assert.equal((await app.inject({ url: "/api/overview" })).statusCode, 401);
  assert.equal(await createLoginLink("999"), undefined, "non-owners get no link");
  const link = (await createLoginLink("111"))!;
  const nonce = new URL(link).searchParams.get("n")!;
  const login = await app.inject({ url: `/auth?n=${nonce}` });
  assert.equal(login.statusCode, 302);
  const cookie = String(login.headers["set-cookie"]).split(";")[0];
  assert.equal((await app.inject({ url: `/auth?n=${nonce}` })).statusCode, 401, "links work once");

  const overview = await app.inject({ url: "/api/overview", headers: { cookie } });
  assert.equal(overview.statusCode, 200);
  assert.ok(overview.json().workspaces.some((w: any) => w.id === "nyla"));

  const ap = await call("hq_request_approval", { action: "manual", summary: "Post the Friday teaser" }, "luna");
  const noOrigin = await app.inject({ method: "POST", url: `/api/approvals/${ap.approval_id}`, headers: { cookie, host: "hq.example.com" }, payload: { verdict: "approve" } });
  assert.equal(noOrigin.statusCode, 403, "mutations need a same-site origin");
  const ok = await app.inject({
    method: "POST",
    url: `/api/approvals/${ap.approval_id}`,
    headers: { cookie, host: "hq.example.com", origin: "https://hq.example.com" },
    payload: { verdict: "approve" },
  });
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.json().status, "executed");
  const [log] = await query<any>(`SELECT actor FROM audit_log WHERE action = 'approval.approve' ORDER BY id DESC LIMIT 1`);
  assert.equal(log.actor, "owner:111 (dashboard)");

  const set = await app.inject({
    method: "PATCH",
    url: "/api/settings",
    headers: { cookie, host: "hq.example.com", origin: "https://hq.example.com" },
    payload: { health_weights: "not json" },
  });
  assert.equal(set.statusCode, 400);
  const page = await app.inject({ url: "/app/" });
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /Nyla HQ/);
  await app.close();
});

test("total daily AI budget stops every agent once reached", { skip }, async () => {
  const { budgetFor } = await import("../src/usage.js");
  await query(`DELETE FROM llm_usage`);
  await query(`INSERT INTO llm_usage (agent, provider, cost_cents) VALUES ('nova', 'anthropic', 150)`);
  let b = await budgetFor("luna");
  assert.equal(b.globalCapCents, 200);
  assert.equal(b.blocked, false, "under the $2 total");
  await query(`INSERT INTO llm_usage (agent, provider, cost_cents) VALUES ('ruby', 'xai', 60)`);
  b = await budgetFor("luna");
  assert.equal(b.globalBlocked, true);
  assert.equal(b.blocked, true, "luna spent nothing but the total is used up");
  await query(`UPDATE settings SET value = '5' WHERE key = 'global_daily_cap_usd'`);
  assert.equal((await budgetFor("luna")).blocked, false, "owner raised it");
});
