// The sales write tools (create_customer, create_product, create_order),
// called over MCP (the SDK's web-standard handler, the same factory the
// Worker serves) against the offline Postgres with the real migrations
// (0008 grants the Worker's role its INSERT columns) and the demo seed.
// Everything the Worker would do runs as stockroom_app, under forced
// row-level security; the superuser session only checks the results.
import { type AuthInfo, createMcpHandler } from "@modelcontextprotocol/server";
import { beforeAll, describe, expect, it } from "vitest";
import type { McpTenantContext } from "../../src/auth/mcp-auth";
import type { Role } from "../../src/auth/membership";
import type { CompanyService } from "../../src/company/service";
import { createSalesReader } from "../../src/data/sales";
import { createSalesWriter, SALES_WRITER_ROLES, SalesWriteError } from "../../src/data/sales-writer";
import type { TransactionalDatabase } from "../../src/data/tenant-db";
import { createServer, type McpRequestServices, SALES_WRITE_TOOLS } from "../../src/mcp/server";
import { asRole, freshDatabase, ORG_A, ORG_B, PGLITE_SETUP_TIMEOUT_MS, type TestDb } from "./helpers/pglite-db";

let db: TestDb;
beforeAll(async () => {
  db = await freshDatabase();
}, PGLITE_SETUP_TIMEOUT_MS);

const handler = createMcpHandler(createServer);

const unusedCompany = new Proxy({} as CompanyService, {
  get: () => () => Promise.reject(new Error("the sales tools must not use the company service")),
});

// Demo seed (neon/seed/demo.sql): company A's first customer and products,
// company B's first customer and products.
const A_CUSTOMER = "a1000000-0000-4000-8000-000000000001";
const B_CUSTOMER = "b1000000-0000-4000-8000-000000000001";

type Ctx = {
  orgId?: string;
  /** The role the tool list is built for (read from D1 by the Worker). */
  role?: Role;
  /** The role the writer's own check finds now (D1 at call time); null = no longer a member. */
  currentRole?: Role | null;
  database?: TransactionalDatabase;
};

function authFor(ctx: Ctx = {}) {
  const orgId = ctx.orgId ?? ORG_A;
  const role = ctx.role ?? "owner";
  const now = ctx.currentRole === undefined ? role : ctx.currentRole;
  const database = ctx.database ?? asRole(db, "stockroom_app");
  const checks: string[] = [];
  // Stands in for requireSalesWriter (src/data/sales-writer.ts), whose D1
  // read is tested end to end in test/sales-write-tools.test.ts.
  const authorize = async () => {
    checks.push("authorize");
    if (now === null) throw new SalesWriteError("forbidden", "You are no longer a member of this company. Reconnect and choose a company you belong to.");
    if (!SALES_WRITER_ROLES.includes(now)) throw new SalesWriteError("forbidden", `Only an owner or admin of this company can create customers, products and orders. Your role here is ${now}.`);
  };
  const tenant: McpTenantContext = Object.freeze({ userId: `user-${orgId}`, orgId, role, tier: "shared", clientId: "test-client", requestId: crypto.randomUUID() });
  const services: McpRequestServices = {
    tenant,
    sales: createSalesReader(database, orgId),
    company: unusedCompany,
    salesWriter: createSalesWriter(database, orgId, authorize),
  };
  const authInfo: AuthInfo = { token: "verified-elsewhere", clientId: "test-client", scopes: ["openid"], extra: { ...services } };
  return { authInfo, checks };
}

type ToolResult = { isError?: boolean; content: { type: string; text: string }[]; structuredContent?: Record<string, any> };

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
  const json = res.headers.get("content-type")?.includes("text/event-stream")
    ? JSON.parse(raw.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5)).join(""))
    : JSON.parse(raw);
  return json as { result?: ToolResult & { tools?: { name: string }[] }; error?: { code: number; message: string } };
}

const call = (name: string, args: Record<string, unknown>, authInfo: AuthInfo | undefined) => rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, authInfo);

