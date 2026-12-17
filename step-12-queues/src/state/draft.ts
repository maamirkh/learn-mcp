// The shapes and limits of a user's working state: one draft order and the
// write-tool rate limit. Kept apart from the Durable Object class
// (src/state/user-state.ts), which imports "cloudflare:workers" and so only
// loads in the Workers runtime, so the MCP server can use these anywhere.
import type { NewOrder, NewOrderStatus } from "../data/sales-writer";

/** At most this many write-tool calls per user, per company, in any WRITE_WINDOW_SECONDS. */
export const WRITE_LIMIT = 20;
export const WRITE_WINDOW_SECONDS = 60;
/** A draft nobody has changed for this long is cleared by the object's alarm. */
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;

export type DraftLine = { sku: string; quantity: number };

/**
 * A submission that was started and whose outcome is not known yet. It is
 * stored BEFORE the order is written to Neon, so a retry knows which order
 * number to look for.
 */
export type DraftSubmission = { orderNumber: string; status: NewOrderStatus; startedAt: number };

export type Draft = {
  draftId: string;
  customerId: string | null;
  lines: DraftLine[];
  /** Milliseconds since the epoch, by the object's clock. */
  lastTouched: number;
  /** Goes up with every edit, so a submission only ever clears the exact contents it saved. */
  revision: number;
  submission: DraftSubmission | null;
};

export type DraftErrorCode = "draft_empty" | "customer_missing" | "no_lines" | "too_many_lines" | "submission_pending";
/**
 * Expected refusals are returned, not thrown: an error loses its class and
 * extra fields when it crosses the RPC boundary to the Worker.
 */
export type DraftRefusal = { ok: false; code: DraftErrorCode; message: string; detail?: Record<string, string | number> };

export type WriteSlot = { allowed: true } | { allowed: false; retryAfterSeconds: number };

/** Identifies the exact draft contents a submission is for. */
export type SubmissionRef = { draftId: string; revision: number };

/** What beginSubmission hands back: the order to save, frozen, and whether an earlier attempt already started. */
export type StartedSubmission = { ok: true; ref: SubmissionRef; order: NewOrder; startedAt: number; resumed: boolean };

/** The signed-in user's own state. Bound to one person in one company before any tool sees it. */
export interface UserStateClient {
  takeWriteSlot(): Promise<WriteSlot>;
  viewDraft(): Promise<Draft | null>;
  updateDraft(change: { customerId?: string; lines?: DraftLine[] }): Promise<{ ok: true; draft: Draft } | DraftRefusal>;
  clearDraft(): Promise<{ cleared: Draft | null }>;
  beginSubmission(as: { orderNumber: string; status: NewOrderStatus }): Promise<StartedSubmission | DraftRefusal>;
  completeSubmission(ref: SubmissionRef): Promise<{ draftCleared: boolean }>;
  releaseSubmission(ref: SubmissionRef): Promise<void>;
}
