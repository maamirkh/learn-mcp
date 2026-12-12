// UserState: one Durable Object per signed-in person per company, holding
// their draft order and their write-tool rate limit.
//
// Why a Durable Object: each one runs in a single place and handles one
// event at a time, so "read, decide, write" can't be interleaved with another
// call. That is what makes the rate limit exact and the draft never lose an
// edit, which Workers KV (copies up to a minute old) could not promise.
//
// The /mcp handler stays stateless. This object is named after the PERSON
// and company (src/state/user-state-client.ts), not after an MCP session, so
// the same draft is there from any chat, client or device.
//
// Everything lives in storage, never only in class fields: an object with no
// requests is evicted from memory after a short while and its fields are
// lost. Storage stays, and the next call or the alarm builds the object again.
//
// It is not a business database: the order itself is saved in Neon.
import { DurableObject } from "cloudflare:workers";
import { MAX_ORDER_LINES, type NewOrderStatus } from "../data/sales-writer";
import {
  type Draft,
  DRAFT_TTL_MS,
  type DraftLine,
  type DraftRefusal,
  type StartedSubmission,
  type SubmissionRef,
  WRITE_LIMIT,
  WRITE_WINDOW_SECONDS,
  type WriteSlot,
} from "./draft";

// storage.kv is the synchronous key-value API of SQLite-backed objects. With
// no await between a read and its write, nothing else can run in between.
const DRAFT = "draft";
/** The times (ms) of the write calls let through in the last window, oldest first. At most WRITE_LIMIT. */
const WRITE_CALLS = "write-calls";
const WINDOW_MS = WRITE_WINDOW_SECONDS * 1000;

export class UserState extends DurableObject<Env> {
  // ---- Rate limit ----------------------------------------------------------

