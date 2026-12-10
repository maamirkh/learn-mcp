// Seeding the fictional demo data into a real organization
// (scripts/lib/demo-seed.ts and scripts/neon-seed-demo.mjs), offline on
// PGlite with the real migrations applied by the real runner. Nothing
// connects to Neon.
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { DEMO_DATASETS, formatDiffs, seedDemo, type SeedRefused } from "../../scripts/lib/demo-seed";
import { withTenant } from "../../src/data/tenant-db";
import { asRole, clonePool, freshPool, ORG_A, PGLITE_SETUP_TIMEOUT_MS, pgliteSession, prepareTemplate, TABLES, type TestDb } from "./helpers/pglite-db";

// Every database these tests use is made here, before the tests start: each
// is its own clone, used by one test only (take() never hands one out twice).
// Migrated: the real migrations applied by the real runner, no seed rows.
// Seeded: migrated plus neon/seed/demo.sql. Empty: no migrations at all.
let migrated: { take(): TestDb };
let seededPool: { take(): TestDb };
let empty: { take(): TestDb };
beforeAll(async () => {
  await prepareTemplate();
  migrated = await freshPool(7, { seed: false });
  seededPool = await freshPool(2, { seed: true });
  empty = await clonePool(1);
}, PGLITE_SETUP_TIMEOUT_MS);

const REAL_ORG = "Zq3kP9vR2mT7wX1yL5nB8cD4fG6hJ0sA"; // shaped like a Better Auth ID
const OTHER_ORG = "Hn2bV7cX4zL9kJ3mQ8wE1rT6yU5iO0pA";
const STEP_DIR = join(import.meta.dirname, "..", "..");