async function ok(name: string, args: Record<string, unknown>, ctx: Ctx = {}) {
  const { result, error } = await call(name, args, authFor(ctx).authInfo);
  expect(error, name).toBeUndefined();
  expect(result?.isError, `${name}: ${result?.content?.[0]?.text}`).toBeFalsy();
  return result!;
}

/** A refusal: an MCP error (schema) or a tool result with isError. */
async function refused(name: string, args: Record<string, unknown>, ctx: Ctx = {}) {
  const { result, error } = await call(name, args, authFor(ctx).authInfo);
  const text = error?.message ?? result?.content?.[0]?.text ?? "";
  expect(error !== undefined || result?.isError === true, `${name} ${JSON.stringify(args)} should be refused`).toBe(true);
  return { result, error, text };
}

/** What the database really holds, read as the superuser (outside row-level security). */
async function counts() {
  const { rows } = await db.query<{ t: string; org_id: string; n: number }>(
    `SELECT 'customers' AS t, org_id, count(*)::int AS n FROM sales.customers GROUP BY org_id
     UNION ALL SELECT 'products', org_id, count(*)::int FROM sales.products GROUP BY org_id
     UNION ALL SELECT 'orders', org_id, count(*)::int FROM sales.orders GROUP BY org_id
     UNION ALL SELECT 'order_items', org_id, count(*)::int FROM sales.order_items GROUP BY org_id`,
  );
  return Object.fromEntries(rows.map((r) => [`${r.t}:${r.org_id}`, r.n])) as Record<string, number>;
}

const uniq = (prefix: string) => `${prefix}-${crypto.randomUUID().slice(0, 8)}`;

describe("create_customer", () => {
  it("adds a customer to the signed-in company only, with a server-chosen ID", async () => {
    const before = await counts();
    const result = await ok("create_customer", { name: "  Harbor Supply Co.  ", city: "Karachi" });
    const c = result.structuredContent!.customer;
    expect(c).toMatchObject({ name: "Harbor Supply Co.", city: "Karachi" });
    expect(c.customerId).toMatch(/^[0-9a-f-]{36}$/);
    expect(result.content[0]!.text).toContain(c.customerId);
    const { rows } = await db.query(`SELECT org_id, name, city FROM sales.customers WHERE id = $1`, [c.customerId]);
    expect(rows).toEqual([{ org_id: ORG_A, name: "Harbor Supply Co.", city: "Karachi" }]);
    const after = await counts();
    expect(after[`customers:${ORG_A}`]).toBe(before[`customers:${ORG_A}`]! + 1);
    expect(after[`customers:${ORG_B}`]).toBe(before[`customers:${ORG_B}`]);
  });

  it("makes the city optional", async () => {
    const c = (await ok("create_customer", { name: "No City Ltd" })).structuredContent!.customer;
    expect(c.city).toBeNull();
  });

  it("refuses an empty or too long name, and any argument that names a company or an ID", async () => {
    const before = await counts();
    for (const args of [
      { name: "" },
      { name: "   " },
      { name: "x".repeat(201) },
      { name: "Ok", city: "y".repeat(101) },
      { name: "Ok", org_id: ORG_B },
      { name: "Ok", orgId: ORG_B },
      { name: "Ok", tenant: ORG_B },
      { name: "Ok", id: "a1000000-0000-4000-8000-0000000000aa" },
    ]) {
      await refused("create_customer", args);
    }
    expect(await counts()).toEqual(before);
  });
});

