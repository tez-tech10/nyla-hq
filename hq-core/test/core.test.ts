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
const { TOOLS } = await import("../src/tools.js");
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
  assert.deepEqual(cara.tools, ["hq_training_record"]);
  const luna = agents.find((a) => a.id === "luna")!;
  assert.ok(!luna.tools.some((t) => t.startsWith("om_")));
});

test("router candidates per group", () => {
  assert.deepEqual(candidatesFor("exec"), ["atlas", "audrey"]);
  assert.deepEqual(candidatesFor("team"), ["penny", "max", "cara", "mia", "maya", "sophie"]);
  assert.ok(!candidatesFor("social").includes("atlas"));
});
