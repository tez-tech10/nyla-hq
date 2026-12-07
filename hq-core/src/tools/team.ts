import { z } from "zod";
import { query } from "../db.js";
import { rerank } from "../ranking.js";
import { notify } from "../guard.js";
import { mentionFor } from "../agents.js";
import { SCENARIOS, scenarioByKey } from "../data/scenarios.js";
import { PLAYBOOK_V1 } from "../data/playbook.js";
import { optionalDate, updateSet, type ToolSet } from "./common.js";

const tgUser = {
  telegram_user_id: z.string().describe("Telegram numeric user id of the chatter, from the [name|id] tag"),
  name: z.string().min(1).max(80),
};

export const teamTools: ToolSet = {
  // ── Staff and creators (Mia, Penny) ─────────────────────────────────
  hq_staff_list: {
    description: "List staff (chatters, managers) with role, status and Telegram id.",
    input: { role: z.enum(["chatter", "manager", "other"]).optional() },
    run: ({ role }) =>
      query(
        `SELECT id, name, role, telegram_user_id, om_member_id, status, joined_at, notes FROM staff
          WHERE ($1::text IS NULL OR role = $1) ORDER BY name`,
        [role ?? null],
      ),
  },
  hq_staff_upsert: {
    description: "Create or update a staff member (matched by id, else by telegram_user_id).",
    input: {
      id: z.coerce.number().int().optional(),
      name: z.string().min(1).max(80),
      role: z.enum(["chatter", "manager", "other"]).default("chatter"),
      telegram_user_id: z.string().optional(),
      om_member_id: z.string().optional().describe("OnlyMonster team member id, from om_members"),
      workspaces: z.array(z.string()).max(30).optional().describe("Creators this person works on; leave out for all"),
      status: z.enum(["active", "paused", "left"]).default("active"),
      joined_at: z.string().optional().describe("YYYY-MM-DD"),
      notes: z.string().max(1000).optional(),
    },
    run: async (a) => {
      if (a.id) {
        const [row] = await query(
          `UPDATE staff SET name=$2, role=$3, telegram_user_id=COALESCE($4, telegram_user_id), status=$5,
                  joined_at=COALESCE($6::date, joined_at), notes=COALESCE($7, notes), om_member_id=COALESCE($8, om_member_id),
                  workspaces=COALESCE($9, workspaces), updated_at=now()
            WHERE id=$1 RETURNING *`,
          [a.id, a.name, a.role, a.telegram_user_id ?? null, a.status, a.joined_at ?? null, a.notes ?? null, a.om_member_id ?? null, a.workspaces ?? null],
        );
        return row ?? { error: "not found" };
      }
      const [row] = await query(
        `INSERT INTO staff (name, role, telegram_user_id, status, joined_at, notes, om_member_id, workspaces) VALUES ($1,$2,$3,$4,$5::date,$6,$7,$8)
         ON CONFLICT (telegram_user_id) DO UPDATE SET name=EXCLUDED.name, role=EXCLUDED.role, status=EXCLUDED.status,
           joined_at=COALESCE(EXCLUDED.joined_at, staff.joined_at), notes=COALESCE(EXCLUDED.notes, staff.notes),
           om_member_id=COALESCE(EXCLUDED.om_member_id, staff.om_member_id), updated_at=now()
         RETURNING *`,
        [a.name, a.role, a.telegram_user_id ?? null, a.status, a.joined_at ?? null, a.notes ?? null, a.om_member_id ?? null, a.workspaces ?? null],
      );
      return row;
    },
  },
  hq_creators_list: {
    description: "List creators managed by Nyla HQ.",
    input: {},
    run: () => query(`SELECT id, display_name, status, notes FROM creators ORDER BY display_name`),
  },
  hq_creators_upsert: {
    description: "Create or update a creator record.",
    input: {
      id: z.coerce.number().int().optional(),
      display_name: z.string().min(1).max(120),
      status: z.enum(["active", "paused", "left"]).default("active"),
      notes: z.string().max(2000).optional(),
    },
    run: async (a) => {
      if (a.id) {
        const [row] = await query(
          `UPDATE creators SET display_name=$2, status=$3, notes=COALESCE($4, notes), updated_at=now() WHERE id=$1 RETURNING *`,
          [a.id, a.display_name, a.status, a.notes ?? null],
        );
        return row ?? { error: "not found" };
      }
      const [row] = await query(`INSERT INTO creators (display_name, status, notes) VALUES ($1,$2,$3) RETURNING *`, [
        a.display_name,
        a.status,
        a.notes ?? null,
      ]);
      return row;
    },
  },

  // ── Tasks and deadlines (Mia, Atlas) ────────────────────────────────
  hq_task_create: {
    description: "Create a task or deadline for a person or agent.",
    input: {
      title: z.string().min(3).max(200),
      details: z.string().max(2000).optional(),
      owner: z.string().max(80).optional(),
      creator: z.string().max(80).optional().describe("Which creator it is for, if any"),
      due_at: optionalDate,
      kind: z.enum(["security", "compliance", "deadline", "revenue", "growth", "routine"]).default("routine"),
      hard_deadline: z.boolean().default(false).describe("true if missing the date has real consequences (filing, contract, platform deadline)"),
      revenue_potential_usd: z.number().min(0).max(10_000_000).optional().describe("Your estimate; used for ranking only"),
      risk: z.number().int().min(0).max(3).default(0).describe("0 none … 3 serious financial, legal or account risk"),
      time_saved_hours: z.number().min(0).max(1000).optional(),
      depends_on: z.array(z.coerce.number().int()).max(20).default([]),
      recurring: z.boolean().default(false),
    },
    run: async (a, ctx) => {
      const [row] = await query<{ id: string }>(
        `INSERT INTO tasks (title, details, owner, creator, due_at, created_by, kind, hard_deadline, revenue_potential_usd, risk, time_saved_hours, depends_on, recurring)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
        [a.title, a.details ?? null, a.owner ?? null, a.creator ?? null, a.due_at ?? null, ctx.agent, a.kind, a.hard_deadline, a.revenue_potential_usd ?? null, a.risk, a.time_saved_hours ?? null, a.depends_on, a.recurring],
      );
      await rerank(ctx.agent, [row!.id]);
      const [ranked] = await query(`SELECT * FROM tasks WHERE id = $1`, [row!.id]);
      return ranked;
    },
  },
  hq_task_update: {
    description: "Update a task: mark done or cancelled, change owner, due date or details.",
    input: {
      id: z.coerce.number().int(),
      status: z.enum(["open", "done", "cancelled"]).optional(),
      owner: z.string().max(80).optional(),
      due_at: optionalDate,
      details: z.string().max(2000).optional(),
      kind: z.enum(["security", "compliance", "deadline", "revenue", "growth", "routine"]).optional(),
      revenue_potential_usd: z.number().min(0).max(10_000_000).optional(),
      risk: z.number().int().min(0).max(3).optional(),
      depends_on: z.array(z.coerce.number().int()).max(20).optional(),
    },
    run: async (a, ctx) => {
      const set = updateSet(a, ["status", "owner", "due_at", "details", "kind", "revenue_potential_usd", "risk", "depends_on"]);
      if (!set.any) return { error: "nothing to update" };
      const [row] = await query<{ id: string }>(`UPDATE tasks SET ${set.sql}, updated_at = now() WHERE id = $1 RETURNING *`, [a.id, ...set.values]);
      if (!row) return { error: "not found" };
      await rerank(ctx.agent, [row.id]);
      return (await query(`SELECT * FROM tasks WHERE id = $1`, [row.id]))[0];
    },
  },
  hq_tasks_list: {
    allWorkspaces: true,
    description: "Open tasks, overdue first, then by due date. due_within_days limits to tasks due soon.",
    input: { owner: z.string().optional(), due_within_days: z.number().int().min(0).max(90).optional(), include_done: z.boolean().default(false) },
    run: ({ owner, due_within_days, include_done }) =>
      query(
        `SELECT id, title, details, owner, creator, due_at, status, created_by, priority, priority_reason,
                (due_at IS NOT NULL AND due_at < now() AND status = 'open') AS overdue
           FROM tasks
          WHERE ($1::text IS NULL OR owner ILIKE $1)
            AND ($2::int IS NULL OR due_at <= now() + ($2 || ' days')::interval)
            AND ($3 OR status = 'open')
          ORDER BY priority DESC, overdue DESC, due_at NULLS LAST LIMIT 100`,
        [owner ?? null, due_within_days ?? null, include_done],
      ),
  },

  // ── Chatter Room (write-only for chatters) ──────────────────────────
  hq_check_in: {
    description: "Start a shift for a chatter. Closes any shift they left open.",
    input: tgUser,
    run: async ({ telegram_user_id, name }) => {
      await query(`UPDATE shifts SET ended_at = now() WHERE telegram_user_id = $1 AND ended_at IS NULL`, [telegram_user_id]);
      const [row] = await query(
        `INSERT INTO shifts (staff_id, telegram_user_id, name)
         VALUES ((SELECT id FROM staff WHERE telegram_user_id = $1), $1, $2) RETURNING id, started_at`,
        [telegram_user_id, name],
      );
      return { shift_id: row.id, started_at: row.started_at };
    },
  },
  hq_check_out: {
    description: "End a chatter's open shift.",
    input: tgUser,
    run: async ({ telegram_user_id }) => {
      const [row] = await query(
        `UPDATE shifts SET ended_at = now() WHERE telegram_user_id = $1 AND ended_at IS NULL
         RETURNING id, started_at, ended_at, ROUND(EXTRACT(EPOCH FROM (ended_at - started_at)) / 3600.0, 2) AS hours`,
        [telegram_user_id],
      );
      return row ?? { note: "No open shift found." };
    },
  },
  hq_handover_write: {
    description: "Save a handover note from a chatter (which creator, key fans or open sales, anything urgent).",
    input: { ...tgUser, creator: z.string().max(80).optional(), note: z.string().min(3).max(4000) },
    run: async ({ telegram_user_id, name, creator, note }) => {
      const [row] = await query(
        `INSERT INTO handovers (staff_id, shift_id, telegram_user_id, name, creator, note)
         VALUES ((SELECT id FROM staff WHERE telegram_user_id = $1),
                 (SELECT id FROM shifts WHERE telegram_user_id = $1 ORDER BY started_at DESC LIMIT 1),
                 $1, $2, $3, $4)
         RETURNING id, created_at`,
        [telegram_user_id, name, creator ?? null, note],
      );
      return { handover_id: row.id, saved_at: row.created_at };
    },
  },
  hq_handovers_recent: {
    description: "The latest handover notes (newest first).",
    input: { limit: z.number().int().min(1).max(30).default(5) },
    run: ({ limit }) => query(`SELECT name, creator, note, created_at FROM handovers ORDER BY created_at DESC LIMIT $1`, [limit]),
  },
  hq_shifts_recent: {
    description: "Shifts in the last N days with hours worked, plus who is on shift right now.",
    input: { days: z.number().int().min(1).max(31).default(1) },
    run: async ({ days }) => ({
      on_shift_now: await query(`SELECT name, started_at FROM shifts WHERE ended_at IS NULL ORDER BY started_at`),
      shifts: await query(
        `SELECT name, telegram_user_id, started_at, ended_at,
                ROUND(EXTRACT(EPOCH FROM (COALESCE(ended_at, now()) - started_at)) / 3600.0, 2) AS hours,
                ended_at IS NULL AS still_open
           FROM shifts WHERE started_at >= now() - ($1 || ' days')::interval ORDER BY started_at DESC`,
        [String(days)],
      ),
    }),
  },

  // ── Recruitment (Sophie) ────────────────────────────────────────────
  hq_recruit_add: {
    description: "Add a creator, chatter or staff candidate to the pipeline (updates if the handle already exists).",
    input: {
      kind: z.enum(["creator", "chatter", "staff"]),
      name: z.string().min(1).max(120),
      handle: z.string().max(120).optional(),
      platform: z.string().max(40).optional(),
      contact: z.string().max(200).optional(),
      source: z.string().max(80).optional(),
      followers: z.number().int().min(0).optional(),
      score: z.number().int().min(0).max(100).optional(),
      notes: z.string().max(2000).optional(),
    },
    run: async (a) => {
      const [row] = await query(
        `INSERT INTO recruit_leads (kind, name, handle, platform, contact, source, followers, score, notes)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         ON CONFLICT (workspace_id, kind, handle) DO UPDATE SET name = EXCLUDED.name, platform = COALESCE(EXCLUDED.platform, recruit_leads.platform),
           contact = COALESCE(EXCLUDED.contact, recruit_leads.contact), followers = COALESCE(EXCLUDED.followers, recruit_leads.followers),
           score = COALESCE(EXCLUDED.score, recruit_leads.score), notes = COALESCE(EXCLUDED.notes, recruit_leads.notes), updated_at = now()
         RETURNING *`,
        [a.kind, a.name, a.handle ?? null, a.platform ?? null, a.contact ?? null, a.source ?? null, a.followers ?? null, a.score ?? null, a.notes ?? null],
      );
      return row;
    },
  },
  hq_recruit_update: {
    description: "Move a candidate through the pipeline or update notes and next step.",
    input: {
      id: z.coerce.number().int(),
      stage: z.enum(["new", "qualified", "contacted", "replied", "interview", "assessment", "offer", "signed", "rejected"]).optional(),
      score: z.number().int().min(0).max(100).optional(),
      next_step_at: optionalDate,
      notes: z.string().max(2000).optional(),
    },
    run: async (a) => {
      const set = updateSet(a, ["stage", "score", "next_step_at", "notes"]);
      if (!set.any) return { error: "nothing to update" };
      const [row] = await query(`UPDATE recruit_leads SET ${set.sql}, updated_at = now() WHERE id = $1 RETURNING *`, [a.id, ...set.values]);
      return row ?? { error: "not found" };
    },
  },
  hq_recruit_list: {
    description: "The recruitment pipeline: counts per stage plus candidates (filter by kind/stage).",
    input: {
      kind: z.enum(["creator", "chatter", "staff"]).optional(),
      stage: z.string().optional(),
      limit: z.number().int().min(1).max(100).default(30),
    },
    run: async ({ kind, stage, limit }) => ({
      by_stage: await query(
        `SELECT kind, stage, COUNT(*)::int AS n FROM recruit_leads GROUP BY kind, stage ORDER BY kind, stage`,
      ),
      candidates: await query(
        `SELECT id, kind, name, handle, platform, followers, stage, score, next_step_at, notes FROM recruit_leads
          WHERE ($1::text IS NULL OR kind = $1) AND ($2::text IS NULL OR stage = $2)
          ORDER BY next_step_at NULLS LAST, updated_at DESC LIMIT $3`,
        [kind ?? null, stage ?? null, limit],
      ),
    }),
  },

  // ── Cara Academy ────────────────────────────────────────────────────
  hq_training_scenario: {
    description:
      "A fan type to play in a practice chat (random if no key): how that fan behaves and how a good chatter should handle him. Play the fan using 'signals'; grade with 'handle' and the playbook.",
    input: { key: z.enum(SCENARIOS.map((s) => s.key) as [string, ...string[]]).optional() },
    run: async ({ key }) => {
      const sc = key ? scenarioByKey(key) : SCENARIOS[Math.floor(Math.random() * SCENARIOS.length)]!;
      return {
        ...sc,
        how_to_play:
          "You are an adult male fan texting the creator. Stay in character: short, casual, realistic typing; sometimes ignore questions, change topic or push back. Never claim to be under 18. Never use a real fan's name or real chats.",
        all_types: SCENARIOS.map((s) => `${s.key}: ${s.name}`),
      };
    },
  },
  hq_training_playbook: {
    description: "The chat playbook (relationship first, stages, selling rules, examples) used to grade practice chats.",
    input: {},
    run: async () => ({ playbook: PLAYBOOK_V1 }),
  },
  hq_training_record: {
    description:
      "Record a practice or assessment result. Score each skill 0-100 (communication, professionalism, grammar, product knowledge, boundaries, customer service); the overall score sets the band: " +
      "excellent (pass, recorded), pass (feedback), retrain (targeted training + reassessment assigned), fail (management notified, training assigned, human review flagged). Repeated failure is escalated to Atlas. Never decides employment.",
    input: {
      ...tgUser,
      kind: z.enum(["practice", "assessment"]),
      scenario: z.string().max(40).optional(),
      score: z.number().int().min(0).max(100),
      skills: z
        .object({
          communication: z.number().int().min(0).max(100),
          professionalism: z.number().int().min(0).max(100),
          grammar: z.number().int().min(0).max(100),
          product_knowledge: z.number().int().min(0).max(100),
          boundaries: z.number().int().min(0).max(100),
          customer_service: z.number().int().min(0).max(100),
        })
        .partial()
        .optional(),
      strengths: z.string().max(1000).optional(),
      improvements: z.string().max(1000).optional(),
    },
    run: async (a, ctx) => {
      const th = Object.fromEntries(
        (await query<{ key: string; value: string }>(`SELECT key, value FROM settings WHERE key LIKE 'cara_%'`)).map((r) => [r.key, Number(r.value)]),
      );
      const excellent = th.cara_band_excellent ?? 90;
      const pass = th.cara_band_pass ?? 80;
      const retrain = th.cara_band_retrain ?? 60;
      const band = a.score >= excellent ? "excellent" : a.score >= pass ? "pass" : a.score >= retrain ? "retrain" : "fail";
      const action = {
        excellent: "Passed and recorded.",
        pass: "Passed. Give the feedback and recommended improvements.",
        retrain: "Targeted training assigned; reassessment due in 7 days.",
        fail: "Failed. Management notified, further training assigned, flagged for human review.",
      }[band];
      const [row] = await query<{ id: string }>(
        `INSERT INTO training_sessions (telegram_user_id, name, kind, scenario, score, strengths, improvements, refresher_assigned, band, action, skills)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
        [a.telegram_user_id, a.name, a.kind, a.scenario ?? null, a.score, a.strengths ?? null, a.improvements ?? null, band === "retrain" || band === "fail", band, action, a.skills ? JSON.stringify(a.skills) : null],
      );
      if (band === "retrain" || band === "fail") {
        await query(
          `INSERT INTO tasks (title, details, owner, due_at, created_by) VALUES ($1,$2,'cara', now() + interval '7 days', $3)`,
          [`Reassess ${a.name} (${a.telegram_user_id})`, `Scored ${a.score} (${band}). Focus: ${a.improvements ?? "see last session"}`, ctx.agent],
        );
      }
      let escalated = false;
      if (band === "fail") {
        await notify("team", `Cara Academy: ${a.name} scored ${a.score}/100 (${a.kind}) and failed. Further training assigned; flagged for human review. No employment decision is made by agents.`);
        const [{ n }] = await query<{ n: number }>(
          `SELECT COUNT(*)::int AS n FROM training_sessions WHERE telegram_user_id = $1 AND band = 'fail'
             AND created_at > now() - (($2)::int || ' days')::interval`,
          [a.telegram_user_id, th.cara_repeat_fail_days ?? 30],
        );
        if (n >= (th.cara_repeat_fail_count ?? 2)) {
          escalated = true;
          await notify(
            "exec",
            `${mentionFor("atlas")} ${a.name} has failed Cara's assessment ${n} times in ${th.cara_repeat_fail_days ?? 30} days. Management decision needed (training plan, shifts). Agents do not dismiss anyone.`,
            { priority: "urgent", dedupeKey: `cara-repeat:${a.telegram_user_id}:${new Date().toISOString().slice(0, 10)}` },
          );
        }
      }
      return { saved: true, id: row.id, band, action, escalated_to_atlas: escalated };
    },
  },
  hq_training_history: {
    description: "One chatter's own training history (scores, bands, what to improve), to see whether they are improving. Never share it with other chatters.",
    input: { telegram_user_id: z.string() },
    run: ({ telegram_user_id }) =>
      query(
        `SELECT created_at, kind, scenario, score, band, skills, improvements FROM training_sessions
          WHERE telegram_user_id = $1 ORDER BY created_at DESC LIMIT 20`,
        [telegram_user_id],
      ),
  },
};