/** Row counts per table for one organization, read as the superuser. */
async function countsFor(db: TestDb, orgId: string) {
  const out: Record<string, number> = {};
  for (const t of TABLES) out[t] = (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM sales.${t} WHERE org_id = $1`, [orgId])).rows[0]!.n;
  return out;
}

async function allRows(db: TestDb) {
  const out: Record<string, unknown[]> = {};
  for (const t of TABLES) out[t] = (await db.query(`SELECT * FROM sales.${t} ORDER BY 1, 2, 3`)).rows;
  return out;
}

async function refusal(p: Promise<unknown>): Promise<SeedRefused> {
  try {
    await p;
  } catch (e) {
    return e as SeedRefused;
  }
  throw new Error("expected a refusal");
}

const harborCounts = { customers: 3, products: 3, orders: 4, order_items: 6 };

describe("demo seed", () => {
  it("does a dry run that writes nothing", async () => {
    const db = migrated.take();
    const result = await seedDemo(pgliteSession(db), { orgId: REAL_ORG, dataset: "harbor", write: false });
    expect(result).toEqual({ outcome: "would_seed", orgId: REAL_ORG, dataset: "harbor", counts: harborCounts });
    expect(await countsFor(db, REAL_ORG)).toEqual({ customers: 0, products: 0, orders: 0, order_items: 0 });
  });

  it("seeds the demo rows under the real organization ID only", async () => {
    const db = migrated.take();
    const result = await seedDemo(pgliteSession(db), { orgId: REAL_ORG, dataset: "harbor", write: true });
    expect(result.outcome).toBe("seeded");
    expect(await countsFor(db, REAL_ORG)).toEqual(harborCounts);
    const orgs = await db.query<{ org_id: string }>(
      `SELECT DISTINCT org_id FROM (SELECT org_id FROM sales.customers UNION ALL SELECT org_id FROM sales.products UNION ALL SELECT org_id FROM sales.orders UNION ALL SELECT org_id FROM sales.order_items) x`,
    );
    expect(orgs.rows.map((r) => r.org_id)).toEqual([REAL_ORG]);
    // The session is back to its own role afterwards.
    expect((await db.query<{ same: boolean }>("SELECT current_user = session_user AS same")).rows[0]!.same).toBe(true);
  });

  it("reports an exact rerun as already seeded and changes nothing", async () => {
    const db = migrated.take();
    const s = pgliteSession(db);
    await seedDemo(s, { orgId: REAL_ORG, dataset: "ridgeline", write: true });
    const before = await allRows(db);
    for (const write of [false, true]) {
      const again = await seedDemo(s, { orgId: REAL_ORG, dataset: "ridgeline", write });
      expect(again.outcome, `write=${write}`).toBe("already_seeded");
    }
    expect(await allRows(db)).toEqual(before);
  });

  it("refuses partial data, changed data and other data, with counts only", async () => {
    const db = migrated.take();
    const s = pgliteSession(db);
    await seedDemo(s, { orgId: REAL_ORG, dataset: "harbor", write: true });

    // Partial: one order line gone.
    await db.query(`DELETE FROM sales.order_items WHERE org_id = $1 AND line_no = 2 AND order_id = 'a3000000-0000-4000-8000-000000000004'`, [REAL_ORG]);
    let err = await refusal(seedDemo(s, { orgId: REAL_ORG, dataset: "harbor", write: true }));
    expect(err.message).toMatch(/not exactly the demo data/);
    expect(err.diffs.find((d) => d.table === "order_items")).toMatchObject({ expected: 6, found: 5, missing: ["a3000000-0000-4000-8000-000000000004#2"] });
    expect(await countsFor(db, REAL_ORG)).toEqual({ ...harborCounts, order_items: 5 });

    // Changed: a price edited.
    await db.query(`UPDATE sales.products SET unit_price_cents = 1 WHERE org_id = $1 AND sku = 'HS-ROPE-10'`, [REAL_ORG]);
    err = await refusal(seedDemo(s, { orgId: REAL_ORG, dataset: "harbor", write: false }));
    expect(err.diffs.find((d) => d.table === "products")?.different).toEqual(["a2000000-0000-4000-8000-000000000001"]);

    // Other data: a real-looking customer that is not a demo row. Its values never appear.
    const db2 = migrated.take();
    await db2.query(`INSERT INTO sales.customers (org_id, name, city) VALUES ($1, 'Private Customer Name', 'Private City')`, [OTHER_ORG]);
    const other = await refusal(seedDemo(pgliteSession(db2), { orgId: OTHER_ORG, dataset: "harbor", write: true }));
    const summary = formatDiffs(other.diffs).join("\n") + other.message;
    expect(summary).toContain("not demo rows 1");
    expect(summary).not.toMatch(/Private/);
    expect(await countsFor(db2, OTHER_ORG)).toEqual({ customers: 1, products: 0, orders: 0, order_items: 0 });
  });

  it("never touches another organization's rows, and each organization sees only its own", async () => {
    const db = seededPool.take(); // the offline demo-org-a/b rows are present too
    const s = pgliteSession(db);
    await db.query(`INSERT INTO sales.customers (org_id, name) VALUES ($1, 'Other company customer')`, [OTHER_ORG]);
    const before = { a: await countsFor(db, ORG_A), other: await countsFor(db, OTHER_ORG) };

    await seedDemo(s, { orgId: REAL_ORG, dataset: "harbor", write: true });
    await seedDemo(s, { orgId: REAL_ORG, dataset: "harbor", write: true });
    await refusal(seedDemo(s, { orgId: OTHER_ORG, dataset: "harbor", write: true }));

    expect(await countsFor(db, ORG_A)).toEqual(before.a);
    expect(await countsFor(db, OTHER_ORG)).toEqual(before.other);
    // The Worker's role, with the real organization set, sees exactly the seeded rows.
    const seen = await withTenant(asRole(db, "stockroom_app"), REAL_ORG, (q) => q<{ org_id: string; order_number: string }>("SELECT org_id, order_number FROM sales.orders ORDER BY order_number"));
    expect(seen.rows.map((r) => r.org_id)).toEqual(Array(4).fill(REAL_ORG));
    expect(seen.rows.map((r) => r.order_number)).toEqual(["SO-1001", "SO-1002", "SO-1003", "SO-1004"]);
  });

  it("refuses the offline demo IDs and malformed IDs before touching the database", async () => {
    const db = migrated.take();
    let queries = 0;
    const counting = { query: async (t: string, p?: unknown[]) => (queries++, pgliteSession(db).query(t, p)) };
    for (const bad of ["demo-org-a", "demo-org-b", "DEMO-ORG-x", "", "a b", "x'; DROP TABLE sales.orders; --", "x".repeat(129)]) {
      await expect(seedDemo(counting, { orgId: bad, dataset: "harbor", write: true }), JSON.stringify(bad)).rejects.toThrow();
    }
    expect(queries).toBe(0);
  });

  it("matches the rows of neon/seed/demo.sql exactly", async () => {
    const seeded = seededPool.take();
    const fresh = migrated.take();
    await seedDemo(pgliteSession(fresh), { orgId: "org_compare_a", dataset: "harbor", write: true });
    await seedDemo(pgliteSession(fresh), { orgId: "org_compare_b", dataset: "ridgeline", write: true });
    for (const [demo, real] of [["demo-org-a", "org_compare_a"], ["demo-org-b", "org_compare_b"]] as const) {
      for (const t of TABLES) {
        const cols = (db: TestDb, org: string) =>
          db.query(`SELECT * FROM sales.${t} WHERE org_id = $1 ORDER BY 2, 3`, [org]).then((r) => r.rows.map(({ org_id, created_at, ...rest }: any) => rest));
        expect(await cols(fresh, real), `${t} ${demo}`).toEqual(await cols(seeded, demo));
      }
    }
    expect(Object.keys(DEMO_DATASETS)).toEqual(["harbor", "ridgeline"]);
  });

  it("refuses when the migrations have not been applied", async () => {
    const db = empty.take();
    await expect(seedDemo(pgliteSession(db), { orgId: REAL_ORG, dataset: "harbor", write: false })).rejects.toThrow();
  });
});

describe("seed command line", () => {
  const secret = "Sup3r-Secret-Pw-77";
  const run = (args: string[]) =>
    spawnSync(process.execPath, ["scripts/neon-seed-demo.mjs", ...args], {
      cwd: STEP_DIR,
      // Nothing listens on port 1: no real database is reached.
      env: { ...process.env, NEON_OWNER_DATABASE_URL: `postgresql://owner:${secret}@127.0.0.1:1/db` },
      encoding: "utf8",
      timeout: 30_000,
    });

  it("requires the operator's step-07-dev confirmation before connecting", () => {
    for (const args of [["--org", REAL_ORG, "--yes"], ["--org", REAL_ORG, "--branch", "main", "--yes"]]) {
      const res = run(args);
      expect(res.status).toBe(64);
      expect(res.stderr).toMatch(/only for the step-07-dev Neon branch/);
      expect(res.stderr).toMatch(/cannot verify the branch name/);
    }
  });

  it("refuses demo IDs, unknown flags and never prints the connection string", () => {
    const demo = run(["--org", "demo-org-a", "--branch", "step-07-dev"]);
    expect(demo.status).toBe(1);
    expect(demo.stderr).toMatch(/real Better Auth organization ID/);
    expect(run(["--org", REAL_ORG, "--branch", "step-07-dev", "--force"]).status).toBe(64);
    const unreachable = run(["--org", REAL_ORG, "--branch", "step-07-dev"]);
    expect(unreachable.status).toBe(1);
    for (const res of [demo, unreachable]) {
      expect(res.stdout + res.stderr).not.toContain(secret);
      expect(res.stdout + res.stderr).not.toContain("postgresql://");
    }
  });
});
