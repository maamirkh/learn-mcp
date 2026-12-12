// The /mcp route's database choice, end to end in the Worker: a real access
// token, the in-memory tenants catalog and a recording database opener.
//
// Nothing here talks to Postgres. The opener hands back a fake database per
// connection string that records every query, so each test can see which
// database a request touched. The router itself, real withTenant() on two
// PGlite databases, and the catalog are tested in test/node/tenant-router.test.ts.
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type { TransactionalDatabase } from "../src/data/tenant-db";
import { DATABASE_IDENTITY_QUERY } from "../src/data/tenant-router";
import { createWorker } from "../src/worker";
import { stubCatalog, testTenants } from "./helpers/tenant-catalog-stub";
import { BASE, issueTokens } from "./helpers/oauth-flow";

const SHARED_CS = env.HYPERDRIVE_SHARED.connectionString;
const DEDICATED_CS = "postgres://stockroom_app:test-placeholder@enterprise-1.test.invalid:5432/stockroom";

type Seen = { cs: string; sql: string };

/**
 * identities: what each database answers to the router's identity query
 * (stockroom_migrations.database_identity). By default the dedicated
 * database is recorded as enterprise_1; every other query returns no rows.
 */
function recorder(identities: Record<string, { target: string }[]> = { [DEDICATED_CS]: [{ target: "enterprise_1" }] }) {
  const opened: string[] = [];
  const queries: Seen[] = [];
  const open = (cs: string): TransactionalDatabase => {
    opened.push(cs);
    return {
      async transaction(fn) {
        return fn(async (text: string) => {
          queries.push({ cs, sql: text });
          if (text === DATABASE_IDENTITY_QUERY) return { rows: (identities[cs] ?? []) as never[] };
          return { rows: [] };
        });
      },
    };
  };
  return { opened, queries, open };
}

/** The test Env plus extra bindings, as own properties. */
function envWith(extra: Record<string, unknown>): Env {
  return Object.assign(Object.create(null), env, extra) as Env;
}

const hyperdrive = (connectionString: string) => ({ connectionString, host: "h", port: 5432, user: "u", password: "p", database: "d" });

