// The Worker with an in-memory tenants catalog, for worker tests that call
// /mcp with a valid token. The worker tests have no Postgres, so the real
// catalog (src/data/tenants.ts, which reads Neon) cannot answer there; the
// real entry point (exports.default) fails closed with 503 instead, which
// test/mcp-auth.test.ts checks.
//
// A company with no entry here is served as an active shared-tier company,
// so the auth tests keep testing auth. Tests of the catalog's refusals set an
// entry: null (no catalog row), a record (for example closed) or "down" (the
// database cannot be reached). The real catalog query, its row-level security
// and its fail-closed parsing are tested against an in-process Postgres in
// test/node/tenant-catalog.test.ts.
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { TenantCatalog, TenantRecord } from "../../src/data/tenants";
import { createWorker } from "../../src/worker";

type Entry = TenantRecord | null | "down";
export const testTenants = new Map<string, Entry>();

export const stubCatalog: TenantCatalog = {
  async lookup(orgId) {
    const entry = testTenants.get(orgId);
    if (entry === "down") throw Object.assign(new Error("test: catalog unreachable"), { name: "TestCatalogDown" });
    if (entry === undefined) return Object.freeze({ tier: "shared", status: "active", databaseKey: null });
    return entry;
  },
};

const worker = createWorker({ tenantCatalog: () => stubCatalog });

/** Like exports.default.fetch, with the in-memory catalog. */
export async function stubbedFetch(input: string, init?: RequestInit): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(input, init), env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}
