import { config } from "./config.js";
import { agents, routerAgent } from "./agents.js";
import { budgetFor, costCents, recordUsage, emptyUsage, absorbUsage } from "./usage.js";

const EVERYONE = /\b(everyone|every one|everybody|all of you|whole team|team,|team:|team\?|@all)\b/i;

export function candidatesFor(groupKey: string): string[] {
  if (groupKey === "exec") return ["atlas", "audrey"];
  return agents.filter((a) => a.groups.includes(groupKey) && a.id !== "atlas" && a.id !== "audrey").map((a) => a.id);
}

export interface RouteDecision {
  agents: string[];
  reason: string;
  usedModel: boolean;
}

/**
 * Picks the 1–3 agents best placed to answer Nyla's message in a group.
 * "everyone" / "team" sends it to every field agent in the group.
 */
export async function routeQuestion(groupKey: string, question: string): Promise<RouteDecision> {
  const candidates = candidatesFor(groupKey);
  if (EVERYONE.test(question)) return { agents: candidates, reason: "asked the whole team", usedModel: false };
  if (candidates.length === 1) return { agents: candidates, reason: "only agent here", usedModel: false };

  const fallback: RouteDecision = { agents: ["atlas"], reason: "router unavailable, sent to Atlas", usedModel: false };
  if (!config.anthropicKey) return fallback;
  const budget = await budgetFor(routerAgent.id);
  if (budget.blocked) return { ...fallback, reason: "router budget reached, sent to Atlas" };

  const roster = candidates
    .map((id) => agents.find((a) => a.id === id)!)
    .map((a) => `- ${a.id}: ${a.name}, ${a.title}. ${a.role}`)
    .join("\n");

  const system =
    "You route a business owner's message to the AI staff best placed to answer it. " +
    "Pick the 1 to 3 agents whose role most directly covers the question; pick more than one only when each adds a different, useful angle. " +
    "Greetings, thanks and small talk go to the single most relevant agent. " +
    'Reply with JSON only: {"agents":["id",...],"reason":"short reason"}. Use only ids from the roster.';

  try {
    const res = await fetch(`${config.anthropicUpstream.replace(/\/$/, "")}/v1/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": config.anthropicKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: config.haikuModel,
        max_tokens: 200,
        system,
        messages: [{ role: "user", content: `Roster:\n${roster}\n\nMessage:\n${question.slice(0, 4000)}` }],
      }),
      signal: AbortSignal.timeout(20_000),
    });
    const data: any = await res.json();
    const usage = emptyUsage();
    absorbUsage(usage, data);
    await recordUsage({
      agent: routerAgent.id,
      provider: "anthropic",
      model: config.haikuModel,
      usage,
      cost: costCents("router", usage),
      status: res.status,
    });
    if (!res.ok) return fallback;

    const text: string = (data?.content ?? []).map((c: any) => (c?.type === "text" ? c.text : "")).join("");
    const json = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
    const picked = (Array.isArray(json.agents) ? json.agents : [])
      .map((x: unknown) => String(x))
      .filter((id: string, i: number, arr: string[]) => candidates.includes(id) && arr.indexOf(id) === i)
      .slice(0, 3);
    if (!picked.length) return fallback;
    return { agents: picked, reason: String(json.reason ?? "").slice(0, 200), usedModel: true };
  } catch {
    return fallback;
  }
}
