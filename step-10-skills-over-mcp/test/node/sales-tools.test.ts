// The three sales tools, called over MCP (the SDK's web-standard handler, the
// same factory the Worker serves) against the offline Postgres with the demo
// seed. The company comes only from the verified context in authInfo.extra,
// exactly as src/index.ts builds it; arguments, headers and query parameters
// that name another company change nothing.
import { type AuthInfo, createMcpHandler } from "@modelcontextprotocol/server";
import { beforeAll, describe, expect, it } from "vitest";
import type { McpTenantContext } from "../../src/auth/mcp-auth";
import { createSalesReader } from "../../src/data/sales";
import type { CompanyService } from "../../src/company/service";
import { createServer, type McpRequestServices } from "../../src/mcp/server";
import { asRole, freshDatabase, PGLITE_SETUP_TIMEOUT_MS, ORG_A, ORG_B, type TestDb } from "./helpers/pglite-db";

let db: TestDb;
let emptyDb: TestDb;
beforeAll(async () => {
  db = await freshDatabase();
  emptyDb = await freshDatabase({ seed: false });
}, PGLITE_SETUP_TIMEOUT_MS);

const handler = createMcpHandler(createServer);

// The sales tools never touch the company tools' service (tested in test/company-tools.test.ts).
const unusedCompany = new Proxy({} as CompanyService, {
  get: () => () => Promise.reject(new Error("the sales tools must not use the company service")),
});

function authFor(orgId: string, database = db, role: McpTenantContext["role"] = "member"): AuthInfo {
  const tenant: McpTenantContext = Object.freeze({ userId: `user-${orgId}`, orgId, role, tier: "shared", clientId: "test-client", requestId: crypto.randomUUID() });
  const services: McpRequestServices = { tenant, sales: createSalesReader(asRole(database, "stockroom_app"), orgId), company: unusedCompany };
  return { token: "verified-elsewhere", clientId: "test-client", scopes: ["openid"], extra: { ...services } };
}

type ToolResult = { isError?: boolean; content: { type: string; text: string }[]; structuredContent?: Record<string, any> };

async function call(name: string, args: Record<string, unknown>, authInfo: AuthInfo | undefined, extra: { headers?: Record<string, string>; query?: string } = {}) {
  const res = await handler.fetch(
    new Request(`http://localhost/mcp${extra.query ?? ""}`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...extra.headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    }),
    { authInfo },
  );
  const raw = await res.text();
  const json = res.headers.get("content-type")?.includes("text/event-stream")
    ? JSON.parse(raw.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5)).join(""))
    : JSON.parse(raw);
  return json as { result?: ToolResult; error?: { code: number; message: string } };
}

/** What the database really holds for a company, read as the superuser. */
async function ordersOf(orgId: string) {
  const { rows } = await db.query<{ order_number: string }>(`SELECT order_number FROM sales.orders WHERE org_id = $1 ORDER BY ordered_at DESC`, [orgId]);
  return rows.map((r) => r.order_number);
}

describe("list_orders", () => {
  it("lists only the signed-in company's orders", async () => {
    for (const org of [ORG_A, ORG_B]) {
      const { result } = await call("list_orders", {}, authFor(org));
      expect(result?.isError, org).toBeFalsy();
      const orders = result!.structuredContent!.orders as { orderNumber: string; customer: string }[];
      expect(orders.map((o) => o.orderNumber), org).toEqual(await ordersOf(org));
      const otherPrefix = org === ORG_A ? /Summit|Valley/ : /Bayside|Cedar|Dockside/;
      expect(JSON.stringify(result), org).not.toMatch(otherPrefix);
    }
  });

  it("filters and limits within the company", async () => {
    const { result } = await call("list_orders", { status: "cancelled" }, authFor(ORG_A));
    expect(result!.structuredContent!.orders.map((o: any) => o.orderNumber)).toEqual(["SO-1003"]);
    const none = await call("list_orders", { status: "cancelled" }, authFor(ORG_B));
    expect(none.result!.structuredContent!.orders).toEqual([]);
    const limited = await call("list_orders", { limit: 1 }, authFor(ORG_B));
    expect(limited.result!.structuredContent!.orders.map((o: any) => o.orderNumber)).toEqual(["SO-2001"]);
  });

  it("says plainly when a company has no orders yet", async () => {
    const { result } = await call("list_orders", {}, authFor(ORG_A, emptyDb));
    expect(result!.content[0]!.text).toBe("No orders found for this company yet.");
  });
});

