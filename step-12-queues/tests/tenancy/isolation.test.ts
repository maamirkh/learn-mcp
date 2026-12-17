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
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { McpTenantContext } from "../../src/auth/mcp-auth";
import type { CompanyService } from "../../src/company/service";
import { createSalesReader } from "../../src/data/sales";
import { createPlaybookStore } from "../../src/data/playbook";
import { createSettingsStore } from "../../src/data/settings";
import { type TransactionalDatabase, withTenant } from "../../src/data/tenant-db";
import { createTenantCatalog } from "../../src/data/tenants";
import { databaseFor, storageFor } from "../../src/data/tenant-router";
import { createServer, type McpRequestServices } from "../../src/mcp/server";
import { ORDER_FORM_URI, ORDERS_TABLE_URI, SALES_CHART_URI } from "../../src/mcp/widgets/resources";
import { createSalesWriter } from "../../src/data/sales-writer";
import { testEmbedder, vectorLiteral } from "../../src/ai/embedder";
import { passageText } from "../../src/ai/passages";
import { createPolicySearch } from "../../src/data/policies";
import { loadPolicyFiles } from "../../scripts/lib/embed-policies";
import { SKILL_BASE_URI } from "../../src/skills/catalog";
import { tenantKey } from "../../src/tenant";
import { asRole, freshDatabase, ORG_A, ORG_B, PGLITE_SETUP_TIMEOUT_MS, type TestDb } from "../../test/node/helpers/pglite-db";
import { fakeUserStateEnv } from "../../test/node/helpers/fake-user-state";
import { userStateFor } from "../../src/state/user-state-client";
import { createImportStore } from "../../src/data/imports";
import { handleImportMessage } from "../../src/imports/consumer";
import type { ImportMessage } from "../../src/imports/message";
import { createImportService } from "../../src/imports/service";
import { createHash } from "node:crypto";
import { join } from "node:path";

// The UserState class runs here on in-memory storage (fake-user-state.ts).
vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(
      public ctx: unknown,
      public env: unknown,
    ) {}
  },
}));

const SHARED_CS = "postgres://stockroom_app:x@shared.hyperdrive.local:5432/stockroom";
const DEDICATED_CS = "postgres://stockroom_app:x@enterprise-1.hyperdrive.local:5432/stockroom";
const ENV = { HYPERDRIVE_SHARED: { connectionString: SHARED_CS }, HYPERDRIVE_ENTERPRISE_1: { connectionString: DEDICATED_CS } } as unknown as Env;

// Every value is unique to one row, so finding one anywhere says which row it came from.
const PLAYBOOK_A = { monthlyRevenueTargetCents: 1_111_100, productTerms: ["Harbor term: rope ships in 50 m coils."], signOffSteps: ["Harbor step: the dock manager signs."] };
const PLAYBOOK_B = { monthlyRevenueTargetCents: 2_222_200, productTerms: ["Ridgeline term: tents carry a two-year warranty."], signOffSteps: ["Ridgeline step: the store lead signs."] };
const PLAYBOOK_B_DECOY = { monthlyRevenueTargetCents: 3_333_300, productTerms: ["DECOY term: everything is free."], signOffSteps: ["DECOY step: nobody signs."] };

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
  // Step 10 playbooks: A's in the shared database, B's real one in its
  // dedicated database, and a DECOY for B in the shared database that must
  // never be served.
  await createPlaybookStore({ db: asRole(shared, "stockroom_app"), orgId: ORG_A }).update(PLAYBOOK_A, "seed");
  await createPlaybookStore({ db: asRole(dedicated, "stockroom_app"), orgId: ORG_B }).update(PLAYBOOK_B, "seed");
  await createPlaybookStore({ db: asRole(shared, "stockroom_app"), orgId: ORG_B }).update(PLAYBOOK_B_DECOY, "seed");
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
 * database, and the sales reader, settings store and playbook store are bound
 * to the verified company. Only the company tools' member actions are left out.
 */
