import { createHmac, timingSafeEqual } from "node:crypto";
import { config, agentsFileContents } from "./config.js";

export type ModelKind = "haiku" | "grok";

export interface Agent {
  id: string;
  name: string;
  title: string;
  model: ModelKind;
  groups: string[];
  home: string;
  role: string;
  tools: string[];
  daily_cap_usd: number;
  self_improve?: boolean;
  chatter_dm?: boolean;
  chatter_room?: boolean;
}

export interface Group {
  name: string;
  env: string;
  router: boolean;
}

interface AgentsFile {
  groups: Record<string, Group>;
  agents: Agent[];
  router: { id: string; model: ModelKind; daily_cap_usd: number };
}

const file = JSON.parse(agentsFileContents()) as AgentsFile;

export const groups = file.groups;
export const agents: Agent[] = file.agents;
export const routerAgent = file.router;

const byId = new Map(agents.map((a) => [a.id, a]));
export const getAgent = (id: string) => byId.get(id);

/** Daily cap in cents from agents.json (agent_budgets rows override it). */
export function defaultCapCents(agentId: string): number {
  if (agentId === routerAgent.id) return Math.round(routerAgent.daily_cap_usd * 100);
  const agent = byId.get(agentId);
  return agent ? Math.round(agent.daily_cap_usd * 100) : 0;
}

/** Chat id (as configured in Railway) for each group key, e.g. team -> "-100123". */
export const groupChatIds: Record<string, string> = Object.fromEntries(
  Object.entries(groups)
    .map(([key, g]) => [key, process.env[g.env] ?? ""])
    .filter(([, id]) => id),
);

export function groupKeyForChat(chatId: string | number): string | undefined {
  const id = String(chatId);
  return Object.entries(groupChatIds).find(([, v]) => v === id)?.[0];
}

/** Tokens are derived, so hermes/render.py and hq-core never need to exchange them. */
export function deriveToken(purpose: "proxy" | "mcp", agentId: string): string {
  return createHmac("sha256", config.sharedSecret).update(`${purpose}:${agentId}`).digest("hex");
}

export function verifyToken(purpose: "proxy" | "mcp", agentId: string, presented: string | undefined): boolean {
  if (!presented || !byId.has(agentId)) return false;
  const expected = Buffer.from(deriveToken(purpose, agentId));
  const given = Buffer.from(presented);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

export function agentForBotUsername(username: string | undefined): string | undefined {
  if (!username) return undefined;
  const lower = username.toLowerCase();
  return Object.entries(config.botUsernames).find(([, u]) => u.toLowerCase() === lower)?.[0];
}

export function mentionFor(agentId: string): string {
  const username = config.botUsernames[agentId];
  return username ? `@${username}` : agentId;
}
