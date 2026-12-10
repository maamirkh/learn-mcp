// Registering a real organization in the tenants catalog
// (scripts/lib/tenant-register.ts and scripts/neon-tenant.mjs), offline on
// PGlite with the real migrations. Nothing connects to Neon.
import { spawn, spawnSync } from "node:child_process";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { registerTenant } from "../../scripts/lib/tenant-register";
import { createTenantCatalog } from "../../src/data/tenants";
import { asRole, emptyDatabase, freshDatabase, ORG_A, ORG_B, PGLITE_SETUP_TIMEOUT_MS, pgliteSession, prepareTemplate, type TestDb } from "./helpers/pglite-db";

beforeAll(prepareTemplate, PGLITE_SETUP_TIMEOUT_MS);

const REAL_ORG = "Zq3kP9vR2mT7wX1yL5nB8cD4fG6hJ0sA";
const STEP_DIR = join(import.meta.dirname, "..", "..");

const rows = async (db: TestDb) => (await db.query<{ org_id: string; tier: string; status: string }>("SELECT org_id, tier, status FROM stockroom.tenants ORDER BY org_id")).rows;

describe("registerTenant", () => {
  it("does a dry run that writes nothing", async () => {
    const db = await freshDatabase();
    const before = await rows(db);
    expect(await registerTenant(pgliteSession(db), { orgId: REAL_ORG, tier: "shared", write: false })).toEqual({ outcome: "would_register", orgId: REAL_ORG, tier: "shared", databaseKey: null });
    expect(await rows(db)).toEqual(before);
  });

  it("registers, after which the Worker's catalog reads the tier; a rerun changes nothing", async () => {
    const db = await freshDatabase();
    const catalog = createTenantCatalog(asRole(db, "stockroom_app"));
    expect(await catalog.lookup(REAL_ORG)).toBeNull();
    expect((await registerTenant(pgliteSession(db), { orgId: REAL_ORG, tier: "shared", write: true })).outcome).toBe("registered");
    expect(await catalog.lookup(REAL_ORG)).toEqual({ tier: "shared", status: "active", databaseKey: null });
    expect((await registerTenant(pgliteSession(db), { orgId: REAL_ORG, tier: "shared", write: true })).outcome).toBe("already_registered");
    // Other companies' rows are untouched.
    expect(await catalog.lookup(ORG_A)).toEqual({ tier: "shared", status: "active", databaseKey: null });
    expect(await catalog.lookup(ORG_B)).toEqual({ tier: "enterprise", status: "active", databaseKey: "enterprise_1" });
  });

  it("refuses to change a tier or reopen a closed company", async () => {
    const db = await freshDatabase();
    await registerTenant(pgliteSession(db), { orgId: REAL_ORG, tier: "shared", write: true });
    await expect(registerTenant(pgliteSession(db), { orgId: REAL_ORG, tier: "enterprise", databaseKey: "enterprise_1", write: true })).rejects.toThrow(
      /already registered on the shared tier/,
    );
    await db.query("UPDATE stockroom.tenants SET status = 'closed' WHERE org_id = $1", [REAL_ORG]);
    await expect(registerTenant(pgliteSession(db), { orgId: REAL_ORG, tier: "shared", write: true })).rejects.toThrow(/closed/);
    expect(await rows(db)).toContainEqual({ org_id: REAL_ORG, tier: "shared", status: "closed" });
  });

  it("refuses demo IDs, malformed IDs and unknown tiers before touching the database", async () => {
    const db = await freshDatabase();
    for (const [orgId, tier] of [["demo-org-a", "shared"], ["a:b", "shared"], ["", "shared"], [REAL_ORG, "gold"], [REAL_ORG, ""]] as const) {
      await expect(registerTenant(pgliteSession(db), { orgId, tier, write: true })).rejects.toThrow();
    }
    expect((await rows(db)).map((r) => r.org_id)).toEqual([ORG_A, ORG_B]);
  });

  it("refuses when the migrations have not been applied", async () => {
    const db = await emptyDatabase();
    await expect(registerTenant(pgliteSession(db), { orgId: REAL_ORG, tier: "shared", write: false })).rejects.toThrow();
  });
});

describe("tenant command line", () => {
  const secret = "Sup3r-Secret-Pw-88";
  const run = (args: string[]) =>
    spawnSync(process.execPath, ["scripts/neon-tenant.mjs", ...args], {
      cwd: STEP_DIR,
      // Nothing listens on port 1: no real database is reached.
      env: { ...process.env, NEON_OWNER_DATABASE_URL: `postgresql://owner:${secret}@127.0.0.1:1/db` },
      encoding: "utf8",
      timeout: 30_000,
    });

  /** Like run(), without blocking, so several launches can overlap. */
  const runAsync = (args: string[]) =>
    new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, ["scripts/neon-tenant.mjs", ...args], {
        cwd: STEP_DIR,
        env: { ...process.env, NEON_OWNER_DATABASE_URL: `postgresql://owner:${secret}@127.0.0.1:1/db` },
        timeout: 30_000,
      });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
      child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
      child.on("error", reject);
      child.on("close", (status) => resolve({ status, stdout, stderr }));
    });

  it("requires the operator's step-07-dev confirmation before connecting", () => {
    const res = run(["--org", REAL_ORG, "--tier", "shared", "--yes"]);
    expect(res.status).toBe(64);
    expect(res.stderr).toMatch(/only for the step-07-dev Neon branch/);
  });

  it("refuses demo IDs, bad tiers, unknown flags and never prints the connection string", async () => {
    // Four separate launches of the real command, started together: each is
    // its own process, so running them at once checks exactly the same thing
    // in the time of the slowest one instead of the sum of all four.
    const [demo, badTier, force, unreachable] = await Promise.all([
      runAsync(["--org", "demo-org-a", "--tier", "shared", "--branch", "step-07-dev"]),
      runAsync(["--org", REAL_ORG, "--tier", "gold", "--branch", "step-07-dev"]),
      runAsync(["--org", REAL_ORG, "--tier", "shared", "--branch", "step-07-dev", "--force"]),
      runAsync(["--org", REAL_ORG, "--tier", "shared", "--branch", "step-07-dev"]),
    ]);
    expect(demo.status).toBe(1);
    expect(demo.stderr).toMatch(/real Better Auth organization ID/);
    expect(badTier.status).toBe(1);
    expect(badTier.stderr).toMatch(/--tier shared or --tier enterprise/);
    expect(force.status).toBe(64);
    expect(unreachable.status).toBe(1);
    for (const res of [demo, badTier, unreachable]) {
      expect(res.stdout + res.stderr).not.toContain(secret);
      expect(res.stdout + res.stderr).not.toContain("postgresql://");
    }
  });
});
