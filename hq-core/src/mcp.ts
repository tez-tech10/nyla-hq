import type { FastifyInstance } from "fastify";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { agents, getAgent, verifyToken } from "./agents.js";
import { TOOLS } from "./tools/index.js";
import { OnlyMonsterError } from "./onlymonster.js";

const MAX_RESULT_CHARS = 60_000;

/** Fails fast at boot if agents.json names a tool that does not exist. */
export function checkToolScopes(): void {
  for (const agent of agents) {
    const unknown = agent.tools.filter((t) => !TOOLS[t]);
    if (unknown.length) throw new Error(`agents.json: ${agent.id} lists unknown tools: ${unknown.join(", ")}`);
  }
}

function buildServer(agentId: string): McpServer {
  const agent = getAgent(agentId)!;
  const server = new McpServer({ name: "nyla-hq", version: "0.1.0" });

  for (const name of agent.tools) {
    const tool = TOOLS[name];
    server.registerTool(name, { description: tool.description, inputSchema: tool.input }, async (args: unknown) => {
      try {
        const result = await tool.run(args ?? {}, { agent: agentId });
        let text = JSON.stringify(result ?? null, null, 1);
        if (text.length > MAX_RESULT_CHARS) text = text.slice(0, MAX_RESULT_CHARS) + "\n…(truncated; narrow the date range or use the cursor)";
        return { content: [{ type: "text" as const, text }] };
      } catch (err) {
        const message =
          err instanceof OnlyMonsterError
            ? err.message
            : `Tool ${name} failed: ${(err as Error).message ?? String(err)}`;
        return { isError: true, content: [{ type: "text" as const, text: message }] };
      }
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
