import { z } from "zod";
import { asAdmin, query } from "../db.js";
import { createApproval } from "../approvals.js";
import { type ToolSet } from "./common.js";

const wsId = z.string().regex(/^[a-z0-9][a-z0-9-]{1,40}$/, "lowercase letters, digits and dashes");

/**
 * Creator intelligence profile (SYS-04). Free-form but these keys are the agreed schema; agents read
 * it before working for a workspace. Every change is versioned with who, when, source and approval.
 */
export const profileSchema = z
  .object({
    identity: z.string().max(1000).optional().describe("Who they are, public name, niche"),
    brand: z.string().max(2000).optional().describe("Look, colours, fonts, references"),
    tone: z.string().max(1000).optional().describe("How captions and messages should sound"),
    audience: z.string().max(1000).optional(),
    boundaries: z.string().max(2000).optional().describe("What they never do or want suggested; privacy rules"),
    preferences: z.string().max(2000).optional(),
    best_content: z.string().max(2000).optional(),
    pricing: z.string().max(2000).optional().describe("Price ranges agents may use"),
    editing_styles: z.string().max(2000).optional(),
    posting_schedule: z.string().max(1000).optional(),
    objectives: z.string().max(1000).optional(),
    platform_strategies: z.string().max(3000).optional(),
  })
  .partial();

export const workspaceTools: ToolSet = {
  hq_workspaces_list: {
    description: "All workspaces (creators and businesses): id, name, kind, status, which agents are active, targets.",
    allWorkspaces: true,
    input: {},
    run: () =>
      asAdmin(() =>
        query(`SELECT id, name, kind, status, services, targets, updated_at FROM workspaces WHERE status <> 'offboarded' ORDER BY kind, name`),
      ),
  },
  hq_profile_get: {
    description:
      "The current workspace's creator profile: identity, brand, tone, audience, boundaries, pricing, editing styles, schedule, objectives. Read it before producing anything for a creator.",
    input: {},
    run: async (_a, ctx) => {
      const [ws] = await asAdmin(() => query<any>(`SELECT id, name, kind, status, profile, targets FROM workspaces WHERE id = $1`, [ctx.workspace]));
      if (!ws) return { error: "workspace not found" };
      const missing = Object.keys(profileSchema.shape).filter((k) => !ws.profile?.[k]);
      return { ...ws, missing_fields: missing, note: missing.length ? "Ask the owner for missing fields instead of guessing." : undefined };
    },
  },
  hq_workspace_create: {
    description:
      "Start onboarding a new creator or business: creates the workspace (status onboarding) and asks the owner to accept and activate it. Choose which agents (services) work for it.",
    input: {
      id: wsId.describe("Short id, e.g. lexi or nyla-merch"),
      name: z.string().min(2).max(80),
      kind: z.enum(["creator", "business"]),
      services: z.array(z.string()).max(20).optional().describe("Agent ids to activate; leave out for all"),
      monthly_revenue_target_usd: z.number().min(0).max(10_000_000).optional(),
      reason: z.string().max(1000).describe("Why take them on: the evidence for the owner"),
    },
    run: async (a, ctx) => {
      const exists = await asAdmin(() => query(`SELECT id FROM workspaces WHERE id = $1`, [a.id]));
      if (exists.length) return { error: `Workspace ${a.id} already exists.` };
      await asAdmin(() =>
        query(`INSERT INTO workspaces (id, name, kind, status, services, targets) VALUES ($1,$2,$3,'onboarding',$4,$5)`, [
          a.id,
          a.name,
          a.kind,
          a.services ?? null,
          JSON.stringify(a.monthly_revenue_target_usd !== undefined ? { monthly_revenue_usd: a.monthly_revenue_target_usd } : {}),
        ]),
      );
      const approval = await asAdmin(() =>
        createApproval(ctx.agent, "workspace.activate", `Accept and activate ${a.kind} "${a.name}" (${a.id}).`, { workspace_id: a.id }, {
          details: { rationale: a.reason },
          workspace: a.id,
        }),
      );
      return {
        workspace: a.id,
        status: "onboarding",
        approval_id: approval.id,
        checklist: [
          "Fill the profile with hq_workspace_update (identity, brand, tone, boundaries, pricing…)",
          "Owner connects accounts (OnlyMonster, Composio) — never share passwords in chat",
          "Assign platform accounts with hq_account_assign",
          "Add staff with hq_staff_upsert and their workspaces",
          "Set targets",
          "Owner approves activation",
        ],
      };
    },
  },
  hq_workspace_update: {
    description:
      "Update a workspace: profile fields (versioned), active agents (services), targets or status. Profile changes from the owner count as approved; anything else is recorded as unapproved until the owner confirms.",
    input: {
      profile: profileSchema.optional(),
      services: z.array(z.string()).max(20).nullable().optional(),
      monthly_revenue_target_usd: z.number().min(0).max(10_000_000).optional(),
      status: z.enum(["active", "paused", "offboarded"]).optional(),
      source: z.string().max(200).optional().describe("Where this came from, e.g. 'Nyla in Telegram 2026-12-06'"),
      owner_said_so: z.boolean().default(false).describe("true only when Nyla or Tez gave these exact instructions"),
    },
    run: async (a, ctx) => {
      const [ws] = await asAdmin(() => query<any>(`SELECT * FROM workspaces WHERE id = $1`, [ctx.workspace]));
      if (!ws) return { error: "workspace not found" };
      if (a.status === "offboarded" || (a.status === "active" && ws.status === "onboarding")) {
        return { error: "Activation and offboarding are owner decisions: use hq_request_approval (workspace.activate) or ask the owner." };
      }
      const profile = a.profile ? { ...ws.profile, ...a.profile } : ws.profile;
      const targets =
        a.monthly_revenue_target_usd !== undefined ? { ...ws.targets, monthly_revenue_usd: a.monthly_revenue_target_usd } : ws.targets;
      await asAdmin(() =>
        query(
          `UPDATE workspaces SET profile = $2, targets = $3, services = CASE WHEN $4::boolean THEN $5::text[] ELSE services END,
                  status = COALESCE($6, status), updated_at = now() WHERE id = $1`,
          [ctx.workspace, JSON.stringify(profile), JSON.stringify(targets), a.services !== undefined, a.services ?? null, a.status ?? null],
        ),
      );
      if (a.profile) {
        await asAdmin(() =>
          query(`INSERT INTO workspace_profile_versions (workspace_id, profile, changed_by, source, approved) VALUES ($1,$2,$3,$4,$5)`, [
            ctx.workspace,
            JSON.stringify(profile),
            ctx.agent,
            a.source ?? null,
            a.owner_said_so,
          ]),
        );
      }
      return { workspace: ctx.workspace, profile, targets, services: a.services ?? ws.services };
    },
  },
  hq_account_assign: {
    description: "Move a synced OnlyFans/Fansly account (and its fans and sales history) into the current workspace.",
    input: { platform_account_id: z.string() },
    run: async ({ platform_account_id }, ctx) => {
      const rows = await asAdmin(() =>
        query(`UPDATE platform_accounts SET workspace_id = $2 WHERE platform_account_id = $1 RETURNING platform, name, username, workspace_id`, [
          platform_account_id,
          ctx.workspace,
        ]),
      );
      return rows[0] ?? { error: "account not found (run om_accounts with refresh first)" };
    },
  },
};