async function call(open: (cs: string) => TransactionalDatabase, workerEnv: Env, token: string, tool: string, args: Record<string, unknown> = {}, path = "/mcp", extraHeaders: Record<string, string> = {}) {
  const worker = createWorker({ tenantCatalog: () => stubCatalog, openDatabase: open });
  const ctx = createExecutionContext();
  const res = await worker.fetch(
    new Request(`${BASE}${path}`, {
      method: "POST",
      headers: {
        host: "localhost",
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${token}`,
        ...extraHeaders,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: args } }),
    }),
    workerEnv,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return res;
}

describe("/mcp database routing", () => {
  let real: Awaited<ReturnType<typeof issueTokens>>;
  beforeAll(async () => {
    real = await issueTokens();
  });
  afterEach(() => testTenants.clear());

  const enterprise = () => testTenants.set(real.orgId, Object.freeze({ tier: "enterprise", status: "active", databaseKey: "enterprise_1" }));

  it("serves a shared company from HYPERDRIVE_SHARED", async () => {
    const r = recorder();
    const res = await call(r.open, envWith({ HYPERDRIVE_ENTERPRISE_1: hyperdrive(DEDICATED_CS) }), real.access, "list_orders");
    expect(res.status).toBe(200);
    expect(r.opened).not.toContain(DEDICATED_CS);
    expect(r.queries.length).toBeGreaterThan(0);
    expect(r.queries.every((q) => q.cs === SHARED_CS)).toBe(true);
  });

  it("serves an enterprise company only from its dedicated binding", async () => {
    enterprise();
    const r = recorder();
    const res = await call(r.open, envWith({ HYPERDRIVE_ENTERPRISE_1: hyperdrive(DEDICATED_CS) }), real.access, "list_orders");
    expect(res.status).toBe(200);
    // The shared database is opened for the catalog lookup, never queried for sales.
    expect(r.opened).toEqual([SHARED_CS, DEDICATED_CS]);
    expect(r.queries.length).toBeGreaterThan(0);
    expect(r.queries.every((q) => q.cs === DEDICATED_CS)).toBe(true);
    // withTenant() still sets the company transaction-locally on the dedicated database.
    expect(r.queries.some((q) => /set_config\('app\.tenant_id'/.test(q.sql))).toBe(true);
    // The dedicated database was asked which database it is before the company was set.
    const sqls = r.queries.map((q) => q.sql);
    expect(sqls.indexOf(DATABASE_IDENTITY_QUERY)).toBeGreaterThanOrEqual(0);
    expect(sqls.indexOf(DATABASE_IDENTITY_QUERY)).toBeLessThan(sqls.findIndex((t) => /set_config\('app\.tenant_id'/.test(t)));
  });

  it("refuses the enterprise company when the database behind its binding is not enterprise_1, with no business query", async () => {
    // Different connection strings, as with real local Hyperdrive bindings,
    // but the database behind the dedicated one is recorded as shared,
    // as another database, or not at all.
    for (const rows of [[{ target: "shared" }], [{ target: "enterprise_2" }], [], [{ target: "enterprise_1" }, { target: "enterprise_1" }]]) {
      enterprise();
      const r = recorder({ [DEDICATED_CS]: rows });
      const res = await call(r.open, envWith({ HYPERDRIVE_ENTERPRISE_1: hyperdrive(DEDICATED_CS) }), real.access, "list_orders");
      expect(res.status).toBe(200);
      const body = await res.text();
      expect(body, JSON.stringify(rows)).toContain("The sales data for this company could not be read right now");
      expect(body).toContain('"isError":true');
      expect(r.opened).toEqual([SHARED_CS, DEDICATED_CS]);
      // Only the transaction setup and the identity check: no company set, no sales query.
      expect(r.queries.every((q) => q.cs === DEDICATED_CS)).toBe(true);
      expect(r.queries.map((q) => q.sql).filter((t) => t !== DATABASE_IDENTITY_QUERY && !/^SET TRANSACTION/.test(t))).toEqual([]);
    }
  });

  it("fails closed with 503 when the dedicated binding is missing, with no shared fallback", async () => {
    enterprise();
    const r = recorder();
    // cloudflare.config.ts declares HYPERDRIVE_ENTERPRISE_1, so the test
    // environment has it: take it out to model a Worker deployed without it.
    const missing = envWith({});
    delete (missing as unknown as Record<string, unknown>).HYPERDRIVE_ENTERPRISE_1;
    expect(Object.hasOwn(missing, "HYPERDRIVE_ENTERPRISE_1")).toBe(false);
    const res = await call(r.open, missing, real.access, "list_orders");
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("30");
    expect(await res.json()).toMatchObject({ error: "temporarily_unavailable" });
    expect(r.opened).toEqual([SHARED_CS]);
    expect(r.queries).toEqual([]);
  });

  it("fails closed when the dedicated binding points at the shared database", async () => {
    enterprise();
    const r = recorder();
    const res = await call(r.open, envWith({ HYPERDRIVE_ENTERPRISE_1: hyperdrive(SHARED_CS) }), real.access, "list_orders");
    expect(res.status).toBe(503);
    expect(r.queries).toEqual([]);
  });

  it("fails closed for an enterprise row with no database key or an unknown key", async () => {
    for (const databaseKey of [null, "enterprise_2"]) {
      testTenants.set(real.orgId, Object.freeze({ tier: "enterprise", status: "active", databaseKey }));
      const r = recorder();
      const res = await call(r.open, envWith({ HYPERDRIVE_ENTERPRISE_1: hyperdrive(DEDICATED_CS), HYPERDRIVE_ENTERPRISE_2: hyperdrive(DEDICATED_CS) }), real.access, "list_orders");
      expect(res.status).toBe(503);
      expect(r.queries).toEqual([]);
    }
  });

  it("ignores database hints in headers, the query string and tool arguments", async () => {
    // A shared company asking for the dedicated database stays on shared.
    const r = recorder();
    const res = await call(
      r.open,
      envWith({ HYPERDRIVE_ENTERPRISE_1: hyperdrive(DEDICATED_CS) }),
      real.access,
      "list_orders",
      {},
      "/mcp?database=enterprise_1&binding=HYPERDRIVE_ENTERPRISE_1",
      { "x-database": "enterprise_1", "x-hyperdrive-binding": "HYPERDRIVE_ENTERPRISE_1", "x-connection-string": DEDICATED_CS },
    );
    expect(res.status).toBe(200);
    expect(r.opened).not.toContain(DEDICATED_CS);
    expect(r.queries.every((q) => q.cs === SHARED_CS)).toBe(true);

    // A tool argument naming a database is refused by the strict input schema.
    const r2 = recorder();
    const bad = await call(r2.open, envWith({ HYPERDRIVE_ENTERPRISE_1: hyperdrive(DEDICATED_CS) }), real.access, "list_orders", { database: "enterprise_1" });
    const text = await bad.text();
    expect(text).toMatch(/isError|error/);
    expect(r2.queries).toEqual([]);
  });

  it("refuses a closed or unknown company before any routing", async () => {
    for (const entry of [null, Object.freeze({ tier: "enterprise" as const, status: "closed" as const, databaseKey: "enterprise_1" })]) {
      testTenants.set(real.orgId, entry);
      const r = recorder();
      const res = await call(r.open, envWith({ HYPERDRIVE_ENTERPRISE_1: hyperdrive(DEDICATED_CS) }), real.access, "list_orders");
      expect(res.status).toBe(403);
      expect(r.opened).not.toContain(DEDICATED_CS);
      expect(r.queries).toEqual([]);
    }
  });
});
