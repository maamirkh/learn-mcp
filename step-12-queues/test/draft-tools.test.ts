// The draft order tools and the write limit through the real Worker: real
// OAuth tokens, the real role check against D1 and the real UserState Durable
// Object. The worker tests have no Postgres, so a small in-memory table stands
// in for Neon; the same flows against real SQL are in
// test/node/submit-draft.test.ts.
import { createExecutionContext, runInDurableObject, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import type { TransactionalDatabase } from "../src/data/tenant-db";
import { DRAFT_TOOLS } from "../src/mcp/server";
import { WRITE_LIMIT, WRITE_WINDOW_SECONDS } from "../src/state/draft";
import type { UserState } from "../src/state/user-state";
import { tenantObjectName } from "../src/tenant";
import { createWorker } from "../src/worker";
import { BASE, issueTokens } from "./helpers/oauth-flow";
import { stubCatalog } from "./helpers/tenant-catalog-stub";

const CUSTOMER = "a1000000-0000-4000-8000-000000000001";
const PRODUCTS = [
  { id: "p1", sku: "ROPE", name: "Rope", unit_price_cents: 2499 },
  { id: "p2", sku: "CLEAT", name: "Cleat", unit_price_cents: 899 },
];

type Line = { line_no: unknown; productId: unknown; quantity: unknown; unit_price_cents: unknown };
type Row = { id: string; org: unknown; number: unknown; customer: unknown; status: unknown; at: Date; lines: Line[] };
let orders: Row[] = [];
/** Set by a test to make the order INSERT fail, as a lost connection would. */
let failInsert = false;

/** Answers just the statements createOrder and findSavedOrder run, with UNIQUE (org_id, order_number). */
const fakeNeon = (): TransactionalDatabase => ({
  transaction: (fn) =>
    fn(async (text, params = []) => {
      const rows = (r: unknown[]) => ({ rows: r as never[] });
      if (text.startsWith("SELECT id, name, city FROM sales.customers")) return rows(params[1] === CUSTOMER ? [{ id: CUSTOMER, name: "Bayside", city: null }] : []);
      if (text.startsWith("SELECT id, sku, name, unit_price_cents")) return rows(PRODUCTS.filter((p) => (params[1] as string[]).includes(p.sku)));
      if (text.startsWith("INSERT INTO sales.orders")) {
        if (failInsert) throw new Error("test: connection lost");
        if (orders.some((o) => o.org === params[0] && o.number === params[1])) throw Object.assign(new Error("duplicate"), { code: "23505" });
        const row: Row = { id: crypto.randomUUID(), org: params[0], number: params[1], customer: params[2], status: params[3], at: new Date(), lines: [] };
        orders.push(row);
        return rows([{ id: row.id, ordered_at: row.at }]);
      }
      if (text.startsWith("INSERT INTO sales.order_items")) {
        orders.find((o) => o.id === params[1])!.lines.push({ line_no: params[2], productId: params[3], quantity: params[4], unit_price_cents: params[5] });
        return rows([]);
      }
      if (text.startsWith("SELECT o.id, o.status")) {
        return rows(orders.filter((o) => o.org === params[0] && o.number === params[1]).map((o) => ({ id: o.id, status: o.status, ordered_at: o.at, customer_id: o.customer, customer: "Bayside", city: null })));
      }
      if (text.startsWith("SELECT i.line_no")) {
        return rows(
          orders
            .find((o) => o.id === params[1])!
            .lines.map((l) => {
              const product = PRODUCTS.find((p) => p.id === l.productId)!;
              return { line_no: l.line_no, quantity: l.quantity, unit_price_cents: l.unit_price_cents, sku: product.sku, product: product.name };
            }),
        );
      }
      return rows([]);
    }),
});
const worker = createWorker({ tenantCatalog: () => stubCatalog, openDatabase: fakeNeon });

type Result = { tools?: { name: string; annotations?: Record<string, boolean> }[]; isError?: boolean; content?: { text: string }[]; structuredContent?: Record<string, any> };

async function rpc(access: string, method: string, params: Record<string, unknown>) {
  const ctx = createExecutionContext();
  const res = await worker.fetch(
    new Request(`${BASE}/mcp`, {
      method: "POST",
      headers: { host: "localhost", "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${access}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
    env,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  expect(res.status).toBe(200);
  const raw = await res.text();
  return (res.headers.get("content-type")?.includes("text/event-stream") ? JSON.parse(raw.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5)).join("")) : JSON.parse(raw)) as {
    result?: Result;
    error?: { code: number; message: string };
  };
}
const call = async (access: string, name: string, args: Record<string, unknown> = {}) => {
  const { result, error } = await rpc(access, "tools/call", { name, arguments: args });
  expect(error, name).toBeUndefined();
  return result!;
};
const ok = async (access: string, name: string, args: Record<string, unknown> = {}) => {
  const r = await call(access, name, args);
  expect(r.isError, `${name}: ${r.content?.[0]?.text}`).toBeFalsy();
  return r;
};
const tools = async (access: string) => (await rpc(access, "tools/list", {})).result!.tools!;

type Person = Awaited<ReturnType<typeof issueTokens>>;
const setRole = (p: Person, role: string) => env.AUTH_DB.prepare('update "member" set "role" = ? where "userId" = ? and "organizationId" = ?').bind(role, p.userId, p.orgId).run();
const objectOf = (p: Person) => {
  const ns = env.USER_STATE as DurableObjectNamespace<UserState>;
  return ns.get(ns.idFromName(tenantObjectName(p)));
};
const fillWindow = (p: Person) => runInDurableObject(objectOf(p), (_o, s) => s.storage.kv.put("write-calls", Array.from({ length: WRITE_LIMIT }, () => Date.now())));

// A new person in a new company for every test, so no two tests share an object.
let me: Person;
beforeEach(async () => {
  orders = [];
  failInsert = false;
  me = await issueTokens();
});

describe("draft order tools", () => {
  it("builds a draft over several calls, submits it as one order, and only then clears it", async () => {
    await ok(me.access, "add_to_draft", { items: [{ sku: "ROPE", quantity: 2 }] });
    await ok(me.access, "add_to_draft", { customer_id: CUSTOMER });
    await ok(me.access, "add_to_draft", { items: [{ sku: "CLEAT", quantity: 5 }, { sku: "ROPE", quantity: 3 }] });
    const view = await ok(me.access, "view_draft");
    expect(view.structuredContent!.draft).toMatchObject({ customerId: CUSTOMER, lines: [{ sku: "ROPE", quantity: 3 }, { sku: "CLEAT", quantity: 5 }], submission: null });
    expect(orders).toEqual([]);

    const done = await ok(me.access, "submit_draft", { order_number: "SO-5001" });
    expect(done.structuredContent).toMatchObject({ alreadySaved: false, draftCleared: true, order: { orderNumber: "SO-5001", status: "pending", totalCents: 3 * 2499 + 5 * 899 } });
    expect(orders).toHaveLength(1);
    expect(orders[0]!.org).toBe(me.orgId);
    expect((await ok(me.access, "view_draft")).structuredContent).toEqual({ draft: null });
  });

  it("keeps the draft when the save fails, and the same call then succeeds", async () => {
    await ok(me.access, "add_to_draft", { customer_id: CUSTOMER, items: [{ sku: "ROPE", quantity: 1 }] });
    failInsert = true;
    const failed = await call(me.access, "submit_draft", { order_number: "SO-5002" });
    expect(failed).toMatchObject({ isError: true, structuredContent: { error: "outcome_unknown", orderNumber: "SO-5002" } });
    expect((await ok(me.access, "view_draft")).structuredContent!.draft).toMatchObject({ lines: [{ sku: "ROPE", quantity: 1 }], submission: { orderNumber: "SO-5002" } });
    // Until the outcome is known the draft can't be changed or sent under another number.
    expect(await call(me.access, "add_to_draft", { items: [{ sku: "ROPE", quantity: 9 }] })).toMatchObject({ isError: true, structuredContent: { error: "submission_pending", orderNumber: "SO-5002" } });
    expect(await call(me.access, "submit_draft", { order_number: "SO-OTHER" })).toMatchObject({ isError: true, structuredContent: { error: "submission_pending" } });
    failInsert = false;
    expect((await ok(me.access, "submit_draft", { order_number: "SO-5002" })).structuredContent).toMatchObject({ alreadySaved: false, draftCleared: true });
    expect(orders).toHaveLength(1);
  });

  it("finds the saved order on a retry after a failure between saving it and clearing the draft", async () => {
    await ok(me.access, "add_to_draft", { customer_id: CUSTOMER, items: [{ sku: "ROPE", quantity: 1 }, { sku: "CLEAT", quantity: 2 }] });
    const draft = await runInDurableObject(objectOf(me), (_o, s) => s.storage.kv.get<Record<string, unknown>>("draft")!);
    const startedAt = Date.now();
    await ok(me.access, "submit_draft", { order_number: "SO-5003" });
    // Put the object back as it stood when the order was saved and the draft not yet cleared.
    await runInDurableObject(objectOf(me), (_o, s) => s.storage.kv.put("draft", { ...draft, submission: { orderNumber: "SO-5003", status: "pending", startedAt } }));
    const retry = await ok(me.access, "submit_draft", { order_number: "SO-5003" });
    expect(retry.structuredContent).toMatchObject({ alreadySaved: true, draftCleared: true, order: { orderNumber: "SO-5003", lineCount: 2 } });
    expect(retry.content![0]!.text).toMatch(/not created again/);
    expect(orders).toHaveLength(1);
    expect((await ok(me.access, "view_draft")).structuredContent).toEqual({ draft: null });
  });

  it("creates one order when submit_draft is called several times at once", async () => {
    await ok(me.access, "add_to_draft", { customer_id: CUSTOMER, items: [{ sku: "ROPE", quantity: 1 }] });
    await Promise.all(Array.from({ length: 5 }, () => call(me.access, "submit_draft", { order_number: "SO-5004" })));
    expect(orders).toHaveLength(1);
  });

  it("says what is missing from a draft that can't be submitted", async () => {
    const submit = () => call(me.access, "submit_draft", { order_number: "SO-5005" });
    expect(await submit()).toMatchObject({ isError: true, structuredContent: { error: "draft_empty" } });
    await ok(me.access, "add_to_draft", { items: [{ sku: "ROPE", quantity: 1 }] });
    expect(await submit()).toMatchObject({ isError: true, structuredContent: { error: "customer_missing" } });
    await ok(me.access, "add_to_draft", { customer_id: CUSTOMER, items: [{ sku: "ROPE", quantity: 0 }] });
    expect(await submit()).toMatchObject({ isError: true, structuredContent: { error: "no_lines" } });
    expect(orders).toEqual([]);
  });

  it("lets a member build, see and clear a draft but not submit it", async () => {
    await setRole(me, "member");
    const names = (await tools(me.access)).map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining([...DRAFT_TOOLS]));
    expect(names).not.toContain("submit_draft");
    await ok(me.access, "add_to_draft", { customer_id: CUSTOMER, items: [{ sku: "ROPE", quantity: 1 }] });
    expect((await ok(me.access, "view_draft")).structuredContent!.draft.lines).toHaveLength(1);
    const direct = await rpc(me.access, "tools/call", { name: "submit_draft", arguments: { order_number: "SO-5006" } });
    expect(direct.error).toEqual({ code: -32602, message: "Tool submit_draft not found" });
    expect(orders).toEqual([]);
    expect((await ok(me.access, "clear_draft")).structuredContent).toEqual({ cleared: true });
    expect((await ok(me.access, "clear_draft")).structuredContent).toEqual({ cleared: false });
  });

  it("takes no company, user or draft ID", async () => {
    for (const [name, args] of [
      ["add_to_draft", { items: [{ sku: "ROPE", quantity: 1 }] }],
      ["view_draft", {}],
      ["clear_draft", {}],
      ["submit_draft", { order_number: "SO-5007" }],
    ] as const) {
      for (const extra of [{ orgId: "x" }, { userId: "x" }, { user_id: "x" }, { draftId: "x" }]) {
        const r = await rpc(me.access, "tools/call", { name, arguments: { ...args, ...extra } });
        expect(r.error !== undefined || r.result?.isError === true, `${name} ${JSON.stringify(extra)}`).toBe(true);
      }
    }
    expect((await ok(me.access, "view_draft")).structuredContent).toEqual({ draft: null });
  });

  it("marks what each tool does", async () => {
    const hints = Object.fromEntries((await tools(me.access)).map((t) => [t.name, t.annotations]));
    expect(hints.view_draft).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(hints.add_to_draft).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: true });
    expect(hints.clear_draft).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(hints.submit_draft).toMatchObject({ readOnlyHint: false, destructiveHint: false });
  });
});