describe("get_order", () => {
  it("resolves the same order number to each company's own order", async () => {
    const a = await call("get_order", { order_number: "SO-1001" }, authFor(ORG_A));
    const b = await call("get_order", { order_number: "SO-1001" }, authFor(ORG_B));
    expect(a.result!.structuredContent!.order.customer).toBe("Bayside Hardware (demo)");
    expect(a.result!.structuredContent!.order.totalCents).toBe(4 * 2499 + 10 * 899);
    expect(b.result!.structuredContent!.order.customer).toBe("Summit Outfitters (demo)");
    expect(b.result!.structuredContent!.order.totalCents).toBe(18900);
  });

  it("answers another company's order exactly like one that does not exist", async () => {
    // SO-2001 exists only in company B.
    const other = await call("get_order", { order_number: "SO-2001" }, authFor(ORG_A));
    const nowhere = await call("get_order", { order_number: "SO-2999" }, authFor(ORG_A));
    expect(other.result!.isError).toBe(true);
    expect(other.result!.content[0]!.text).toBe("No order SO-2001 was found in this company.");
    expect(nowhere.result!.content[0]!.text).toBe("No order SO-2999 was found in this company.");
    expect(other.result!.structuredContent).toEqual(nowhere.result!.structuredContent);
  });
});

describe("sales_summary", () => {
  async function expected(orgId: string) {
    const { rows } = await db.query<{ revenue: number; orders: number; cancelled: number }>(
      `SELECT
         (SELECT coalesce(sum(i.quantity * i.unit_price_cents), 0)::int FROM sales.order_items i JOIN sales.orders o ON o.org_id = i.org_id AND o.id = i.order_id WHERE o.org_id = $1 AND o.status <> 'cancelled') AS revenue,
         (SELECT count(*)::int FROM sales.orders WHERE org_id = $1 AND status <> 'cancelled') AS orders,
         (SELECT count(*)::int FROM sales.orders WHERE org_id = $1 AND status = 'cancelled') AS cancelled`,
      [orgId],
    );
    return rows[0]!;
  }

  it("totals only the signed-in company's sales", async () => {
    for (const org of [ORG_A, ORG_B]) {
      const { result } = await call("sales_summary", {}, authFor(org));
      const s = result!.structuredContent!.summary;
      const want = await expected(org);
      expect({ revenue: s.revenueCents, orders: s.orderCount, cancelled: s.cancelledCount }, org).toEqual(want);
      const skus = (s.topProducts as { sku: string }[]).map((p) => p.sku);
      expect(skus.every((k) => k.startsWith(org === ORG_A ? "HS-" : "RR-")), org).toBe(true);
    }
  });

  it("limits to an inclusive date range", async () => {
    const { result } = await call("sales_summary", { from: "2026-11-01", to: "2026-11-30" }, authFor(ORG_B));
    const s = result!.structuredContent!.summary;
    expect(s.orderCount).toBe(2);
    expect(s.revenueCents).toBe(18900 + 3 * 3999);
    const empty = await call("sales_summary", { from: "2025-01-01", to: "2025-01-31" }, authFor(ORG_B));
    expect(empty.result!.content[0]!.text).toBe("No sales data for this company from 2025-01-01 to 2025-01-31.");
  });

  it("refuses impossible dates and reversed ranges", async () => {
    for (const args of [{ from: "2026-02-30" }, { from: "2026-12-01", to: "2026-11-01" }, { from: "yesterday" }]) {
      const res = await call("sales_summary", args, authFor(ORG_A));
      expect(res.result?.isError ?? Boolean(res.error), JSON.stringify(args)).toBe(true);
    }
  });
});

