// Opening a TenantEnvelope when background work is handled: the envelope is
// parsed strictly and the membership and role are read again from D1.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { openTenantEnvelope, tenantEnvelope, TenantScopeError } from "../src/tenant";
import { newBrowser } from "./helpers/oauth-flow";

async function personWithCompany(name: string) {
  const b = newBrowser();
  const userId = await b.signUp();
  const orgId = await b.createCompany(name);
  return { userId, orgId, requestId: crypto.randomUUID() };
}

describe("openTenantEnvelope", () => {
  it("returns the envelope with the person's current role", async () => {
    const a = await personWithCompany("Envelope A");
    const opened = await openTenantEnvelope(env.AUTH_DB, JSON.parse(JSON.stringify(tenantEnvelope(a))));
    expect(opened).toEqual({ ...a, role: "owner" });
    expect(Object.isFrozen(opened)).toBe(true);
  });

  it("refuses an envelope naming a company the person does not belong to", async () => {
    const a = await personWithCompany("Envelope A2");
    const b = await personWithCompany("Envelope B2");
    await expect(openTenantEnvelope(env.AUTH_DB, { ...tenantEnvelope(a), orgId: b.orgId })).rejects.toThrow(TenantScopeError);
    await expect(openTenantEnvelope(env.AUTH_DB, { ...tenantEnvelope(a), userId: b.userId })).rejects.toThrow(TenantScopeError);
    await expect(openTenantEnvelope(env.AUTH_DB, { ...tenantEnvelope(a), orgId: "doesNotExist123" })).rejects.toThrow(TenantScopeError);
  });

  it("refuses an envelope that tries to carry a second company or a role", async () => {
    const a = await personWithCompany("Envelope A3");
    const b = await personWithCompany("Envelope B3");
    await expect(openTenantEnvelope(env.AUTH_DB, { ...tenantEnvelope(a), tenant: b.orgId })).rejects.toThrow(TenantScopeError);
    await expect(openTenantEnvelope(env.AUTH_DB, { ...tenantEnvelope(a), role: "owner" })).rejects.toThrow(TenantScopeError);
  });

  it("refuses once the person is removed, and reads a demotion", async () => {
    const a = await personWithCompany("Envelope A4");
    const queued = tenantEnvelope(a);
    await env.AUTH_DB.prepare('update "member" set "role" = ? where "organizationId" = ? and "userId" = ?').bind("member", a.orgId, a.userId).run();
    expect((await openTenantEnvelope(env.AUTH_DB, queued)).role).toBe("member");
    await env.AUTH_DB.prepare('delete from "member" where "organizationId" = ? and "userId" = ?').bind(a.orgId, a.userId).run();
    await expect(openTenantEnvelope(env.AUTH_DB, queued)).rejects.toThrow(/no longer a member/);
  });
});
