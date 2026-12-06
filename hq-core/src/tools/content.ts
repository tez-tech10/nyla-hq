import { z } from "zod";
import { query } from "../db.js";
import { twitter } from "../twitter.js";
import { createApproval } from "../approvals.js";
import { kickWorker } from "../reports.js";
import { optionalDate, updateSet, type ToolSet } from "./common.js";

/** What Leo can ask leo-render to do. All optional except where noted. */
export const editPlanSchema = z.object({
  aspect: z.enum(["original", "9:16", "16:9", "1:1", "4:5"]).default("original"),
  keep: z
    .array(z.object({ start: z.number().min(0), end: z.number().min(0) }))
    .optional()
    .describe("Segments to keep, in seconds, in order. Omit to keep the whole video."),
  remove_silences: z.boolean().default(false).describe("Cut pauses longer than silence_min_sec"),
  silence_min_sec: z.number().min(0.3).max(5).default(0.8),
  subtitles: z.enum(["none", "burned", "srt"]).default("burned"),
  subtitle_style: z.enum(["clean", "bold"]).default("bold"),
  title_text: z.string().max(120).optional().describe("Big text shown for the first 3 seconds"),
  outro_text: z.string().max(120).optional().describe("Text shown for the last 3 seconds"),
  loudness: z.boolean().default(true).describe("Normalise audio loudness"),
  max_duration_sec: z.number().min(5).max(7200).optional(),
  transcribe_only: z.boolean().default(false).describe("Just transcribe, no render"),
});