describe("create_product", () => {
  it("adds a product with its price in cents, read back exactly", async () => {
    const sku = uniq("TS");
    const p = (await ok("create_product", { sku, name: "Canvas tote", unit_price: "24.99" })).structuredContent!.product;
    expect(p).toMatchObject({ sku, name: "Canvas tote", unitPriceCents: 2499 });
    const { rows } = await db.query(`SELECT org_id, unit_price_cents FROM sales.products WHERE id = $1`, [p.productId]);
    expect(rows).toEqual([{ org_id: ORG_A, unit_price_cents: 2499 }]);
    const whole = (await ok("create_product", { sku: uniq("WH"), name: "Whole", unit_price: "1500" })).structuredContent!.product;
    expect(whole.unitPriceCents).toBe(150000);
  });

  it("refuses a SKU already used in this company, but lets another company use it", async () => {
    const before = await counts();
    const dup = await refused("create_product", { sku: "HS-ROPE-10", name: "Another rope", unit_price: "1.00" });
    expect(dup.result?.structuredContent).toMatchObject({ error: "conflict", sku: "HS-ROPE-10" });
    expect(dup.text).toBe("A product with SKU HS-ROPE-10 already exists in this company.");
    expect(await counts()).toEqual(before);
    // Company B has no HS-ROPE-10: the same SKU is fine there (UNIQUE (org_id, sku)).
    const b = (await ok("create_product", { sku: "HS-ROPE-10", name: "B's own rope", unit_price: "3.00" }, { orgId: ORG_B })).structuredContent!.product;
    const { rows } = await db.query(`SELECT org_id FROM sales.products WHERE id = $1`, [b.productId]);
    expect(rows).toEqual([{ org_id: ORG_B }]);
  });

  it("refuses bad SKUs, names and prices", async () => {
    const before = await counts();
    for (const args of [
      { sku: "", name: "x", unit_price: "1" },
      { sku: "-starts-with-dash", name: "x", unit_price: "1" },
      { sku: "has space", name: "x", unit_price: "1" },
      { sku: "x".repeat(65), name: "x", unit_price: "1" },
      { sku: uniq("OK"), name: "", unit_price: "1" },
      { sku: uniq("OK"), name: "x", unit_price: "-1" },
      { sku: uniq("OK"), name: "x", unit_price: "1.999" },
      { sku: uniq("OK"), name: "x", unit_price: "1000000" },
      { sku: uniq("OK"), name: "x", unit_price: 5 },
      { sku: uniq("OK"), name: "x", unit_price: "1", unit_price_cents: 1 },
    ]) {
      await refused("create_product", args);
    }
    expect(await counts()).toEqual(before);
  });
});

