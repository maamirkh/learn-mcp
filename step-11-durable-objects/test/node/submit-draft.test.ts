// submit_draft against the offline Postgres (PGlite, real migrations, as
// stockroom_app): the order and its draft across failures at each point
// between the two stores. The draft is the real UserState class on in-memory
// storage (helpers/fake-user-state.ts).
import { beforeAll, describe, expect, it, vi } from "vitest";
import { createSalesWriter, SalesWriteError } from "../../src/data/sales-writer";
import type { TransactionalDatabase } from "../../src/data/tenant-db";
import type { UserStateClient } from "../../src/state/draft";
import { SubmissionUnknownError, submitDraft } from "../../src/state/submit";
import { userStateFor } from "../../src/state/user-state-client";
import { fakeUserStateEnv } from "./helpers/fake-user-state";
import { asRole, freshDatabase, ORG_A, ORG_B, PGLITE_SETUP_TIMEOUT_MS, type TestDb } from "./helpers/pglite-db";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(
      public ctx: unknown,
      public env: unknown,
    ) {}
  },
}));

const A_CUSTOMER = "a1000000-0000-4000-8000-000000000001";
let db: TestDb;
beforeAll(async () => {
  db = await freshDatabase();
}, PGLITE_SETUP_TIMEOUT_MS);

