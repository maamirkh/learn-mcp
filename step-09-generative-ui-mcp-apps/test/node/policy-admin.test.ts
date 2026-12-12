// add_policy_document over MCP, against the offline Postgres, with the test
// embedder: who may call it, what one call and two calls do, and that a
// replaced document is what search finds afterwards.
import { type AuthInfo, createMcpHandler } from "@modelcontextprotocol/server";
import { beforeAll, describe, expect, it } from "vitest";
import { testEmbedder } from "../../src/ai/embedder";
import type { McpTenantContext } from "../../src/auth/mcp-auth";
import type { CompanyService } from "../../src/company/service";
import { createPolicySearch } from "../../src/data/policies";
import { createPolicyAdmin, PolicyAdminError } from "../../src/data/policy-admin";
import { createSalesReader } from "../../src/data/sales";
import { createServer, type McpRequestServices } from "../../src/mcp/server";
import { asRole, freshPool, ORG_A, ORG_B, PGLITE_SETUP_TIMEOUT_MS, type TestDb } from "./helpers/pglite-db";

const SECRET = "test-only-secret-not-for-any-deployed-worker";
const SHIPPING = "# Shipping\n1. Orders over 500 dollars ship free.\n2. Orders ship within two business days.";

let pool: { take(): TestDb };
beforeAll(async () => {
  pool = await freshPool(5);
}, PGLITE_SETUP_TIMEOUT_MS);

const handler = createMcpHandler(createServer);
const unusedCompany = new Proxy({} as CompanyService, { get: () => () => Promise.reject(new Error("not used")) });

type Role = McpTenantContext["role"];
/** roleNow: the role D1 would report at call time (it can differ from the role at connect time). */
function authFor(db: TestDb, orgId: string, role: Role, roleNow: Role | null = role): AuthInfo {
  const tenant: McpTenantContext = Object.freeze({ userId: `user-${orgId}`, orgId, role, tier: "shared", clientId: "c", requestId: crypto.randomUUID() });
  const database = asRole(db, "stockroom_app");
  const authorize = async () => {
    if (!roleNow) throw new PolicyAdminError("forbidden", "You are no longer a member of this company.");
    if (roleNow === "member") throw new PolicyAdminError("forbidden", "Only an owner or admin of this company can add or replace policy documents. Your role here is member.");
  };
  const services: McpRequestServices = {
    tenant,
    sales: createSalesReader(database, orgId),
    company: unusedCompany,
    policies: createPolicySearch(database, orgId, testEmbedder()),
    policyAdmin: createPolicyAdmin({ db: database, orgId, userId: tenant.userId, embedder: testEmbedder(), authorize, secret: SECRET }),
  };
  return { token: "verified-elsewhere", clientId: "c", scopes: ["openid"], extra: { ...services } };
}

type Rpc = { result?: { isError?: boolean; content: { text: string }[]; structuredContent?: Record<string, any>; tools?: { name: string; annotations?: Record<string, unknown> }[] } };
async function rpc(authInfo: AuthInfo, method: string, params: Record<string, unknown> = {}): Promise<Rpc> {
  const res = await handler.fetch(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
    { authInfo },
  );
  const raw = await res.text();
  return JSON.parse(res.headers.get("content-type")?.includes("text/event-stream") ? raw.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5)).join("") : raw);
}
const add = (auth: AuthInfo, args: Record<string, unknown>) => rpc(auth, "tools/call", { name: "add_policy_document", arguments: args });
const search = (auth: AuthInfo, question: string) => rpc(auth, "tools/call", { name: "search_sales_policy", arguments: { question } });

