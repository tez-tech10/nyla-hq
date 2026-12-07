import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { resolve } from "node:path";

process.env.DATABASE_URL ??= "postgres://unused/unused";
process.env.HQ_SHARED_SECRET ??= "s3cret";
process.env.NYLA_TG_ID ??= "111";
process.env.ADMIN_TG_ID ??= "222";
process.env.AGENTS_FILE ??= resolve(import.meta.dirname, "../../agents.json");

const { UsageSniffer, costCents } = await import("../src/usage.js");
const { signatureValid, expectedSignature } = await import("../src/webhooks.js");
const { deriveToken, verifyToken, agents } = await import("../src/agents.js");
const { TOOLS } = await import("../src/tools/index.js");
const { candidatesFor } = await import("../src/router.js");

test("Anthropic streaming usage is captured (input + cumulative output + cache)", () => {
  const s = new UsageSniffer("text/event-stream");
  s.push('event: message_start\ndata: {"type":"message_start","message":{"model":"claude-haiku-5-5","usage":{"input_tokens":1200,"output_tokens":1,"cache_read_input_tokens":800,"cache_creation_input_tokens":0}}}\n\n');
  s.push('event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"hi"}}\n\n');
  s.push('event: message_delta\ndata: {"type":"message_delta","usage":{"output_to');
  s.push('kens":345}}\n\n');
  const u = s.finish();
  assert.deepEqual(u, { input: 1200, output: 345, cacheRead: 800, cacheWrite: 0 });
  assert.equal(s.model, "claude-haiku-5-5");
});

test("xAI Responses API streaming usage is captured", () => {
  const s = new UsageSniffer("text/event-stream; charset=utf-8");
  s.push('data: {"type":"response.output_text.delta","delta":"Hello"}\n\n');
  s.push('data: {"type":"response.completed","response":{"model":"grok-4.3","usage":{"input_tokens":500,"output_tokens":90,"input_tokens_details":{"cached_tokens":100}}}}\n\n');
  s.push("data: [DONE]\n\n");
  assert.deepEqual(s.finish(), { input: 500, output: 90, cacheRead: 100, cacheWrite: 0 });
});

test("non-streaming JSON usage is captured", () => {
  const s = new UsageSniffer("application/json");
  s.push('{"id":"x","model":"claude-haiku-5-5","usage":{"input_tokens":10,');
  s.push('"output_tokens":20}}');
  assert.deepEqual(s.finish(), { input: 10, output: 20, cacheRead: 0, cacheWrite: 0 });
});

test("cost uses per-million pricing", () => {
  // haiku defaults: $1 in, $5 out -> 1M in + 1M out = $6 = 600 cents
  assert.equal(costCents("haiku", { input: 1_000_000, output: 1_000_000, cacheRead: 0, cacheWrite: 0 }), 600);
  // grok: cached tokens are part of input and billed at the cache rate
  assert.equal(costCents("grok", { input: 1_000_000, output: 0, cacheRead: 1_000_000, cacheWrite: 0 }), 75);
});

test("webhook signature: HMAC-SHA256 over timestamp.body", () => {
  const body = Buffer.from('{"type":"chat.message","payload":{}}');
  const ts = "2026-12-05T12:00:00.000Z";
  const sig = createHmac("sha256", "whsec").update(`${ts}.${body.toString()}`).digest("hex");
  assert.equal(expectedSignature("whsec", ts, body), sig);
  assert.equal(signatureValid("whsec", ts, body, sig), true);
  assert.equal(signatureValid("whsec", ts, body, sig.replace(/.$/, "0")), false);
  assert.equal(signatureValid("other", ts, body, sig), false);
});

test("agent tokens match hermes/render.py derivation and are agent-specific", () => {
  const expected = createHmac("sha256", "s3cret").update("proxy:max").digest("hex");
  assert.equal(deriveToken("proxy", "max"), expected);
  assert.equal(verifyToken("proxy", "max", expected), true);
  assert.equal(verifyToken("proxy", "luna", expected), false);
  assert.equal(verifyToken("mcp", "max", expected), false);
});

test("every tool named in agents.json exists, and chatter-facing bots have no data tools", () => {
  for (const a of agents) for (const t of a.tools) assert.ok(TOOLS[t], `${a.id}: ${t}`);
  const desk = agents.find((a) => a.id === "penny-desk")!;
  assert.ok(desk.tools.every((t) => t.startsWith("hq_check") || t.startsWith("hq_handover")));
  const cara = agents.find((a) => a.id === "cara")!;
  // Cara talks to chatters in DMs: practice material and write-only results, no business data.
  assert.deepEqual([...cara.tools].sort(), ["hq_training_history", "hq_training_playbook", "hq_training_record", "hq_training_scenario"]);
  const luna = agents.find((a) => a.id === "luna")!;
  assert.ok(!luna.tools.some((t) => t.startsWith("om_")));
  // Nobody but Audrey records reviews; only agents that act outside HQ can request approvals.
  for (const a of agents) {
    if (a.id !== "audrey") assert.ok(!a.tools.includes("hq_review_record"), a.id);
  }
  assert.ok(!agents.find((a) => a.id === "penny-desk")!.tools.includes("hq_request_approval"));
});