const { env } = fakeUserStateEnv();
const writer = (database: TransactionalDatabase = asRole(db, "stockroom_app"), orgId = ORG_A) => createSalesWriter(database, orgId, async () => {});
const uniq = () => `SO-${crypto.randomUUID().slice(0, 8)}`;
const ordersNumbered = async (n: string) => (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM sales.orders WHERE order_number = $1", [n])).rows[0]!.n;
const LINES = [{ sku: "HS-ROPE-10", quantity: 2 }, { sku: "HS-CLEAT-S", quantity: 1 }];
/** A new person's draft, so no two tests share an object. */
async function withDraft(lines = LINES): Promise<UserStateClient> {
  const s = userStateFor(env, { orgId: ORG_A, userId: crypto.randomUUID() });
  await s.updateDraft({ customerId: A_CUSTOMER, lines });
  return s;
}
/** A database whose connection is lost right after it commits. */
const losesConnectionAfterCommit = (): TransactionalDatabase => ({
  async transaction(fn) {
    await asRole(db, "stockroom_app").transaction(fn);
    throw new Error("test: connection lost after commit");
  },
});

describe("submit_draft against Postgres", () => {
  it("saves the order with its lines, then clears the draft", async () => {
    const s = await withDraft();
    const orderNumber = uniq();
    expect(await submitDraft(s, writer(), { orderNumber, status: "paid" })).toMatchObject({
      ok: true,
      alreadySaved: false,
      draftCleared: true,
      order: { orderNumber, status: "paid", totalCents: 2 * 2499 + 899 },
    });
    expect(await s.viewDraft()).toBeNull();
    expect(await ordersNumbered(orderNumber)).toBe(1);
  });

  it("creates no second order when the connection is lost after the save", async () => {
    const s = await withDraft();
    const as = { orderNumber: uniq(), status: "pending" as const };
    await expect(submitDraft(s, writer(losesConnectionAfterCommit()), as)).rejects.toBeInstanceOf(SubmissionUnknownError);
    expect(await s.viewDraft()).toMatchObject({ submission: { orderNumber: as.orderNumber } });
    expect(await submitDraft(s, writer(), as)).toMatchObject({ ok: true, alreadySaved: true, draftCleared: true, order: { customerId: A_CUSTOMER, totalCents: 2 * 2499 + 899 } });
    expect(await ordersNumbered(as.orderNumber)).toBe(1);
    expect(await s.viewDraft()).toBeNull();
  });

  it("creates no second order when clearing the draft fails", async () => {
    const s = await withDraft();
    const as = { orderNumber: uniq(), status: "pending" as const };
    const cannotClear: UserStateClient = {
      takeWriteSlot: () => s.takeWriteSlot(),
      viewDraft: () => s.viewDraft(),
      updateDraft: (c) => s.updateDraft(c),
      clearDraft: () => s.clearDraft(),
      beginSubmission: (a) => s.beginSubmission(a),
      completeSubmission: () => Promise.reject(new Error("test: object unreachable")),
      releaseSubmission: (r) => s.releaseSubmission(r),
    };
    expect(await submitDraft(cannotClear, writer(), as)).toMatchObject({ ok: true, alreadySaved: false, draftCleared: false });
    expect(await submitDraft(s, writer(), as)).toMatchObject({ ok: true, alreadySaved: true, draftCleared: true });
    expect(await ordersNumbered(as.orderNumber)).toBe(1);
  });

  it("refuses a number an older order already has, even an identical one, and leaves the draft editable", async () => {
    const orderNumber = uniq();
    await writer().createOrder({ orderNumber, customerId: A_CUSTOMER, status: "pending", items: LINES });
    // A repeat of last week's order with its number typed again is not a retry.
    await db.query("UPDATE sales.orders SET ordered_at = now() - interval '7 days' WHERE order_number = $1", [orderNumber]);
    const s = await withDraft();
    await expect(submitDraft(s, writer(), { orderNumber, status: "pending" })).rejects.toMatchObject({ code: "conflict" });
    expect(await s.viewDraft()).toMatchObject({ submission: null, lines: LINES });
    expect(await submitDraft(s, writer(), { orderNumber: uniq(), status: "pending" })).toMatchObject({ ok: true, alreadySaved: false });
  });

  it("does not take a different order with the same number for its own, however recent", async () => {
    const orderNumber = uniq();
    await writer().createOrder({ orderNumber, customerId: A_CUSTOMER, status: "pending", items: [{ sku: "HS-ROPE-10", quantity: 99 }] });
    const s = await withDraft();
    await expect(submitDraft(s, writer(), { orderNumber, status: "pending" })).rejects.toMatchObject({ code: "conflict" });
    expect(await s.viewDraft()).not.toBeNull();
  });

  it("names an unknown SKU, saves nothing, and submits once the draft is corrected", async () => {
    const s = await withDraft([...LINES, { sku: "NO-SUCH-SKU", quantity: 1 }]);
    const as = { orderNumber: uniq(), status: "pending" as const };
    await expect(submitDraft(s, writer(), as)).rejects.toMatchObject({ code: "not_found", detail: { missingSkus: ["NO-SUCH-SKU"] } });
    expect(await ordersNumbered(as.orderNumber)).toBe(0);
    expect((await s.updateDraft({ lines: [{ sku: "NO-SUCH-SKU", quantity: 0 }] })).ok).toBe(true);
    expect(await submitDraft(s, writer(), as)).toMatchObject({ ok: true, alreadySaved: false });
  });

  it("re-checks the role at the save: someone just demoted saves nothing and keeps the draft", async () => {
    const s = await withDraft();
    const as = { orderNumber: uniq(), status: "pending" as const };
    const demoted = createSalesWriter(asRole(db, "stockroom_app"), ORG_A, async () => {
      throw new SalesWriteError("forbidden", "Only an owner or admin");
    });
    await expect(submitDraft(s, demoted, as)).rejects.toMatchObject({ code: "forbidden" });
    expect(await ordersNumbered(as.orderNumber)).toBe(0);
    expect(await s.viewDraft()).toMatchObject({ submission: null });
  });

  it("keeps the record of a possibly saved order when the retry is refused, so it is not submitted twice later", async () => {
    const s = await withDraft();
    const as = { orderNumber: uniq(), status: "pending" as const };
    await expect(submitDraft(s, writer(losesConnectionAfterCommit()), as)).rejects.toBeInstanceOf(SubmissionUnknownError);
    const demoted = createSalesWriter(asRole(db, "stockroom_app"), ORG_A, async () => {
      throw new SalesWriteError("forbidden", "Only an owner or admin");
    });
    await expect(submitDraft(s, demoted, as)).rejects.toMatchObject({ code: "forbidden" });
    expect(await submitDraft(s, writer(), { ...as, orderNumber: uniq() })).toMatchObject({ ok: false, code: "submission_pending" });
    expect(await submitDraft(s, writer(), as)).toMatchObject({ ok: true, alreadySaved: true });
    expect(await ordersNumbered(as.orderNumber)).toBe(1);
  });

  it("does not find another company's order with the same number and contents", async () => {
    const order = { orderNumber: uniq(), customerId: A_CUSTOMER, status: "pending" as const, items: LINES };
    await writer().createOrder(order);
    expect(await writer().findSavedOrder(order, Date.now())).toMatchObject({ orderNumber: order.orderNumber });
    expect(await writer(undefined, ORG_B).findSavedOrder(order, Date.now())).toBeNull();
  });
});
