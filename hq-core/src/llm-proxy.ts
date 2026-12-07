import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { Readable, Transform } from "node:stream";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { config } from "./config.js";
import { getAgent, verifyToken } from "./agents.js";
import { budgetFor, costCents, recordUsage, UsageSniffer } from "./usage.js";
import { isPaused, notify } from "./guard.js";

type Provider = "anthropic" | "xai";

const HOP_BY_HOP = new Set([
  "host",
  "connection",
  "content-length",
  "transfer-encoding",
  "keep-alive",
  "upgrade",
  "proxy-authorization",
  "accept-encoding",
  "x-api-key",
  "authorization",
]);
const DROP_FROM_RESPONSE = new Set(["content-length", "content-encoding", "transfer-encoding", "connection"]);

function presentedToken(req: FastifyRequest): string | undefined {
  const apiKey = req.headers["x-api-key"];
  if (typeof apiKey === "string" && apiKey) return apiKey;
  const auth = req.headers.authorization;
  if (auth?.toLowerCase().startsWith("bearer ")) return auth.slice(7).trim();
  return undefined;
}

function providerError(provider: Provider, status: number, message: string, reply: FastifyReply) {
  const body =
    provider === "anthropic"
      ? { type: "error", error: { type: "invalid_request_error", message } }
      : { error: { type: "invalid_request_error", message } };
  return reply.code(status).send(body);
}

/**
 * Pass-through proxy for Anthropic and xAI. Hermes points ANTHROPIC_BASE_URL / XAI_BASE_URL
 * at /llm/<agent>/<provider>; we check the agent's token and budget, swap in the real key,
 * stream the answer back untouched, and log tokens and cost per agent.
 */
