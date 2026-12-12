// The UserState Durable Object itself, in the real Workers runtime: which
// object a person gets, the exact rate limit under truly simultaneous calls,
// and the clean-up alarm. The tools built on it are in test/draft-tools.test.ts.
//
// Time is moved by rewriting the stored times (runInDurableObject), so no test
// waits a minute or a day. Every test makes its own person, so no two tests
// share an object.
import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { type Draft, DRAFT_TTL_MS, WRITE_LIMIT, WRITE_WINDOW_SECONDS } from "../src/state/draft";
import type { UserState } from "../src/state/user-state";
import { userStateFor } from "../src/state/user-state-client";
import { tenantObjectName } from "../src/tenant";

const person = (over: Partial<{ orgId: string; userId: string }> = {}) => ({ orgId: `org-${crypto.randomUUID()}`, userId: `user-${crypto.randomUUID()}`, ...over });
type Person = ReturnType<typeof person>;
/** The same object userStateFor() reaches, as a stub the test helpers accept. */
const stubOf = (p: Person) => {
  const ns = env.USER_STATE as DurableObjectNamespace<UserState>;
  return ns.get(ns.idFromName(tenantObjectName(p)));
};
const CUSTOMER = "a1000000-0000-4000-8000-000000000001";
const inStorage = <T>(p: Person, fn: (s: DurableObjectStorage) => T | Promise<T>) => runInDurableObject(stubOf(p), (_o, state) => fn(state.storage));
const ageDraft = (p: Person, ms: number) =>
  inStorage(p, (s) => {
    const d = s.kv.get<Draft>("draft")!;
    s.kv.put("draft", { ...d, lastTouched: d.lastTouched - ms });
  });
const ageCalls = (p: Person, ms: number) => inStorage(p, (s) => s.kv.put("write-calls", s.kv.get<number[]>("write-calls")!.map((t) => t - ms)));

describe("whose object it is", () => {
  it("gives the same user ID in two companies two objects, and shares neither draft nor rate limit", async () => {
    const userId = `user-${crypto.randomUUID()}`;
    const inA = person({ userId });
    const inB = person({ userId });
    expect(stubOf(inA).id.equals(stubOf(inB).id)).toBe(false);
    const a = userStateFor(env, inA);
    const b = userStateFor(env, inB);

    await a.updateDraft({ customerId: CUSTOMER, lines: [{ sku: "ONLY-A", quantity: 1 }] });
    expect(await b.viewDraft()).toBeNull();
    await b.updateDraft({ lines: [{ sku: "ONLY-B", quantity: 2 }] });
    expect((await a.viewDraft())!.lines).toEqual([{ sku: "ONLY-A", quantity: 1 }]);
    await b.clearDraft();
    expect(await a.viewDraft()).not.toBeNull();

    for (let i = 0; i < WRITE_LIMIT; i++) await a.takeWriteSlot();
    expect((await a.takeWriteSlot()).allowed).toBe(false);
    expect((await b.takeWriteSlot()).allowed).toBe(true);
  });

  it("gives two people in one company two objects, and one person the same object every time", async () => {
    const one = person();
    const other = person({ orgId: one.orgId });
    await userStateFor(env, one).updateDraft({ lines: [{ sku: "MINE", quantity: 1 }] });
    expect(await userStateFor(env, other).viewDraft()).toBeNull();
    expect((await userStateFor(env, one).viewDraft())!.lines).toEqual([{ sku: "MINE", quantity: 1 }]);
  });

  it("refuses to name an object from anything but well-formed verified IDs", () => {
    for (const bad of [{ orgId: "a:user:b", userId: "c" }, { orgId: "a", userId: "" }, { orgId: "", userId: "c" }]) expect(() => userStateFor(env, bad)).toThrow();
  });
});

describe("draft", () => {
  it("merges lines by SKU, setting quantities; 0 removes a line", async () => {
    const s = userStateFor(env, person());
    const first = await s.updateDraft({ lines: [{ sku: "A", quantity: 2 }, { sku: "B", quantity: 1 }] });
    const second = await s.updateDraft({ customerId: CUSTOMER, lines: [{ sku: "A", quantity: 5 }, { sku: "B", quantity: 0 }, { sku: "C", quantity: 3 }] });
    expect(second).toMatchObject({ ok: true, draft: { customerId: CUSTOMER, lines: [{ sku: "A", quantity: 5 }, { sku: "C", quantity: 3 }] } });
    expect(second.ok && first.ok && second.draft.draftId === first.draft.draftId).toBe(true);
  });

  it("refuses a 51st line and keeps the draft as it was", async () => {
    const s = userStateFor(env, person());
    await s.updateDraft({ lines: Array.from({ length: 50 }, (_, i) => ({ sku: `S${i}`, quantity: 1 })) });
    expect(await s.updateDraft({ lines: [{ sku: "ONE-MORE", quantity: 1 }] })).toMatchObject({ ok: false, code: "too_many_lines" });
    expect((await s.viewDraft())!.lines).toHaveLength(50);
  });

  it("loses no edit when many arrive at once", async () => {
    const s = userStateFor(env, person());
    await Promise.all(Array.from({ length: 30 }, (_, i) => s.updateDraft({ lines: [{ sku: `S${i}`, quantity: i + 1 }] })));
    expect((await s.viewDraft())!.lines).toHaveLength(30);
  });

  it("survives the object being evicted from memory", async () => {
    const p = person();
    await userStateFor(env, p).updateDraft({ lines: [{ sku: "KEPT", quantity: 1 }] });
    await evictDurableObject(stubOf(p));
    expect((await userStateFor(env, p).viewDraft())!.lines).toEqual([{ sku: "KEPT", quantity: 1 }]);
  });

  it("clears only the contents that were submitted, never a newer draft", async () => {
    const s = userStateFor(env, person());
    await s.updateDraft({ customerId: CUSTOMER, lines: [{ sku: "A", quantity: 1 }] });
    const started = await s.beginSubmission({ orderNumber: "SO-1", status: "pending" });
    if (!started.ok) throw new Error(started.code);
    await s.clearDraft();
    await s.updateDraft({ lines: [{ sku: "NEW", quantity: 1 }] });
    expect(await s.completeSubmission(started.ref)).toEqual({ draftCleared: false });
    expect((await s.viewDraft())!.lines).toEqual([{ sku: "NEW", quantity: 1 }]);
  });
});

