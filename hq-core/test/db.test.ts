/**
 * Runs the migrations and every database-backed tool against a real Postgres.
 * Skipped unless TEST_DATABASE_URL points at an empty, throwaway database.
 *   TEST_DATABASE_URL=postgres://postgres@/nyla_it?host=/tmp&port=5433 npm test
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { z } from "zod";

const url = process.env.TEST_DATABASE_URL;
const skip = !url && "set TEST_DATABASE_URL to run database tests";

if (url) process.env.DATABASE_URL = url;
process.env.HQ_SHARED_SECRET ??= "s3cret";
process.env.NYLA_TG_ID ??= "111";
process.env.ADMIN_TG_ID ??= "222";
process.env.HQ_TIMEZONE = "UTC";
process.env.AGENTS_FILE ??= resolve(import.meta.dirname, "../../agents.json");

const { migrate, pool, query } = await import("../src/db.js");
const { TOOLS } = await import("../src/tools/index.js");
const { refreshFanTotals, rebuildSegments } = await import("../src/sync.js");
const { reviewedSincePosted, markPosted, markCardUpdated } = await import("../src/approvals.js");

const call = (name: string, args: Record<string, unknown> = {}, agent = "atlas") => {
  const t = TOOLS[name];
  assert.ok(t, `tool ${name}`);
  // Apply zod defaults the way the MCP server does.
  return t.run(z.object(t.input).parse(args), { agent }) as Promise<any>;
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
