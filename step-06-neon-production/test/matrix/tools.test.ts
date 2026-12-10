import { beforeAll, describe, expect, it } from "vitest";
import { COMPARISONS, QUESTIONS } from "../../src/sales";
import { callTool, type ConnectedUser } from "../helpers";
import { connectTo } from "./connect";
import fixtures from "./fixtures.json";

// Layer 2 of the data matrix: every tool, called through /mcp exactly as Claude
// or ChatGPT would, by a user of matrix-a and a user of matrix-b, against the
// step-06-dev branch. Each result must hold that company's own fixture figures
// and no marker of any other company (fixtures.json lists each company's
// markers: order numbers, cities, names, prices found only in its rows).
// Run by npm run test:matrix, never by npm test.

type OrgId = keyof typeof fixtures.orgs;
const A: OrgId = "matrix-a";
const B: OrgId = "matrix-b";
const W: OrgId = "matrix-w";
const ALL: OrgId[] = [A, B, W];
// The demo company's order numbers and id must never show up either.
const DEMO_MARKERS = ["SO-1", "demo-company"];

type ToolResult = Awaited<ReturnType<typeof callTool>>;

/** Markers of every company but `me` that appear anywhere in `value`. */
function foreignMarkers(value: unknown, me: OrgId): string[] {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  const markers = ALL.filter((o) => o !== me).flatMap((o) => [o, ...fixtures.orgs[o].markers]);
  return [...markers, ...DEMO_MARKERS].filter((m) => text.includes(m));
}

// `echoed` is input the test itself sent (a refusal or a filter echoes it back),
// which is not a leak, so it is removed first.
function expectNoLeak(result: ToolResult, me: OrgId, echoed: string[] = []) {
  expect(result, "the tool returned nothing").toBeTruthy();
  let text = JSON.stringify(result);
  for (const input of echoed) text = text.split(JSON.stringify(input).slice(1, -1)).join("<input>");
  expect(foreignMarkers(text, me)).toEqual([]);
}

/** A refusal's text with the name or number it is about replaced, to compare two refusals. */
function shape(result: ToolResult, ...names: string[]) {
  expect(result.isError).toBe(true);
  let text = result.content[0].text;
  for (const name of names) text = text.split(name).join("<name>");
  return text;
}

const users = {} as Record<OrgId, ConnectedUser>;

beforeAll(async () => {
  users[A] = await connectTo(A, "Ana");
  users[B] = await connectTo(B, "Ben");
  users[W] = await connectTo(W, "Wes");
});

describe("setup", () => {
  it("connects one user to each fixture company", () => {
    expect(users[A].orgId).toBe(A);
    expect(users[B].orgId).toBe(B);
    expect(users[W].orgId).toBe(W);
  });

  it("can see a company's own markers, so a leak would be visible", async () => {
    const result = await callTool(users[B].accessToken, "list_orders", {});
    expect(JSON.stringify(result)).toContain("MB-0001");
    expect(foreignMarkers(result, A)).not.toEqual([]); // the same result, read as if it reached matrix-a
  });
});

