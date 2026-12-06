import type { FastifyInstance } from "fastify";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { agents, getAgent, verifyToken, type Agent } from "./agents.js";
import { TOOLS } from "./tools/index.js";
import { OnlyMonsterError } from "./onlymonster.js";
import { pool, withWorkspace } from "./db.js";
import { audit, isPaused } from "./guard.js";

const MAX_RESULT_CHARS = 60_000;

/** Fails fast at boot if agents.json names a tool that does not exist. */
export function checkToolScopes(): void {
  for (const agent of agents) {
    const unknown = agent.tools.filter((t) => !TOOLS[t]);
    if (unknown.length) throw new Error(`agents.json: ${agent.id} lists unknown tools: ${unknown.join(", ")}`);
  }
}

const workspaceArg = z
  .string()
  .max(41)
  .optional()
  .describe("Workspace (creator or business) id, e.g. nyla. Leave out for your default workspace.");

export class WorkspaceError extends Error {}

/** Which workspace a call runs in, checked against the workspace's status and active services. */
export async function resolveWorkspace(agent: Agent, requested: string | undefined): Promise<string> {
  if (requested === "all") {
    if (!agent.cross_workspace) throw new WorkspaceError(`${agent.name} can only work in one workspace at a time.`);
    return "all";
  }
  const { rows } = await pool.query<{ id: string; status: string; services: string[] | null }>(
    `SELECT id, status, services FROM workspaces
      WHERE id = COALESCE($1, $2, (SELECT value FROM settings WHERE key = 'default_workspace'), 'nyla')`,
    [requested ?? null, agent.default_workspace ?? null],
  );
  const ws = rows[0];
  if (!ws) throw new WorkspaceError(`Unknown workspace "${requested}". Use hq_workspaces_list.`);
  if (ws.status === "offboarded") throw new WorkspaceError(`Workspace ${ws.id} is offboarded.`);
  if (ws.services && !ws.services.includes(agent.id)) {
    throw new WorkspaceError(`${agent.name} is not active for workspace ${ws.id}.`);
  }
  return ws.id;
}

/** Runs one tool call: pause check, workspace isolation, audit log. */
export async function runTool(agentId: string, name: string, rawArgs: Record<string, unknown>) {
  const agent = getAgent(agentId)!;
  const tool = TOOLS[name]!;
  const started = Date.now();
  const { workspace: requested, ...args } = rawArgs ?? {};
  let workspace: string | undefined;
  try {
    if (await isPaused(agentId)) {
      await audit({ actor: agentId, action: name, input: args, outcome: "denied", error: "paused" });
      return { ok: false as const, message: `${agent.name} is paused by the owner. Nothing was done.` };
    }
    workspace = await resolveWorkspace(agent, requested as string | undefined);
    if (workspace === "all" && !tool.allWorkspaces) throw new WorkspaceError(`${name} works on one workspace at a time; pass a workspace id.`);
    const ctx = { agent: agentId, workspace };
    const parsed = z.object(tool.input).parse(args); // defaults and validation, also for non-MCP callers
    const result = workspace === "all" ? await tool.run(parsed, ctx) : await withWorkspace(workspace, () => tool.run(parsed, ctx));
    await audit({ workspace, actor: agentId, action: name, input: args, outcome: "ok", durationMs: Date.now() - started });
    return { ok: true as const, result };
  } catch (err) {
    const message =
      err instanceof OnlyMonsterError || err instanceof WorkspaceError
        ? err.message
        : `Tool ${name} failed: ${(err as Error).message ?? String(err)}`;
    await audit({ workspace, actor: agentId, action: name, input: args, outcome: "error", error: message, durationMs: Date.now() - started });
    return { ok: false as const, message };
  }
}

function buildServer(agentId: string): McpServer {
  const agent = getAgent(agentId)!;
  const server = new McpServer({ name: "nyla-hq", version: "0.2.0" });

  for (const name of agent.tools) {
    const tool = TOOLS[name];
    const inputSchema = { ...tool.input, workspace: workspaceArg };
    server.registerTool(name, { description: tool.description, inputSchema }, async (args: unknown) => {
      const out = await runTool(agentId, name, (args ?? {}) as Record<string, unknown>);
      if (!out.ok) return { isError: true, content: [{ type: "text" as const, text: out.message }] };
      let text = JSON.stringify(out.result ?? null, null, 1);
      if (text.length > MAX_RESULT_CHARS) text = text.slice(0, MAX_RESULT_CHARS) + "\n…(truncated; narrow the date range or use the cursor)";
      return { content: [{ type: "text" as const, text }] };
    });
  }
  return server;
}

/**
 * Stateless Streamable HTTP MCP endpoint. Each request authenticates the agent
 * (X-Agent + Bearer token derived from HQ_SHARED_SECRET) and gets a server that
 * only registers the tools listed for that agent, so out-of-scope tools don't exist for it.
 */
export async function registerMcp(app: FastifyInstance): Promise<void> {
  app.post("/mcp", async (req, reply) => {
    const agentId = String(req.headers["x-agent"] ?? "");
    const auth = req.headers.authorization ?? "";
    const token = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : undefined;
    if (!verifyToken("mcp", agentId, token)) {
      return reply.code(401).send({ jsonrpc: "2.0", error: { code: -32001, message: "Unauthorized agent" }, id: null });
    }

    const server = buildServer(agentId);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    reply.raw.on("close", () => {
      transport.close().catch(() => undefined);
      server.close().catch(() => undefined);
    });
    await server.connect(transport);
    reply.hijack();
    await transport.handleRequest(req.raw, reply.raw, req.body);
  });

  const notAllowed = { jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed (stateless server)" }, id: null };
  app.get("/mcp", async (_req, reply) => reply.code(405).send(notAllowed));
  app.delete("/mcp", async (_req, reply) => reply.code(405).send(notAllowed));
}