describe("create_order", () => {
  it("creates an order with several lines at the products' current prices, and the read tools see it", async () => {
    const number = uniq("SO");
    const result = await ok("create_order", {
      order_number: number,
      customer_id: A_CUSTOMER,
      items: [
        { sku: "HS-ROPE-10", quantity: 2 },
        { sku: "HS-CLEAT-S", quantity: 5 },
        { sku: "HS-TARP-L", quantity: 1 },
      ],
    });
    const o = result.structuredContent!.order;
    expect(o).toMatchObject({ orderNumber: number, status: "pending", customer: "Bayside Hardware (demo)", customerId: A_CUSTOMER, lineCount: 3 });
    expect(o.items.map((i: any) => [i.lineNo, i.sku, i.quantity, i.unitPriceCents])).toEqual([
      [1, "HS-ROPE-10", 2, 2499],
      [2, "HS-CLEAT-S", 5, 899],
      [3, "HS-TARP-L", 1, 5450],
    ]);
    expect(o.totalCents).toBe(2 * 2499 + 5 * 899 + 5450);
    expect(Date.now() - Date.parse(o.orderedAt)).toBeLessThan(60_000);

    // What the database holds, and what the existing read tools return.
    const { rows } = await db.query<{ org_id: string; n: number }>(
      `SELECT o.org_id, count(i.*)::int AS n FROM sales.orders o JOIN sales.order_items i ON i.org_id = o.org_id AND i.order_id = o.id WHERE o.order_number = $1 GROUP BY o.org_id`,
      [number],
    );
    expect(rows).toEqual([{ org_id: ORG_A, n: 3 }]);
    const got = await ok("get_order", { order_number: number });
    expect(got.structuredContent!.order.totalCents).toBe(o.totalCents);
    const listed = await ok("list_orders", { limit: 50 });
    expect(listed.structuredContent!.orders.map((x: any) => x.orderNumber)).toContain(number);
    // Company B does not see it.
    const fromB = await refused("get_order", { order_number: number }, { orgId: ORG_B });
    expect(fromB.text).toBe(`No order ${number} was found in this company.`);
  });

  it("creates the whole flow for a new company: customer, products, then an order", async () => {
    const customerId = (await ok("create_customer", { name: "Flow Customer" }, { orgId: ORG_B })).structuredContent!.customer.customerId;
    const s1 = uniq("P1");
    const s2 = uniq("P2");
    await ok("create_product", { sku: s1, name: "First", unit_price: "10.00" }, { orgId: ORG_B });
    await ok("create_product", { sku: s2, name: "Second", unit_price: "0.50" }, { orgId: ORG_B });
    const o = (
      await ok("create_order", { order_number: uniq("SO"), customer_id: customerId, status: "paid", items: [{ sku: s1, quantity: 3 }, { sku: s2, quantity: 4 }] }, { orgId: ORG_B })
    ).structuredContent!.order;
    expect(o).toMatchObject({ status: "paid", customer: "Flow Customer", totalCents: 3 * 1000 + 4 * 50 });
  });

  it("refuses an order number already used in this company, writing nothing; another company may use it", async () => {
    const before = await counts();
    const dup = await refused("create_order", { order_number: "SO-1001", customer_id: A_CUSTOMER, items: [{ sku: "HS-ROPE-10", quantity: 1 }] });
    expect(dup.result?.structuredContent).toMatchObject({ error: "conflict", orderNumber: "SO-1001" });
    expect(dup.text).toBe("Order SO-1001 already exists in this company.");
    expect(await counts()).toEqual(before);
    // SO-2001 exists only in company B.
    await ok("create_order", { order_number: "SO-2001", customer_id: A_CUSTOMER, items: [{ sku: "HS-CLEAT-S", quantity: 1 }] });
  });

  it("refuses a missing customer, and another company's customer with the same answer", async () => {
    const before = await counts();
    const items = [{ sku: "HS-ROPE-10", quantity: 1 }];
    const nowhere = await refused("create_order", { order_number: uniq("SO"), customer_id: "a1000000-0000-4000-8000-0000000000ee", items });
    const other = await refused("create_order", { order_number: uniq("SO"), customer_id: B_CUSTOMER, items });
    expect(nowhere.text).toBe("No customer with that ID was found in this company.");
    expect(other.text).toBe(nowhere.text);
    expect(other.result?.structuredContent?.error).toBe("not_found");
    expect(await counts()).toEqual(before);
  });

  it("refuses unknown SKUs and another company's SKUs, naming them, and writes nothing", async () => {
    const before = await counts();
    const res = await refused("create_order", {
      order_number: uniq("SO"),
      customer_id: A_CUSTOMER,
      items: [
        { sku: "HS-ROPE-10", quantity: 1 },
        { sku: "RR-LAMP-01", quantity: 1 },
        { sku: "NO-SUCH-SKU", quantity: 1 },
      ],
    });
    expect(res.result?.structuredContent).toMatchObject({ error: "not_found", missingSkus: ["RR-LAMP-01", "NO-SUCH-SKU"] });
    expect(await counts()).toEqual(before);
  });

  it("refuses invalid input before anything is written", async () => {
    const before = await counts();
    const good = { order_number: uniq("SO"), customer_id: A_CUSTOMER, items: [{ sku: "HS-ROPE-10", quantity: 1 }] };
    for (const args of [
      { ...good, order_number: "has space" },
      { ...good, order_number: "x".repeat(33) },
      { ...good, customer_id: "not-a-uuid" },
      { ...good, items: [] },
      { ...good, items: Array.from({ length: 51 }, (_, i) => ({ sku: `S${i}`, quantity: 1 })) },
      { ...good, items: [{ sku: "HS-ROPE-10", quantity: 0 }] },
      { ...good, items: [{ sku: "HS-ROPE-10", quantity: 1.5 }] },
      { ...good, items: [{ sku: "HS-ROPE-10", quantity: 10_001 }] },
      { ...good, items: [{ sku: "HS-ROPE-10", quantity: 1, unit_price_cents: 1 }] },
      { ...good, items: [{ sku: "HS-ROPE-10", quantity: 1 }, { sku: "HS-ROPE-10", quantity: 2 }] },
      { ...good, status: "shipped" },
      { ...good, status: "cancelled" },
      { ...good, ordered_at: "2020-01-01T00:00:00Z" },
      { ...good, org_id: ORG_B },
      { ...good, total: 1 },
    ]) {
      await refused("create_order", args);
    }
    expect(await counts()).toEqual(before);
  });

  it("rolls back the order and its earlier lines when a later line fails", async () => {
    // A database that fails the second order line's INSERT, after the order
    // row and the first line were written in the same transaction.
    const app = asRole(db, "stockroom_app");
    let lines = 0;
    const failing: TransactionalDatabase = {
      transaction: (fn) =>
        app.transaction((q) =>
          fn(async (text, params) => {
            if (text.startsWith("INSERT INTO sales.order_items") && ++lines === 2) throw Object.assign(new Error("test: line insert failed"), { name: "TestLineFailure" });
            return q(text, params);
          }),
        ),
    };
    const before = await counts();
    const number = uniq("SO");
    const res = await refused(
      "create_order",
      { order_number: number, customer_id: A_CUSTOMER, items: [{ sku: "HS-ROPE-10", quantity: 1 }, { sku: "HS-CLEAT-S", quantity: 1 }] },
      { database: failing },
    );
    expect(lines).toBe(2);
    expect(res.text).toBe("The record could not be saved right now. Nothing was changed. Try again shortly.");
    expect(await counts()).toEqual(before);
    const { rows } = await db.query(`SELECT 1 FROM sales.orders WHERE order_number = $1`, [number]);
    expect(rows).toEqual([]);
  });
});

