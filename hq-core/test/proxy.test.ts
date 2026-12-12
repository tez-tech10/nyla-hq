/**
 * The AI gateway, end to end: a fake Anthropic / xAI server stands in for the real ones. Agents call
 * hq-core with their own token; hq-core must swap in the real key (never let the agent's token
 * through), stream the answer back, record tokens and cost, and stop agents that are paused or over
 * their cap. Uses its own throwaway database:
 *   TEST_PROXY_DATABASE_URL=postgres://postgres@localhost/nyla_it_proxy?host=/tmp&port=5433 npm test
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { createServer, type Server } from "node:http";

const url = process.env.TEST_PROXY_DATABASE_URL;
const skip = !url && "set TEST_PROXY_DATABASE_URL to run the gateway test";
process.env.DATABASE_URL = url ?? "postgres://unused@localhost/none";
process.env.HQ_SHARED_SECRET ??= "s3cret";
process.env.NYLA_TG_ID ??= "111";
process.env.ADMIN_TG_ID ??= "222";
process.env.AGENTS_FILE ??= resolve(import.meta.dirname, "../../agents.json");
process.env.ANTHROPIC_API_KEY = "sk-ant-REAL-KEY";
process.env.XAI_API_KEY = "xai-REAL-KEY";

const seen: { path: string; auth: string | undefined; xkey: string | undefined }[] = [];
let fake: Server;
let fakeBase = "";

before(async () => {
  if (!url) return;
  fake = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen.push({ path: req.url ?? "", auth: req.headers.authorization, xkey: req.headers["x-api-key"] as string | undefined });
      if (req.url?.startsWith("/v1/messages")) {
        const stream = JSON.parse(body || "{}").stream;
        if (stream) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(`event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 1000, output_tokens: 1 } } })}\n\n`);
          res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: "Hi Nyla" } })}\n\n`);
          res.write(`event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", usage: { output_tokens: 200 } })}\n\n`);
          res.end();
        } else {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ content: [{ type: "text", text: "Hi Nyla" }], usage: { input_tokens: 2000, output_tokens: 100 } }));
        }
      } else if (req.url?.startsWith("/v1/responses")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ output: [], usage: { input_tokens: 3000, output_tokens: 300 } }));
      } else {
        res.writeHead(404).end();
      }
    });
  });
  await new Promise<void>((r) => fake.listen(0, "127.0.0.1", () => r()));
  fakeBase = `http://127.0.0.1:${(fake.address() as { port: number }).port}`;
  process.env.ANTHROPIC_UPSTREAM = fakeBase;
  process.env.XAI_UPSTREAM = fakeBase;
});

after(async () => {
  fake?.close();
});

test("gateway: key swap, streaming, cost tracking, pause and caps", { skip }, async () => {
  const { config } = await import("../src/config.js");
  (config as any).anthropicUpstream = fakeBase;
  (config as any).xaiUpstream = fakeBase;
  const { migrate, pool, query } = await import("../src/db.js");
  const { deriveToken } = await import("../src/agents.js");
  const { registerLlmProxy } = await import("../src/llm-proxy.js");
  const { clearPauseCache } = await import("../src/guard.js");
  await pool.query(`DROP SCHEMA public CASCADE`);
  await pool.query(`CREATE SCHEMA public`);
  await migrate(() => undefined);
  const Fastify = (await import("fastify")).default;
  const app = Fastify();
  await app.register(registerLlmProxy);
  await app.ready();

  const maxToken = deriveToken("proxy", "max");
  const ask = (agent: string, token: string, body: unknown, provider = "anthropic", path = "v1/messages") =>
    app.inject({
      method: "POST",
      url: `/llm/${agent}/${provider}/${path}`,
      headers: provider === "anthropic" ? { "x-api-key": token, "content-type": "application/json", "anthropic-version": "2023-06-01" } : { authorization: `Bearer ${token}`, "content-type": "application/json" },
      payload: JSON.stringify(body),
    });

  // Wrong or borrowed token: refused before reaching the provider.
  assert.equal((await ask("max", "nope", { model: "x" })).statusCode, 401);
  assert.equal((await ask("max", deriveToken("proxy", "luna"), { model: "x" })).statusCode, 401);
  assert.equal(seen.length, 0, "nothing reached the provider");

  // A normal call: real key swapped in, answer passed through, cost recorded.
  const r1 = await ask("max", maxToken, { model: "claude-haiku-5-5", max_tokens: 100, messages: [{ role: "user", content: "hi" }] });
  assert.equal(r1.statusCode, 200);
  assert.match(r1.body, /Hi Nyla/);
  assert.equal(seen.at(-1)!.xkey, "sk-ant-REAL-KEY", "real key used upstream");
  assert.notEqual(seen.at(-1)!.xkey, maxToken);

  // Streaming call: usage read from the event stream.
  const r2 = await ask("max", maxToken, { model: "claude-haiku-5-5", max_tokens: 100, stream: true, messages: [{ role: "user", content: "hi" }] });
  assert.equal(r2.statusCode, 200);
  assert.match(r2.body, /Hi Nyla/);

  // Grok through xAI's Responses API.
  const r3 = await ask("victor", deriveToken("proxy", "victor"), { model: "grok-4.3", input: "hi" }, "xai", "v1/responses");
  assert.equal(r3.statusCode, 200);
  assert.equal(seen.at(-1)!.auth, "Bearer xai-REAL-KEY");

  await new Promise((r) => setTimeout(r, 200)); // usage is recorded after the response ends
  const usage = await query<{ agent: string; input_tokens: number; output_tokens: number; cost_cents: string }>(
    `SELECT agent, input_tokens, output_tokens, cost_cents FROM llm_usage ORDER BY id`,
  );
  assert.deepEqual(usage.map((u) => [u.agent, u.input_tokens, u.output_tokens]), [["max", 2000, 100], ["max", 1000, 200], ["victor", 3000, 300]]);
  assert.ok(usage.every((u) => Number(u.cost_cents) > 0), "every call has a cost");

  // Emergency pause: refused, nothing sent upstream.
  const before = seen.length;
  await query(`INSERT INTO pauses (scope, paused_by) VALUES ('max', 'test')`);
  clearPauseCache();
  const paused = await ask("max", maxToken, { model: "claude-haiku-5-5", messages: [] });
  assert.equal(paused.statusCode, 400);
  assert.match(paused.body, /paused/);
  assert.equal(seen.length, before);
  await query(`UPDATE pauses SET resumed_at = now()`);
  clearPauseCache();

  // Per-agent cap.
  await query(`INSERT INTO agent_budgets (agent, daily_cap_cents) VALUES ('max', 1) ON CONFLICT (agent) DO UPDATE SET daily_cap_cents = 1`);
  await query(`INSERT INTO llm_usage (agent, provider, cost_cents) VALUES ('max', 'anthropic', 5)`); // Max has now spent 5.45¢ today
  const capped = await ask("max", maxToken, { model: "claude-haiku-5-5", messages: [] });
  assert.equal(capped.statusCode, 400);
  assert.match(capped.body, /budget/i);
  assert.equal(seen.length, before, "capped call never reached the provider");
  const alerts = await query<{ text: string }>(`SELECT text FROM notifications WHERE text LIKE '%Max%cap%'`);
  assert.ok(alerts.length >= 1, "owner told about the cap");

  await app.close();
  await pool.end();
});