for (const [me, them] of [[A, B], [B, A]] as [OrgId, OrgId][]) {
  const exp = fixtures.orgs[me].expect!;
  const mine = fixtures.orgs[me];
  const theirs = fixtures.orgs[them];
  const token = () => users[me].accessToken;

  describe(`${me} through /mcp`, () => {
    it("describe_schema counts only its own rows", async () => {
      const result = await callTool(token(), "describe_schema", {});
      expectNoLeak(result, me);
      const counts = Object.fromEntries(
        (result.structuredContent!.tables as { name: string; rowsInYourCompany: number }[]).map((t) => [t.name, t.rowsInYourCompany]),
      );
      expect(counts).toEqual({
        categories: exp.categories,
        customers: exp.customers,
        products: exp.products,
        orders: exp.orders,
        order_items: exp.order_items,
        unallocated_amounts: exp.unallocated_amounts,
        sales_amounts: exp.sales_amounts,
      });
    });

    it.each(QUESTIONS)("answer_business_question %s", async (question) => {
      const result = await callTool(token(), "answer_business_question", { question });
      expect(result.isError).toBeFalsy();
      expectNoLeak(result, me);
      expect(result.structuredContent!.totals).toMatchObject({ orders: exp.orders, revenue: exp.total });
    });

    it("list_orders pages through exactly its own orders", async () => {
      const seen: string[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 10; page++) {
        const result = await callTool(token(), "list_orders", { limit: 1, ...(cursor && { cursor }) });
        expect(result.isError).toBeFalsy();
        expectNoLeak(result, me);
        expect(result.structuredContent!.matching_orders).toBe(exp.orders);
        seen.push(...result.structuredContent!.orders.map((o: { order_number: string }) => o.order_number));
        cursor = result.structuredContent!.next_cursor ?? undefined;
        if (!cursor) break;
      }
      expect(seen.sort()).toEqual(mine.orders.map((o) => o[0]).sort());
    });

    it("list_orders with the other company's cursor still shows only its own orders", async () => {
      const other = await callTool(users[them].accessToken, "list_orders", { limit: 1 });
      const cursor = other.structuredContent!.next_cursor as string;
      expect(cursor).toBeTruthy();
      const result = await callTool(token(), "list_orders", { limit: 1, cursor });
      expectNoLeak(result, me);
    });

    it("list_orders finds nothing when filtering by the other company's names", async () => {
      const customer = theirs.customers[2][0]; // the customer only they have
      const product = theirs.products[2][0]; // the product only they have
      for (const filter of [{ customer }, { product }]) {
        const result = await callTool(token(), "list_orders", filter);
        expectNoLeak(result, me, Object.values(filter));
        expect(result.structuredContent!.matching_orders).toBe(0);
      }
    });

    it.each(["month", "product", "customer"])("get_sales_summary by %s", async (group_by) => {
      const result = await callTool(token(), "get_sales_summary", { group_by });
      expect(result.isError).toBeFalsy();
      expectNoLeak(result, me);
      expect(result.structuredContent!.totals).toMatchObject({ orders: exp.orders, revenue: exp.total });
    });

    it.each(COMPARISONS)("compare_designs %s: the normalized side is its own", async (comparison) => {
      const result = await callTool(token(), "compare_designs", { comparison });
      expect(result.isError).toBeFalsy();
      // The flat side is the shared sample spreadsheet (demo data, no company), so
      // only the normalized side and the explanation are checked.
      const { flat: _shared, ...rest } = result.structuredContent!;
      expect(foreignMarkers(rest, me)).toEqual([]);
    });

    it("compare_designs total_revenue matches its own sales_amounts", async () => {
      const result = await callTool(token(), "compare_designs", { comparison: "total_revenue" });
      expect(result.structuredContent!.normalized.rows).toEqual([{ rows: exp.sales_amounts, total: exp.total }]);
    });

    it("get_my_access and list_company_members show only its own company", async () => {
      for (const tool of ["get_my_access", "list_company_members"]) {
        const result = await callTool(token(), tool, {});
        expect(result.isError).toBeFalsy();
        expectNoLeak(result, me);
        expect(result.structuredContent!.orgId).toBe(me);
      }
    });

    it("create_order: the other company's product is 'not found', word for word like a made-up one", async () => {
      const base = { order_number: "MXR-1", order_date: "2026-04-01", customer: mine.customers[0][1] };
      const theirProduct = theirs.products[2][0];
      const madeUp = "Zeta Nonexistent Gadget";
      const foreign = await callTool(token(), "create_order", { ...base, items: [{ product: theirProduct, quantity: 1 }] });
      const missing = await callTool(token(), "create_order", { ...base, items: [{ product: madeUp, quantity: 1 }] });
      expectNoLeak(foreign, me, [theirProduct]);
      expect(shape(foreign, theirProduct)).toBe(shape(missing, madeUp));
    });

    it("create_order: the other company's customer is 'not found', word for word like a made-up one", async () => {
      const base = { order_number: "MXR-2", order_date: "2026-04-01", items: [{ product: mine.products[0][0], quantity: 1 }] };
      const theirCustomer = theirs.customers[2][1];
      const madeUp = "nobody@nowhere.example";
      const foreign = await callTool(token(), "create_order", { ...base, customer: theirCustomer });
      const missing = await callTool(token(), "create_order", { ...base, customer: madeUp });
      expectNoLeak(foreign, me, [theirCustomer]);
      expect(shape(foreign, theirCustomer)).toBe(shape(missing, madeUp));
    });

    it("create_order: an order number used only by the other company isn't reported as taken", async () => {
      const items = [{ product: "Zeta Nonexistent Gadget", quantity: 1 }];
      const base = { order_date: "2026-04-01", customer: mine.customers[0][1], items };
      const theirNumber = theirs.orders[0][0];
      const foreign = await callTool(token(), "create_order", { ...base, order_number: theirNumber });
      const fresh = await callTool(token(), "create_order", { ...base, order_number: "MXR-3" });
      expect(foreign.content[0].text).not.toMatch(/already used/);
      expect(shape(foreign, theirNumber)).toBe(shape(fresh, "MXR-3"));
    });
  });
}

describe("create_order writes only into its own company (matrix-w)", () => {
  it("creates an order at matrix-w's own verified price, and nobody else sees it", async () => {
    const number = `MXW-${Math.floor(Date.now() / 1000)}`;
    const result = await callTool(users[W].accessToken, "create_order", {
      order_number: number,
      order_date: "2026-04-01",
      customer: "buyer@matrix-w.example",
      items: [{ product: "Write Test Widget", quantity: 2 }],
    });
    expect(result.isError).toBeFalsy();
    expectNoLeak(result, W);
    expect(result.structuredContent).toMatchObject({ order_number: number, total: "20.00" });
    expect(result.structuredContent!.items[0].unit_price).toBe("10.00");
    for (const org of [A, B]) {
      const list = await callTool(users[org].accessToken, "list_orders", { limit: 50 });
      expect(JSON.stringify(list)).not.toContain(number);
    }
  });
});