describe("write limit", () => {
  it("lets exactly 20 of 25 truly simultaneous calls through, and tells the other 5 when to retry", async () => {
    const s = userStateFor(env, person());
    const slots = await Promise.all(Array.from({ length: 25 }, () => s.takeWriteSlot()));
    expect(slots.filter((x) => x.allowed)).toHaveLength(20);
    const refused = slots.filter((x) => !x.allowed) as { allowed: false; retryAfterSeconds: number }[];
    expect(refused).toHaveLength(5);
    for (const r of refused) {
      expect(Number.isInteger(r.retryAfterSeconds)).toBe(true);
      expect(r.retryAfterSeconds).toBeGreaterThanOrEqual(1);
      expect(r.retryAfterSeconds).toBeLessThanOrEqual(WRITE_WINDOW_SECONDS);
    }
  });

  it("slides: places come back as calls pass 60 seconds, and refused calls take none", async () => {
    const p = person();
    const s = userStateFor(env, p);
    for (let i = 0; i < 5; i++) await s.takeWriteSlot();
    await ageCalls(p, 45_000);
    for (let i = 0; i < 15; i++) expect((await s.takeWriteSlot()).allowed).toBe(true);
    const full = await s.takeWriteSlot();
    if (full.allowed) throw new Error("the 21st call was let through");
    // The first five leave the window within 15 seconds, so that is the wait given.
    expect(full.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    expect(full.retryAfterSeconds).toBeLessThanOrEqual(15);
    await ageCalls(p, 15_000);
    const next = await Promise.all(Array.from({ length: 10 }, () => s.takeWriteSlot()));
    expect(next.filter((x) => x.allowed)).toHaveLength(5);
    await ageCalls(p, WRITE_WINDOW_SECONDS * 1000);
    const refilled = await Promise.all(Array.from({ length: 25 }, () => s.takeWriteSlot()));
    expect(refilled.filter((x) => x.allowed)).toHaveLength(20);
  });
});

describe("alarm", () => {
  it("is set to 24 hours after the last change, and a later write call does not move it", async () => {
    const p = person();
    const s = userStateFor(env, p);
    await s.updateDraft({ lines: [{ sku: "A", quantity: 1 }] });
    await s.takeWriteSlot();
    await inStorage(p, async (st) => expect(await st.getAlarm()).toBe(st.kv.get<Draft>("draft")!.lastTouched + DRAFT_TTL_MS));
  });

  it("clears a draft left untouched for 24 hours, and empties the object's storage", async () => {
    const p = person();
    const s = userStateFor(env, p);
    await s.takeWriteSlot();
    await s.updateDraft({ lines: [{ sku: "OLD", quantity: 1 }] });
    await ageDraft(p, DRAFT_TTL_MS);
    await ageCalls(p, DRAFT_TTL_MS);
    expect(await runDurableObjectAlarm(stubOf(p))).toBe(true);
    await inStorage(p, async (st) => {
      expect([...st.kv.list()]).toEqual([]);
      expect(await st.getAlarm()).toBeNull();
    });
    expect(await s.viewDraft()).toBeNull();
    // The object still works afterwards.
    expect((await s.takeWriteSlot()).allowed).toBe(true);
    expect((await s.updateDraft({ lines: [{ sku: "NEW", quantity: 1 }] })).ok).toBe(true);
  });

  it("keeps a fresher draft and runs again 24 hours after its last change, dropping old rate-limit entries", async () => {
    const p = person();
    const s = userStateFor(env, p);
    await s.takeWriteSlot();
    await s.updateDraft({ lines: [{ sku: "FRESH", quantity: 1 }] });
    await ageDraft(p, DRAFT_TTL_MS - 60_000);
    await ageCalls(p, DRAFT_TTL_MS - 60_000);
    expect(await runDurableObjectAlarm(stubOf(p))).toBe(true);
    await inStorage(p, async (st) => {
      const draft = st.kv.get<Draft>("draft")!;
      expect(draft.lines).toEqual([{ sku: "FRESH", quantity: 1 }]);
      expect(st.kv.get("write-calls")).toEqual([]);
      expect(await st.getAlarm()).toBe(draft.lastTouched + DRAFT_TTL_MS);
    });
  });

  it("treats an expired draft as gone even before its alarm has run", async () => {
    const p = person();
    const s = userStateFor(env, p);
    await s.updateDraft({ customerId: CUSTOMER, lines: [{ sku: "OLD", quantity: 1 }] });
    await ageDraft(p, DRAFT_TTL_MS);
    expect(await s.viewDraft()).toBeNull();
    expect(await s.beginSubmission({ orderNumber: "SO-1", status: "pending" })).toMatchObject({ ok: false, code: "draft_empty" });
  });

  it("tidies up after someone who only used other write tools", async () => {
    const p = person();
    await userStateFor(env, p).takeWriteSlot();
    await ageCalls(p, WRITE_WINDOW_SECONDS * 1000);
    expect(await runDurableObjectAlarm(stubOf(p))).toBe(true);
    await inStorage(p, (st) => expect([...st.kv.list()]).toEqual([]));
  });
});