describe("company only from the verified context", () => {
  it("offers no tool input that could name a company or a user", async () => {
    const listFor = async (role: McpTenantContext["role"]) => {
      const res = await handler.fetch(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
        }),
        { authInfo: authFor(ORG_A, db, role) },
      );
      const raw = await res.text();
      const body = JSON.parse(res.headers.get("content-type")?.includes("text/event-stream") ? raw.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5)).join("") : raw);
      return body.result.tools as { name: string; inputSchema: { properties?: Record<string, unknown>; additionalProperties?: unknown }; annotations?: { readOnlyHint?: boolean } }[];
    };
    // A member's list: the tools that change the company are listed only to
    // owners and admins (see test/node/tool-visibility.test.ts).
    // Step 09 adds open_order_form, read-only and listed to everyone.
    expect((await listFor("member")).map((t) => t.name).sort()).toEqual(["get_company_settings", "get_order", "list_my_companies", "list_orders", "open_order_form", "ping", "sales_summary"]);
    // The owner's list has every tool; its schemas and annotations are checked below.
    const tools = await listFor("owner");
    expect(tools.map((t) => t.name).sort()).toEqual([
      "get_company_settings",
      "get_order",
      "invite_member",
      "list_my_companies",
      "list_orders",
      "open_order_form",
      "ping",
      "remove_member",
      "sales_summary",
      "update_company_playbook",
      "update_company_settings",
    ]);
    // The company tools that change something (README Prompt 5, and Step 10's playbook); every other tool only reads.
    const writes = ["update_company_settings", "invite_member", "remove_member", "update_company_playbook"];
    for (const t of tools) {
      for (const key of Object.keys(t.inputSchema.properties ?? {})) expect(key, t.name).not.toMatch(/org|tenant|company|user/i);
      if (t.name !== "ping") expect(t.inputSchema.additionalProperties, t.name).toBe(false);
      expect(t.annotations?.readOnlyHint, t.name).toBe(!writes.includes(t.name));
    }
  });

  it("refuses any argument that tries to name a company", async () => {
    for (const [tool, args] of [
      ["list_orders", { orgId: ORG_B }],
      ["list_orders", { org_id: ORG_B }],
      ["get_order", { order_number: "SO-2001", tenant: ORG_B }],
      ["sales_summary", { company: ORG_B }],
    ] as const) {
      const res = await call(tool, args, authFor(ORG_A));
      const refused = res.result?.isError === true || res.error !== undefined;
      expect(refused, `${tool} ${JSON.stringify(args)}`).toBe(true);
      expect(JSON.stringify(res), tool).not.toMatch(/Summit|Valley|RR-/);
    }
  });

  it("ignores headers and query parameters that name another company", async () => {
    const res = await call("list_orders", {}, authFor(ORG_A), {
      headers: { "x-tenant-id": ORG_B, "x-org-id": ORG_B },
      query: `?org_id=${ORG_B}&tenant=${ORG_B}`,
    });
    expect(res.result!.structuredContent!.orders.map((o: any) => o.orderNumber)).toEqual(await ordersOf(ORG_A));
  });

  it("refuses every data tool when there is no verified company", async () => {
    for (const [tool, args] of [["list_orders", {}], ["get_order", { order_number: "SO-1001" }], ["sales_summary", {}]] as const) {
      const res = await call(tool, args, undefined);
      expect(res.result?.isError, tool).toBe(true);
      expect(res.result!.content[0]!.text, tool).toMatch(/not signed in to a company/);
    }
  });

  it("keeps two companies' calls apart when they run at the same time", async () => {
    const runs = await Promise.all(
      Array.from({ length: 20 }, (_, i) => (i % 2 === 0 ? ORG_A : ORG_B)).map(async (org) => ({
        org,
        res: await call("list_orders", {}, authFor(org)),
      })),
    );
    for (const { org, res } of runs) {
      expect(res.result!.structuredContent!.orders.map((o: any) => o.orderNumber), org).toEqual(await ordersOf(org));
    }
  });
});