test("every tool has a description and every schedule is well formed", () => {
  for (const [name, t] of Object.entries(TOOLS)) assert.ok(t.description.length > 20, name);
  for (const a of agents as any[]) {
    for (const s of a.schedules ?? []) {
      assert.match(s.id, /^[a-z0-9-]+$/, `${a.id} schedule id`);
      assert.equal(s.cron.trim().split(/\s+/).length, 5, `${a.id}:${s.id} cron`);
      assert.ok(s.prompt.length > 40, `${a.id}:${s.id} prompt`);
      for (const tool of s.prompt.match(/\b(?:hq|om|tw)_[a-z_]+/g) ?? []) {
        assert.ok(a.tools.includes(tool), `${a.id}:${s.id} prompt uses ${tool} which ${a.id} does not have`);
      }
    }
  }
});

test("every tool a SOUL file mentions is granted to that agent", async () => {
  const { readFileSync, existsSync } = await import("node:fs");
  for (const a of agents) {
    const file = resolve(import.meta.dirname, `../../hermes/souls/${a.id}.md`);
    assert.ok(existsSync(file), `soul for ${a.id}`);
    for (const m of readFileSync(file, "utf8").matchAll(/`((?:hq|om|tw)_[a-z_]+)`/g)) {
      assert.ok(a.tools.includes(m[1]!), `${a.id} soul mentions ${m[1]} but agents.json does not grant it`);
    }
  }
});

test("router candidates per group", () => {
  assert.deepEqual(candidatesFor("exec"), ["atlas", "audrey"]);
  assert.deepEqual(candidatesFor("team"), ["penny", "max", "cara", "mia", "maya", "sophie"]);
  assert.ok(!candidatesFor("social").includes("atlas"));
});

test("task ranking: compliance and hard deadlines first, blocked tasks drop, pins win", async () => {
  const { scoreTask } = await import("../src/ranking.js");
  const now = Date.now();
  const base = { revenue_potential_usd: 0, risk: 0, due_at: null, hard_deadline: false, time_saved_hours: 0, recurring: false, created_at: new Date(now), pinned_priority: null, open_dependencies: 0 };
  const compliance = scoreTask({ ...base, id: 1, kind: "compliance" }, undefined, now);
  const bigDeal = scoreTask({ ...base, id: 2, kind: "revenue", revenue_potential_usd: 50000, risk: 3, due_at: new Date(now + 3600e3) }, undefined, now);
  const routine = scoreTask({ ...base, id: 3, kind: "routine" }, undefined, now);
  const hardDeadline = scoreTask({ ...base, id: 4, kind: "deadline", hard_deadline: true, due_at: new Date(now + 24 * 3600e3) }, undefined, now);
  assert.ok(compliance.priority > hardDeadline.priority && hardDeadline.priority > bigDeal.priority && bigDeal.priority > routine.priority);
  const blocked = scoreTask({ ...base, id: 5, kind: "revenue", revenue_potential_usd: 50000, risk: 3, open_dependencies: 1 }, undefined, now);
  assert.match(blocked.reason, /blocked by 1 open task/);
  assert.ok(blocked.priority < bigDeal.priority);
  const old = scoreTask({ ...base, id: 6, kind: "routine", recurring: true, created_at: new Date(now - 10 * 86_400_000) }, undefined, now);
  assert.ok(old.priority > routine.priority, "old recurring work rises (no starvation)");
  assert.equal(scoreTask({ ...base, id: 7, kind: "routine", pinned_priority: 999 }, undefined, now).priority, 999);
});

test("dashboard sessions are signed, expire, and only owners get in", async () => {
  const { makeSession, readSession } = await import("../src/dashboard.js");
  const s = makeSession("111");
  assert.equal(readSession(s), "111");
  assert.equal(readSession(s.replace(/.$/, (c) => (c === "a" ? "b" : "a"))), undefined, "tampered");
  assert.equal(readSession(makeSession("999")), undefined, "not an owner");
  assert.equal(readSession(makeSession("111", Date.now() - 31 * 86_400_000)), undefined, "expired");
});

test("dashboard accepts changes only from its own addresses", async () => {
  const { config } = await import("../src/config.js");
  (config as any).dashboardUrl = "https://nyla-hq.netlify.app";
  const { originAllowed } = await import("../src/dashboard.js");
  assert.equal(originAllowed("https://nyla-hq.netlify.app", "hq-core-production.up.railway.app"), true, "Netlify proxy");
  assert.equal(originAllowed("https://hq.example.com", "hq.example.com"), true, "same host");
  assert.equal(originAllowed("https://evil.netlify.app", "hq-core-production.up.railway.app"), false);
  assert.equal(originAllowed("", "x"), false);
});