export async function registerLlmProxy(app: FastifyInstance): Promise<void> {
  // Keep bodies as raw buffers in this scope so they are forwarded byte for byte.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser("*", { parseAs: "buffer", bodyLimit: 32 * 1024 * 1024 }, (_req, body, done) =>
    done(null, body),
  );

  app.all<{ Params: { agent: string; provider: string; "*": string } }>(
    "/llm/:agent/:provider/*",
    async (req, reply) => {
      const { agent: agentId, provider: rawProvider } = req.params;
      const provider = rawProvider as Provider;
      if (provider !== "anthropic" && provider !== "xai") return reply.code(404).send({ error: "unknown provider" });

      const agent = getAgent(agentId);
      if (!agent || !verifyToken("proxy", agentId, presentedToken(req))) {
        return providerError(provider, 401, "Nyla HQ proxy: invalid agent token.", reply);
      }
      const realKey = provider === "anthropic" ? config.anthropicKey : config.xaiKey;
      if (!realKey) return providerError(provider, 503, `Nyla HQ proxy: no ${provider} key configured.`, reply);

      if (await isPaused(agentId)) {
        return providerError(provider, 400, `${agent.name} is paused by the owner (emergency pause). Do nothing until resumed.`, reply);
      }
      const budget = await budgetFor(agentId);
      const day = new Date().toISOString().slice(0, 10);
      const ownCapHit = budget.capCents > 0 && budget.spentCents >= budget.capCents;
      if (budget.capCents > 0 && budget.spentCents >= budget.capCents * 0.8) {
        void notify(
          "exec",
          ownCapHit
            ? `⛔ ${agent.name} hit today's AI cap ($${(budget.capCents / 100).toFixed(2)}) and is paused until 00:00 UTC.`
            : `⚠️ ${agent.name} has used 80% of today's AI cap ($${(budget.spentCents / 100).toFixed(2)} of $${(budget.capCents / 100).toFixed(2)}).`,
          { priority: ownCapHit ? "urgent" : "normal", dedupeKey: `budget:${ownCapHit ? 100 : 80}:${agentId}:${day}` },
        ).catch(() => undefined);
      }
      if (budget.globalCapCents > 0 && budget.globalSpentCents >= budget.globalCapCents * 0.8) {
        void notify(
          "exec",
          budget.globalBlocked
            ? `⛔ All agents together reached today's AI budget ($${(budget.globalCapCents / 100).toFixed(2)}). Agents pause until 00:00 UTC. Raise it in the dashboard (Settings) if needed.`
            : `⚠️ Agents have used 80% of today's total AI budget ($${(budget.globalSpentCents / 100).toFixed(2)} of $${(budget.globalCapCents / 100).toFixed(2)}).`,
          { priority: budget.globalBlocked ? "urgent" : "normal", dedupeKey: `budget:global:${budget.globalBlocked ? 100 : 80}:${day}` },
        ).catch(() => undefined);
      }
      if (budget.blocked) {
        return providerError(
          provider,
          400,
          budget.globalBlocked && !ownCapHit
            ? `Nyla HQ's total daily AI budget is used up ($${(budget.globalCapCents / 100).toFixed(2)}). It resets at 00:00 UTC; the owner can raise it in the dashboard.`
            : `Nyla HQ daily AI budget reached for ${agent.name} ($${(budget.spentCents / 100).toFixed(2)} of $${(budget.capCents / 100).toFixed(2)}). It resets at 00:00 UTC; the owner can raise it in the dashboard (Costs).`,
          reply,
        );
      }

      const upstreamBase = provider === "anthropic" ? config.anthropicUpstream : config.xaiUpstream;
      const search = req.url.includes("?") ? req.url.slice(req.url.indexOf("?")) : "";
      const target = `${upstreamBase.replace(/\/$/, "")}/${req.params["*"]}${search}`;

      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) {
        if (HOP_BY_HOP.has(k.toLowerCase()) || v === undefined) continue;
        headers[k] = Array.isArray(v) ? v.join(", ") : v;
      }
      headers["accept-encoding"] = "identity";
      if (provider === "anthropic") headers["x-api-key"] = realKey;
      else headers["authorization"] = `Bearer ${realKey}`;

      const body = req.body instanceof Buffer && req.body.length ? req.body : undefined;
      let requestedModel: string | undefined;
      if (body) {
        try {
          requestedModel = JSON.parse(body.toString("utf8"))?.model;
        } catch {
          /* not JSON */
        }
      }

      let upstream: Response;
      try {
        upstream = await fetch(target, {
          method: req.method,
          headers,
          body: req.method === "GET" || req.method === "HEAD" ? undefined : body,
          signal: AbortSignal.timeout(15 * 60 * 1000),
        });
      } catch (err) {
        req.log.error({ err, agent: agentId }, "llm upstream failed");
        return providerError(provider, 502, "Nyla HQ proxy: upstream unreachable.", reply);
      }

      reply.code(upstream.status);
      upstream.headers.forEach((value, key) => {
        if (!DROP_FROM_RESPONSE.has(key.toLowerCase())) reply.header(key, value);
      });

      const sniffer = new UsageSniffer(upstream.headers.get("content-type") ?? "");
      const finish = () => {
        const usage = sniffer.finish();
        if (usage.input + usage.output === 0 && upstream.status >= 400) return;
        const kind = agent.model;
        recordUsage({
          agent: agentId,
          provider,
          model: requestedModel ?? sniffer.model,
          usage,
          cost: costCents(kind, usage),
          status: upstream.status,
        }).catch((err) => req.log.error({ err }, "failed to record usage"));
      };

      if (!upstream.body) {
        finish();
        return reply.send();
      }
      // A Transform only flows once Fastify reads it, so no chunk is lost and none is delayed.
      const tap = new Transform({
        transform(chunk: Buffer, _enc, cb) {
          sniffer.push(chunk);
          cb(null, chunk);
        },
        flush(cb) {
          finish();
          cb();
        },
      });
      const stream = Readable.fromWeb(upstream.body as unknown as WebReadableStream<Uint8Array>);
      stream.on("error", (err) => {
        req.log.warn({ err, agent: agentId }, "llm stream error");
        tap.destroy(err);
      });
      return reply.send(stream.pipe(tap));
    },
  );
}
