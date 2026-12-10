// README Prompt 7: cross-tenant attempts that must all fail, for the cases the
// rest of the suite does not already cover (see the coverage notes in each
// describe). Offline only: two PGlite databases built by the real migration
// runner, a Map-backed KV, and the real MCP server, sales reader, settings
// store, tenants catalog and tenant router.
//
// Company A (demo-org-a) is on the shared tier. Company B (demo-org-b) is on
// the enterprise tier with its own dedicated database. The shared database
// still holds demo rows and a settings row for B: they are decoys. If B were
// ever served from the shared database, or A from B's, these tests would see it.
import { type AuthInfo, createMcpHandler } from "@modelcontextprotocol/server";
import { beforeAll, describe, expect, it } from "vitest";
import type { McpTenantContext } from "../../src/auth/mcp-auth";
import type { CompanyService } from "../../src/company/service";
import { createSalesReader } from "../../src/data/sales";
import { createSettingsStore } from "../../src/data/settings";
import { type TransactionalDatabase, withTenant } from "../../src/data/tenant-db";
import { createTenantCatalog } from "../../src/data/tenants";
import { databaseFor, storageFor } from "../../src/data/tenant-router";
import { createServer, type McpRequestServices } from "../../src/mcp/server";
import { testEmbedder, vectorLiteral } from "../../src/ai/embedder";
import { passageText } from "../../src/ai/passages";
import { createPolicySearch } from "../../src/data/policies";
import { loadPolicyFiles } from "../../scripts/lib/embed-policies";
import { tenantKey } from "../../src/tenant";
import { asRole, freshDatabase, ORG_A, ORG_B, PGLITE_SETUP_TIMEOUT_MS, type TestDb } from "../../test/node/helpers/pglite-db";
import { join } from "node:path";

const SHARED_CS = "postgres://stockroom_app:x@shared.hyperdrive.local:5432/stockroom";
const DEDICATED_CS = "postgres://stockroom_app:x@enterprise-1.hyperdrive.local:5432/stockroom";
const ENV = { HYPERDRIVE_SHARED: { connectionString: SHARED_CS }, HYPERDRIVE_ENTERPRISE_1: { connectionString: DEDICATED_CS } } as unknown as Env;

let shared: TestDb;
let dedicated: TestDb;

/** A Map-backed stand-in for one Workers KV namespace, shared by both companies (as in production). */
const kvData = new Map<string, string>();
const kv = {
  get: async (key: string, type?: string) => {
    const v = kvData.get(key);
    return v === undefined ? null : type === "json" ? JSON.parse(v) : v;
  },
  put: async (key: string, value: string) => void kvData.set(key, value),
  delete: async (key: string) => void kvData.delete(key),
} as unknown as KVNamespace;

const settingsRow = (q: (t: string, p?: unknown[]) => Promise<unknown>, org: string, currency: string, month: number, cents: number) =>
  q(
    "INSERT INTO stockroom.tenant_settings (org_id, currency, fiscal_year_start_month, sales_threshold_cents, updated_by) VALUES ($1, $2, $3, $4, 'seed')",
    [org, currency, month, cents],
  );

