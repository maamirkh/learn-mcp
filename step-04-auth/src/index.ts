// Must stay the first import: see the comment in this file.
import "./load-zod-first";
import { McpServer } from "@modelcontextprotocol/server";
import { requireMcpAuth } from "@better-auth/mcp";
import { createMcpHandler } from "agents/mcp/server";
import { getAuth } from "./auth";
import { authPage } from "./auth-pages";
import { resolveIdentity, toAuthInfo } from "./identity";
import { sessionContext } from "./session-context";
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

// Every /mcp request needs a valid access token. requireMcpAuth checks its
// signature (against our own signing keys, no network call), issuer, audience
// (it must be for this server's /mcp, not some other resource) and expiry.
// Without a valid token it answers 401 with a WWW-Authenticate header that
// points to /.well-known/oauth-protected-resource/mcp, which is how Claude and
// ChatGPT discover where to sign the user in.
function protectedMcp(request: Request, env: Env): Promise<Response> {
  const resource = `${env.BETTER_AUTH_URL}/mcp`;
  const run = requireMcpAuth(
    getAuth(),
    async (verifiedRequest, claims) => {
      // The token is valid. Now check the user still belongs to the company in
      // it, and read their current role. Both come from the token and D1 only.
      const identity = await resolveIdentity(claims);
      if (!identity) return forbidden();
      // Hand the identity to the MCP SDK as standard auth info. Tool, resource
      // and prompt handlers read it with getIdentity(ctx).
      // "Bearer <token>" (or "DPoP <token>"): the token is the part after the scheme.
      const token = verifiedRequest.headers.get("Authorization")!.split(" ").slice(1).join(" ");
      return handler.fetch(verifiedRequest, { authInfo: toAuthInfo(identity, token, claims, resource) });
    },
    { resource, issuer: `${env.BETTER_AUTH_URL}/api/auth` },
  );
  return run(request);
}

// The token is genuine but its user has been removed from that company (or
// the company deleted). 403, not 401: signing in again with the same choice
// won't help, so the client shouldn't loop through sign-in.
function forbidden(): Response {
  return Response.json(
    {
      jsonrpc: "2.0",
      error: {
        code: -32000,
        message:
          "You are no longer a member of the company this connection was made for. " +
          "Reconnect and choose a company you belong to.",
      },
      id: null,
    },
    { status: 403 },
  );
}

// Security review fix: the 401 and 403 answers come from the token check, not
// the MCP handler, so they lacked CORS headers. A browser-based MCP client
// (the MCP Inspector, for one) then couldn't read the WWW-Authenticate header
// it needs to start sign-in. "*" is safe here: /mcp uses bearer tokens, never
// cookies, so no browser credentials are ever sent or exposed.
function withAuthCors(response: Response): Response {
  if (response.status !== 401 && response.status !== 403) return response;
  const headers = new Headers(response.headers);
  headers.set("Access-Control-Allow-Origin", "*");
  headers.set("Access-Control-Expose-Headers", "WWW-Authenticate");
  return new Response(response.body, { status: response.status, headers });
}

// The default export is an object with fetch(), not the handler itself:
// Wrangler treats a function default export as an entrypoint class.
export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/mcp") {
      // Security review fix: a browser's CORS preflight carries no token by
      // design, so it must not hit the token check. The MCP handler answers it
      // with CORS headers and runs no tools.
      if (request.method === "OPTIONS") return handler(request, env, ctx);
      return withAuthCors(await protectedMcp(request, env));
    }
    // Better Auth answers its own API (sign-in, OAuth endpoints, JWKS) and the
    // discovery documents clients read after a 401:
    //   /.well-known/oauth-protected-resource[/mcp]  where to sign in for /mcp
    //   /.well-known/oauth-authorization-server[/api/auth]  the auth server's endpoints
    if (url.pathname.startsWith("/api/auth/") || url.pathname.startsWith("/.well-known/")) {
      return getAuth().handler(request);
    }
    // The signed-in person, their companies and roles, for the picker and consent pages.
    if (url.pathname === "/session-context" && request.method === "GET") {
      return sessionContext(request);
    }
    // The sign-in, company and consent pages people see while connecting.
    const page = authPage(request);
    if (page) return page;
    return new Response("Not found. The MCP endpoint is /mcp.", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
