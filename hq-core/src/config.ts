import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";

function env(name: string, fallback?: string): string {
  const value = process.env[name] ?? fallback;
  return value === undefined ? "" : value;
}

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required variable ${name}`);
  return value;
}

function jsonEnv<T>(name: string, fallback: T): T {
  const raw = process.env[name];
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw new Error(`Variable ${name} is not valid JSON`);
  }
}

/** USD per million tokens. Override with PRICING_JSON when prices change. */
export interface ModelPrice {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
}

const DEFAULT_PRICING: Record<string, ModelPrice> = {
  // Confirm both against the providers' pricing pages and override with PRICING_JSON.
  haiku: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
  grok: { input: 3, output: 15, cacheRead: 0.75 },
};

function findAgentsFile(): string {
  const candidates = [
    process.env.AGENTS_FILE,
    "/app/agents.json",
    resolve(process.cwd(), "agents.json"),
    resolve(process.cwd(), "../agents.json"),
  ].filter(Boolean) as string[];
  const hit = candidates.find((p) => existsSync(p));
  if (!hit) throw new Error(`agents.json not found (looked in ${candidates.join(", ")})`);
  return hit;
}

export const config = {
  port: Number(env("PORT", "8080")),
  databaseUrl: requireEnv("DATABASE_URL"),
  sharedSecret: requireEnv("HQ_SHARED_SECRET"),

  anthropicKey: env("ANTHROPIC_API_KEY"),
  anthropicUpstream: env("ANTHROPIC_UPSTREAM", "https://api.anthropic.com"),
  xaiKey: env("XAI_API_KEY"),
  xaiUpstream: env("XAI_UPSTREAM", "https://api.x.ai"),
  haikuModel: env("HAIKU_MODEL", "claude-haiku-5-5"),
  pricing: { ...DEFAULT_PRICING, ...jsonEnv<Record<string, ModelPrice>>("PRICING_JSON", {}) },

  omToken: env("OM_API_TOKEN"),
  omBaseUrl: env("OM_BASE_URL", "https://omapi.onlymonster.ai"),
  omWebhookSecret: env("OM_WEBHOOK_SECRET"),
  timezone: env("HQ_TIMEZONE", "Asia/Riyadh"),

  hqBotToken: env("TG_HQ_TOKEN"),
  nylaTgId: requireEnv("NYLA_TG_ID"),
  adminTgId: requireEnv("ADMIN_TG_ID"),
  /** Telegram usernames of the agent bots, e.g. {"atlas":"NylaHQ_Atlas_bot"} (no @). */
  botUsernames: jsonEnv<Record<string, string>>("BOT_USERNAMES", {}),
  roundTimeoutSec: Number(env("ROUND_TIMEOUT_SEC", "90")),
  /** Telegram ids that may approve level-3 actions, pause agents and switch models. Default: Nyla and Tez. */
  ownerTgIds: env("OWNER_TG_IDS")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),

  /** Optional: lets /ai redeploy hermes so a model switch applies right away. */
  railwayApiToken: env("RAILWAY_API_TOKEN"),
  railwayHermesServiceId: env("RAILWAY_HERMES_SERVICE_ID"),
  railwayEnvironmentId: env("RAILWAY_ENVIRONMENT_ID"),

  /** Public https URL of hq-core, used for dashboard login links. */
  publicUrl: env("PUBLIC_URL", process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : ""),

  /** Where the dashboard is served (Netlify). Login links point here. Falls back to PUBLIC_URL/app. */
  dashboardUrl: env("DASHBOARD_URL"),

  /** Private URL of the worker (leo-render), woken when a video job is queued. */
  workerUrl: env("WORKER_URL", "http://leo-render.railway.internal:8080"),

  agentsFile: findAgentsFile(),
};

export const agentsFileContents = () => readFileSync(config.agentsFile, "utf8");
