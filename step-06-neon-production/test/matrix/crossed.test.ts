import { env } from "cloudflare:workers";
import postgres from "postgres";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as db from "../../src/db";
import type { TenantMode, Tx } from "../../src/db";
import { createOrder, OrderRefused } from "../../src/orders";
import { COMPARISONS, listOrders, QUESTIONS, readSchema, runComparison, runQuestion } from "../../src/sales";
import fixtures from "./fixtures.json";

// Crossed-context tests for the query functions (book lesson 19.12). Row-level
// security hides a query that forgets its "where org_id = ..." filter, because
// the tenant context already limits the rows. So here forTenant is replaced by
// a version that sets the context to the OTHER company: a query that filters
// by the company it was given finds nothing, and a query that forgot the
// filter returns the other company's rows, which the test sees.
//
// The swap is vi.spyOn on src/db.ts's forTenant export, which reaches sales.ts
// and orders.ts as this test file imports them. (vi.mock of src/db.ts did not
// reach them in the Workers test runtime, and neither reaches the Worker behind
// /mcp, which is why these tests call the query functions directly.) The setup
// tests confirm the swap is in effect before any crossed test runs, and every
// crossed test refuses to start until they have: if the swap silently failed,
// createOrder would run for real and could write. Every crossed transaction is
// rolled back. Run by npm run test:matrix, never by npm test.

type OrgId = keyof typeof fixtures.orgs;
const A: OrgId = "matrix-a";
const B: OrgId = "matrix-b";
const ROLLBACK = Symbol("rollback");
const NO_FILTERS = { from: null, to: null, customer: null, product: null };

// From now on, forTenant(orgId, ...) runs its queries with app.tenant_id set to
// `context` instead of orgId, in a transaction that is always rolled back.
// Returns the company ids forTenant was called with.
let confirmed = false;

function crossTo(context: OrgId, { setup = false } = {}): string[] {
  if (!setup && !confirmed) throw new Error("The crossed-context harness wasn't confirmed by the setup tests. Not running.");
  const calls: string[] = [];
  const crossed = async <T>(orgId: string, mode: TenantMode, fn: (tx: Tx) => Promise<T>): Promise<T> => {
    calls.push(orgId);
    const sql = postgres(env.HYPERDRIVE.connectionString, { max: 1, fetch_types: true });
    let value: T | undefined;
    try {
      await sql.begin(mode, async (tx) => {
        await tx`select set_config('app.tenant_id', ${context}, true)`;
        value = await fn(tx);
        throw ROLLBACK;
      });
    } catch (error) {
      if (error !== ROLLBACK) throw error;
    } finally {
      await sql.end({ timeout: 5 });
    }
    return value as T;
  };
  vi.spyOn(db, "forTenant").mockImplementation(crossed as typeof db.forTenant);
  return calls;
}

afterEach(() => {
  vi.restoreAllMocks();
});

/** Markers of `org` (order numbers, cities, names, prices) found in `value`. */
function markersOf(org: OrgId, value: unknown): string[] {
  const text = JSON.stringify(value);
  return [org, ...fixtures.orgs[org].markers].filter((m) => text.includes(m));
}

// The leak detector for one query function's result under a crossed context:
// any marker of the context company, or any row it counted.
function leakFrom(context: OrgId, value: unknown, counts: number[] = []): string[] {
  const found = markersOf(context, value);
  if (counts.some((n) => n !== 0)) found.push(`counted ${counts.join("/")} rows`);
  return found;
}

describe("setup: confirm the test harness works before trusting it", () => {
  it("the spy reaches the query functions, and the real forTenant reads the fixtures", async () => {
    const spy = vi.spyOn(db, "forTenant"); // records calls, still runs the real forTenant
    const page = await listOrders(A, NO_FILTERS, 50, null);
    expect(spy).toHaveBeenCalledWith(A, "read only", expect.any(Function));
    expect(page.allOrders).toBe(fixtures.orgs[A].expect!.orders);
    expect(page.rows.map((r) => r.order_number).sort()).toEqual(fixtures.orgs[A].orders.map((o) => o[0]).sort());
  });

  it("crossTo really swaps the tenant context", async () => {
    const calls = crossTo(B, { setup: true });
    const [row] = await db.forTenant(A, "read only", (tx) => tx`select current_setting('app.tenant_id', true) as tenant`);
    expect(calls).toEqual([A]);
    expect(row.tenant).toBe(B);
  });

  it("crossTo is used by sales.ts and orders.ts", async () => {
    const calls = crossTo(B, { setup: true });
    await listOrders(A, NO_FILTERS, 5, null);
    // A customer that exists nowhere: refused before any write, crossed or not.
    await expect(createOrder(A, { orderNumber: "MXC-1", orderDate: "2026-04-01", customer: "nobody@nowhere.example", city: null, items: [{ product: "x", quantity: 1 }] }))
      .rejects.toBeInstanceOf(OrderRefused);
    expect(calls).toEqual([A, A]);
    confirmed = true;
  });
});

