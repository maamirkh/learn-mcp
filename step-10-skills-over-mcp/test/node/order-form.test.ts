// Step 09: open_order_form and the create_order call the order-form widget
// makes, over MCP against the offline Postgres with the real migrations and
// the demo seed, as stockroom_app under forced row-level security (like
// test/node/sales-writes.test.ts). The Worker-level checks (tools/list,
// resources, a member's real D1 role) are in test/widgets.test.ts.
import { type AuthInfo, createMcpHandler } from "@modelcontextprotocol/server";
import { beforeAll, describe, expect, it } from "vitest";
import type { McpTenantContext } from "../../src/auth/mcp-auth";
import type { Role } from "../../src/auth/membership";
import type { CompanyService } from "../../src/company/service";
import { createSalesReader, ORDER_FORM_LIST_MAX } from "../../src/data/sales";
import { createSalesWriter, SALES_WRITER_ROLES, SalesWriteError } from "../../src/data/sales-writer";
import { withTenant } from "../../src/data/tenant-db";
import { createServer, type McpRequestServices } from "../../src/mcp/server";
import { asRole, freshDatabase, ORG_A, PGLITE_SETUP_TIMEOUT_MS, type TestDb } from "./helpers/pglite-db";

let db: TestDb;
let big: TestDb;
beforeAll(async () => {
  db = await freshDatabase();
  // A company with more customers and products than the form lists.
  big = await freshDatabase({ seed: false });
  await withTenant(asRole(big, "stockroom_owner"), ORG_A, async (q) => {
    for (let i = 0; i < ORDER_FORM_LIST_MAX + 5; i++) {
      const n = String(i).padStart(3, "0");
      await q("INSERT INTO sales.customers (org_id, name) VALUES ($1, $2)", [ORG_A, `Customer ${n}`]);
      await q("INSERT INTO sales.products (org_id, sku, name, unit_price_cents) VALUES ($1, $2, $3, 100)", [ORG_A, `SKU-${n}`, `Product ${n}`]);
    }
  });
}, PGLITE_SETUP_TIMEOUT_MS);

const handler = createMcpHandler(createServer);
const unusedCompany = new Proxy({} as CompanyService, { get: () => () => Promise.reject(new Error("not used")) });

function authFor(role: Role, database: TestDb = db): AuthInfo {
  const authorize = async () => {
    if (!SALES_WRITER_ROLES.includes(role)) throw new SalesWriteError("forbidden", `Only an owner or admin of this company can create customers, products and orders. Your role here is ${role}.`);
  };
  const tenant: McpTenantContext = Object.freeze({ userId: "user-a", orgId: ORG_A, role, tier: "shared", clientId: "c", requestId: crypto.randomUUID() });
  const app = asRole(database, "stockroom_app");
  const services: McpRequestServices = { tenant, sales: createSalesReader(app, ORG_A), company: unusedCompany, salesWriter: createSalesWriter(app, ORG_A, authorize) };
  return { token: "verified-elsewhere", clientId: "c", scopes: ["openid"], extra: { ...services } };
}

type Rpc = { result?: { isError?: boolean; content: { text: string }[]; structuredContent?: Record<string, any> }; error?: { message: string } };
async function call(name: string, args: Record<string, unknown>, authInfo: AuthInfo): Promise<Rpc> {
  const res = await handler.fetch(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    }),
    { authInfo },
  );
  const raw = await res.text();
  return JSON.parse(res.headers.get("content-type")?.includes("text/event-stream") ? raw.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5)).join("") : raw);
}

