// Step 09: the widgets, end to end in the Worker with a real access token
// from the OAuth flow. tools/list links list_orders to the orders table,
// sales_summary to the sales chart and open_order_form to the order form,
// resources/list and resources/read serve them, and the step 08 tools still
// answer with the same text and structuredContent, so a client without MCP
// Apps gets the full answer. create_order and open_order_form are checked
// against a real database in test/node/order-form.test.ts.
//
// The database is a fake that answers the list_orders and sales_summary
// queries with fixed rows, as in test/routing.test.ts.
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { beforeAll, describe, expect, it } from "vitest";
import type { TransactionalDatabase } from "../src/data/tenant-db";
import { ORDER_FORM_WIDGET_HTML, ORDERS_TABLE_WIDGET_HTML, SALES_CHART_WIDGET_HTML } from "../src/mcp/widgets/bundles.generated";
import { ORDER_FORM_URI, ORDERS_TABLE_URI, SALES_CHART_URI } from "../src/mcp/widgets/resources";
import { createWorker } from "../src/worker";
import { BASE, issueTokens } from "./helpers/oauth-flow";
import { stubCatalog } from "./helpers/tenant-catalog-stub";

const ORDER_ROWS = [
  { order_number: "SO-1002", status: "paid", ordered_at: "2026-12-03T09:30:00.000Z", customer: "Cedar & Sons", line_count: 2, total_cents: "12345" },
  { order_number: "SO-1001", status: "pending", ordered_at: "2026-12-01T15:00:00.000Z", customer: "Bayside Hardware", line_count: 1, total_cents: "900" },
];

// sales_summary's two queries: totals by status, then the top products.
const STATUS_ROWS = [
  { status: "paid", orders: 3, revenue: "45000" },
  { status: "shipped", orders: 1, revenue: "5050" },
  { status: "cancelled", orders: 2, revenue: "99999" },
];
const TOP_ROWS = [
  { sku: "BOLT-10", product: "Bolts <b>10mm</b>", quantity: "40", revenue: "30000" },
  { sku: "NUT-10", product: "Nuts 10mm", quantity: "25", revenue: "20050" },
];

// open_order_form's two queries: customers, then products, by name.
const CUSTOMER_ROWS = [{ id: "c1000000-0000-4000-8000-000000000001", name: "Harbor Supply" }];
const PRODUCT_ROWS = [{ sku: "BOLT-10", name: "Bolts 10mm", unit_price_cents: 750 }];

type FakeData = { orders?: unknown[]; statuses?: unknown[]; top?: unknown[]; customers?: unknown[]; products?: unknown[] };
const ALL: FakeData = { orders: ORDER_ROWS, statuses: STATUS_ROWS, top: TOP_ROWS, customers: CUSTOMER_ROWS, products: PRODUCT_ROWS };

/** Answers each tool's query with fixed rows and every other query with no rows. */
function fakeDatabase(data: FakeData) {
  const answer = (sql: string): unknown[] => {
    if (/FROM sales\.orders o/.test(sql) && /LIMIT \$3/.test(sql)) return data.orders ?? [];
    if (/GROUP BY o\.status/.test(sql)) return data.statuses ?? [];
    if (/ORDER BY revenue DESC/.test(sql)) return data.top ?? [];
    if (/FROM sales\.customers c\s+WHERE c\.org_id = \$1\s+ORDER BY c\.name/.test(sql)) return data.customers ?? [];
    if (/FROM sales\.products p\s+WHERE p\.org_id = \$1\s+ORDER BY p\.name/.test(sql)) return data.products ?? [];
    return [];
  };
  return (): TransactionalDatabase => ({
    async transaction(fn) {
      return fn(async (sql: string) => ({ rows: answer(sql) as never[] }));
    },
  });
}

type RpcResult = Record<string, any>;

