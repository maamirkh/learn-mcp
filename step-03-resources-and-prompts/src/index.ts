import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { registerPrompts } from "./prompts";
import { registerResources } from "./resources";
import { registerTools } from "./tools";

// The factory runs on every request: it builds a fresh McpServer, registers the
// tools, resources and prompt, and answers that one request. Nothing about a
// request is kept in module scope, so any copy of the Worker can answer any request.
function createServer(): McpServer {
  const server = new McpServer(
    { name: "stockroom-notes", version: "1.0.0" },
    {
      // The resource list depends on the notes, which change often and (from
      // step 4) belong to one user, so clients must not cache it or share it.
      cacheHints: {
        "resources/list": { ttlMs: 0, cacheScope: "private" },
        "resources/templates/list": { ttlMs: 0, cacheScope: "private" },
      },
    },
  );
  // The tools get the handler's notifier so create_note and delete_note can tell
  // listening clients that the resource list changed. `handler` is defined below,
  // but this factory only runs later, when a request arrives.
  registerTools(server, handler.notify);
  registerResources(server);
  registerPrompts(server);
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
