// Which tools the MCP server lists, by the caller's role, and what a direct
// call does (src/mcp/server.ts). The role comes only from the verified
// context in authInfo.extra (src/auth/mcp-auth.ts reads it from D1 for each
// request). The company service here is a recorder: it shows whether a call
// reached the service at all. The service's own role checks against D1 are
// tested end to end in test/company-tools.test.ts.
import { type AuthInfo, createMcpHandler } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import type { McpTenantContext } from "../../src/auth/mcp-auth";
import type { Role } from "../../src/auth/membership";
import type { CompanyService } from "../../src/company/service";
import type { SalesReader } from "../../src/data/sales";
import { createServer, type McpRequestServices } from "../../src/mcp/server";

const handler = createMcpHandler(createServer);
// The tools that change the company: listed to owners and admins only.
const MANAGE = ["update_company_settings", "invite_member", "remove_member"] as const;
// Listed to every role, including the read-only get_company_settings and
// (Step 09) open_order_form, which only reads.
const EVERYONE = ["get_company_settings", "get_order", "list_my_companies", "list_orders", "open_order_form", "ping", "sales_summary"];

function authFor(role: Role) {
  const calls: string[] = [];
  const company = new Proxy({} as CompanyService, {
    get: (_t, name) => async () => {
      calls.push(String(name));
      if (name === "updateSettings") return { currency: "USD", fiscalYearStartMonth: 1, salesThresholdCents: 100, updatedAt: "2026-12-05T00:00:00.000Z" };
      return { status: "confirmation_required", confirmation: "0000000000.code", expiresAt: "2026-12-05T00:00:00.000Z", summary: "recorded" };
    },
  });
  const sales = new Proxy({} as SalesReader, { get: () => () => Promise.reject(new Error("no sales reads here")) });
  const tenant: McpTenantContext = Object.freeze({ userId: `user-${role}`, orgId: "org-1", role, tier: "shared", clientId: "test-client", requestId: crypto.randomUUID() });
  const services: McpRequestServices = { tenant, sales, company };
  const authInfo: AuthInfo = { token: "verified-elsewhere", clientId: "test-client", scopes: ["openid"], extra: { ...services } };
  return { authInfo, calls };
}

async function rpc(body: unknown, authInfo: AuthInfo | undefined) {
  const res = await handler.fetch(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify(body),
    }),
    { authInfo },
  );
  const raw = await res.text();
  return JSON.parse(res.headers.get("content-type")?.includes("text/event-stream") ? raw.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5)).join("") : raw) as {
    result?: { tools?: { name: string }[]; isError?: boolean; content?: { text: string }[] };
    error?: { code: number; message: string };
  };
}

const listed = async (authInfo: AuthInfo | undefined) =>
  ((await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }, authInfo)).result!.tools ?? []).map((t) => t.name).sort();
const callTool = (name: string, args: Record<string, unknown>, authInfo: AuthInfo | undefined) =>
  rpc({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } }, authInfo);
const ARGS = { update_company_settings: { fiscal_year_start_month: 4 }, invite_member: { email: "someone@example.test", role: "member" }, remove_member: { email: "someone@example.test" } } as const;

describe("tool list by role", () => {
  it("lists update_company_settings, invite_member and remove_member to owners and admins", async () => {
    for (const role of ["owner", "admin"] as const) {
      expect(await listed(authFor(role).authInfo), role).toEqual([...EVERYONE, ...MANAGE].sort());
    }
  });

  it("does not list them to a member, or without a verified company context; get_company_settings stays listed", async () => {
    expect(await listed(authFor("member").authInfo)).toEqual(EVERYONE);
    expect(await listed(undefined)).toEqual(EVERYONE);
    expect(EVERYONE).toContain("get_company_settings");
  });

  it("follows the role of each request: a new list after a role change", async () => {
    // Each request builds its own server from that request's context, so the
    // same person gets a different list as soon as their role changes.
    const sequence = ["member", "admin", "member", "owner"] as const;
    const lists = [];
    for (const role of sequence) lists.push(await listed(authFor(role).authInfo));
    expect(lists).toEqual([EVERYONE, [...EVERYONE, ...MANAGE].sort(), EVERYONE, [...EVERYONE, ...MANAGE].sort()]);
  });
});

describe("direct calls by role", () => {
  it("passes an owner's and an admin's calls on to the company service, which checks the role itself", async () => {
    for (const role of ["owner", "admin"] as const) {
      const { authInfo, calls } = authFor(role);
      for (const name of MANAGE) {
        const res = await callTool(name, ARGS[name], authInfo);
        expect(res.error, `${role} ${name}`).toBeUndefined();
        expect(res.result?.isError, `${role} ${name}`).toBeFalsy();
      }
      expect(calls).toEqual(["updateSettings", "inviteMember", "removeMember"]);
    }
  });

  it("refuses a member's direct call as an unknown tool, before it reaches the company service", async () => {
    const { authInfo, calls } = authFor("member");
    for (const name of MANAGE) {
      const res = await callTool(name, ARGS[name], authInfo);
      const refused = res.error !== undefined || res.result?.isError === true;
      expect(refused, name).toBe(true);
      expect(JSON.stringify(res), name).toMatch(/not found|unknown/i);
    }
    expect(calls).toEqual([]);
  });
});
