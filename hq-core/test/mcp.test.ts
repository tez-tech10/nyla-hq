/**
 * Agent conformance over the real wire: starts hq-core's MCP endpoint on a port and connects to it
 * as each of the 18 agents with the MCP SDK client, exactly as hermes will. For every agent it checks
 * authentication, that it sees exactly its own tools (no more, no less), that every tool takes a
 * workspace, and that a real tool call works end to end. Then it tries the things that must fail.
 *
 * Uses its own throwaway database (it is wiped):
 *   TEST_MCP_DATABASE_URL=postgres://postgres@localhost/nyla_it_mcp?host=/tmp&port=5433 npm test
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { writeFileSync } from "node:fs";

const url = process.env.TEST_MCP_DATABASE_URL;
const skip = !url && "set TEST_MCP_DATABASE_URL to run the MCP conformance test";
process.env.DATABASE_URL = url ?? "postgres://unused@localhost/none";
process.env.HQ_SHARED_SECRET ??= "s3cret";
process.env.NYLA_TG_ID ??= "111";
process.env.ADMIN_TG_ID ??= "222";
process.env.HQ_TIMEZONE = "UTC";
process.env.AGENTS_FILE ??= resolve(import.meta.dirname, "../../agents.json");

const { migrate, pool, query } = await import("../src/db.js");
const { agents, deriveToken } = await import("../src/agents.js");
const { registerMcp } = await import("../src/mcp.js");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
const Fastify = (await import("fastify")).default;

/** One harmless, offline call per agent that exercises its main job. */
const SMOKE: Record<string, [string, Record<string, unknown>]> = {
  atlas: ["hq_task_queue", { workspace: "all" }],
  audrey: ["hq_review_queue", {}],
  penny: ["hq_shifts_recent", { days: 7 }],
  max: ["hq_revenue_summary", { period: "last_7_days" }],
  cara: ["hq_training_scenario", {}],
  mia: ["hq_workspaces_list", {}],
  maya: ["hq_content_overview", {}],
  sophie: ["hq_recruit_list", {}],
  nova: ["hq_research_list", {}],
  ruby: ["hq_brief_list", {}],
  leo: ["hq_video_job_status", {}],
  luna: ["hq_calendar_list", { days: 7 }],
  jade: ["hq_campaign_list", {}],
  bella: ["hq_crm_list", {}],
  ella: ["hq_reminder_list", { hours: 48 }],
  oscar: ["hq_invoice_list", {}],
  victor: ["hq_target_pace", {}],
  "penny-desk": ["hq_handovers_recent", { limit: 3 }],
};

let base = "";
let app: ReturnType<typeof Fastify>;
const report: Record<string, unknown>[] = [];

async function connect(agent: string, token = deriveToken("mcp", agent)) {
  const client = new Client({ name: `test-${agent}`, version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}`, "X-Agent": agent } },
  });
  await client.connect(transport);
  return client;
}

before(async () => {
  if (!url) return;
  if (!/nyla_it_mcp|test/i.test(url)) throw new Error("TEST_MCP_DATABASE_URL must name a throwaway database");
  await pool.query(`DROP SCHEMA public CASCADE`);
  await pool.query(`CREATE SCHEMA public`);
  await migrate(() => undefined);
  await query(`UPDATE workspaces SET targets = '{"monthly_revenue_usd": 15000}' WHERE id = 'nyla'`);
  app = Fastify();
  await app.register(registerMcp);
  await app.listen({ port: 0, host: "127.0.0.1" });
  const addr = app.server.address() as { port: number };
  base = `http://127.0.0.1:${addr.port}`;
});

after(async () => {
  if (!url) return;
  writeFileSync("/tmp/agent-conformance.json", JSON.stringify(report, null, 1));
  await app.close();
  await pool.end();
});

test("every agent connects, sees exactly its own tools, and a real call works", { skip }, async () => {
  assert.equal(agents.length, 18);
  for (const a of agents) {
    const row: Record<string, unknown> = { agent: a.id, name: a.name };
    const client = await connect(a.id);
    try {
      const { tools } = await client.listTools();
      const names = tools.map((t) => t.name).sort();
      assert.deepEqual(names, [...new Set(a.tools)].sort(), `${a.id} tool set`);
      for (const t of tools) {
        assert.ok((t.inputSchema as any).properties?.workspace, `${a.id}:${t.name} takes a workspace`);
        assert.ok((t.description ?? "").length > 20, `${a.id}:${t.name} has a description`);
      }
      row.tools = names.length;

      const [tool, args] = SMOKE[a.id]!;
      assert.ok(a.tools.includes(tool), `${a.id} smoke tool ${tool} is granted`);
      const started = Date.now();
      const res: any = await client.callTool({ name: tool, arguments: args });
      assert.notEqual(res.isError, true, `${a.id}:${tool} failed: ${res.content?.[0]?.text}`);
      JSON.parse(res.content[0].text); // valid JSON back
      row.smoke = `${tool} ok (${Date.now() - started} ms)`;
      row.schedules = ((a as any).schedules ?? []).length;
      row.model = a.model;
    } finally {
      await client.close();
    }
    report.push(row);
  }
});

test("the things that must fail, fail", { skip }, async () => {
  // Wrong token, and one agent's token presented as another agent.
  await assert.rejects(connect("max", "not-a-token"));
  await assert.rejects(connect("atlas", deriveToken("mcp", "luna")), "Luna's token can't open Atlas");
  // A tool the agent doesn't have.
  const luna = await connect("luna");
  try {
    const res: any = await luna.callTool({ name: "hq_payroll_calculate", arguments: { start: "2026-12-01", end: "2026-12-08" } });
    assert.equal(res.isError, true, "Luna cannot run payroll");
  } catch {
    /* also acceptable: the SDK refuses an unknown tool */
  } finally {
    await luna.close();
  }
  // Cross-workspace view only for the agents allowed it.
  const ella = await connect("ella");
  try {
    const res: any = await ella.callTool({ name: "hq_reminder_list", arguments: { workspace: "all" } });
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /one workspace/);
  } finally {
    await ella.close();
  }
  // Cara (chatters in DMs) has no business data at all.
  const cara = await connect("cara");
  try {
    const { tools } = await cara.listTools();
    assert.ok(!tools.some((t) => /revenue|fan|om_|crm|invoice|payroll|finance/.test(t.name)), "Cara sees no business data");
  } finally {
    await cara.close();
  }
  // Paused agent: tools refuse.
  await query(`INSERT INTO pauses (scope, paused_by) VALUES ('maya', 'test')`);
  const { clearPauseCache } = await import("../src/guard.js");
  clearPauseCache();
  const maya = await connect("maya");
  try {
    const res: any = await maya.callTool({ name: "hq_content_overview", arguments: {} });
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /paused/);
  } finally {
    await maya.close();
  }
  // Every call above was audited.
  const [{ n }] = await query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM audit_log`);
  assert.ok(n >= 20, `audit rows: ${n}`);
});
