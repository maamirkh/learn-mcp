// The company playbook on the real table (neon/migrations/0012) with forced
// row-level security, as the Worker's stockroom_app role. Offline: PGlite only.
import { beforeAll, describe, expect, it } from "vitest";
import { createPlaybookStore } from "../../src/data/playbook";
import { withTenant } from "../../src/data/tenant-db";
import { playbookSkill } from "../../src/skills/playbook";
import { asRole, freshDatabase, ORG_A, ORG_B, PGLITE_SETUP_TIMEOUT_MS, prepareTemplate, type TestDb } from "./helpers/pglite-db";

beforeAll(prepareTemplate, PGLITE_SETUP_TIMEOUT_MS);

const storeFor = (db: TestDb, orgId: string) => createPlaybookStore({ db: asRole(db, "stockroom_app"), orgId });

describe("company playbook store", () => {
  let db: TestDb;
  beforeAll(async () => {
    db = await freshDatabase({ seed: false });
  }, PGLITE_SETUP_TIMEOUT_MS);

  it("starts empty, and each company writes and reads only its own row", async () => {
    const a = storeFor(db, ORG_A);
    const b = storeFor(db, ORG_B);
    expect(await a.get()).toBeNull();
    const first = await a.update({ productTerms: ["Rope ships in 50 m coils."] }, "user-a");
    expect(first).toMatchObject({ monthlyRevenueTargetCents: null, productTerms: ["Rope ships in 50 m coils."], signOffSteps: [], version: 1 });
    expect(await b.get()).toBeNull();
    await b.update({ monthlyRevenueTargetCents: 500_000 }, "user-b");
    expect((await a.get())?.monthlyRevenueTargetCents).toBeNull();
    expect((await b.get())?.productTerms).toEqual([]);
  });

  it("bumps the version on every change and keeps the fields left out", async () => {
    const a = storeFor(db, ORG_A);
    const before = (await a.get())!;
    const next = await a.update({ signOffSteps: ["Manager approves orders over 5000."] }, "user-a");
    expect(next.version).toBe(before.version + 1);
    expect(next.productTerms).toEqual(before.productTerms);
    const cleared = await a.update({ monthlyRevenueTargetCents: null, productTerms: [] }, "user-a");
    expect(cleared).toMatchObject({ monthlyRevenueTargetCents: null, productTerms: [], signOffSteps: ["Manager approves orders over 5000."], version: next.version + 1 });
  });

  it("keeps the version, the editor, the time and the skill's content when nothing changes", async () => {
    const orgId = "org-same-values";
    const store = storeFor(db, orgId);
    const editor = async () => (await withTenant(asRole(db, "stockroom_app"), orgId, (q) => q<{ updated_by: string }>("SELECT updated_by FROM stockroom.company_playbook"))).rows;
    const patch = { monthlyRevenueTargetCents: 250_000, productTerms: ["Term one.", "Term two."], signOffSteps: ["Manager approves."] };
    const first = await store.update(patch, "user-first");
    // The same values again, whole or in part, and an empty patch.
    for (const same of [patch, { monthlyRevenueTargetCents: 250_000 }, { productTerms: patch.productTerms }, { signOffSteps: patch.signOffSteps }, {}]) {
      const again = await store.update(same, "user-second");
      expect(again).toEqual(first);
      expect(playbookSkill(again, "USD")).toEqual(playbookSkill(first, "USD"));
    }
    expect(await editor()).toEqual([{ updated_by: "user-first" }]);
    // One real change among unchanged fields still counts, including a reorder and removing the target.
    const reordered = await store.update({ ...patch, productTerms: ["Term two.", "Term one."] }, "user-second");
    expect(reordered).toMatchObject({ version: 2, productTerms: ["Term two.", "Term one."] });
    expect(await editor()).toEqual([{ updated_by: "user-second" }]);
    expect(await store.update({ monthlyRevenueTargetCents: null }, "user-second")).toMatchObject({ version: 3, monthlyRevenueTargetCents: null });
    // "No target" twice is also no change.
    expect((await store.update({ monthlyRevenueTargetCents: null }, "user-second")).version).toBe(3);
  });

  it("refuses entries with a backtick, a line break, or more than 200 characters, before the database", async () => {
    const a = storeFor(db, ORG_A);
    for (const bad of ["```", "a\nb", "x".repeat(201), ""]) await expect(a.update({ productTerms: [bad] }, "user-a")).rejects.toBeInstanceOf(RangeError);
    await expect(a.update({ productTerms: Array.from({ length: 11 }, (_, i) => `term ${i}`) }, "user-a")).rejects.toBeInstanceOf(RangeError);
  });

  it("the table refuses the same entries even if the Worker's check is skipped", async () => {
    const app = asRole(db, "stockroom_app");
    for (const bad of [["```"], ["a\nb"], ["x".repeat(201)], Array.from({ length: 9 }, () => "step")]) {
      await expect(
        withTenant(app, ORG_A, (q) => q("UPDATE stockroom.company_playbook SET sign_off_steps = $2::text[] WHERE org_id = $1", [ORG_A, bad])),
      ).rejects.toThrow();
    }
  });

  it("row-level security: one company's transaction can't read or change another's row", async () => {
    const app = asRole(db, "stockroom_app");
    const seen = await withTenant(app, ORG_B, async (q) => (await q("SELECT org_id FROM stockroom.company_playbook")).rows);
    expect(seen).toEqual([{ org_id: ORG_B }]);
    const changed = await withTenant(app, ORG_B, async (q) => (await q("UPDATE stockroom.company_playbook SET version = version + 100 WHERE org_id = $1 RETURNING org_id", [ORG_A])).rows);
    expect(changed).toEqual([]);
    await expect(
      withTenant(app, ORG_B, (q) => q("INSERT INTO stockroom.company_playbook (org_id, updated_by) VALUES ($1, 'user-b')", [ORG_A])),
    ).rejects.toThrow();
  });
});