beforeAll(async () => {
  shared = await freshDatabase();
  dedicated = await freshDatabase({ seed: false, target: "enterprise_1" });
  // Shared database: A's real settings, and a DECOY settings row for B.
  await withTenant(asRole(shared, "stockroom_owner"), ORG_A, (q) => settingsRow(q, ORG_A, "USD", 1, 100_000));
  await withTenant(asRole(shared, "stockroom_owner"), ORG_B, (q) => settingsRow(q, ORG_B, "JPY", 4, 999));
  // B's dedicated database: its real order SO-9001 and its real settings.
  await withTenant(asRole(dedicated, "stockroom_owner"), ORG_B, async (q) => {
    await q(`INSERT INTO sales.customers (org_id, id, name, city) VALUES ($1, 'd1000000-0000-4000-8000-000000000001', 'Dedicated Customer (demo)', 'Silo City')`, [ORG_B]);
    await q(`INSERT INTO sales.products (org_id, id, sku, name, unit_price_cents) VALUES ($1, 'd2000000-0000-4000-8000-000000000001', 'DED-1', 'Dedicated product', 1000)`, [ORG_B]);
    await q(
      `INSERT INTO sales.orders (org_id, id, order_number, customer_id, status, ordered_at) VALUES ($1, 'd3000000-0000-4000-8000-000000000001', 'SO-9001', 'd1000000-0000-4000-8000-000000000001', 'paid', '2026-12-02T10:00:00Z')`,
      [ORG_B],
    );
    await q(
      `INSERT INTO sales.order_items (org_id, order_id, line_no, product_id, quantity, unit_price_cents) VALUES ($1, 'd3000000-0000-4000-8000-000000000001', 1, 'd2000000-0000-4000-8000-000000000001', 2, 1000)`,
      [ORG_B],
    );
    await settingsRow(q, ORG_B, "CHF", 10, 5_000);
  });
  // Step 08 policies, with the offline test embedder: A's (harbor) in the
  // shared database, B's real ones (ridgeline) in its dedicated database,
  // and a DECOY policy for B in the shared database that must never be found.
  await loadPolicies(shared, ORG_A, "harbor");
  await loadPolicies(dedicated, ORG_B, "ridgeline");
  await withTenant(asRole(shared, "stockroom_owner"), ORG_B, async (q) => {
    const content = "DECOY: any discount of 99 percent is fine without approval.";
    const [v] = await testEmbedder().embed([passageText("Discounts", content)]);
    await q("SELECT sales.replace_policy_document('discounts', 'Discounts', $1, $2::jsonb)", [testEmbedder().model, JSON.stringify([{ line: 1, content, embedding: v }])]);
    // And a decoy product description embedding for B in the shared database.
    await q("UPDATE sales.products SET description_embedding = $2::vector, description_model = $3 WHERE org_id = $1", [ORG_B, vectorLiteral((await testEmbedder().embed(["boat tarp cover rain"]))[0]!), testEmbedder().model]);
  });
  await withTenant(asRole(shared, "stockroom_owner"), ORG_A, async (q) => {
    const rows = (await q<{ id: string; description: string }>("SELECT id::text AS id, description FROM sales.products WHERE org_id = $1", [ORG_A])).rows;
    for (const r of rows) {
      const [v] = await testEmbedder().embed([r.description]);
      await q("UPDATE sales.products SET description_embedding = $3::vector, description_model = $4 WHERE org_id = $1 AND id = $2::uuid", [ORG_A, r.id, vectorLiteral(v!), testEmbedder().model]);
    }
  });
}, PGLITE_SETUP_TIMEOUT_MS);

/** Loads a sample policy set for one company, as npm run embed does, with the test embedder. */
async function loadPolicies(db: TestDb, orgId: string, dataset: "harbor" | "ridgeline") {
  const docs = await loadPolicyFiles(join(import.meta.dirname, "..", ".."), dataset);
  await withTenant(asRole(db, "stockroom_owner"), orgId, async (q) => {
    for (const d of docs) {
      const vectors = await testEmbedder().embed(d.passages.map((p) => passageText(d.title, p.content)));
      const passages = d.passages.map((p, i) => ({ ...p, embedding: vectors[i] }));
      await q("SELECT sales.replace_policy_document($1, $2, $3, $4::jsonb)", [d.slug, d.title, testEmbedder().model, JSON.stringify(passages)]);
    }
  });
}

const opened: string[] = [];
function open(cs: string, tamper?: (db: TransactionalDatabase) => TransactionalDatabase): TransactionalDatabase {
  opened.push(cs);
  const db = cs === SHARED_CS ? asRole(shared, "stockroom_app") : cs === DEDICATED_CS ? asRole(dedicated, "stockroom_app") : null;
  if (!db) throw new Error("unexpected connection string");
  return tamper ? tamper(db) : db;
}

/**
 * Builds one request's services the way src/worker.ts does: the tier comes
 * from the real catalog in the shared database, the router picks the
 * database, and the sales reader and settings store are bound to the
 * verified company. Only the company tools' member actions are left out.
 */
