// submit_draft's logic: the signed-in person's draft becomes one order in
// Neon, exactly once, however often the call is repeated.
import { type CreatedOrder, type SalesWriter, SalesWriteError } from "../data/sales-writer";
import type { NewOrderStatus } from "../data/sales-writer";
import type { DraftRefusal, UserStateClient } from "./draft";

export type SubmitResult = { ok: true; order: CreatedOrder; alreadySaved: boolean; draftCleared: boolean } | DraftRefusal;

/** The order may or may not have been saved. The draft keeps its submission record, so a retry can find out. */
export class SubmissionUnknownError extends Error {
  constructor(
    readonly orderNumber: string,
    readonly status: NewOrderStatus,
    cause: unknown,
  ) {
    super("The outcome of the submission is not known.", { cause });
    this.name = "SubmissionUnknownError";
  }
}

export async function submitDraft(state: UserStateClient, writer: SalesWriter, as: { orderNumber: string; status: NewOrderStatus }): Promise<SubmitResult> {
  // Recorded in the object before anything is written to Neon.
  const started = await state.beginSubmission(as);
  if (!started.ok) return started;
  const { ref, order, startedAt, resumed } = started;

  let saved: CreatedOrder | null = null;
  let alreadySaved = false;
  try {
    // A retry looks first: the earlier attempt may have saved the order. If
    // even looking is refused (a demotion, say), the record stays, because
    // that says nothing about the earlier attempt.
    if (resumed) saved = await writer.findSavedOrder(order, startedAt);
    alreadySaved = saved !== null;
  } catch (err) {
    if (err instanceof SalesWriteError) throw err;
    throw new SubmissionUnknownError(order.orderNumber, order.status, err);
  }

  if (!saved) {
    try {
      // The same code path as create_order: the caller's current role is read
      // from D1 now, and Neon checks the customer, the SKUs and the number.
      saved = await writer.createOrder(order);
    } catch (err) {
      try {
        // A taken order number can mean a simultaneous retry of this very
        // submission got there first. Then that order is the answer.
        if (err instanceof SalesWriteError && err.code === "conflict") saved = await writer.findSavedOrder(order, startedAt);
      } catch (lookup) {
        throw new SubmissionUnknownError(order.orderNumber, order.status, lookup);
      }
      if (!saved) {
        // Any other failure (a lost connection) can hide a successful save: keep the record.
        if (!(err instanceof SalesWriteError)) throw new SubmissionUnknownError(order.orderNumber, order.status, err);
        // A refusal means nothing was saved: unfreeze the draft so it can be corrected.
        await state.releaseSubmission(ref);
        throw err;
      }
      alreadySaved = true;
    }
  }

  // Only now is the draft cleared. If this fails the order still stands, and
  // repeating submit_draft finds it and clears the draft then.
  const draftCleared = await state.completeSubmission(ref).then(
    (r) => r.draftCleared,
    () => false,
  );
  return { ok: true, order: saved, alreadySaved, draftCleared };
}