describe("authorization", () => {
  const args = {
    create_customer: { name: "Should Not Exist" },
    create_product: { sku: "NOPE-1", name: "Nope", unit_price: "1.00" },
    create_order: { order_number: "SO-NOPE-1", customer_id: A_CUSTOMER, items: [{ sku: "HS-ROPE-10", quantity: 1 }] },
  } as const;

  it("lists the create tools to owners and admins only", async () => {
    const names = async (ctx: Ctx) => ((await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }, authFor(ctx).authInfo)).result!.tools ?? []).map((t) => t.name);
    for (const role of ["owner", "admin"] as const) expect(await names({ role }), role).toEqual(expect.arrayContaining([...SALES_WRITE_TOOLS]));
    const member = await names({ role: "member" });
    for (const name of SALES_WRITE_TOOLS) expect(member).not.toContain(name);
  });

  it("refuses a member's direct call as an unknown tool, before the writer runs", async () => {
    const before = await counts();
    for (const name of SALES_WRITE_TOOLS) {
      const { authInfo, checks } = authFor({ role: "member" });
      const { result, error } = await call(name, args[name], authInfo);
      expect(result, name).toBeUndefined();
      expect(error, name).toEqual({ code: -32602, message: `Tool ${name} not found` });
      expect(checks, name).toEqual([]);
    }
    expect(await counts()).toEqual(before);
  });

  it("re-checks the current role on every call: a demotion or removal since the list was built is refused, writing nothing", async () => {
    const before = await counts();
    for (const currentRole of ["member", null] as const) {
      for (const name of SALES_WRITE_TOOLS) {
        const { authInfo, checks } = authFor({ role: "owner", currentRole });
        const { result } = await call(name, args[name], authInfo);
        expect(result?.isError, `${name} ${currentRole}`).toBe(true);
        expect(result?.structuredContent?.error, `${name} ${currentRole}`).toBe("forbidden");
        expect(checks).toEqual(["authorize"]);
      }
    }
    expect(await counts()).toEqual(before);
  });
});