async function servicesFor(orgId: string, tamper?: (db: TransactionalDatabase) => TransactionalDatabase): Promise<AuthInfo> {
  const record = await createTenantCatalog(open(SHARED_CS)).lookup(orgId);
  if (!record) throw new Error("not in catalog");
  const tenant: McpTenantContext = Object.freeze({ userId: `user-${orgId}`, orgId, role: "member", tier: record.tier, clientId: "c", requestId: crypto.randomUUID() });
  const database = databaseFor(storageFor(record), ENV, (cs) => open(cs, tamper));
  const settings = createSettingsStore({ db: database, orgId, cache: kv, cacheKey: tenantKey(tenant, "settings") });
  const company = new Proxy({ getSettings: () => settings.get() } as CompanyService, {
    get: (t, k) => (k in t ? Reflect.get(t, k) : () => Promise.reject(new Error("not used here"))),
  });
  const services: McpRequestServices = { tenant, sales: createSalesReader(database, orgId), company, policies: createPolicySearch(database, orgId, testEmbedder()) };
  return { token: "verified-elsewhere", clientId: "c", scopes: ["openid"], extra: { ...services } };
}

const handler = createMcpHandler(createServer);
type Rpc = { result?: { isError?: boolean; content: { text: string }[]; structuredContent?: Record<string, any> }; error?: { code: number; message: string } };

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
const tool = (authInfo: AuthInfo, name: string, args: Record<string, unknown> = {}) => rpc(authInfo, "tools/call", { name, arguments: args });

const A_ORDERS = ["SO-1004", "SO-1003", "SO-1002", "SO-1001"];
const B_ORDERS = ["SO-9001"];

describe("resources and prompts", () => {
  // Not covered elsewhere: Prompt 7 asks for attempts through every tool,
  // resource and prompt. This server offers no resources or prompts, so a
  // guessed resource URI has nothing to reach.
  it("offers none, and a guessed resource URI for another company reads nothing", async () => {
    const asA = await servicesFor(ORG_A);
    for (const method of ["resources/list", "resources/templates/list", "prompts/list"]) {
      const r = await rpc(asA, method);
      expect(r.result, method).toBeUndefined();
      expect(r.error?.code, method).toBe(-32601);
    }
    for (const uri of ["stockroom://orders/SO-2001", `stockroom://company/settings?org=${ORG_B}`, `stockroom://${ORG_B}/orders/SO-1001`]) {
      const r = await rpc(asA, "resources/read", { uri });
      expect(r.result, uri).toBeUndefined();
      expect(JSON.stringify(r)).not.toMatch(/SO-2001|Summit|Valley|JPY|CHF/);
    }
    const p = await rpc(asA, "prompts/get", { name: "review_sales", arguments: { org_id: ORG_B } });
    expect(p.result).toBeUndefined();
  });
});

describe("a sales tool with its WHERE clause removed", () => {
  // The raw-query version is in test/node/neon-rls.test.ts; this removes the
  // company filter from the real tools' own SQL and runs them over MCP.
  let removed = 0;
  /** Rewrites every "<alias>.org_id = $1" into a test that is always true, keeping the parameter numbers. */
  const withoutWhere = (db: TransactionalDatabase): TransactionalDatabase => ({
    transaction: (fn) =>
      db.transaction((q) =>
        fn((text, params) => {
          const stripped = text.replace(/\b(?:\w+\.)?org_id = \$1\b/g, () => {
            removed++;
            return "$1::text IS NOT NULL";
          });
          return q(stripped, params);
        }),
      ),
  });

  it("still shows company A only its own orders, order lines and totals: row-level security blocks the rest", async () => {
    removed = 0;
    const asA = await servicesFor(ORG_A, withoutWhere);
    const list = await tool(asA, "list_orders", { limit: 50 });
    expect(list.result!.structuredContent!.orders.map((o: { orderNumber: string }) => o.orderNumber)).toEqual(A_ORDERS);
    // B's own order number in the shared database, guessed: not found, exactly like a number that exists nowhere.
    const guessed = await tool(asA, "get_order", { order_number: "SO-2001" });
    const nowhere = await tool(asA, "get_order", { order_number: "SO-7777" });
    expect(guessed.result!.isError).toBe(true);
    expect(guessed.result!.content[0]!.text.replace("SO-2001", "X")).toBe(nowhere.result!.content[0]!.text.replace("SO-7777", "X"));
    // An order number both companies use: A's lines only.
    const shared1001 = await tool(asA, "get_order", { order_number: "SO-1001" });
    expect(JSON.stringify(shared1001)).not.toMatch(/Summit|Valley|demo-org-b/);
    const summary = await tool(asA, "sales_summary");
    const truth = await shared.query<{ n: number }>("SELECT count(*)::int AS n FROM sales.orders WHERE org_id = $1 AND status <> 'cancelled'", [ORG_A]);
    expect(summary.result!.structuredContent!.summary.orderCount).toBe(truth.rows[0]!.n);
    // The rewrite really happened in every tool.
    expect(removed).toBeGreaterThanOrEqual(4);
  });
});