export const contentTools: ToolSet = {
  // ── Maya: content library ───────────────────────────────────────────
  hq_content_log: {
    description: "Record what happened to a vault item: tags, status (unused/scheduled/used/retired), used for what, price, notes.",
    input: {
      id: z.string().describe("OnlyMonster media id, or your own id for items outside the vault"),
      om_account_id: z.string().optional(),
      folder: z.string().max(120).optional(),
      media_type: z.enum(["photo", "video", "audio", "gif", "set"]).optional(),
      title: z.string().max(200).optional(),
      tags: z.array(z.string().max(40)).max(20).optional(),
      status: z.enum(["unused", "scheduled", "used", "retired"]).optional(),
      used_for: z.string().max(80).optional(),
      price_usd: z.number().min(0).max(10000).optional(),
      notes: z.string().max(1000).optional(),
    },
    run: async (a) => {
      const [row] = await query(
        `INSERT INTO content_items (id, om_account_id, folder, media_type, title, tags, status, used_for, price_cents, used_at, notes, updated_at)
         VALUES ($1,$2,$3,$4,$5,COALESCE($6,'{}'::text[]),COALESCE($7,'unused'),$8,$9, CASE WHEN $7 = 'used' THEN now() END, $10, now())
         ON CONFLICT (id) DO UPDATE SET
           om_account_id = COALESCE(EXCLUDED.om_account_id, content_items.om_account_id),
           folder = COALESCE(EXCLUDED.folder, content_items.folder),
           media_type = COALESCE(EXCLUDED.media_type, content_items.media_type),
           title = COALESCE(EXCLUDED.title, content_items.title),
           tags = CASE WHEN $6 IS NULL THEN content_items.tags ELSE EXCLUDED.tags END,
           status = COALESCE($7, content_items.status),
           used_for = COALESCE(EXCLUDED.used_for, content_items.used_for),
           price_cents = COALESCE(EXCLUDED.price_cents, content_items.price_cents),
           used_at = CASE WHEN $7 = 'used' AND content_items.status <> 'used' THEN now() ELSE content_items.used_at END,
           notes = COALESCE(EXCLUDED.notes, content_items.notes),
           updated_at = now()
         RETURNING *`,
        [
          a.id,
          a.om_account_id ?? null,
          a.folder ?? null,
          a.media_type ?? null,
          a.title ?? null,
          a.tags ?? null,
          a.status ?? null,
          a.used_for ?? null,
          a.price_usd != null ? Math.round(a.price_usd * 100) : null,
          a.notes ?? null,
        ],
      );
      return row;
    },
  },
  hq_content_overview: {
    description: "Content library overview: counts by status and folder, oldest unused items, top tags, what sold at which price.",
    input: { om_account_id: z.string().optional() },
    run: async ({ om_account_id }) => {
      const acc = om_account_id ?? null;
      return {
        by_status: await query(
          `SELECT status, COUNT(*)::int AS n FROM content_items WHERE ($1::text IS NULL OR om_account_id = $1) GROUP BY status`,
          [acc],
        ),
        by_folder: await query(
          `SELECT folder, COUNT(*) FILTER (WHERE status = 'unused')::int AS unused, COUNT(*) FILTER (WHERE status = 'used')::int AS used
             FROM content_items WHERE ($1::text IS NULL OR om_account_id = $1) GROUP BY folder ORDER BY unused DESC LIMIT 30`,
          [acc],
        ),
        oldest_unused: await query(
          `SELECT id, folder, title, tags, updated_at FROM content_items
            WHERE status = 'unused' AND ($1::text IS NULL OR om_account_id = $1) ORDER BY updated_at LIMIT 15`,
          [acc],
        ),
        top_tags: await query(
          `SELECT tag, COUNT(*)::int AS n FROM content_items, unnest(tags) AS tag
            WHERE ($1::text IS NULL OR om_account_id = $1) GROUP BY tag ORDER BY n DESC LIMIT 20`,
          [acc],
        ),
        prices_used: await query(
          `SELECT used_for, COUNT(*)::int AS n, ROUND(AVG(price_cents) / 100.0, 2) AS avg_price_usd
             FROM content_items WHERE status = 'used' AND price_cents IS NOT NULL AND ($1::text IS NULL OR om_account_id = $1)
            GROUP BY used_for`,
          [acc],
        ),
      };
    },
  },

  // ── Nova: research ──────────────────────────────────────────────────
  tw_search: {
    description:
      "Search X with advanced-search syntax via twitterapi.io, e.g. '\"onlyfans\" min_faves:1000 since:2026-12-01 lang:en'. Top or Latest. Up to 3 pages of 20.",
    input: { query: z.string().min(2).max(300), type: z.enum(["Top", "Latest"]).default("Top"), pages: z.number().int().min(1).max(3).default(1) },
    run: ({ query: q, type, pages }) => twitter.search(q, type, pages),
  },
  tw_user: {
    description: "An X account's profile: followers, following, bio, verified.",
    input: { user_name: z.string().min(1).max(50).describe("Without @") },
    run: ({ user_name }) => twitter.user(user_name.replace(/^@/, "")),
  },
  tw_user_tweets: {
    description: "An X account's latest tweets with likes, retweets, replies and views.",
    input: { user_name: z.string().min(1).max(50) },
    run: ({ user_name }) => twitter.userTweets(user_name.replace(/^@/, "")),
  },
  hq_research_save: {
    description: "Save a trend, competitor note, format, story or idea so Ruby, Jade and Victor can use it.",
    input: {
      kind: z.enum(["trend", "competitor", "format", "story", "idea"]),
      title: z.string().min(3).max(200),
      summary: z.string().max(2000).optional(),
      url: z.string().max(500).optional(),
      score: z.number().int().min(0).max(100).optional().describe("How promising, 0-100"),
    },
    run: async (a, ctx) => {
      const [row] = await query(
        `INSERT INTO research_items (kind, title, summary, url, score, created_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
        [a.kind, a.title, a.summary ?? null, a.url ?? null, a.score ?? null, ctx.agent],
      );
      return row;
    },
  },
  hq_research_list: {
    description: "Saved research, newest and highest scored first.",
    input: { kind: z.enum(["trend", "competitor", "format", "story", "idea"]).optional(), days: z.number().int().min(1).max(365).default(14) },
    run: ({ kind, days }) =>
      query(
        `SELECT id, kind, title, summary, url, score, created_by, created_at FROM research_items
          WHERE ($1::text IS NULL OR kind = $1) AND created_at >= now() - ($2 || ' days')::interval
          ORDER BY score DESC NULLS LAST, created_at DESC LIMIT 50`,
        [kind ?? null, String(days)],
      ),
  },

  // ── Ruby: briefs ────────────────────────────────────────────────────
  hq_brief_create: {
    description: "Create a creative brief (concept, hook, script, shots) that Leo or Nyla can work from.",
    input: {
      title: z.string().min(3).max(200),
      format: z.string().max(40).optional().describe("reel, short, long video, thumbnail, ad, graphic"),
      goal: z.string().max(500).optional(),
      hook: z.string().max(500).optional(),
      script: z.string().max(8000).optional(),
      shots: z.string().max(4000).optional(),
      notes: z.string().max(2000).optional(),
    },
    run: async (a, ctx) => {
      const [row] = await query(
        `INSERT INTO briefs (title, format, goal, hook, script, shots, notes, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
        [a.title, a.format ?? null, a.goal ?? null, a.hook ?? null, a.script ?? null, a.shots ?? null, a.notes ?? null, ctx.agent],
      );
      return row;
    },
  },
  hq_brief_update: {
    description: "Update a brief or its status (draft, approved, in_edit, done, dropped).",
    input: {
      id: z.coerce.number().int(),
      status: z.enum(["draft", "approved", "in_edit", "done", "dropped"]).optional(),
      hook: z.string().max(500).optional(),
      script: z.string().max(8000).optional(),
      shots: z.string().max(4000).optional(),
      notes: z.string().max(2000).optional(),
    },
    run: async (a) => {
      const set = updateSet(a, ["status", "hook", "script", "shots", "notes"]);
      if (!set.any) return { error: "nothing to update" };
      const [row] = await query(`UPDATE briefs SET ${set.sql}, updated_at = now() WHERE id = $1 RETURNING *`, [a.id, ...set.values]);
      return row ?? { error: "not found" };
    },
  },
  hq_brief_list: {
    description: "Briefs, newest first (filter by status). Pass id to get one brief in full.",
    input: { id: z.coerce.number().int().optional(), status: z.string().optional() },
    run: ({ id, status }) =>
      id
        ? query(`SELECT * FROM briefs WHERE id = $1`, [id])
        : query(
            `SELECT id, title, format, goal, hook, status, created_by, updated_at FROM briefs
              WHERE ($1::text IS NULL OR status = $1) ORDER BY updated_at DESC LIMIT 30`,
            [status ?? null],
          ),
  },

  // ── Leo: video jobs (leo-render does the work) ──────────────────────
  hq_video_job_create: {
    description:
      "Queue a video edit on leo-render. source_url must be a direct download link (Google Drive share links and Dropbox links are converted automatically). Returns the job id; check progress with hq_video_job_status.",
    input: { source_url: z.string().url(), brief_id: z.coerce.number().int().optional(), plan: editPlanSchema },
    run: async ({ source_url, brief_id, plan }, ctx) => {
      const parsed = editPlanSchema.parse(plan ?? {});
      const [row] = await query(
        `INSERT INTO video_jobs (source_url, brief_id, plan, created_by) VALUES ($1,$2,$3,$4) RETURNING id, status, created_at`,
        [source_url, brief_id ?? null, JSON.stringify(parsed), ctx.agent],
      );
      if (brief_id) await query(`UPDATE briefs SET status = 'in_edit', updated_at = now() WHERE id = $1 AND status IN ('draft','approved')`, [brief_id]);
      void kickWorker(); // wake leo-render now instead of waiting for the next check
      return { job_id: row.id, status: row.status, note: "Queued. Rendering long videos can take a while; check back with hq_video_job_status." };
    },
  },
  hq_video_job_status: {
    description: "Status of a video job (or the latest 10): progress, preview and final links, transcript excerpt, error.",
    input: { job_id: z.coerce.number().int().optional(), include_transcript: z.boolean().default(false) },
    run: async ({ job_id, include_transcript }) => {
      if (!job_id) {
        return query(`SELECT id, status, progress, preview_url, output_url, error, created_at FROM video_jobs ORDER BY created_at DESC LIMIT 10`);
      }
      const [row] = await query<any>(`SELECT * FROM video_jobs WHERE id = $1`, [job_id]);
      if (!row) return { error: "not found" };
      if (!include_transcript && row.transcript) {
        const segs = (row.transcript.segments ?? []) as Array<{ start: number; end: number; text: string }>;
        row.transcript = { duration: row.transcript.duration, segments: segs.length, preview: segs.slice(0, 20) };
      }
      return row;
    },
  },

  // ── Luna: content calendar ──────────────────────────────────────────
  hq_calendar_add: {
    description: "Add a post to the content calendar (as a draft).",
    input: {
      platform: z.enum(["x", "instagram", "tiktok", "reddit", "telegram", "onlyfans", "fansly", "other"]),
      scheduled_at: z.string().describe("ISO date-time"),
      caption: z.string().min(1).max(4000),
      media: z.string().max(1000).optional().describe("Link(s) or vault id(s)"),
      hashtags: z.string().max(500).optional(),
      notes: z.string().max(1000).optional(),
    },
    run: async (a, ctx) => {
      const [row] = await query(
        `INSERT INTO calendar_posts (platform, scheduled_at, caption, media, hashtags, notes, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
        [a.platform, a.scheduled_at, a.caption, a.media ?? null, a.hashtags ?? null, a.notes ?? null, ctx.agent],
      );
      return row;
    },
  },
  hq_calendar_submit: {
    description: "Ask Nyla to approve a calendar post (after Audrey reviewed it). Creates the approval and marks the post awaiting_approval.",
    input: { id: z.coerce.number().int() },
    run: async ({ id }, ctx) => {
      const [post] = await query<any>(`SELECT * FROM calendar_posts WHERE id = $1`, [id]);
      if (!post) return { error: "not found" };
      const approval = await createApproval(
        ctx.agent,
        "manual",
        `Publish on ${post.platform} at ${new Date(post.scheduled_at).toISOString().slice(0, 16).replace("T", " ")} UTC: "${String(post.caption).slice(0, 300)}"`,
        { calendar_post_id: id, platform: post.platform, caption: post.caption, media: post.media, hashtags: post.hashtags },
      );
      await query(`UPDATE calendar_posts SET status = 'awaiting_approval', approval_id = $2, updated_at = now() WHERE id = $1`, [id, approval.id]);
      return { approval_id: approval.id, status: "awaiting_approval" };
    },
  },
  hq_calendar_update: {
    description: "Update a calendar post: caption, time, status (posted with post_url, failed, cancelled).",
    input: {
      id: z.coerce.number().int(),
      scheduled_at: optionalDate,
      caption: z.string().max(4000).optional(),
      status: z.enum(["draft", "approved", "posted", "failed", "cancelled"]).optional(),
      post_url: z.string().max(500).optional(),
      notes: z.string().max(1000).optional(),
    },
    run: async (a) => {
      if (a.status === "posted") {
        const [p] = await query<{ status: string; approval_status: string | null }>(
          `SELECT c.status, ap.status AS approval_status FROM calendar_posts c LEFT JOIN approvals ap ON ap.id = c.approval_id WHERE c.id = $1`,
          [a.id],
        );
        if (!p || !["approved", "executed"].includes(p.approval_status ?? "")) {
          return { error: "This post has no approved approval. Submit it with hq_calendar_submit first." };
        }
      }
      const set = updateSet(a, ["scheduled_at", "caption", "status", "post_url", "notes"]);
      if (!set.any) return { error: "nothing to update" };
      const [row] = await query(`UPDATE calendar_posts SET ${set.sql}, updated_at = now() WHERE id = $1 RETURNING *`, [a.id, ...set.values]);
      return row ?? { error: "not found" };
    },
  },
  hq_calendar_list: {
    description: "Calendar posts in the next N days (or past N days with days negative), with approval status.",
    input: { days: z.number().int().min(-60).max(60).default(7), platform: z.string().optional() },
    run: ({ days, platform }) =>
      query(
        `SELECT c.id, c.platform, c.scheduled_at, c.caption, c.media, c.hashtags, c.status, c.post_url, c.approval_id, ap.status AS approval_status
           FROM calendar_posts c LEFT JOIN approvals ap ON ap.id = c.approval_id
          WHERE c.scheduled_at BETWEEN LEAST(now(), now() + ($1 || ' days')::interval) AND GREATEST(now(), now() + ($1 || ' days')::interval)
            AND ($2::text IS NULL OR c.platform = $2)
          ORDER BY c.scheduled_at`,
        [String(days), platform ?? null],
      ),
  },
};
