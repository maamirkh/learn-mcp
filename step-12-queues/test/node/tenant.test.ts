// Tenant-scoped names and envelopes (src/tenant.ts): strict validation, and
// no way to build a name outside the context's own company.
import { describe, expect, it } from "vitest";
import { isTenantId, parseTenantEnvelope, tenantEnvelope, tenantKey, tenantObjectName, TenantScopeError } from "../../src/tenant";
import { TenantRequiredError, withTenant, type TransactionalDatabase } from "../../src/data/tenant-db";

const A = { orgId: "orgAAAA1111", userId: "userAAAA1111", requestId: "0b9f2a7e-6a3c-4b8e-9d4f-2c1a5e7b8f90" };
const B = { orgId: "orgBBBB2222", userId: "userBBBB2222", requestId: "1c8e3b6d-5b2d-4a7f-8c3e-3d2b6f8a9e01" };

describe("tenantKey", () => {
  it("builds keys inside the company's prefix", () => {
    expect(tenantKey(A, "settings")).toBe("org:orgAAAA1111:settings");
    expect(tenantKey(A, "cache", "v1.2", "page_3")).toBe("org:orgAAAA1111:cache:v1.2:page_3");
  });

  it("refuses parts that could add, escape or blur a segment", () => {
    for (const bad of ["", ":", "a:b", `x:org:${B.orgId}`, "a/b", "a b", "..", ".", "é", "a\nb", "a".repeat(65), "*"]) {
      expect(() => tenantKey(A, bad), JSON.stringify(bad)).toThrow(TenantScopeError);
    }
    expect(() => tenantKey(A)).toThrow(TenantScopeError);
    expect(() => tenantKey(A, 42 as unknown as string)).toThrow(TenantScopeError);
  });

  it("refuses a context whose company or user is malformed", () => {
    for (const orgId of ["", "a:b", `${A.orgId}:settings`, "../x", "a b", "a".repeat(129), undefined, 7]) {
      expect(() => tenantKey({ ...A, orgId } as never, "settings"), String(orgId)).toThrow(TenantScopeError);
    }
    expect(() => tenantKey({ ...A, userId: "u:1" }, "settings")).toThrow(TenantScopeError);
    expect(() => tenantKey(null as never, "settings")).toThrow(TenantScopeError);
  });

  it("refuses keys over the KV limit", () => {
    expect(() => tenantKey(A, ...Array(9).fill("p".repeat(64)))).toThrow(/too long/);
  });

  it("never produces a key in another company's prefix, whatever the parts", () => {
    const tries = [B.orgId, "org", `org:${B.orgId}`, `${B.orgId}:settings`, "settings"];
    for (const p of tries) {
      try {
        const key = tenantKey(A, p, "settings");
        expect(key.startsWith(`org:${A.orgId}:`)).toBe(true);
        expect(key.split(":")[1]).toBe(A.orgId);
      } catch (e) {
        expect(e).toBeInstanceOf(TenantScopeError);
      }
    }
    expect(tenantKey(A, "settings")).not.toBe(tenantKey(B, "settings"));
  });
});

describe("tenantObjectName", () => {
  it("names the person in the company", () => {
    expect(tenantObjectName(A)).toBe("org:orgAAAA1111:user:userAAAA1111");
    expect(tenantObjectName(A)).not.toBe(tenantObjectName({ ...B, userId: A.userId }));
  });
  it("refuses malformed IDs", () => {
    expect(() => tenantObjectName({ orgId: "a:user:b", userId: "c" })).toThrow(TenantScopeError);
    expect(() => tenantObjectName({ orgId: A.orgId, userId: "x:y" })).toThrow(TenantScopeError);
  });
});

describe("TenantEnvelope", () => {
  it("carries exactly the company, the person and the request, frozen", () => {
    const env = tenantEnvelope({ ...A, role: "owner", tier: "shared" } as never);
    expect(env).toEqual(A);
    expect(Object.isFrozen(env)).toBe(true);
    expect(parseTenantEnvelope(JSON.parse(JSON.stringify(env)))).toEqual(A);
  });

  it("refuses a context without a valid request ID", () => {
    expect(() => tenantEnvelope({ ...A, requestId: "not-a-uuid" })).toThrow(TenantScopeError);
  });

  it("refuses anything but exactly orgId, userId and requestId", () => {
    const cases: unknown[] = [
      null,
      undefined,
      "org:orgAAAA1111",
      [A.orgId, A.userId, A.requestId],
      { orgId: A.orgId, userId: A.userId },
      { ...A, tenant: B.orgId },
      { ...A, role: "owner" },
      { ...A, orgIds: [A.orgId, B.orgId] },
      JSON.parse(`{"orgId":"${A.orgId}","userId":"${A.userId}","requestId":"${A.requestId}","__proto__":{"orgId":"${B.orgId}"}}`),
      Object.assign(Object.create({ orgId: B.orgId }), { userId: A.userId, requestId: A.requestId }),
      new (class {
        orgId = A.orgId;
        userId = A.userId;
        requestId = A.requestId;
      })(),
    ];
    for (const c of cases) expect(() => parseTenantEnvelope(c)).toThrow(TenantScopeError);
  });

  it("refuses malformed fields", () => {
    for (const over of [
      { orgId: "" },
      { orgId: `${A.orgId}:x` },
      { orgId: ["orgAAAA1111"] },
      { userId: 5 },
      { userId: "a b" },
      { requestId: "1" },
      { requestId: A.requestId.toUpperCase() },
    ]) {
      expect(() => parseTenantEnvelope({ ...A, ...over }), JSON.stringify(over)).toThrow(TenantScopeError);
    }
  });
});

describe("ID shape", () => {
  it("matches what withTenant accepts", async () => {
    const db: TransactionalDatabase = { transaction: async (fn) => fn(async () => ({ rows: [] })) };
    for (const id of [A.orgId, "a", "A_b-9", "a".repeat(128), "", "a:b", "a b", "a".repeat(129), "é"]) {
      const accepted = await withTenant(db, id, async () => true).catch((e) => {
        expect(e).toBeInstanceOf(TenantRequiredError);
        return false;
      });
      expect(isTenantId(id), id).toBe(accepted);
    }
  });
});