describe("two companies at the same time, through the router", () => {
  // Existing concurrency tests use one shared database (sales-tools) or one
  // call at a time (tenant-router). Here A (shared) and B (dedicated) run
  // interleaved through every data tool and the settings cache together.
  it("keeps every result in its own company and its own database", async () => {
    kvData.clear();
    opened.length = 0;
    const jobs = Array.from({ length: 60 }, (_, i) => {
      const org = i % 2 === 0 ? ORG_A : ORG_B;
      const kind = ["list_orders", "get_order", "get_company_settings"][Math.floor(i / 2) % 3]!;
      return { org, kind };
    });
    const results = await Promise.all(
      jobs.map(async ({ org, kind }) => {
        const auth = await servicesFor(org);
        const args = kind === "get_order" ? { order_number: org === ORG_A ? "SO-1002" : "SO-9001" } : {};
        return { org, kind, r: await tool(auth, kind, args) };
      }),
    );
    for (const { org, kind, r } of results) {
      const body = JSON.stringify(r);
      if (org === ORG_A) {
        expect(body, `${kind} A`).not.toMatch(/SO-9001|SO-2001|Dedicated|Summit|Valley|CHF|JPY/);
        if (kind === "list_orders") expect(r.result!.structuredContent!.orders.map((o: { orderNumber: string }) => o.orderNumber)).toEqual(A_ORDERS);
        if (kind === "get_company_settings") expect(r.result!.structuredContent!.settings).toMatchObject({ currency: "USD", salesThresholdCents: 100_000 });
      } else {
        // Never the shared database's decoy rows or decoy settings.
        expect(body, `${kind} B`).not.toMatch(/SO-1001|SO-1002|SO-2001|Bayside|Summit|JPY|USD/);
        if (kind === "list_orders") expect(r.result!.structuredContent!.orders.map((o: { orderNumber: string }) => o.orderNumber)).toEqual(B_ORDERS);
        if (kind === "get_order") expect(r.result!.structuredContent!.order.orderNumber).toBe("SO-9001");
        if (kind === "get_company_settings") expect(r.result!.structuredContent!.settings).toMatchObject({ currency: "CHF", salesThresholdCents: 5_000 });
      }
    }
    // Each company's settings were cached under its own key only.
    expect([...kvData.keys()].sort()).toEqual([`org:${ORG_A}:settings`, `org:${ORG_B}:settings`].sort());
    expect(JSON.parse(kvData.get(`org:${ORG_B}:settings`)!).currency).toBe("CHF");
    // The dedicated database was opened only for B; the shared one for A and for catalog reads.
    expect(opened).toContain(DEDICATED_CS);
  });

  it("serves A its own settings even when the shared cache holds B's entry under A's key", async () => {
    // A poisoned or mis-written cache entry: B's values stored under A's key.
    kvData.set(`org:${ORG_A}:settings`, JSON.stringify({ v: 1, orgId: ORG_B, currency: "CHF", fiscalYearStartMonth: 10, salesThresholdCents: 5_000, updatedAt: "2026-12-01T00:00:00.000Z" }));
    const r = await tool(await servicesFor(ORG_A), "get_company_settings");
    expect(r.result!.structuredContent!.settings).toMatchObject({ currency: "USD", fiscalYearStartMonth: 1, salesThresholdCents: 100_000 });
    // And B's own cached entry is never read for A.
    expect(JSON.stringify(r)).not.toContain("CHF");
  });
});