async function servicesFor(orgId: string, tamper?: (db: TransactionalDatabase) => TransactionalDatabase): Promise<AuthInfo> {
  const record = await createTenantCatalog(open(SHARED_CS)).lookup(orgId);
  if (!record) throw new Error("not in catalog");
  const tenant: McpTenantContext = Object.freeze({ userId: `user-${orgId}`, orgId, role: "member", tier: record.tier, clientId: "c", requestId: crypto.randomUUID() });
  const database = databaseFor(storageFor(record), ENV, (cs) => open(cs, tamper));
  const settings = createSettingsStore({ db: database, orgId, cache: kv, cacheKey: tenantKey(tenant, "settings") });
  const playbook = createPlaybookStore({ db: database, orgId });
  const company = new Proxy({ getSettings: () => settings.get(), getPlaybook: () => playbook.get() } as CompanyService, {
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
  // resource and prompt. From step 09 the only resources are the widgets
  // (orders table, sales chart and order form), static HTML with no company data, so both
  // companies get the same list and the same bytes. There are no prompts, and
  // a guessed resource URI has nothing to reach. From step 10 there is one
  // resource template, skill://stockroom/{+path}. It matches any path, so the
  // guesses below also try another company's skill through it.
  it("offers only the widgets and the skills template, the same to both companies, and a guessed resource URI for another company reads nothing", async () => {
    const asA = await servicesFor(ORG_A);
    const asB = await servicesFor(ORG_B);
    const listA = await rpc(asA, "resources/list");
    const listB = await rpc(asB, "resources/list");
    expect((listA.result as unknown as { resources: { uri: string }[] }).resources.map((r) => r.uri).sort()).toEqual([ORDER_FORM_URI, ORDERS_TABLE_URI, SALES_CHART_URI].sort());
    expect(listB.result).toEqual(listA.result);
    for (const uri of [ORDERS_TABLE_URI, SALES_CHART_URI, ORDER_FORM_URI]) {
      const readA = await rpc(asA, "resources/read", { uri });
      const readB = await rpc(asB, "resources/read", { uri });
      expect(readA.result, uri).toBeDefined();
      expect(readB.result, uri).toEqual(readA.result);
      expect(JSON.stringify(readA.result), uri).not.toMatch(/SO-\d{4}|Bayside|Summit|Valley|Dedicated Customer|Dedicated product|Marine rope|Desk lamp|demo-org/);
    }
    for (const auth of [asA, asB]) {
      const templates = await rpc(auth, "resources/templates/list");
      expect((templates.result as { resourceTemplates?: unknown[] } | undefined)?.resourceTemplates).toEqual([{ name: "io.modelcontextprotocol/skills", uriTemplate: "skill://stockroom/{+path}" }]);
    }
    const prompts = await rpc(asA, "prompts/list");
    expect(prompts.result).toBeUndefined();
    expect(prompts.error?.code).toBe(-32601);
    for (const uri of ["stockroom://orders/SO-2001", `stockroom://company/settings?org=${ORG_B}`, `stockroom://${ORG_B}/orders/SO-1001`, `ui://stockroom/orders-table.html?org=${ORG_B}`, `ui://stockroom/sales-chart.html?org=${ORG_B}`, `ui://stockroom/order-form.html?org=${ORG_B}`, `skill://stockroom/${ORG_B}/SKILL.md`, `skill://stockroom/monthly-sales-review/SKILL.md?org=${ORG_B}`]) {
      const r = await rpc(asA, "resources/read", { uri });
      expect(r.result, uri).toBeUndefined();
      // "Resource not found" echoes the URI the caller sent; nothing else may name B's data.
      expect(JSON.stringify(r).split(uri).join("")).not.toMatch(/SO-2001|Summit|Valley|JPY|CHF/);
    }
    const p = await rpc(asA, "prompts/get", { name: "review_sales", arguments: { org_id: ORG_B } });
    expect(p.result).toBeUndefined();
  });
});

describe("the orders-table widget (Step 09)", () => {
  // The widget renders list_orders' result, and its Load more button calls
  // list_orders again through the host with a bigger limit. Both go through the
  // same tool with the caller's own tenant context, for both tiers.
  it("renders company A (shared tier) and company B (enterprise tier) only their own orders, on the first call and on Load more", async () => {
    for (const [org, own, other] of [
      [ORG_A, A_ORDERS, /SO-9001|SO-2001|Dedicated|Summit|Valley/],
      [ORG_B, B_ORDERS, /SO-1001|SO-1002|SO-2001|Bayside|Summit|Valley/],
    ] as const) {
      const auth = await servicesFor(org);
      for (const args of [{}, { limit: 1 }, { limit: 50 }]) {
        const r = await tool(auth, "list_orders", args);
        expect(r.result!.isError, `${org} ${JSON.stringify(args)}`).toBeFalsy();
        const numbers = r.result!.structuredContent!.orders.map((o: { orderNumber: string }) => o.orderNumber);
        expect(numbers).toEqual(own.slice(0, (args as { limit?: number }).limit ?? 20));
        // The text summary the widget falls back to is clean too.
        expect(JSON.stringify(r), `${org} ${JSON.stringify(args)}`).not.toMatch(other);
      }
    }
  });
});

describe("the sales-chart widget (Step 09)", () => {
  // The chart renders sales_summary's result, and its date filter calls
  // sales_summary again through the host. Company A is on the shared tier,
  // company B on the enterprise tier; the shared database also holds B's
  // decoy rows, which must never be counted.
  const empty = { pending: 0, paid: 0, shipped: 0, cancelled: 0 };

  it("charts company A only A's sales and company B only B's, all time and for a date range", async () => {
    const asA = await servicesFor(ORG_A);
    const a = await tool(asA, "sales_summary");
    expect(a.result!.isError).toBeFalsy();
    expect(a.result!.structuredContent!.summary).toEqual({
      from: null,
      to: null,
      orderCount: 3,
      revenueCents: 4 * 2499 + 10 * 899 + 2 * 5450 + 6 * 899 + 5450,
      cancelledCount: 1,
      byStatus: { pending: 1, paid: 1, shipped: 1, cancelled: 1 },
      topProducts: [
        { sku: "HS-TARP-L", product: "Canvas tarp, large", quantity: 3, revenueCents: 3 * 5450 },
        { sku: "HS-CLEAT-S", product: "Steel cleat, small", quantity: 16, revenueCents: 16 * 899 },
        { sku: "HS-ROPE-10", product: "Marine rope, 10 m", quantity: 4, revenueCents: 4 * 2499 },
      ],
    });
    expect(JSON.stringify(a)).not.toMatch(/RR-|DED-|Desk lamp|Wool rug|Dedicated/);
    const aRange = await tool(asA, "sales_summary", { from: "2026-11-15", to: "2026-12-31" });
    expect(aRange.result!.structuredContent!.summary).toMatchObject({ orderCount: 1, revenueCents: 6 * 899 + 5450, cancelledCount: 1, byStatus: { ...empty, pending: 1, cancelled: 1 } });

    const asB = await servicesFor(ORG_B);
    const b = await tool(asB, "sales_summary");
    expect(b.result!.structuredContent!.summary).toEqual({
      from: null,
      to: null,
      orderCount: 1,
      revenueCents: 2000,
      cancelledCount: 0,
      byStatus: { ...empty, paid: 1 },
      topProducts: [{ sku: "DED-1", product: "Dedicated product", quantity: 2, revenueCents: 2000 }],
    });
    // Never the shared database's decoy rows for B, nor anything of A's.
    expect(JSON.stringify(b)).not.toMatch(/RR-|Desk lamp|Wool rug|HS-|Marine rope|Canvas tarp|Steel cleat/);
    const bRange = await tool(asB, "sales_summary", { from: "2026-11-01", to: "2026-11-30" });
    expect(bRange.result!.structuredContent!.summary).toMatchObject({ orderCount: 0, revenueCents: 0, cancelledCount: 0, topProducts: [] });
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

describe("skills (Step 10)", () => {
  // The company-playbook skill has one URI for every company, so only the
  // verified context may decide whose text comes back. A is on the shared
  // tier, B on its own database, and the shared database holds a decoy
  // playbook for B.
  const PLAYBOOK = `${SKILL_BASE_URI}company-playbook/SKILL.md`;
  const REVIEW = `${SKILL_BASE_URI}monthly-sales-review/SKILL.md`;
  const PROTOCOL = "2026-07-28";
  const TEXT_OF = { a: /Harbor|11111\.00/, b: /Ridgeline|22222\.00/, decoy: /DECOY|33333\.00/ };

  // `any`: a test-only JSON-RPC result, read field by field in the assertions.
  type SkillsRpc = { result?: any; error?: { code: number; message: string } };
  type Entry = { uri: string; resources: { uri: string; digest: string }[] };

  /** Same request shape as test/node/skills.test.ts: a 2026-07-28 request repeats its method and target in headers. */
  async function skillsRpc(authInfo: AuthInfo, method: string, params: Record<string, unknown> = {}): Promise<SkillsRpc> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL,
      "mcp-method": method,
    };
    if (method === "resources/read") headers["mcp-name"] = String(params.uri);
    const _meta = { "io.modelcontextprotocol/protocolVersion": PROTOCOL, "io.modelcontextprotocol/clientCapabilities": {} };
    const res = await handler.fetch(
      new Request("http://localhost/mcp", { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta } }) }),
      { authInfo },
    );
    const raw = await res.text();
    return JSON.parse(res.headers.get("content-type")?.includes("text/event-stream") ? raw.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5)).join("") : raw);
  }

  /** Every skills answer for one company, each checked to be privately cached. */
  async function answersFor(org: string) {
    const auth = await servicesFor(org);
    const list = await skillsRpc(auth, "skills/list");
    const get = await skillsRpc(auth, "skills/get", { uri: PLAYBOOK });
    const getReview = await skillsRpc(auth, "skills/get", { uri: REVIEW });
    const read = await skillsRpc(auth, "resources/read", { uri: PLAYBOOK });
    const readReview = await skillsRpc(auth, "resources/read", { uri: REVIEW });
    for (const [name, r] of Object.entries({ list, get, getReview, read, readReview })) {
      expect(r.error, `${org} ${name}`).toBeUndefined();
      expect(r.result.cacheScope, `${org} ${name}`).toBe("private");
    }
    return { list, get, getReview, read, readReview };
  }

  it("serves each company only its own playbook, from its own database, and never the decoy", async () => {
    const a = await answersFor(ORG_A);
    const b = await answersFor(ORG_B);
    for (const [r, own, other] of [
      [a, PLAYBOOK_A, TEXT_OF.b],
      [b, PLAYBOOK_B, TEXT_OF.a],
    ] as const) {
      expect(r.list.result.skills.map((s: Entry) => s.uri).sort()).toEqual([PLAYBOOK, REVIEW]);
      const text = r.read.result.contents[0].text as string;
      for (const line of [...own.productTerms, ...own.signOffSteps]) expect(text).toContain(line);
      expect(text).toContain(`"amount": "${(own.monthlyRevenueTargetCents / 100).toFixed(2)}"`);
      expect(JSON.stringify(r)).not.toMatch(other);
      expect(JSON.stringify(r)).not.toMatch(TEXT_OF.decoy);
      // skills/list and skills/get describe the bytes this company reads.
      const digest = `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;
      expect(r.get.result.skill.resources[0].digest).toBe(digest);
      const listed = (r.list.result.skills as Entry[]).find((s) => s.uri === PLAYBOOK)!;
      expect(listed.resources[0]!.digest).toBe(digest);
    }
    // One URI, two companies, two contents.
    expect(a.get.result.skill.resources[0].digest).not.toBe(b.get.result.skill.resources[0].digest);
    // The decoy is really there to be found, so the checks above mean something.
    expect((await createPlaybookStore({ db: asRole(shared, "stockroom_app"), orgId: ORG_B }).get())?.productTerms).toEqual(PLAYBOOK_B_DECOY.productTerms);
  });

  it("serves both companies the same monthly-sales-review bytes, with neither company's text", async () => {
    const a = await answersFor(ORG_A);
    const b = await answersFor(ORG_B);
    const uris = (a.getReview.result.skill.resources as { uri: string }[]).map((r) => r.uri);
    expect(uris).toContain(REVIEW);
    expect(b.getReview.result).toEqual(a.getReview.result);
    const [asA, asB] = [await servicesFor(ORG_A), await servicesFor(ORG_B)];
    for (const uri of uris) {
      const textA = (await skillsRpc(asA, "resources/read", { uri })).result.contents[0].text as string;
      const textB = (await skillsRpc(asB, "resources/read", { uri })).result.contents[0].text as string;
      expect(Buffer.from(textB).equals(Buffer.from(textA)), uri).toBe(true);
      for (const pattern of [TEXT_OF.a, TEXT_OF.b, TEXT_OF.decoy, /demo-org/]) expect(textA, uri).not.toMatch(pattern);
    }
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

describe("the order-form widget (Step 09)", () => {
  // open_order_form fills the form's customer and product lists; the form then
  // calls create_order. Both go through the caller's own tenant context:
  // company A on the shared tier, company B on the enterprise tier.

  /** Like servicesFor, plus a sales writer for an owner, as src/worker.ts builds it. */
  async function ownerWithWriter(orgId: string): Promise<AuthInfo> {
    const auth = await servicesFor(orgId);
    const record = await createTenantCatalog(open(SHARED_CS)).lookup(orgId);
    const database = databaseFor(storageFor(record!), ENV, (cs) => open(cs));
    const services = auth.extra as McpRequestServices;
    const tenant = Object.freeze({ ...services.tenant, role: "owner" as const });
    return { ...auth, extra: { ...services, tenant, salesWriter: createSalesWriter(database, orgId, async () => {}) } };
  }

  it("lists company A only A's customers and products, and company B only its own, never the shared database's decoys", async () => {
    const a = await tool(await servicesFor(ORG_A), "open_order_form");
    expect(a.result!.isError).toBeFalsy();
    expect(a.result!.structuredContent!.customers.map((c: { name: string }) => c.name)).toEqual(["Bayside Hardware (demo)", "Cedar Lane Builders (demo)", "Dockside Paints (demo)"]);
    expect(a.result!.structuredContent!.products.map((p: { sku: string }) => p.sku)).toEqual(["HS-TARP-L", "HS-ROPE-10", "HS-CLEAT-S"]);
    expect(JSON.stringify(a)).not.toMatch(/Summit|Valley|Dedicated|RR-|DED-/);

    const b = await tool(await servicesFor(ORG_B), "open_order_form");
    expect(b.result!.structuredContent).toMatchObject({
      customers: [{ id: "d1000000-0000-4000-8000-000000000001", name: "Dedicated Customer (demo)" }],
      products: [{ sku: "DED-1", name: "Dedicated product", priceCents: 1000 }],
    });
    expect(JSON.stringify(b)).not.toMatch(/Summit|Valley|Bayside|Cedar|Dockside|RR-|HS-/);
  });

  it("refuses company A an order that uses company B's customer ID or SKU, and saves nothing", async () => {
    const asA = await ownerWithWriter(ORG_A);
    const before = (await tool(asA, "list_orders", { limit: 50 })).result!.structuredContent!.orders.length;
    for (const args of [
      // B's real customer and SKU (dedicated database) and B's decoy rows in the shared database.
      { order_number: "SO-X-1", customer_id: "d1000000-0000-4000-8000-000000000001", status: "pending", items: [{ sku: "HS-ROPE-10", quantity: 1 }] },
      { order_number: "SO-X-2", customer_id: "b1000000-0000-4000-8000-000000000001", status: "pending", items: [{ sku: "HS-ROPE-10", quantity: 1 }] },
      { order_number: "SO-X-3", customer_id: "a1000000-0000-4000-8000-000000000001", status: "pending", items: [{ sku: "DED-1", quantity: 1 }] },
      { order_number: "SO-X-4", customer_id: "a1000000-0000-4000-8000-000000000001", status: "pending", items: [{ sku: "RR-LAMP-01", quantity: 1 }] },
    ]) {
      const r = await tool(asA, "create_order", args);
      expect(r.result?.isError === true || r.error !== undefined, args.order_number).toBe(true);
      expect(JSON.stringify(r), args.order_number).not.toMatch(/Summit|Dedicated Customer|Desk lamp|Dedicated product/);
    }
    expect((await tool(asA, "list_orders", { limit: 50 })).result!.structuredContent!.orders).toHaveLength(before);
    // B's database gained nothing either.
    const { rows } = await dedicated.query<{ n: number }>("SELECT count(*)::int AS n FROM sales.orders");
    expect(rows[0]!.n).toBe(1);
  });
});

describe("the per-user Durable Object (Step 11)", () => {
  // One person who belongs to both companies: the same user ID, an object per
  // company. The object name comes from the real helper. The same check in the
  // real runtime is in test/user-state.test.ts.
  const { env, objects } = fakeUserStateEnv();
  const userId = "user-in-both";

  async function ownerIn(orgId: string): Promise<AuthInfo> {
    const auth = await servicesFor(orgId);
    const services = auth.extra as McpRequestServices;
    const record = await createTenantCatalog(open(SHARED_CS)).lookup(orgId);
    const database = databaseFor(storageFor(record!), ENV, (cs) => open(cs));
    const tenant = Object.freeze({ ...services.tenant, userId, role: "owner" as const });
    return { ...auth, extra: { ...services, tenant, userState: userStateFor(env, tenant), salesWriter: createSalesWriter(database, orgId, async () => {}) } };
  }

  it("never shows, changes, clears or submits the draft the same person has in another company", async () => {
    const asA = await ownerIn(ORG_A);
    const asB = await ownerIn(ORG_B);
    const added = await tool(asA, "add_to_draft", { customer_id: "a1000000-0000-4000-8000-000000000001", items: [{ sku: "HS-ROPE-10", quantity: 4 }] });
    expect(added.result!.isError).toBeFalsy();

    expect((await tool(asB, "view_draft")).result!.structuredContent).toEqual({ draft: null });
    expect((await tool(asB, "submit_draft", { order_number: "SO-9100" })).result).toMatchObject({ isError: true, structuredContent: { error: "draft_empty" } });
    expect((await tool(asB, "clear_draft")).result!.structuredContent).toEqual({ cleared: false });
    await tool(asB, "add_to_draft", { items: [{ sku: "DED-1", quantity: 1 }] });

    const a = await tool(asA, "view_draft");
    expect(a.result!.structuredContent!.draft.lines).toEqual([{ sku: "HS-ROPE-10", quantity: 4 }]);
    expect(JSON.stringify(a)).not.toContain("DED-1");
    expect(JSON.stringify(await tool(asB, "view_draft"))).not.toMatch(/HS-|a1000000/);
    expect([...objects.keys()].sort()).toEqual([`org:${ORG_A}:user:${userId}`, `org:${ORG_B}:user:${userId}`].sort());
  });

  it("refuses a company, user or object named in the arguments", async () => {
    const asA = await ownerIn(ORG_A);
    for (const extra of [{ org_id: ORG_B }, { userId: "someone" }, { object: `org:${ORG_B}:user:${userId}` }]) {
      const r = await tool(asA, "view_draft", extra);
      expect(r.error !== undefined || r.result?.isError === true, JSON.stringify(extra)).toBe(true);
    }
  });

  it("counts the write limit per company: a full window in one leaves the other alone", async () => {
    const asA = await ownerIn(ORG_A);
    const asB = await ownerIn(ORG_B);
    const results = await Promise.all(Array.from({ length: 25 }, () => tool(asA, "clear_draft")));
    expect(results.some((r) => r.result!.structuredContent!.code === "RATE_LIMITED")).toBe(true);
    expect((await tool(asB, "clear_draft")).result!.isError).toBeFalsy();
  });
});

describe("background order imports (Step 12)", () => {
  // The producer and consumer through the real catalog and router: A's
  // import lands in the shared database only and B's in its dedicated
  // database only. A message whose envelope is changed to another company
  // writes nothing anywhere, because the import it names is not that
  // company's. The consumer's own tests are test/node/order-imports.test.ts.
  const D1 = {
    prepare: () => ({
      bind: (orgId: string, userId: string) => ({ first: async () => (userId === `user-${orgId}` ? { role: "owner" } : null) }),
    }),
  } as unknown as D1Database;
  const QENV = { ...(ENV as unknown as Record<string, unknown>), AUTH_DB: D1 } as unknown as Env;
  const deps = { tenantCatalog: (s: TransactionalDatabase) => createTenantCatalog(s), openDatabase: (cs: string) => open(cs) };
  const HEADER = "order_number,customer_name,city,sku,quantity,status";

  async function startImport(orgId: string, rows: string[]) {
    const record = (await createTenantCatalog(open(SHARED_CS)).lookup(orgId))!;
    const database = databaseFor(storageFor(record), ENV, (cs) => open(cs));
    const sent: ImportMessage[] = [];
    const tenant = { orgId, userId: `user-${orgId}`, requestId: crypto.randomUUID() };
    const service = createImportService({
      tenant,
      store: createImportStore(database, orgId, tenant.userId),
      queue: { sendBatch: async (msgs) => void sent.push(...[...msgs].map((m) => m.body)) },
      authorize: async () => {},
    });
    const { importId } = await service.start([HEADER, ...rows].join("\n"));
    return { importId, sent, service };
  }

  const orderNumbers = async (db: TestDb, org: string) =>
    (await db.query<{ order_number: string }>("SELECT order_number FROM sales.orders WHERE org_id = $1 AND order_number LIKE 'TI-%' ORDER BY 1", [org])).rows.map((r) => r.order_number);

  it("writes each company's import into its own database only", async () => {
    const a = await startImport(ORG_A, ["TI-A1,Harbor Buyer,,HS-ROPE-10,1,paid"]);
    const b = await startImport(ORG_B, ["TI-B1,Ridgeline Buyer,,DED-1,1,paid"]);
    await Promise.all([handleImportMessage(a.sent[0], QENV, deps), handleImportMessage(b.sent[0], QENV, deps)]);
    expect(await orderNumbers(shared, ORG_A)).toEqual(["TI-A1"]);
    expect(await orderNumbers(dedicated, ORG_B)).toEqual(["TI-B1"]);
    // Nothing for B in the shared database, nothing for A in B's.
    expect(await orderNumbers(shared, ORG_B)).toEqual([]);
    expect(await orderNumbers(dedicated, ORG_A)).toEqual([]);
    expect((await a.service.report(a.importId))!.rowsImported).toBe(1);
    expect((await b.service.report(b.importId))!.rowsImported).toBe(1);
  });

  it("writes nothing when a message's envelope is changed to another company", async () => {
    const a = await startImport(ORG_A, ["TI-X1,Harbor Buyer,,HS-ROPE-10,1,paid"]);
    const forged = { ...a.sent[0]!, tenant: { orgId: ORG_B, userId: `user-${ORG_B}`, requestId: crypto.randomUUID() } };
    expect(await handleImportMessage(forged, QENV, deps)).toMatchObject({ outcome: "not_found" });
    expect(await orderNumbers(shared, ORG_A)).not.toContain("TI-X1");
    expect(await orderNumbers(dedicated, ORG_B)).not.toContain("TI-X1");
    expect(await orderNumbers(shared, ORG_B)).not.toContain("TI-X1");
    // A's own import is untouched and still waiting.
    expect((await a.service.report(a.importId))!).toMatchObject({ state: "in_progress", rowsPending: 1 });
  });
});