for (const [me, context] of [[A, B], [B, A]] as [OrgId, OrgId][]) {
  const mine = fixtures.orgs[me];
  describe(`${me}'s query functions under ${context}'s tenant context find nothing`, () => {
    it("readSchema counts no rows", async () => {
      crossTo(context);
      const schema = await readSchema(me);
      expect(schema.ok).toBe(true);
      if (!schema.ok) return;
      expect(leakFrom(context, schema.counts, Object.values(schema.counts).map(Number))).toEqual([]);
    });

    it.each(QUESTIONS)("runQuestion %s", async (question) => {
      crossTo(context);
      const { rows, summary } = await runQuestion(question, { orgId: me, from: null, to: null, limit: 20 });
      expect(leakFrom(context, rows, [summary.all_orders, summary.orders, summary.unknown_items])).toEqual([]);
      expect(summary.revenue).toBe("0.00");
    });

    it("listOrders", async () => {
      crossTo(context);
      const page = await listOrders(me, NO_FILTERS, 50, null);
      expect(leakFrom(context, page.rows, [page.rows.length, page.matching, page.allOrders])).toEqual([]);
    });

    it.each(COMPARISONS)("runComparison %s (normalized side)", async (comparison) => {
      crossTo(context);
      const { normalized } = await runComparison(comparison, me);
      const counted = normalized.flatMap((r) => ["rows", "orders", "items", "linked_rows"].map((k) => Number(r[k] ?? 0)));
      expect(leakFrom(context, normalized, counted)).toEqual([]);
    });

    it("createOrder can't find its own customer, so nothing is written", async () => {
      crossTo(context);
      const order = {
        orderNumber: "MXC-2",
        orderDate: "2026-04-01",
        customer: mine.customers[0][1],
        city: null,
        items: [{ product: mine.products[0][0], quantity: 1 }],
      };
      await expect(createOrder(me, order)).rejects.toThrow(/No customer/);
    });
  });
}

describe("planted bugs: the matrix must catch each one", () => {
  // Planted bug 1: a tool query with no WHERE clause. Under its own context,
  // row-level security hides the bug completely; crossed, it leaks.
  const noWhere = (orgId: string) =>
    db.forTenant(orgId, "read only", (tx) => tx`select order_number, customer_city_at_order from public.orders order by order_number`);

  it("bug 1, a query with no WHERE clause: invisible under its own context", async () => {
    const rows = await noWhere(A);
    expect(markersOf(B, rows)).toEqual([]);
  });

  it("bug 1, a query with no WHERE clause: caught under a crossed context", async () => {
    crossTo(B);
    const rows = await noWhere(A);
    expect(leakFrom(B, rows, [rows.length])).not.toEqual([]);
  });

  // Planted bug 3: a query outside forTenant. With no company set, row-level
  // security returns nothing, so the bug shows as a company that can't see its
  // own data. The matrix's positive checks (each company sees exactly its own
  // fixture rows) catch it.
  const seesExactlyItsOrders = (rows: { order_number?: unknown }[]) =>
    JSON.stringify(rows.map((r) => String(r.order_number)).sort()) ===
    JSON.stringify(fixtures.orgs[A].orders.map((o) => o[0]).sort());

  it("bug 3, a query outside forTenant: caught by the positive check", async () => {
    const sql = postgres(env.HYPERDRIVE.connectionString, { max: 1 });
    try {
      const rows = await sql`select order_number from public.orders where org_id = ${A}`;
      expect(seesExactlyItsOrders(rows)).toBe(false);
    } finally {
      await sql.end({ timeout: 5 });
    }
  });

  it("the real listOrders passes the same positive check", async () => {
    const page = await listOrders(A, NO_FILTERS, 50, null);
    expect(seesExactlyItsOrders(page.rows)).toBe(true);
  });
});