describe("tenant isolation of writes", () => {
  it("writes only for the company the writer is bound to, whatever the input says", async () => {
    // The writer has no company parameter: these are the only inputs it takes.
    const app = asRole(db, "stockroom_app");
    const writer = createSalesWriter(app, ORG_B, async () => {});
    const c = await writer.createCustomer({ name: "Bound to B" });
    const { rows } = await db.query(`SELECT org_id FROM sales.customers WHERE id = $1`, [c.customerId]);
    expect(rows).toEqual([{ org_id: ORG_B }]);
    // Company B cannot order company A's products or for company A's customer.
    await expect(writer.createOrder({ orderNumber: uniq("SO"), customerId: A_CUSTOMER, status: "pending", items: [{ sku: "RR-LAMP-01", quantity: 1 }] })).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(writer.createOrder({ orderNumber: uniq("SO"), customerId: c.customerId, status: "pending", items: [{ sku: "HS-TARP-L", quantity: 1 }] })).rejects.toMatchObject({
      code: "not_found",
      detail: { missingSkus: ["HS-TARP-L"] },
    });
  });

  it("lets row-level security refuse a write the code did not scope: the Worker's role cannot insert another company's row", async () => {
    // Even if a future bug passed another company's ID into an INSERT, the
    // database refuses it (WITH CHECK), and the composite foreign keys refuse
    // a line pointing at another company's order or product.
    const app = asRole(db, "stockroom_app");
    const err = (p: Promise<unknown>) => p.then(() => null, (e: { message: string }) => e.message);
    const tx = (sql: string, params: unknown[]) => app.transaction(async (q) => {
      await q("SELECT set_config('app.tenant_id', $1, true)", [ORG_A]);
      return q(sql, params);
    });
    expect(await err(tx(`INSERT INTO sales.customers (org_id, name) VALUES ($1, 'x')`, [ORG_B]))).toMatch(/row-level security/);
    expect(await err(tx(`INSERT INTO sales.products (org_id, sku, name, unit_price_cents) VALUES ($1, 'X-1', 'x', 1)`, [ORG_B]))).toMatch(/row-level security/);
    expect(
      await err(tx(`INSERT INTO sales.orders (org_id, order_number, customer_id, status, ordered_at) VALUES ($1, 'X-1', $2, 'pending', now())`, [ORG_A, B_CUSTOMER])),
    ).toMatch(/foreign key/);
    expect(
      await err(
        tx(`INSERT INTO sales.order_items (org_id, order_id, line_no, product_id, quantity, unit_price_cents) VALUES ($1, 'a3000000-0000-4000-8000-000000000001', 9, 'b2000000-0000-4000-8000-000000000001', 1, 1)`, [ORG_A]),
      ),
    ).toMatch(/foreign key/);
  });
});

describe("the existing read tools", () => {
  it("still run read-only transactions", async () => {
    const seen: string[] = [];
    const app = asRole(db, "stockroom_app");
    const recording: TransactionalDatabase = { transaction: (fn) => app.transaction((q) => fn(async (text, params) => (seen.push(text), q(text, params)))) };
    await ok("list_orders", {}, { database: recording });
    await ok("sales_summary", {}, { database: recording });
    await ok("get_order", { order_number: "SO-1001" }, { database: recording });
    const starts = seen.filter((s) => s.startsWith("SET TRANSACTION"));
    expect(starts.length).toBeGreaterThanOrEqual(3);
    expect(new Set(starts)).toEqual(new Set(["SET TRANSACTION READ ONLY"]));
    expect(seen.some((s) => /^\s*(INSERT|UPDATE|DELETE)/i.test(s))).toBe(false);
  });
});
