import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { registerTools } from "./tools";

// The factory runs on every request: it builds a fresh McpServer, registers the
// tools and answers that one request. Nothing about a request is kept in module
// scope, so any copy of the Worker can answer any request.
function createServer(): McpServer {
  const server = new McpServer({ name: "stockroom-hello", version: "1.0.0" });
  registerTools(server);
  return server;
}

// The handler is created once, when the Worker starts. It holds no request data,
// only the factory and its options.
const handler = createMcpHandler(createServer, { route: "/mcp" });

// The default export is an object with fetch(), not the handler itself:
// Wrangler treats a function default export as an entrypoint class.
export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/mcp") {
      return handler(request, env, ctx);
    }
    return new Response("Not found. The MCP endpoint is /mcp.", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
