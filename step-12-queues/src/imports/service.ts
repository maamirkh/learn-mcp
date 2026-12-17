// The producer side of order imports (Step 12): what bulk_import_orders and
// get_import_status call. Bound to the verified request's company and person;
// the tools never see the queue, the database or an envelope.
import type { ImportReport, ImportStore } from "../data/imports";
import { tenantEnvelope } from "../tenant";
import { parseOrderCsv } from "./csv";
import { chunk, type ImportMessage, MESSAGE_VERSION, MESSAGES_PER_SEND, ROWS_PER_MESSAGE } from "./message";

export type StartedImport = { importId: string; totalRows: number; batches: number };

export interface ImportService {
  /**
   * Checks the CSV (size, header, row count), records the import and queues
   * its rows. Throws CsvError for a file to fix, SalesWriteError("forbidden")
   * for someone who may not import, ImportNotQueuedError if the queue refused.
   */
  start(csv: string): Promise<StartedImport>;
  /** One of this person's imports, or null. */
  report(importId: string): Promise<ImportReport | null>;
  /** This person's most recent imports. */
  recent(): Promise<ImportReport[]>;
}

/** The queue did not take every batch; the import is marked not_queued. */
export class ImportNotQueuedError extends Error {
  constructor(readonly importId: string) {
    super("The import could not be queued.");
    this.name = "ImportNotQueuedError";
  }
}

/** The part of a Queue binding this uses (tests pass a recorder). */
export type ImportQueue = { sendBatch(messages: Iterable<MessageSendRequest<ImportMessage>>): Promise<unknown> };

export function createImportService(opts: {
  tenant: { orgId: string; userId: string; requestId: string };
  store: ImportStore;
  queue: ImportQueue;
  /** The caller's current role in D1, checked now: owner or admin (requireSalesWriter). */
  authorize: () => Promise<void>;
}): ImportService {
  const { tenant, store, queue, authorize } = opts;
  return {
    async start(csv) {
      await authorize();
      const rows = parseOrderCsv(csv);
      // Built from the verified context only. The consumer re-checks it.
      const envelope = tenantEnvelope(tenant);
      const importId = await store.create(rows.length, tenant.requestId);
      const messages = chunk(rows, ROWS_PER_MESSAGE).map((group) => ({
        body: { v: MESSAGE_VERSION, tenant: envelope, importId, rows: group } satisfies ImportMessage,
        contentType: "json" as const,
      }));
      try {
        for (const send of chunk(messages, MESSAGES_PER_SEND)) await queue.sendBatch(send);
      } catch (err) {
        console.error(JSON.stringify({ event: "import_not_queued", orgId: tenant.orgId, requestId: tenant.requestId, importId, error: err instanceof Error ? err.name : "unknown" }));
        // Batches already sent may still be written; the import is stopped so its status is clear.
        await store
          .markNotQueued(importId, "The queue did not accept every batch of this import, so it was stopped. Rows already imported stay; send the rest again in a new import.")
          .catch(() => {});
        throw new ImportNotQueuedError(importId);
      }
      return { importId, totalRows: rows.length, batches: messages.length };
    },
    report: (importId) => store.report(importId),
    recent: () => store.recent(),
  };
}
