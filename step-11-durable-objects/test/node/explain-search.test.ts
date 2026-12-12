// npm run explain:search (scripts/lib/explain-search.ts) on an offline
// Postgres: it explains the Worker's real search for one company, read-only,
// and leaves nothing behind.
import { beforeAll, describe, expect, it } from "vitest";
import { withTenant } from "../../src/data/tenant-db";
import { explainSearch, shortenVectors } from "../../scripts/lib/explain-search";
import { asRole, freshPool, ORG_A, ORG_B, PGLITE_SETUP_TIMEOUT_MS, pgliteSession, type TestDb } from "./helpers/pglite-db";

const vec = (axis: number) => {
  const v = new Array<number>(1024).fill(0.001);
  v[axis] = 1;
  return v;
};

let pool: { take(): TestDb };
beforeAll(async () => {
  pool = await freshPool(2);
}, PGLITE_SETUP_TIMEOUT_MS);

describe("explainSearch", () => {
  it("explains the planner's plan and the index plan for the company's own passages, and rolls back", async () => {
    const db = pool.take();
    const passages = [1, 2, 3, 4].map((axis, i) => ({ line: i + 1, content: `Rule ${i + 1}`, embedding: vec(axis) }));
    await withTenant(asRole(db, "stockroom_app"), ORG_A, (q) => q("SELECT sales.replace_policy_document('discounts', 'Discounts', 'test-model', $1::jsonb)", [JSON.stringify(passages)]));

    // As on Neon: the runner is a member of stockroom_owner only (0001), not
    // of stockroom_app, so the explain must not need stockroom_app.
    await db.exec("CREATE ROLE neon_like_owner LOGIN; GRANT stockroom_owner TO neon_like_owner; SET SESSION AUTHORIZATION neon_like_owner;");
    const r = await explainSearch(pgliteSession(db), ORG_A);
    await db.exec("RESET SESSION AUTHORIZATION");
    expect(r.passages).toBe(4);
    expect(r.model).toBe("test-model");
    expect(r.plannerUsesIndex).toBe(false);
    expect(r.plannerPlan).toContain("Execution Time");
    expect(r.forcedPlan).toContain("Index Scan using policy_passages_embedding_hnsw");
    expect(r.forcedPlan).toContain("'[1,024 numbers]'::vector");
    expect(r.sizes.indexBytes).toBeGreaterThan(0);

    // Rolled back: the session is back to its own role, with no company and no forced settings.
    const after = (await db.query<{ role: string; tenant: string | null; seq: string }>("SELECT current_user AS role, current_setting('app.tenant_id', true) AS tenant, current_setting('enable_seqscan') AS seq")).rows[0]!;
    expect(after.role).not.toBe("stockroom_owner");
    expect(after.tenant ?? "").toBe("");
    expect(after.seq).toBe("on");
  });

  it("refuses a company with no passages, without a plan", async () => {
    const db = pool.take();
    await expect(explainSearch(pgliteSession(db), ORG_B)).rejects.toThrow(/no policy passages yet/);
  });

  it("shortens long vector literals only", () => {
    const long = `'[${new Array(1024).fill("0.1").join(",")}]'::vector`;
    expect(shortenVectors(`Sort Key: (e <=> ${long})`)).toBe("Sort Key: (e <=> '[1,024 numbers]'::vector)");
    expect(shortenVectors("'[1,2,3]'::vector")).toBe("'[1,2,3]'::vector");
  });
});