describe("write limit through the tools", () => {
  it("lets exactly 20 of 25 simultaneous write calls through and refuses 5 as RATE_LIMITED", async () => {
    const results = await Promise.all(Array.from({ length: 25 }, (_, i) => call(me.access, "add_to_draft", { items: [{ sku: `S${i}`, quantity: 1 }] })));
    expect(results.filter((r) => !r.isError)).toHaveLength(20);
    const refused = results.filter((r) => r.isError);
    expect(refused).toHaveLength(5);
    for (const r of refused) {
      const { retryAfterSeconds, ...rest } = r.structuredContent!;
      expect(rest).toEqual({ code: "RATE_LIMITED", limit: WRITE_LIMIT, windowSeconds: WRITE_WINDOW_SECONDS });
      expect(retryAfterSeconds).toBeGreaterThanOrEqual(1);
      expect(retryAfterSeconds).toBeLessThanOrEqual(WRITE_WINDOW_SECONDS);
      expect(r.content![0]!.text).toContain(`Try again in ${retryAfterSeconds} second(s); retrying sooner will fail`);
    }
    // Only the calls let through changed the draft.
    expect((await ok(me.access, "view_draft")).structuredContent!.draft.lines).toHaveLength(20);
  });

  it("covers every tool not marked read-only, and none that is", async () => {
    await fillWindow(me);
    const email = "someone@example.test";
    // Valid input for every write tool, so a call gets past its schema. A write tool added later must be added here.
    const writes: Record<string, Record<string, unknown>> = {
      add_policy_document: { document: "shipping", title: "Shipping", text: "1. Ship it." },
      bulk_import_orders: { csv: "order_number,customer_name,city,sku,quantity,status\nSO-1,C,,ROPE,1,pending" },
      add_to_draft: { items: [{ sku: "ROPE", quantity: 1 }] },
      clear_draft: {},
      create_customer: { name: "C" },
      create_order: { order_number: "SO-1", customer_id: CUSTOMER, items: [{ sku: "ROPE", quantity: 1 }] },
      create_product: { sku: "NEW", name: "N", unit_price: "1.00" },
      invite_member: { email },
      remove_member: { email },
      submit_draft: { order_number: "SO-1" },
      update_company_playbook: { monthly_revenue_target: "1" },
      update_company_settings: { fiscal_year_start_month: 4 },
    };
    const reads: Record<string, Record<string, unknown>> = { get_order: { order_number: "SO-1" }, search_sales_policy: { question: "Any discount?" }, find_products: { description: "a rope" } };
    const all = await tools(me.access);
    expect(all.filter((t) => !t.annotations!.readOnlyHint).map((t) => t.name).sort()).toEqual(Object.keys(writes).sort());
    for (const t of all) {
      const r = await call(me.access, t.name, writes[t.name] ?? reads[t.name] ?? {});
      expect(r.structuredContent?.code, t.name).toBe(t.annotations!.readOnlyHint ? undefined : "RATE_LIMITED");
    }
    expect(orders).toEqual([]);
  });

  it("does not count reads", async () => {
    for (let i = 0; i < 30; i++) await ok(me.access, "view_draft");
    await ok(me.access, "ping");
    expect(await runInDurableObject(objectOf(me), (_o, s) => s.storage.kv.get("write-calls"))).toBeUndefined();
  });
});