  /**
   * Takes one of the WRITE_LIMIT places in the last WRITE_WINDOW_SECONDS, or
   * says when the next one is free. An exact sliding window: it stores each
   * call's time rather than a count per calendar minute, which would let a
   * double burst through around the minute's turn. A refused call takes no
   * place, so retrying too early never pushes the wait further out.
   */
  async takeWriteSlot(): Promise<WriteSlot> {
    const now = Date.now();
    // From here to put() there is no await: 25 simultaneous calls are decided one by one.
    const calls = this.#recentCalls(now);
    if (calls.length >= WRITE_LIMIT) {
      return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((calls[0]! + WINDOW_MS - now) / 1000)) };
    }
    this.ctx.storage.kv.put(WRITE_CALLS, [...calls, now]);
    await this.#scheduleCleanup(now);
    return { allowed: true };
  }

  // ---- Draft order ---------------------------------------------------------

  async viewDraft(): Promise<Draft | null> {
    return this.#draft(Date.now());
  }

  /**
   * Sets the customer, and sets each given line to the given quantity (0
   * removes the line). Setting, not adding, means a repeated call changes
   * nothing more.
   */
  async updateDraft(change: { customerId?: string; lines?: DraftLine[] }): Promise<{ ok: true; draft: Draft } | DraftRefusal> {
    const now = Date.now();
    const current = this.#draft(now);
    // Editing now could make the draft differ from an order that was saved.
    if (current?.submission) return pendingRefusal(current.submission.orderNumber, current.submission.status);

    const lines = new Map((current?.lines ?? []).map((l) => [l.sku, l.quantity]));
    for (const { sku, quantity } of change.lines ?? []) {
      if (quantity === 0) lines.delete(sku);
      else lines.set(sku, quantity);
    }
    if (lines.size > MAX_ORDER_LINES) {
      return { ok: false, code: "too_many_lines", message: `An order can have at most ${MAX_ORDER_LINES} lines. Nothing was changed in the draft.`, detail: { maxLines: MAX_ORDER_LINES } };
    }
    const draft: Draft = {
      draftId: current?.draftId ?? crypto.randomUUID(),
      customerId: change.customerId ?? current?.customerId ?? null,
      lines: [...lines].map(([sku, quantity]) => ({ sku, quantity })),
      lastTouched: now,
      revision: (current?.revision ?? 0) + 1,
      submission: null,
    };
    this.ctx.storage.kv.put(DRAFT, draft);
    await this.#scheduleCleanup(now);
    return { ok: true, draft };
  }

  async clearDraft(): Promise<{ cleared: Draft | null }> {
    const now = Date.now();
    const cleared = this.#draft(now);
    this.ctx.storage.kv.delete(DRAFT);
    await this.#scheduleCleanup(now);
    return { cleared };
  }

  // ---- Submitting ----------------------------------------------------------
  //
  // Saving to Neon and clearing this draft can't be one transaction, so
  // submit_draft (src/state/submit.ts) runs in three steps:
  //   1. beginSubmission    records the order number here, freezing the draft;
  //   2. the Worker saves the order in Neon;
  //   3. completeSubmission clears the draft (releaseSubmission unfreezes it
  //      when the order was definitely not saved).
  // If anything fails between 2 and 3, the record from step 1 is still here,
  // and the retry looks for that order instead of creating another.

  async beginSubmission(as: { orderNumber: string; status: NewOrderStatus }): Promise<StartedSubmission | DraftRefusal> {
    const now = Date.now();
    const draft = this.#draft(now);
    if (!draft) {
      return {
        ok: false,
        code: "draft_empty",
        message: "There is no draft order to submit. If you have just submitted one, it was saved and its draft cleared: check with get_order. Otherwise start one with add_to_draft.",
      };
    }
    const earlier = draft.submission;
    // One draft becomes one order: while an attempt's outcome is unknown, it may only be repeated as it was.
    if (earlier && (earlier.orderNumber !== as.orderNumber || earlier.status !== as.status)) return pendingRefusal(earlier.orderNumber, earlier.status);
    if (!draft.customerId) return { ok: false, code: "customer_missing", message: "The draft has no customer yet. Set one with add_to_draft (customer_id), then submit again." };
    if (draft.lines.length === 0) return { ok: false, code: "no_lines", message: "The draft has no lines yet. Add at least one with add_to_draft, then submit again." };

    const submission = earlier ?? { ...as, startedAt: now };
    this.ctx.storage.kv.put(DRAFT, { ...draft, submission, lastTouched: now } satisfies Draft);
    await this.#scheduleCleanup(now);
    return {
      ok: true,
      ref: { draftId: draft.draftId, revision: draft.revision },
      order: { orderNumber: submission.orderNumber, customerId: draft.customerId, status: submission.status, items: draft.lines },
      startedAt: submission.startedAt,
      resumed: earlier !== null,
    };
  }

  /** The order is saved: clear its draft, but never a newer draft or one edited since. */
  async completeSubmission(ref: SubmissionRef): Promise<{ draftCleared: boolean }> {
    const now = Date.now();
    const draft = this.#draft(now);
    if (!draft || !isFor(draft, ref)) return { draftCleared: draft === null };
    this.ctx.storage.kv.delete(DRAFT);
    await this.#scheduleCleanup(now);
    return { draftCleared: true };
  }

  /** The order was definitely not saved: keep the draft and let it be edited and submitted again. */
  async releaseSubmission(ref: SubmissionRef): Promise<void> {
    const draft = this.#draft(Date.now());
    if (draft && isFor(draft, ref)) this.ctx.storage.kv.put(DRAFT, { ...draft, submission: null } satisfies Draft);
  }

  // ---- Cleaning up ---------------------------------------------------------
  //
  // When no requests arrive, the object is evicted from memory and costs no
  // compute, but its storage stays until something deletes it. The alarm is
  // what does: Cloudflare wakes the object at the set time even if nobody has
  // called it since. Alarms run at least once and are retried if they throw,
  // so this only ever acts on what storage says now.

  override async alarm(): Promise<void> {
    const now = Date.now();
    const calls = this.#recentCalls(now);
    if (!this.#draft(now) && calls.length === 0) {
      // Nothing left to keep. An object with empty storage no longer exists
      // until someone calls it again.
      await this.ctx.storage.deleteAll();
      return;
    }
    if (!this.#draft(now)) this.ctx.storage.kv.delete(DRAFT);
    this.ctx.storage.kv.put(WRITE_CALLS, calls);
    // A draft touched since this alarm was set is kept, for 24 hours from its last change.
    await this.#scheduleCleanup(now);
  }

  /**
   * An object has one alarm, and setting it replaces the earlier one: 24 hours
   * after the draft's last change or, with no draft, when the rate-limit
   * entries have all expired.
   */
  async #scheduleCleanup(now: number): Promise<void> {
    const draft = this.#draft(now);
    const newestCall = this.#recentCalls(now).at(-1);
    await this.ctx.storage.setAlarm(draft ? draft.lastTouched + DRAFT_TTL_MS : (newestCall ?? now) + WINDOW_MS);
  }

  /** The draft, or null. An expired one counts as gone even if its alarm is running late. */
  #draft(now: number): Draft | null {
    const draft = this.ctx.storage.kv.get<Draft>(DRAFT);
    return draft && now - draft.lastTouched < DRAFT_TTL_MS ? draft : null;
  }

  #recentCalls(now: number): number[] {
    return (this.ctx.storage.kv.get<number[]>(WRITE_CALLS) ?? []).filter((at) => at > now - WINDOW_MS);
  }
}

const isFor = (draft: Draft, ref: SubmissionRef): boolean => draft.draftId === ref.draftId && draft.revision === ref.revision;

function pendingRefusal(orderNumber: string, status: NewOrderStatus): DraftRefusal {
  return {
    ok: false,
    code: "submission_pending",
    message: `This draft was already submitted as order ${orderNumber} (${status}) and the result is not known yet. Call submit_draft again with order_number ${orderNumber} and status ${status} to finish it; that never creates a second order.`,
    detail: { orderNumber, status },
  };
}