describe("open_order_form", () => {
  it("lists the company's customers and products by name, and says whether this user may create orders", async () => {
    for (const [role, can] of [
      ["owner", true],
      ["admin", true],
      ["member", false],
    ] as const) {
      const r = await call("open_order_form", {}, authFor(role));
      expect(r.result!.isError, role).toBeFalsy();
      expect(r.result!.structuredContent, role).toEqual({
        canCreateOrders: can,
        customers: [
          { id: "a1000000-0000-4000-8000-000000000001", name: "Bayside Hardware (demo)" },
          { id: "a1000000-0000-4000-8000-000000000002", name: "Cedar Lane Builders (demo)" },
          { id: "a1000000-0000-4000-8000-000000000003", name: "Dockside Paints (demo)" },
        ],
        products: [
          { sku: "HS-TARP-L", name: "Canvas tarp, large", priceCents: 5450 },
          { sku: "HS-ROPE-10", name: "Marine rope, 10 m", priceCents: 2499 },
          { sku: "HS-CLEAT-S", name: "Steel cleat, small", priceCents: 899 },
        ],
        customersTruncated: false,
        productsTruncated: false,
      });
    }
  });

  it("caps each list at 100 by name and says it was cut short", async () => {
    const r = await call("open_order_form", {}, authFor("owner", big));
    const s = r.result!.structuredContent!;
    expect(s.customers).toHaveLength(ORDER_FORM_LIST_MAX);
    expect(s.products).toHaveLength(ORDER_FORM_LIST_MAX);
    expect(s.customersTruncated).toBe(true);
    expect(s.productsTruncated).toBe(true);
    expect(s.customers[0].name).toBe("Customer 000");
    expect(s.customers.at(-1).name).toBe("Customer 099");
    expect(s.products.at(-1).sku).toBe("SKU-099");
    const lines = r.result!.content[0]!.text.split("\n");
    expect(lines.slice(0, 3)).toEqual([
      "Order form: 100 customer(s) (first 100 by name) and 100 product(s) (first 100 by name).",
      "You can create orders. create_order takes order_number, customer_id and items (each a sku and a quantity).",
      "Customers (name: customer_id):",
    ]);
    // Every listed customer ID and SKU is in the text, for clients without screens.
    for (const c of s.customers) expect(lines).toContain(`${c.name}: ${c.id}`);
    for (const p of s.products) expect(lines).toContain(`${p.sku} ${p.name} 1.00`);
  });
});

describe("create_order with the order form's arguments", () => {
  // Exactly what widgets/src/order-form/form.ts toArguments() builds (its test checks the same shape).
  const formArgs = {
    order_number: "SO-20261211-1432",
    customer_id: "a1000000-0000-4000-8000-000000000002",
    status: "paid",
    items: [
      { sku: "HS-ROPE-10", quantity: 2 },
      { sku: "HS-CLEAT-S", quantity: 5 },
    ],
  };

  it("creates the order for an owner, at the server's prices, unchanged from step 08", async () => {
    const r = await call("create_order", formArgs, authFor("owner"));
    expect(r.result!.isError).toBeFalsy();
    const order = r.result!.structuredContent!.order;
    expect(order).toMatchObject({
      orderNumber: "SO-20261211-1432",
      status: "paid",
      customer: "Cedar Lane Builders (demo)",
      customerId: formArgs.customer_id,
      totalCents: 2 * 2499 + 5 * 899,
    });
    expect(order.items.map((i: { sku: string; quantity: number; unitPriceCents: number }) => [i.sku, i.quantity, i.unitPriceCents])).toEqual([
      ["HS-ROPE-10", 2, 2499],
      ["HS-CLEAT-S", 5, 899],
    ]);
    expect(r.result!.content[0]!.text).toMatch(/^Created order SO-20261211-1432 \(paid\) for Cedar Lane Builders \(demo\) on \d{4}-\d{2}-\d{2}\n1\. HS-ROPE-10 Marine rope, 10 m x2 @ 24\.99 = 49\.98\n2\. HS-CLEAT-S Steel cleat, small x5 @ 8\.99 = 44\.95\nTotal: 94\.93$/);

    // The same number again: the server's message, which the form shows as it is.
    const again = await call("create_order", formArgs, authFor("owner"));
    expect(again.result!.isError).toBe(true);
    expect(again.result!.content[0]!.text).toMatch(/SO-20261211-1432/);
  });

  it("is not offered to a member, and the call is refused", async () => {
    const r = await call("create_order", { ...formArgs, order_number: "SO-MEMBER-1" }, authFor("member"));
    expect(r.result?.isError === true || r.error !== undefined).toBe(true);
  });
});
