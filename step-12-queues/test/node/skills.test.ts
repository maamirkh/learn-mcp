// Step 10: Skills over MCP, through the real MCP handler and createServer.
// The shared monthly-sales-review skill is listed, fetched by URI and read
// file by file, with digests that match the bytes served, and every answer is
// marked private. A test also ties the skill to the tools: every tool the
// skill names must still be offered, so renaming a tool breaks this test
// instead of the skill.
import { createHash } from "node:crypto";
import { type AuthInfo, createMcpHandler } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import type { McpTenantContext } from "../../src/auth/mcp-auth";
import type { Role } from "../../src/auth/membership";
import type { CompanyService } from "../../src/company/service";
import type { SalesReader } from "../../src/data/sales";
import { createServer, type McpRequestServices } from "../../src/mcp/server";
import { SKILL_BASE_URI } from "../../src/skills/catalog";
import { SHARED_SKILL_FILES } from "../../src/skills/skills.generated";

const handler = createMcpHandler(createServer);
const PROTOCOL = "2026-07-28";
const REVIEW = `${SKILL_BASE_URI}monthly-sales-review/SKILL.md`;

function authFor(role: Role, orgId = "org-1"): AuthInfo {
  const company = new Proxy({} as CompanyService, { get: () => () => Promise.reject(new Error("no company calls here")) });
  const sales = new Proxy({} as SalesReader, { get: () => () => Promise.reject(new Error("no sales reads here")) });
  const tenant: McpTenantContext = Object.freeze({ userId: `user-${role}`, orgId, role, tier: "shared", clientId: "test-client", requestId: crypto.randomUUID() });
  const services: McpRequestServices = { tenant, sales, company };
  return { token: "verified-elsewhere", clientId: "test-client", scopes: ["openid"], extra: { ...services } };
}

// `any`: a test-only JSON-RPC result, read field by field in the assertions.
type Rpc = { result?: any; error?: { code: number; message: string } };

// A 2026-07-28 request repeats its method (and, for resources/read, its URI) in
// headers, and declares the client's capabilities in _meta. The SDK refuses a
// request that misses any of these before it reaches the skills handlers.
async function rpc(method: string, params: Record<string, unknown>, authInfo: AuthInfo | undefined): Promise<Rpc> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": PROTOCOL,
    "mcp-method": method,
  };
  if (method === "resources/read") headers["mcp-name"] = String(params.uri);
  const _meta = { "io.modelcontextprotocol/protocolVersion": PROTOCOL, "io.modelcontextprotocol/clientCapabilities": {} };
  const res = await handler.fetch(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta } }),
    }),
    { authInfo },
  );
  const raw = await res.text();
  return JSON.parse(res.headers.get("content-type")?.includes("text/event-stream") ? raw.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5)).join("") : raw);
}

const sha256 = (text: string) => `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;

describe("the shared monthly-sales-review skill", () => {
  it("is listed to every role, privately cached", async () => {
    for (const role of ["owner", "admin", "member"] as const) {
      const { result, error } = await rpc("skills/list", {}, authFor(role));
      expect(error, role).toBeUndefined();
      expect(result.skills.map((s: { uri: string }) => s.uri)).toContain(REVIEW);
      expect(result.cacheScope).toBe("private");
      const review = result.skills.find((s: { uri: string }) => s.uri === REVIEW);
      expect(review.frontmatter.name).toBe("monthly-sales-review");
      expect(review.frontmatter.description).toMatch(/monthly sales review/i);
    }
  });

  it("lists every file with a digest and size that match the bytes served", async () => {
    const { result } = await rpc("skills/get", { uri: REVIEW }, authFor("member"));
    expect(result.cacheScope).toBe("private");
    const files = SHARED_SKILL_FILES["monthly-sales-review"]!;
    const manifest = result.skill.resources as { uri: string; digest: string; size: number }[];
    expect(manifest.map((r) => r.uri).sort()).toEqual(Object.keys(files).map((p) => `${SKILL_BASE_URI}monthly-sales-review/${p}`).sort());
    for (const entry of manifest) {
      const read = await rpc("resources/read", { uri: entry.uri }, authFor("member"));
      expect(read.error, entry.uri).toBeUndefined();
      expect(read.result.cacheScope, entry.uri).toBe("private");
      const text = read.result.contents[0].text as string;
      expect(sha256(text), entry.uri).toBe(entry.digest);
      expect(Buffer.byteLength(text, "utf8"), entry.uri).toBe(entry.size);
    }
  });

  it("refuses an unknown skill URI as invalid params", async () => {
    const { error } = await rpc("skills/get", { uri: `${SKILL_BASE_URI}no-such-skill/SKILL.md` }, authFor("member"));
    expect(error?.code).toBe(-32602);
    // The code alone isn't proof: a malformed request gets -32602 too.
    expect(error?.message).toMatch(/no skill is served at/i);
  });

  it("holds no company's data: the same bytes for two companies", async () => {
    const a = await rpc("resources/read", { uri: REVIEW }, authFor("member", "org-a"));
    const b = await rpc("resources/read", { uri: REVIEW }, authFor("member", "org-b"));
    expect(a.result.contents[0].text).toBe(b.result.contents[0].text);
    expect(a.result.contents[0].text).not.toMatch(/org-a|org-b/);
  });

  it("names only tools a member is offered, apart from the admin tool that sets the target", async () => {
    const toolsFor = async (role: Role) => new Set(((await rpc("tools/list", {}, authFor(role))).result.tools as { name: string }[]).map((t) => t.name));
    const offered = await toolsFor("member");
    // The skill tells the user that an owner or admin can set a target with
    // this tool; it never asks a member to call it. It must still exist.
    const ADMIN_ONLY = "update_company_playbook";
    expect(offered.has(ADMIN_ONLY)).toBe(false);
    expect((await toolsFor("admin")).has(ADMIN_ONLY)).toBe(true);
    const skill = Object.values(SHARED_SKILL_FILES["monthly-sales-review"]!).join("\n");
    // Tool names are written in backticks: `sales_summary`.
    const named = [...new Set([...skill.matchAll(/`([a-z]+(?:_[a-z]+)+)`/g)].map((m) => m[1]!))];
    expect(named.length).toBeGreaterThan(0);
    for (const tool of named.filter((t) => t !== ADMIN_ONLY)) expect(offered.has(tool), `the skill names ${tool}, which a member isn't offered`).toBe(true);
  });
});