describe("add_policy_document", () => {
  it("is offered to owners and admins only, marked destructive, and refuses a demoted admin at call time", async () => {
    const db = pool.take();
    const names = async (role: Role) => (await rpc(authFor(db, ORG_A, role), "tools/list")).result!.tools!.map((t) => t.name);
    expect(await names("member")).not.toContain("add_policy_document");
    expect(await names("admin")).toContain("add_policy_document");
    const t = (await rpc(authFor(db, ORG_A, "owner"), "tools/list")).result!.tools!.find((x) => x.name === "add_policy_document")!;
    expect(t.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    // Connected as admin, demoted to member since: refused, nothing written.
    const demoted = await add(authFor(db, ORG_A, "admin", "member"), { document: "shipping", text: SHIPPING });
    expect(demoted.result!.isError).toBe(true);
    expect(demoted.result!.content[0]!.text).toMatch(/Your role here is member/);
    expect((await db.query("SELECT count(*)::int AS n FROM sales.policy_documents")).rows).toEqual([{ n: 0 }]);
  });

  it("saves a new document in one call, and search cites its rules", async () => {
    const db = pool.take();
    const r = await add(authFor(db, ORG_A, "admin"), { document: "shipping", text: SHIPPING });
    expect(r.result!.structuredContent).toMatchObject({ status: "saved", document: "shipping", title: "Shipping", version: 1, rules: 2, replaced: false });
    const s = await search(authFor(db, ORG_A, "member"), "Do orders over 500 dollars ship free?");
    expect(s.result!.structuredContent!.passages[0]).toMatchObject({ document: "shipping", line: 1 });
    // Company B sees none of it.
    const b = await search(authFor(db, ORG_B, "member"), "Do orders over 500 dollars ship free?");
    expect(b.result!.structuredContent!.abstained).toBe(true);
  });

  it("replaces an existing document only with a confirmation bound to the exact new text", async () => {
    const db = pool.take();
    const owner = authFor(db, ORG_A, "owner");
    await add(owner, { document: "shipping", text: SHIPPING });
    const v2 = "# Shipping\n1. Orders over 300 dollars ship free.";
    const first = await add(owner, { document: "shipping", text: v2 });
    expect(first.result!.structuredContent).toMatchObject({ status: "confirmation_required" });
    expect(first.result!.structuredContent!.summary).toMatch(/version 1, 2 rule\(s\).*1 rule\(s\)/);
    const code = first.result!.structuredContent!.confirmation as string;
    // The same code with different text is refused, and nothing changes.
    const swapped = await add(owner, { document: "shipping", text: "# Shipping\n1. Everything ships free.", confirmation: code });
    expect(swapped.result!.structuredContent!.error).toBe("invalid_confirmation");
    // Another person in the same company can't use it either.
    const other = authFor(db, ORG_A, "owner");
    (other.extra as McpRequestServices).policyAdmin = createPolicyAdmin({
      db: asRole(db, "stockroom_app"),
      orgId: ORG_A,
      userId: "someone-else",
      embedder: testEmbedder(),
      authorize: async () => {},
      secret: SECRET,
    });
    expect((await add(other, { document: "shipping", text: v2, confirmation: code })).result!.structuredContent!.error).toBe("invalid_confirmation");
    // The right code with the right text replaces it: version 2, one rule.
    const done = await add(owner, { document: "shipping", text: v2, confirmation: code });
    expect(done.result!.structuredContent).toMatchObject({ status: "saved", version: 2, rules: 1, replaced: true });
    const s = await search(authFor(db, ORG_A, "member"), "Do orders over 300 dollars ship free?");
    expect(s.result!.structuredContent!.passages.map((p: { text: string }) => p.text)).toEqual(["Orders over 300 dollars ship free."]);
    // A used code can't replace it again: the version it was bound to is gone.
    expect((await add(owner, { document: "shipping", text: v2, confirmation: code })).result!.structuredContent!.error).toBe("invalid_confirmation");
  });

  it("gives clear errors for text it can't split, a bad name and a document that is too large", async () => {
    const db = pool.take();
    const admin = authFor(db, ORG_A, "admin");
    const prose = await add(admin, { document: "notes", text: "# Notes\nJust some prose without numbered rules." });
    expect(prose.result!.isError).toBe(true);
    expect(prose.result!.content[0]!.text).toMatch(/No numbered rules/);
    expect((await add(admin, { document: "Bad Name", text: SHIPPING })).result!.isError).toBe(true);
    const big = await add(admin, { document: "big", text: `# Big\n1. ${"x".repeat(20_001)}` });
    expect(big.result!.isError).toBe(true);
    expect(JSON.stringify(big)).toMatch(/too large/);
    expect((await db.query("SELECT count(*)::int AS n FROM sales.policy_documents")).rows).toEqual([{ n: 0 }]);
  });
});
