import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

// Created once, when the Worker starts. For every request it calls the
// factory, which builds a fresh McpServer with the Worker's bindings (KV).
// `env` here holds only bindings and config, never request data.
const mcpHandler = createMcpHandler(() => createServer(env), { route: "/mcp" });

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const { pathname } = new URL(request.url);

    if (pathname === "/mcp") {
      return mcpHandler(request, env, ctx);
    }

    if (pathname === "/") {
      return new Response("learn-mcp-step-02: notes MCP server at /mcp\n", {
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }

    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
