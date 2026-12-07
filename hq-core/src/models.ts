import type { FastifyInstance } from "fastify";
import { pool } from "./db.js";
import { config } from "./config.js";
import { deriveToken, verifyToken, type ModelKind } from "./agents.js";
import { audit } from "./guard.js";

/** Owner's per-agent model choices from /ai (agents.json gives the default). */
export async function agentModelOverrides(): Promise<Record<string, ModelKind>> {
  const { rows } = await pool.query<{ agent: string; model: ModelKind }>(`SELECT agent, model FROM agent_models`);
  return Object.fromEntries(rows.map((r) => [r.agent, r.model]));
}

export async function setAgentModel(agent: string, model: ModelKind, by: string): Promise<void> {
  await pool.query(
    `INSERT INTO agent_models (agent, model, updated_by) VALUES ($1,$2,$3)
     ON CONFLICT (agent) DO UPDATE SET model = EXCLUDED.model, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [agent, model, by],
  );
  await audit({ actor: by, action: "agent.model", input: { agent, model }, outcome: "ok" });
}

/** Redeploys hermes so render.py picks up new models. Needs RAILWAY_API_TOKEN + ids; false when not configured. */
export async function redeployHermes(): Promise<boolean> {
  if (!config.railwayApiToken || !config.railwayHermesServiceId || !config.railwayEnvironmentId) return false;
  const res = await fetch("https://backboard.railway.com/graphql/v2", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${config.railwayApiToken}` },
    body: JSON.stringify({
      query: "mutation($s: String!, $e: String!) { serviceInstanceRedeploy(serviceId: $s, environmentId: $e) }",
      variables: { s: config.railwayHermesServiceId, e: config.railwayEnvironmentId },
    }),
  });
  const data: any = await res.json().catch(() => ({}));
  if (!res.ok || data.errors) throw new Error(`Railway redeploy failed: ${JSON.stringify(data.errors ?? res.status).slice(0, 300)}`);
  return true;
}

/** hermes/render.py reads the overrides at boot (authenticated with the "internal" token). */
export async function registerInternal(app: FastifyInstance): Promise<void> {
  app.get("/internal/agent-models", async (req, reply) => {
    const token = String(req.headers["x-hq-token"] ?? "");
    if (!verifyToken("internal", "hermes", token)) return reply.code(401).send({ error: "unauthorized" });
    return agentModelOverrides();
  });
  app.get("/internal/schedules", async (req, reply) => {
    const token = String(req.headers["x-hq-token"] ?? "");
    if (!verifyToken("internal", "hermes", token)) return reply.code(401).send({ error: "unauthorized" });
    return (await pool.query(`SELECT agent, schedule_id, cron, enabled FROM schedule_overrides`)).rows;
  });
}

export const internalTokenForHermes = () => deriveToken("internal", "hermes");
