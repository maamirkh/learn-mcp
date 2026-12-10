// The sales write tools through the real Worker: real OAuth tokens, the real
// /mcp authentication and the real role check against D1
// (requireSalesWriter). The worker tests have no Postgres, so the database
// here is a recorder: it shows which company every write transaction was
// bound to and which statements ran. What Postgres itself does with those
// statements (grants, row-level security, rollback) is tested on PGlite in
// test/node/sales-writes.test.ts and test/node/neon-rls.test.ts.
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createSalesWriter, requireSalesWriter, SalesWriteError } from "../src/data/sales-writer";
import type { TransactionalDatabase } from "../src/data/tenant-db";
import { SALES_WRITE_TOOLS } from "../src/mcp/server";
import { createWorker } from "../src/worker";
import { stubCatalog } from "./helpers/tenant-catalog-stub";
import { BASE, issueTokens } from "./helpers/oauth-flow";

/** Every transaction the Worker opened, as the list of statements and parameters it ran. */
const transactions: { text: string; params?: unknown[] }[][] = [];
const recorder = (): TransactionalDatabase => ({
  transaction: (fn) => {
    const statements: { text: string; params?: unknown[] }[] = [];
    transactions.push(statements);
    return fn(async (text, params) => {
      statements.push({ text, params });
      if (text.startsWith("INSERT INTO sales.customers")) {
        return { rows: [{ id: crypto.randomUUID(), name: params![1], city: params![2], created_at: new Date() }] as never[] };
      }
      return { rows: [] };
    });
  },
});
const worker = createWorker({ tenantCatalog: () => stubCatalog, openDatabase: recorder });

async function rpc(accessToken: string, body: unknown, path = "/mcp", headers: Record<string, string> = {}) {
  const ctx = createExecutionContext();
  const res = await worker.fetch(
    new Request(`${BASE}${path}`, {
      method: "POST",
      headers: { host: "localhost", "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${accessToken}`, ...headers },
      body: JSON.stringify(body),
    }),
    env,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  expect(res.status).toBe(200);
  const raw = await res.text();
  return (res.headers.get("content-type")?.includes("text/event-stream") ? JSON.parse(raw.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5)).join("")) : JSON.parse(raw)) as {
    result?: { tools?: { name: string }[]; isError?: boolean; content?: { text: string }[]; structuredContent?: Record<string, any> };
    error?: { code: number; message: string };
  };
}

const listed = async (access: string) => ((await rpc(access, { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} })).result!.tools ?? []).map((t) => t.name);
const call = (access: string, name: string, args: Record<string, unknown>, path?: string, headers?: Record<string, string>) =>
  rpc(access, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } }, path, headers);
const setRole = (orgId: string, userId: string, role: string) =>
  env.AUTH_DB.prepare('update "member" set "role" = ? where "userId" = ? and "organizationId" = ?').bind(role, userId, orgId).run();

let a: Awaited<ReturnType<typeof issueTokens>>;
let b: Awaited<ReturnType<typeof issueTokens>>;
beforeAll(async () => {
  a = await issueTokens();
  b = await issueTokens();
});
beforeEach(() => {
  transactions.length = 0;
});

describe("sales write tools through the Worker", () => {
  it("lists create_customer, create_product and create_order to the company's owner", async () => {
    expect(await listed(a.access)).toEqual(expect.arrayContaining([...SALES_WRITE_TOOLS]));
  });

  it("writes in one read-write transaction bound to the token's company, whatever the headers or query say", async () => {
    const res = await call(a.access, "create_customer", { name: "Worker Customer", city: "Lahore" }, `/mcp?orgId=${b.orgId}&tenant=${b.orgId}`, { "x-org-id": b.orgId, "x-tenant": b.orgId });
    expect(res.result?.isError, res.result?.content?.[0]?.text).toBeFalsy();
    expect(res.result!.structuredContent!.customer).toMatchObject({ name: "Worker Customer", city: "Lahore" });
    expect(transactions).toHaveLength(1);
    const [tx] = transactions;
    expect(tx!.map((s) => s.text.split(" (")[0])).toEqual(["SELECT set_config('app.tenant_id', $1, true)", "INSERT INTO sales.customers"]);
    expect(tx![0]!.params).toEqual([a.orgId]);
    expect(tx![1]!.params![0]).toBe(a.orgId);
    expect(JSON.stringify(tx)).not.toContain(b.orgId);
  });

  it("refuses an argument naming another company before any transaction opens", async () => {
    for (const extra of [{ org_id: b.orgId }, { orgId: b.orgId }, { tenant: b.orgId }]) {
      const res = await call(a.access, "create_customer", { name: "Smuggled", ...extra });
      expect(res.error !== undefined || res.result?.isError === true, JSON.stringify(extra)).toBe(true);
    }
    expect(transactions).toEqual([]);
  });

  it("stops listing them, and refuses a direct call, once the person is a member, with the same token", async () => {
    await setRole(a.orgId, a.userId, "member");
    try {
      const names = await listed(a.access);
      for (const name of SALES_WRITE_TOOLS) expect(names).not.toContain(name);
      const res = await call(a.access, "create_customer", { name: "Should not exist" });
      expect(res.error).toEqual({ code: -32602, message: "Tool create_customer not found" });
      expect(transactions).toEqual([]);
    } finally {
      await setRole(a.orgId, a.userId, "owner");
    }
    expect(await listed(a.access)).toEqual(expect.arrayContaining([...SALES_WRITE_TOOLS]));
  });
});

describe("requireSalesWriter (the role check on every call, read from D1)", () => {
  it("lets an owner and an admin write, and refuses a member and someone no longer in the company, before the database is touched", async () => {
    const writer = () => createSalesWriter(recorder(), a.orgId, requireSalesWriter(env.AUTH_DB, { orgId: a.orgId, userId: a.userId }));
    try {
      for (const role of ["owner", "admin"]) {
        await setRole(a.orgId, a.userId, role);
        await expect(writer().createCustomer({ name: `As ${role}` }), role).resolves.toMatchObject({ name: `As ${role}` });
      }
      transactions.length = 0;
      await setRole(a.orgId, a.userId, "member");
      await expect(writer().createCustomer({ name: "As member" })).rejects.toMatchObject({ code: "forbidden", detail: { role: "member" } });
      await expect(writer().createProduct({ sku: "M-1", name: "x", unitPriceCents: 1 })).rejects.toBeInstanceOf(SalesWriteError);
      await expect(writer().createOrder({ orderNumber: "SO-M1", customerId: crypto.randomUUID(), status: "pending", items: [{ sku: "M-1", quantity: 1 }] })).rejects.toMatchObject({
        code: "forbidden",
      });
      // Someone from another company, or removed: not a member of company A.
      const outsider = createSalesWriter(recorder(), a.orgId, requireSalesWriter(env.AUTH_DB, { orgId: a.orgId, userId: b.userId }));
      await expect(outsider.createCustomer({ name: "Outsider" })).rejects.toMatchObject({ code: "forbidden", message: expect.stringMatching(/no longer a member/) });
      expect(transactions).toEqual([]);
    } finally {
      await setRole(a.orgId, a.userId, "owner");
    }
  });
});
