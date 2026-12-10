import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { BASE, signUpAndConnect } from "./helpers";

// /mcp is protected: these tests check the 401 a client sees before signing
// in, and that tool handlers get the caller's identity from the token and the
// database, never from tool arguments.

const PROTOCOL_VERSION = "2026-07-28";

function callTool(tool: string, args: Record<string, unknown>, authorization?: string) {
  return exports.default.fetch(
    new Request(`${BASE}/mcp`, {
      method: "POST",
      headers: {
        // A real client always sends Host; the MCP handler rejects requests without it.
        Host: new URL(BASE).host,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": PROTOCOL_VERSION,
        "Mcp-Method": "tools/call",
        "Mcp-Name": tool,
        ...(authorization ? { Authorization: authorization } : {}),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: tool,
          arguments: args,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
            "io.modelcontextprotocol/clientCapabilities": {},
            "io.modelcontextprotocol/clientInfo": { name: "auth-test", version: "1.0.0" },
          },
        },
      }),
    }),
  );
}

async function myAccess(accessToken: string) {
  const response = await callTool("get_my_access", {}, `Bearer ${accessToken}`);
  return { response, body: response.status === 200 ? ((await response.json()) as any) : null };
}

describe("unauthenticated requests", () => {
  it("answers 401 with a pointer to the protected-resource metadata when there is no token", async () => {
    const response = await callTool("describe_schema", {});
    expect(response.status).toBe(401);
    const challenge = response.headers.get("WWW-Authenticate") ?? "";
    expect(challenge).toMatch(/^Bearer /);
    expect(challenge).toContain(`resource_metadata="${BASE}/.well-known/oauth-protected-resource/mcp"`);
    // The body is a JSON-RPC error, so MCP clients can show it.
    expect(((await response.json()) as { error?: unknown }).error).toBeDefined();
  });

  it("answers 401 for a malformed or tampered token", async () => {
    expect((await callTool("describe_schema", {}, "Bearer not-a-real-token")).status).toBe(401);

    // A real token whose payload was edited (say, to another company) no
    // longer matches its signature.
    const { accessToken } = await signUpAndConnect("Mallory");
    const [header, payload, signature] = accessToken.split(".");
    const claims = JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/")));
    claims.org_id = "someone-elses-company";
    const forged = btoa(JSON.stringify(claims)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const response = await callTool("describe_schema", {}, `Bearer ${header}.${forged}.${signature}`);
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toContain("invalid_token");
  });
});

describe("identity in tool handlers", () => {
  it("gives tools the user id and company from the token and the role from the database", async () => {
    const user = await signUpAndConnect("Ana");
    const { response, body } = await myAccess(user.accessToken);
    expect(response.status).toBe(200);
    // Ana owns her personal company, and owner counts as admin.
    expect(body.result.structuredContent).toEqual({ userId: user.userId, orgId: user.orgId, role: "admin" });
  });

  it("ignores identity sent as tool arguments", async () => {
    const user = await signUpAndConnect("Ben");
    const response = await callTool(
      "get_my_access",
      { userId: "someone-else", orgId: "another-company", role: "admin" },
      `Bearer ${user.accessToken}`,
    );
    const body = (await response.json()) as any;
    expect(body.result.structuredContent.userId).toBe(user.userId);
    expect(body.result.structuredContent.orgId).toBe(user.orgId);
  });

  it("sees a demotion on the very next call, with the same token", async () => {
    const user = await signUpAndConnect("Cara");
    await env.DB.prepare(`UPDATE "member" SET "role" = 'member' WHERE "userId" = ? AND "organizationId" = ?`)
      .bind(user.userId, user.orgId)
      .run();
    const { body } = await myAccess(user.accessToken);
    expect(body.result.structuredContent.role).toBe("member");
  });

  it("refuses a removed member with 403, with the same token", async () => {
    const user = await signUpAndConnect("Dev");
    await env.DB.prepare(`DELETE FROM "member" WHERE "userId" = ? AND "organizationId" = ?`)
      .bind(user.userId, user.orgId)
      .run();
    const { response } = await myAccess(user.accessToken);
    expect(response.status).toBe(403);
  });
});