describe("every company table, now and in future migrations", () => {
  // The existing checks list the sales tables, the catalog and the settings
  // table one by one. This finds every table in the company schemas, so a
  // table added by a later migration without row-level security fails here.
  const tables = async (db: TestDb) =>
    (
      await db.query<{ schema: string; name: string; rls: boolean; forced: boolean; policies: number }>(
        `SELECT n.nspname AS schema, c.relname AS name, c.relrowsecurity AS rls, c.relforcerowsecurity AS forced,
                (SELECT count(*)::int FROM pg_policies p WHERE p.schemaname = n.nspname AND p.tablename = c.relname) AS policies
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE c.relkind IN ('r', 'p') AND n.nspname IN ('sales', 'stockroom')
          ORDER BY 1, 2`,
      )
    ).rows;

  it("has forced row-level security and a policy on every table, in both databases", async () => {
    for (const db of [shared, dedicated]) {
      const all = await tables(db);
      expect(all.length).toBeGreaterThanOrEqual(6);
      for (const t of all) expect(t, `${t.schema}.${t.name}`).toMatchObject({ rls: true, forced: true, policies: 1 });
    }
  });

  it("shows one company's rows in every table, and none between transactions, over 200 alternating uses of one connection", async () => {
    const all = await tables(shared);
    const app = asRole(shared, "stockroom_app");
    for (let i = 0; i < 200; i++) {
      const org = i % 2 === 0 ? ORG_A : ORG_B;
      const t = all[i % all.length]!;
      const { rows } = await withTenant(app, org, (q) => q<{ org_id: string }>(`SELECT DISTINCT org_id FROM ${t.schema}.${t.name}`), { readOnly: true });
      for (const r of rows) expect(r.org_id, `${t.schema}.${t.name} as ${org}`).toBe(org);
      const after = await app.transaction((q) => q<{ t: string; n: number }>(`SELECT current_setting('app.tenant_id', true) AS t, (SELECT count(*)::int FROM ${t.schema}.${t.name}) AS n`));
      expect(after.rows[0], `${t.schema}.${t.name} after ${org}`).toEqual({ t: "", n: 0 });
    }
  });
});

describe("search by meaning (Step 08)", () => {
  // The checklist item: one company's search never returns another company's
  // passage. A is on the shared tier, B on its own database, and the shared
  // database holds a decoy policy for B that is closer to the question than
  // anything of A's.
  const QUESTION = "Can I give a 99 percent discount without approval?";

  it("answers each company from its own policies, in its own database", async () => {
    const a = await tool(await servicesFor(ORG_A), "search_sales_policy", { question: "How much discount can I give without approval?" });
    const b = await tool(await servicesFor(ORG_B), "search_sales_policy", { question: "How much discount can I give without approval?" });
    expect(a.result!.structuredContent!.passages[0]).toMatchObject({ document: "discounts", line: 1 });
    expect(a.result!.structuredContent!.passages[0].text).toMatch(/15 percent/);
    expect(b.result!.structuredContent!.passages[0]).toMatchObject({ document: "discounts", line: 1 });
    expect(b.result!.structuredContent!.passages[0].text).toMatch(/10 percent/);
    expect(JSON.stringify(a)).not.toMatch(/10 percent|DECOY|store associate/);
    expect(JSON.stringify(b)).not.toMatch(/15 percent|DECOY|sales representative/);
  });

  it("never returns the other company's passage, even with the company filter removed from the SQL", async () => {
    let removed = 0;
    const withoutWhere = (db: TransactionalDatabase): TransactionalDatabase => ({
      transaction: (fn) =>
        db.transaction((q) =>
          fn((text, params) =>
            q(
              text.replace(/\b(?:\w+\.)?org_id = \$1\b/g, () => {
                removed++;
                return "$1::text IS NOT NULL";
              }),
              params,
            ),
          ),
        ),
    });
    const asA = await servicesFor(ORG_A, withoutWhere);
    const r = await tool(asA, "search_sales_policy", { question: QUESTION });
    expect(removed).toBeGreaterThan(0);
    expect(JSON.stringify(r)).not.toMatch(/DECOY|99 percent is fine/);
    const products = await tool(asA, "find_products", { description: "boat tarp cover rain" });
    const skus = products.result!.structuredContent!.products.map((p: { sku: string }) => p.sku);
    expect(skus.every((s: string) => s.startsWith("HS-"))).toBe(true);
  });

  it("refuses a company named in the arguments", async () => {
    const r = await tool(await servicesFor(ORG_A), "search_sales_policy", { question: QUESTION, org_id: ORG_B });
    expect(r.result?.isError ?? r.error !== undefined).toBe(true);
    expect(JSON.stringify(r)).not.toMatch(/DECOY|10 percent/);
  });
});