async function rpc(token: string, method: string, params: Record<string, unknown> = {}, data: FakeData = ALL): Promise<{ result?: RpcResult; error?: { code: number } }> {
  const worker = createWorker({ tenantCatalog: () => stubCatalog, openDatabase: fakeDatabase(data) });
  const ctx = createExecutionContext();
  const res = await worker.fetch(
    new Request(`${BASE}/mcp`, {
      method: "POST",
      headers: { host: "localhost", "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
    env,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  expect(res.status, method).toBe(200);
  const raw = await res.text();
  return JSON.parse(res.headers.get("content-type")?.includes("text/event-stream") ? raw.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5)).join("") : raw);
}

describe("the widgets", () => {
  let access: string;
  beforeAll(async () => {
    access = (await issueTokens()).access;
  });

  it("links list_orders to the orders table in tools/list", async () => {
    const { result } = await rpc(access, "tools/list");
    const tools = result!.tools as { name: string; _meta?: Record<string, any>; inputSchema: Record<string, any>; annotations?: Record<string, unknown> }[];
    const list = tools.find((t) => t.name === "list_orders")!;
    expect(list._meta?.ui?.resourceUri).toBe(ORDERS_TABLE_URI);
    // The older flat key, which some hosts still read, points at the same widget.
    expect(list._meta?.["ui/resourceUri"]).toBe(ORDERS_TABLE_URI);
    // Schema and annotations as in step 08.
    expect(Object.keys(list.inputSchema.properties).sort()).toEqual(["limit", "status"]);
    expect(list.inputSchema.properties.limit.maximum).toBe(50);
    expect(list.inputSchema.additionalProperties).toBe(false);
    expect(list.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    // Only the three tools with a widget carry one; create_order has none.
    for (const t of tools.filter((t) => !["list_orders", "sales_summary", "open_order_form"].includes(t.name))) expect(t._meta?.ui, t.name).toBeUndefined();
    expect(tools.some((t) => t.name === "create_order")).toBe(true);
  });

  it("links sales_summary to the sales chart in tools/list, with its schema and annotations as before", async () => {
    const { result } = await rpc(access, "tools/list");
    const summary = (result!.tools as { name: string; _meta?: Record<string, any>; inputSchema: Record<string, any>; annotations?: Record<string, unknown>; description?: string }[]).find(
      (t) => t.name === "sales_summary",
    )!;
    expect(summary._meta?.ui?.resourceUri).toBe(SALES_CHART_URI);
    expect(summary._meta?.["ui/resourceUri"]).toBe(SALES_CHART_URI);
    expect(Object.keys(summary.inputSchema.properties).sort()).toEqual(["from", "to"]);
    expect(summary.inputSchema.additionalProperties).toBe(false);
    expect(summary.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    // Step 09 Phase 5 rewrote the description on purpose, to name its screen (see test/node/widget-descriptions.test.ts).
    expect(summary.description).toMatch(/^Show how sales are doing for the company this connection is signed in to/);
  });

  it("lists the three widgets as resources", async () => {
    const { result } = await rpc(access, "resources/list");
    const resources = result!.resources as { uri: string; mimeType?: string; name: string }[];
    expect(resources.map((r) => r.uri).sort()).toEqual([ORDER_FORM_URI, ORDERS_TABLE_URI, SALES_CHART_URI].sort());
    for (const r of resources) expect(r.mimeType, r.uri).toBe(RESOURCE_MIME_TYPE);
  });

  it("reads as the self-contained widget HTML with the MCP Apps mime type", async () => {
    const { result } = await rpc(access, "resources/read", { uri: ORDERS_TABLE_URI });
    const [content] = result!.contents as { uri: string; mimeType: string; text: string }[];
    expect(RESOURCE_MIME_TYPE).toBe("text/html;profile=mcp-app");
    expect(content!.uri).toBe(ORDERS_TABLE_URI);
    expect(content!.mimeType).toBe(RESOURCE_MIME_TYPE);
    expect(content!.text).toBe(ORDERS_TABLE_WIDGET_HTML);
    expect(content!.text.startsWith("<!doctype html>")).toBe(true);

    const chart = await rpc(access, "resources/read", { uri: SALES_CHART_URI });
    const [chartContent] = chart.result!.contents as { uri: string; mimeType: string; text: string }[];
    expect(chartContent!.uri).toBe(SALES_CHART_URI);
    expect(chartContent!.mimeType).toBe(RESOURCE_MIME_TYPE);
    expect(chartContent!.text).toBe(SALES_CHART_WIDGET_HTML);
    expect(chartContent!.text).not.toBe(content!.text);

    const form = await rpc(access, "resources/read", { uri: ORDER_FORM_URI });
    const [formContent] = form.result!.contents as { uri: string; mimeType: string; text: string }[];
    expect(formContent!.uri).toBe(ORDER_FORM_URI);
    expect(formContent!.mimeType).toBe(RESOURCE_MIME_TYPE);
    expect(formContent!.text).toBe(ORDER_FORM_WIDGET_HTML);
  });

  it("links open_order_form to the order form: read-only, no inputs, written for the model", async () => {
    const { result } = await rpc(access, "tools/list");
    const open = (result!.tools as { name: string; title?: string; _meta?: Record<string, any>; inputSchema: Record<string, any>; annotations?: Record<string, unknown>; description?: string }[]).find(
      (t) => t.name === "open_order_form",
    )!;
    expect(open.title).toBe("Open order form");
    expect(open._meta?.ui?.resourceUri).toBe(ORDER_FORM_URI);
    expect(open._meta?.["ui/resourceUri"]).toBe(ORDER_FORM_URI);
    expect(open.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(open.inputSchema.properties ?? {}).toEqual({});
    expect(open.inputSchema.additionalProperties).toBe(false);
    expect(open.description).toMatch(/creates nothing by itself/);
    const extra = await rpc(access, "tools/call", { name: "open_order_form", arguments: { orgId: "someone-else" } });
    expect(extra.result?.isError === true || extra.error !== undefined).toBe(true);
  });

  it("tells an owner they can create orders, and a member that they cannot, with the same lists", async () => {
    const owner = await issueTokens();
    const asOwner = await rpc(owner.access, "tools/call", { name: "open_order_form", arguments: {} });
    expect(asOwner.result!.isError).toBeFalsy();
    expect(asOwner.result!.structuredContent).toEqual({
      canCreateOrders: true,
      customers: [{ id: "c1000000-0000-4000-8000-000000000001", name: "Harbor Supply" }],
      products: [{ sku: "BOLT-10", name: "Bolts 10mm", priceCents: 750 }],
      customersTruncated: false,
      productsTruncated: false,
    });
    expect(asOwner.result!.content[0].text).toBe(
      // The lists are in the text too, so a client without screens can build create_order (review fix, Phase 6).
      "Order form: 1 customer(s) and 1 product(s).\nYou can create orders. create_order takes order_number, customer_id and items (each a sku and a quantity).\n" +
        "Customers (name: customer_id):\nHarbor Supply: c1000000-0000-4000-8000-000000000001\nProducts (sku name price):\nBOLT-10 Bolts 10mm 7.50",
    );

    // Same token, demoted to member in D1: the role is read again on the next request.
    await env.AUTH_DB.prepare('update "member" set "role" = ? where "userId" = ? and "organizationId" = ?').bind("member", owner.userId, owner.orgId).run();
    const asMember = await rpc(owner.access, "tools/call", { name: "open_order_form", arguments: {} });
    expect(asMember.result!.structuredContent!.canCreateOrders).toBe(false);
    expect(asMember.result!.structuredContent!.customers).toHaveLength(1);
    expect(asMember.result!.content[0].text).toMatch(/Only an owner or admin of this company can create orders/);

    // create_order, with exactly the arguments the form sends, is not even offered to a member, and a direct call is refused.
    const listed = await rpc(owner.access, "tools/list");
    expect((listed.result!.tools as { name: string }[]).some((t) => t.name === "create_order")).toBe(false);
    const attempt = await rpc(owner.access, "tools/call", {
      name: "create_order",
      arguments: { order_number: "SO-20261211-1432", customer_id: "c1000000-0000-4000-8000-000000000001", status: "pending", items: [{ sku: "BOLT-10", quantity: 2 }] },
    });
    expect(attempt.result?.isError === true || attempt.error !== undefined).toBe(true);
  });

  it("explains in the text when there are no customers or products yet", async () => {
    const { result } = await rpc(access, "tools/call", { name: "open_order_form", arguments: {} }, {});
    expect(result!.structuredContent).toMatchObject({ customers: [], products: [] });
    expect(result!.content[0].text).toMatch(/no customers yet: add one with create_customer/);
    expect(result!.content[0].text).toMatch(/no products yet: add one with create_product/);
  });

  it("refuses an unknown ui:// resource", async () => {
    const res = await rpc(access, "resources/read", { uri: "ui://stockroom/other.html" });
    expect(res.result).toBeUndefined();
    expect(res.error).toBeDefined();
  });

  it("keeps list_orders' step 08 text and structuredContent", async () => {
    const { result } = await rpc(access, "tools/call", { name: "list_orders", arguments: {} });
    expect(result!.isError).toBeFalsy();
    expect(result!.content).toEqual([
      { type: "text", text: "2 order(s):\nSO-1002  2026-12-03  paid  Cedar & Sons  123.45\nSO-1001  2026-12-01  pending  Bayside Hardware  9.00" },
    ]);
    expect(result!.structuredContent).toEqual({
      orders: [
        { orderNumber: "SO-1002", status: "paid", orderedAt: "2026-12-03T09:30:00.000Z", customer: "Cedar & Sons", lineCount: 2, totalCents: 12345 },
        { orderNumber: "SO-1001", status: "pending", orderedAt: "2026-12-01T15:00:00.000Z", customer: "Bayside Hardware", lineCount: 1, totalCents: 900 },
      ],
    });

    const empty = await rpc(access, "tools/call", { name: "list_orders", arguments: { status: "shipped" } }, { orders: [] });
    expect(empty.result!.content).toEqual([{ type: "text", text: "No shipped orders found for this company." }]);
    expect(empty.result!.structuredContent).toEqual({ orders: [] });
  });

  it("keeps sales_summary's step 08 text and structuredContent", async () => {
    const { result } = await rpc(access, "tools/call", { name: "sales_summary", arguments: { from: "2026-12-01", to: "2026-12-31" } });
    expect(result!.isError).toBeFalsy();
    expect(result!.content).toEqual([
      {
        type: "text",
        text: "Sales from 2026-12-01 to 2026-12-31: 4 order(s), revenue 500.50, 2 cancelled.\nTop products:\nBOLT-10 Bolts <b>10mm</b>: 40 sold, 300.00\nNUT-10 Nuts 10mm: 25 sold, 200.50",
      },
    ]);
    expect(result!.structuredContent).toEqual({
      summary: {
        from: "2026-12-01",
        to: "2026-12-31",
        orderCount: 4,
        revenueCents: 50050,
        cancelledCount: 2,
        byStatus: { pending: 0, paid: 3, shipped: 1, cancelled: 2 },
        topProducts: [
          { sku: "BOLT-10", product: "Bolts <b>10mm</b>", quantity: 40, revenueCents: 30000 },
          { sku: "NUT-10", product: "Nuts 10mm", quantity: 25, revenueCents: 20050 },
        ],
      },
    });

    const empty = await rpc(access, "tools/call", { name: "sales_summary", arguments: {} }, {});
    expect(empty.result!.content).toEqual([{ type: "text", text: "No sales data for this company." }]);
    expect(empty.result!.structuredContent).toEqual({
      summary: { from: null, to: null, orderCount: 0, revenueCents: 0, cancelledCount: 0, byStatus: { pending: 0, paid: 0, shipped: 0, cancelled: 0 }, topProducts: [] },
    });

    const backwards = await rpc(access, "tools/call", { name: "sales_summary", arguments: { from: "2026-12-31", to: "2026-12-01" } });
    expect(backwards.result?.isError === true || backwards.error !== undefined).toBe(true);
  });

  it("still refuses a limit above 50", async () => {
    const res = await rpc(access, "tools/call", { name: "list_orders", arguments: { limit: 51 } });
    expect(res.result?.isError === true || res.error !== undefined).toBe(true);
  });
});
