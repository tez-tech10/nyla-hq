import Fastify from "fastify";
import { config } from "./config.js";
import { migrate, pool, query } from "./db.js";
import { registerLlmProxy } from "./llm-proxy.js";
import { registerMcp, checkToolScopes } from "./mcp.js";
import { registerWebhooks } from "./webhooks.js";
import { startHqBot } from "./hq-bot.js";
import { startSyncScheduler } from "./sync.js";
import { startReports } from "./reports.js";
import { registerInternal } from "./models.js";
import { registerDashboard } from "./dashboard.js";
import { agents, groupChatIds } from "./agents.js";

async function main() {
  const app = Fastify({
    logger: {
      level: process.env.LOG_LEVEL ?? "info",
      redact: ["req.headers.authorization", "req.headers['x-api-key']", "req.headers['x-om-auth-token']"],
    },
    bodyLimit: 32 * 1024 * 1024,
  });

  checkToolScopes();
  await migrate((m) => app.log.info(m));

  app.get("/health", async () => {
    await query("SELECT 1");
    return {
      ok: true,
      agents: agents.length,
      groups: Object.keys(groupChatIds),
      onlymonster: Boolean(config.omToken),
      anthropic: Boolean(config.anthropicKey),
      xai: Boolean(config.xaiKey),
      hq_bot: Boolean(config.hqBotToken),
    };
  });

  // Each area gets its own encapsulated scope so its body parsing doesn't leak.
  await app.register(registerLlmProxy);
  await app.register(registerWebhooks);
  await app.register(registerMcp);
  await app.register(registerInternal);
  await app.register(registerDashboard);

  // "::" listens on IPv4 and IPv6, which Railway's private network needs. Fall back where IPv6 is off.
  try {
    await app.listen({ host: process.env.HOST ?? "::", port: config.port });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EAFNOSUPPORT") throw err;
    await app.listen({ host: "0.0.0.0", port: config.port });
  }

  const hqBot = startHqBot(app.log);
  const stopReports = startReports(app.log);
  const stopSync = config.omToken ? startSyncScheduler(app.log) : (app.log.warn("OM_API_TOKEN not set: OnlyMonster sync is off"), () => undefined);

  const shutdown = async (signal: string) => {
    app.log.info({ signal }, "shutting down");
    stopSync();
    stopReports();
    await hqBot?.stop().catch(() => undefined);
    await app.close().catch(() => undefined);
    await pool.end().catch(() => undefined);
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((err) => {
  console.error("[hq-core] fatal:", err);
  process.exit(1);
});
