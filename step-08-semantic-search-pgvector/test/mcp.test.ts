// /mcp without credentials: everything is refused, even ping, with the
// challenge MCP clients use to find the authorization server.
import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";

// Every MCP call in the 2026-07-28 spec is a standalone JSON-RPC POST.
async function mcp(method: string, params: Record<string, unknown> = {}, headers: Record<string, string> = {}): Promise<Response> {
  return exports.default.fetch("http://localhost/mcp", {
    method: "POST",
    headers: {
      // Real requests always carry Host; the handler checks it (DNS-rebinding
      // protection), so the test sets it the way a client would.
      host: "localhost",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}

describe("step 08 /mcp without a token", () => {
  // The first request into the test isolate loads the Worker and its whole
  // dependency graph (MCP SDK, zod, agents, Better Auth) through Vitest's
  // module runner. That cold load is a one-time cost (about 1 s on Linux,
  // several seconds on Windows, where file access is slower), so it is paid
  // here with its own timeout instead of inside whichever test runs first.
  // Each test below keeps Vitest's default 5 s limit.
  beforeAll(async () => {
    await exports.default.fetch("http://localhost/");
  }, 60_000);

  it("returns 404 outside the served paths", async () => {
    // "/" is served: it redirects to the account page (test/pages.test.ts).
    for (const path of ["/nope", "/mcp/", "/index.html"]) {
      const res = await exports.default.fetch(`http://localhost${path}`);
      expect(res.status, path).toBe(404);
    }
  });

  it("refuses ping and tools/list with a 401 challenge", async () => {
    for (const [method, params] of [
      ["tools/call", { name: "ping", arguments: {} }],
      ["tools/list", {}],
    ] as const) {
      const res = await mcp(method, params);
      expect(res.status, method).toBe(401);
      const challenge = res.headers.get("www-authenticate") ?? "";
      expect(challenge).toMatch(/^Bearer /);
      expect(challenge).toContain('resource_metadata="http://localhost/.well-known/oauth-protected-resource/mcp"');
      expect(challenge).toContain('scope="openid"');
      // No token at all: no error code (RFC 6750 section 3.1).
      expect(challenge).not.toContain("error=");
      expect(await res.text()).not.toContain("reachable");
    }
  });

  it("refuses a malformed Authorization header or a token in the URL", async () => {
    const basic = await mcp("tools/call", { name: "ping", arguments: {} }, { authorization: "Basic dXNlcjpwYXNz" });
    expect(basic.status).toBe(401);
    const inUrl = await exports.default.fetch("http://localhost/mcp?access_token=abc", {
      method: "POST",
      headers: { host: "localhost", "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "ping", arguments: {} } }),
    });
    expect(inUrl.status).toBe(401);
  });
});
