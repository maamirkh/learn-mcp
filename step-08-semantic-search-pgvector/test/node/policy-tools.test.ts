// search_sales_policy and find_products over MCP, against the offline
// Postgres with each demo company's sample policies loaded by the same code
// as npm run embed, using the deterministic test embedder.
import { type AuthInfo, createMcpHandler } from "@modelcontextprotocol/server";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { type Embedder, testEmbedder } from "../../src/ai/embedder";
import type { McpTenantContext } from "../../src/auth/mcp-auth";
import type { CompanyService } from "../../src/company/service";
import { createPolicySearch } from "../../src/data/policies";
import { createSalesReader } from "../../src/data/sales";
import { createServer, type McpRequestServices } from "../../src/mcp/server";
import { embedCompany, loadPolicyFiles } from "../../scripts/lib/embed-policies";
import { asRole, freshDatabase, ORG_A, ORG_B, PGLITE_SETUP_TIMEOUT_MS, pgliteSession, type TestDb } from "./helpers/pglite-db";

const STEP_DIR = join(import.meta.dirname, "..", "..");
let db: TestDb;
beforeAll(async () => {
  db = await freshDatabase({ target: "shared" });
  // Both companies in one database here, so a leak would be visible; the
  // router and dedicated database are covered in tests/tenancy.
  await embedCompany(pgliteSession(db), { orgId: ORG_A, target: "shared", documents: await loadPolicyFiles(STEP_DIR, "harbor"), embedder: testEmbedder(), write: true });
  await embedCompany(pgliteSession(db), { orgId: ORG_B, target: "shared", documents: await loadPolicyFiles(STEP_DIR, "ridgeline"), embedder: testEmbedder(), write: true });
}, PGLITE_SETUP_TIMEOUT_MS);

const handler = createMcpHandler(createServer);
const unusedCompany = new Proxy({} as CompanyService, { get: () => () => Promise.reject(new Error("not used")) });

function authFor(orgId: string, options: { embedder?: Embedder; withSearch?: boolean } = {}): AuthInfo {
  const tenant: McpTenantContext = Object.freeze({ userId: `user-${orgId}`, orgId, role: "member", tier: "shared", clientId: "c", requestId: crypto.randomUUID() });
  const database = asRole(db, "stockroom_app");
  const services: McpRequestServices = {
    tenant,
    sales: createSalesReader(database, orgId),
    company: unusedCompany,
    ...(options.withSearch === false ? {} : { policies: createPolicySearch(database, orgId, options.embedder ?? testEmbedder()) }),
  };
  return { token: "verified-elsewhere", clientId: "c", scopes: ["openid"], extra: { ...services } };
}

type Rpc = { result?: { isError?: boolean; content: { text: string }[]; structuredContent?: Record<string, any>; tools?: { name: string; annotations?: Record<string, unknown> }[] }; error?: unknown };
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
const tool = (auth: AuthInfo, name: string, args: Record<string, unknown>) => rpc(auth, "tools/call", { name, arguments: args });

describe("search_sales_policy", () => {
  it("cites document and line from the company's own policy", async () => {
    const r = await tool(authFor(ORG_A), "search_sales_policy", { question: "Can a customer return products after 30 days of delivery?" });
    expect(r.result!.isError).toBeFalsy();
    const top = r.result!.structuredContent!.passages[0];
    expect(top).toMatchObject({ document: "returns", line: 1 });
    expect(top.similarity).toBeGreaterThan(0.2);
    expect(r.result!.content[0]!.text).toMatch(/\(returns, line 1\)/);
    expect(r.result!.content[0]!.text).toMatch(/cite/);
  });

  it("gives each company its own rule for the same question", async () => {
    const q = { question: "How many days does a business customer have to pay an invoice?" };
    const a = await tool(authFor(ORG_A), "search_sales_policy", q);
    const b = await tool(authFor(ORG_B), "search_sales_policy", q);
    expect(a.result!.structuredContent!.passages[0].text).toMatch(/30 days/);
    expect(b.result!.structuredContent!.passages[0].text).toMatch(/14 days/);
  });

  it("abstains on a question the policies don't answer, with a message telling the model not to guess", async () => {
    const r = await tool(authFor(ORG_A), "search_sales_policy", { question: "What is the office wifi password?" });
    expect(r.result!.isError).toBeFalsy();
    expect(r.result!.structuredContent).toMatchObject({ abstained: true, passages: [] });
    expect(r.result!.content[0]!.text).toMatch(/don't cover/);
  });

  it("is read-only, refuses unknown arguments and too-short questions", async () => {
    const list = await rpc(authFor(ORG_A), "tools/list");
    const t = list.result!.tools!.find((x) => x.name === "search_sales_policy")!;
    expect(t.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect((await tool(authFor(ORG_A), "search_sales_policy", { question: "returns", orgId: ORG_B })).result?.isError).toBe(true);
    expect((await tool(authFor(ORG_A), "search_sales_policy", { question: "hi" })).result?.isError).toBe(true);
  });

  it("says search is unavailable when the embedder fails, without leaking the error", async () => {
    const broken: Embedder = { model: testEmbedder().model, embed: async () => Promise.reject(new Error("upstream secret detail")) };
    const r = await tool(authFor(ORG_A, { embedder: broken }), "search_sales_policy", { question: "returns after 30 days" });
    expect(r.result!.isError).toBe(true);
    expect(r.result!.content[0]!.text).toMatch(/not available right now/);
    expect(JSON.stringify(r)).not.toMatch(/upstream secret detail/);
  });

  it("is not offered when the Worker has no search service", async () => {
    const list = await rpc(authFor(ORG_A, { withSearch: false }), "tools/list");
    const names = list.result!.tools!.map((x) => x.name);
    expect(names).not.toContain("search_sales_policy");
    expect(names).not.toContain("find_products");
  });
});

describe("find_products", () => {
  it("finds the company's product by what it is for", async () => {
    const r = await tool(authFor(ORG_A), "find_products", { description: "a waterproof cover for cargo in the rain" });
    const products = r.result!.structuredContent!.products as { sku: string }[];
    expect(products[0]!.sku).toBe("HS-TARP-L");
    expect(products.every((p) => p.sku.startsWith("HS-"))).toBe(true);
  });

  it("never returns another company's product, and abstains when nothing is close", async () => {
    const r = await tool(authFor(ORG_B), "find_products", { description: "marine rope for mooring boats" });
    expect(JSON.stringify(r)).not.toMatch(/HS-/);
    expect(r.result!.structuredContent!.abstained).toBe(true);
    const lamp = await tool(authFor(ORG_B), "find_products", { description: "a light for reading at my desk", limit: 1 });
    expect(lamp.result!.structuredContent!.products.map((p: { sku: string }) => p.sku)).toEqual(["RR-LAMP-01"]);
  });
});
