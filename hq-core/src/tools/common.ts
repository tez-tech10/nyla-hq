import { z } from "zod";
import { query } from "../db.js";

export interface ToolContext {
  agent: string;
  /** Workspace the call runs in, or "all" for a consolidated view (cross_workspace agents only). */
  workspace: string;
}

export interface ToolDef {
  description: string;
  /** Read-only consolidated tools that may run with workspace "all". */
  allWorkspaces?: boolean;
  input: z.ZodRawShape;
  run: (args: any, ctx: ToolContext) => Promise<unknown>;
}

export type ToolSet = Record<string, ToolDef>;

export const isoDate = z.string().describe("ISO 8601 date-time, e.g. 2026-12-01T00:00:00Z");
export const platform = z.enum(["onlyfans", "fansly"]);
export const limit = (max: number, def?: number) =>
  def === undefined ? z.number().int().min(1).max(max).optional() : z.number().int().min(1).max(max).default(def);
export const optionalDate = z.string().optional().describe("ISO 8601 date or date-time");

export const PERIODS = [
  "today",
  "yesterday",
  "last_7_days",
  "last_30_days",
  "this_week",
  "last_week",
  "this_month",
  "last_month",
  "this_year",
] as const;
export const period = z.enum(PERIODS).describe("Time period, in the HQ timezone");

export const tz = () => process.env.HQ_TIMEZONE || "Asia/Riyadh";

/** Start/end of a named period (and of the period just before it, same length) in the HQ timezone. */
export async function periodBounds(p: (typeof PERIODS)[number]) {
  const [row] = await query<{ start: Date; end: Date; prev_start: Date }>(
    `WITH n AS (SELECT (now() AT TIME ZONE $2) AS l),
     b AS (
       SELECT CASE $1
           WHEN 'today' THEN date_trunc('day', l)
           WHEN 'yesterday' THEN date_trunc('day', l) - interval '1 day'
           WHEN 'last_7_days' THEN date_trunc('day', l) - interval '7 days'
           WHEN 'last_30_days' THEN date_trunc('day', l) - interval '30 days'
           WHEN 'this_week' THEN date_trunc('week', l)
           WHEN 'last_week' THEN date_trunc('week', l) - interval '1 week'
           WHEN 'this_month' THEN date_trunc('month', l)
           WHEN 'last_month' THEN date_trunc('month', l) - interval '1 month'
           WHEN 'this_year' THEN date_trunc('year', l)
         END AS s,
         CASE $1
           WHEN 'today' THEN l
           WHEN 'yesterday' THEN date_trunc('day', l)
           WHEN 'last_7_days' THEN date_trunc('day', l)
           WHEN 'last_30_days' THEN date_trunc('day', l)
           WHEN 'this_week' THEN l
           WHEN 'last_week' THEN date_trunc('week', l)
           WHEN 'this_month' THEN l
           WHEN 'last_month' THEN date_trunc('month', l)
           WHEN 'this_year' THEN l
         END AS e
       FROM n)
     SELECT (s AT TIME ZONE $2) AS start, (e AT TIME ZONE $2) AS "end",
            ((s - (e - s)) AT TIME ZONE $2) AS prev_start
       FROM b`,
    [p, tz()],
  );
  return { start: row.start, end: row.end, prevStart: row.prev_start };
}

export const usd = (cents: number | string | null | undefined) => Math.round(Number(cents ?? 0)) / 100;

export const NOT_EARNED = ["refunded", "refund", "chargeback", "failed", "pending", "cancelled", "canceled", "declined"];

/** Builds "SET a=$2, b=$3" for the provided keys only. */
export function updateSet(fields: Record<string, unknown>, allowed: string[], startAt = 2) {
  const keys = allowed.filter((k) => fields[k] !== undefined);
  return {
    sql: keys.map((k, i) => `${k} = $${i + startAt}`).join(", "),
    values: keys.map((k) => fields[k]),
    any: keys.length > 0,
  };
}
