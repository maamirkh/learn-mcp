// Order imports in Neon (Step 12, neon/migrations/0013): the records that
// bulk_import_orders creates, that the queue consumer writes rows against,
// and that get_import_status reads back.
//
// Every function runs through withTenant() on the database the tenant router
// chose for the company, so forced row-level security applies, and every
// query also says "org_id = $1". Nothing here takes a company from a CSV row
// or a tool argument: the tool side gets the verified request's company, the
// consumer side gets the company from the message's tenant envelope.
import { type TransactionalDatabase, type TxQuery, withTenant } from "./tenant-db";
import type { ImportRowValues } from "../imports/rows";
import { checkImportRow } from "../imports/rows";
import type { ImportMessage } from "../imports/message";

/** What get_import_status reports for one import. */
export type ImportReport = {
  importId: string;
  /** in_progress: rows still waiting; finished: every row has an outcome; stopped: refused or not queued. */
  state: "in_progress" | "finished" | "stopped";
  startedAt: string;
  totalRows: number;
  rowsImported: number;
  rowsFailed: number;
  rowsPending: number;
  /** Why the import stopped, when state is stopped. */
  stopReason: string | null;
  /** The first failed rows, by row number (header not counted). */
  failures: { row: number; reason: string }[];
  /** Failed rows not listed in failures. */
  moreFailures: number;
  /** Every distinct reason with how many rows failed for it, most common first (at most 5). */
  failureReasons: { reason: string; rows: number }[];
};

/** How many failed rows get_import_status lists one by one. */
export const FAILURES_LISTED = 20;
const REASONS_LISTED = 5;
export const RECENT_IMPORTS = 5;

/** A row that can't be imported, for a reason the user can fix. Never a retry. */
class RowRefusal extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = "RowRefusal";
  }
}

/** A Postgres unique-constraint violation (SQLSTATE 23505). */
const isUniqueViolation = (err: unknown): boolean => typeof err === "object" && err !== null && (err as { code?: unknown }).code === "23505";
const iso = (v: unknown): string => (v instanceof Date ? v.toISOString() : new Date(String(v)).toISOString());
const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ---- The tool side: bound to the verified request's company and person ----

export interface ImportStore {
  /** Records a new import of totalRows rows, started by this person; returns its ID. */
  create(totalRows: number, requestId: string): Promise<string>;
  /** Marks an import that the queue did not fully accept. */
  markNotQueued(importId: string, reason: string): Promise<void>;
  /** This person's import with that ID in this company, or null (also for anyone else's). */
  report(importId: string): Promise<ImportReport | null>;
  /** This person's most recent imports in this company, newest first. */
  recent(): Promise<ImportReport[]>;
}

export function createImportStore(db: TransactionalDatabase, orgId: string, userId: string): ImportStore {
  return {
    create: (totalRows, requestId) =>
      withTenant(db, orgId, async (q) => {
        const { rows } = await q<{ id: string }>(
          `INSERT INTO sales.imports (org_id, started_by, request_id, total_rows) VALUES ($1, $2, $3, $4) RETURNING id`,
          [orgId, userId, requestId, totalRows],
        );
        return String(rows[0]!.id);
      }),

    markNotQueued: (importId, reason) =>
      withTenant(db, orgId, async (q) => {
        await q(`UPDATE sales.imports SET status = 'not_queued', stop_reason = $4 WHERE org_id = $1 AND id = $2 AND started_by = $3 AND status = 'queued'`, [
          orgId,
          importId,
          userId,
          reason,
        ]);
      }),

    async report(importId) {
      if (!UUID_SHAPE.test(importId)) return null;
      return withTenant(db, orgId, async (q) => (await reports(q, orgId, userId, importId))[0] ?? null, { readOnly: true });
    },

    recent: () => withTenant(db, orgId, (q) => reports(q, orgId, userId, null), { readOnly: true }),
  };
}

async function reports(q: TxQuery, orgId: string, userId: string, importId: string | null): Promise<ImportReport[]> {
  const { rows } = await q<{ id: string; status: string; stop_reason: string | null; total_rows: unknown; created_at: unknown; imported: unknown; failed: unknown }>(
    `SELECT i.id, i.status, i.stop_reason, i.total_rows, i.created_at,
            count(r.row_number) FILTER (WHERE r.outcome = 'imported') AS imported,
            count(r.row_number) FILTER (WHERE r.outcome = 'failed')   AS failed
       FROM sales.imports i
       LEFT JOIN sales.import_rows r ON r.org_id = i.org_id AND r.import_id = i.id
      WHERE i.org_id = $1 AND i.started_by = $2 AND ($3::uuid IS NULL OR i.id = $3::uuid)
      GROUP BY i.org_id, i.id
      ORDER BY i.created_at DESC, i.id
      LIMIT ${RECENT_IMPORTS}`,
    [orgId, userId, importId],
  );
  const out: ImportReport[] = [];
  for (const r of rows) {
    const totalRows = Number(r.total_rows);
    const rowsImported = Number(r.imported);
    const rowsFailed = Number(r.failed);
    const failures = (
      await q<{ row_number: unknown; reason: string }>(
        `SELECT row_number, reason FROM sales.import_rows WHERE org_id = $1 AND import_id = $2 AND outcome = 'failed' ORDER BY row_number LIMIT ${FAILURES_LISTED}`,
        [orgId, r.id],
      )
    ).rows.map((f) => ({ row: Number(f.row_number), reason: String(f.reason) }));
    const failureReasons = (
      await q<{ reason: string; n: unknown }>(
        `SELECT reason, count(*) AS n FROM sales.import_rows WHERE org_id = $1 AND import_id = $2 AND outcome = 'failed' GROUP BY reason ORDER BY count(*) DESC, reason LIMIT ${REASONS_LISTED}`,
        [orgId, r.id],
      )
    ).rows.map((f) => ({ reason: String(f.reason), rows: Number(f.n) }));
    const stopped = r.status !== "queued";
    out.push({
      importId: String(r.id),
      state: stopped ? "stopped" : rowsImported + rowsFailed >= totalRows ? "finished" : "in_progress",
      startedAt: iso(r.created_at),
      totalRows,
      rowsImported,
      rowsFailed,
      rowsPending: Math.max(0, totalRows - rowsImported - rowsFailed),
      stopReason: r.stop_reason === null ? null : String(r.stop_reason),
      failures,
      moreFailures: Math.max(0, rowsFailed - failures.length),
      failureReasons,
    });
  }
  return out;
}

// ---- The consumer side: the company and person come from the envelope ----

/** Who a message acts for, from its tenant envelope (already parsed strictly). */
export type ImportActor = Readonly<{ orgId: string; userId: string }>;

export type BatchOutcome =
  | { kind: "written"; imported: number; failed: number; alreadyDone: number }
  /** The import is not this company's, or not this person's: nothing written. */
  | { kind: "not_found" }
  /** The import was already stopped: nothing written. */
  | { kind: "stopped" };

/**
 * Writes one message's rows, in ONE transaction. Idempotent: rows that
 * already have an outcome are skipped, so a message delivered twice (or a
 * retry after a lost connection) writes nothing new. The import's row is
 * locked first, so two copies of the same message can't write at once.
 *
 * Each row runs inside a savepoint. A row that can't be imported for a reason
 * the user can fix (a value, an unknown SKU, an order number already used)
 * is rolled back alone and recorded as failed, and the rest go on. Any other
 * error (the database went away) throws, rolls back the whole message, and
 * the consumer retries it.
 */
export async function writeImportBatch(db: TransactionalDatabase, actor: ImportActor, message: ImportMessage): Promise<BatchOutcome> {
  const { orgId, userId } = actor;
  return withTenant(db, orgId, async (q) => {
    const head = (
      await q<{ status: string; started_by: string; total_rows: unknown }>(
        `SELECT status, started_by, total_rows FROM sales.imports WHERE org_id = $1 AND id = $2 FOR UPDATE`,
        [orgId, message.importId],
      )
    ).rows[0];
    if (!head || String(head.started_by) !== userId) return { kind: "not_found" };
    if (head.status !== "queued") return { kind: "stopped" };
    const totalRows = Number(head.total_rows);

    const done = new Set(
      (
        await q<{ row_number: unknown }>(`SELECT row_number FROM sales.import_rows WHERE org_id = $1 AND import_id = $2 AND row_number = ANY($3::int[])`, [
          orgId,
          message.importId,
          message.rows.map((r) => r.row),
        ])
      ).rows.map((r) => Number(r.row_number)),
    );

    let imported = 0;
    let failed = 0;
    for (const row of message.rows) {
      if (done.has(row.row)) continue;
      if (row.row > totalRows) {
        // Not part of this import as it was recorded; never written.
        continue;
      }
      const check = checkImportRow(row.fields);
      if (!check.ok) {
        await recordRow(q, orgId, message.importId, row.row, { failed: check.reason });
        failed++;
        continue;
      }
      await q("SAVEPOINT import_row");
      try {
        const orderId = await writeOrder(q, orgId, check.values);
        await recordRow(q, orgId, message.importId, row.row, { orderId });
        await q("RELEASE SAVEPOINT import_row");
        imported++;
      } catch (err) {
        if (!(err instanceof RowRefusal)) throw err;
        await q("ROLLBACK TO SAVEPOINT import_row");
        await recordRow(q, orgId, message.importId, row.row, { failed: err.reason });
        failed++;
      }
    }
    return { kind: "written", imported, failed, alreadyDone: done.size };
  });
}

/**
 * Stops an import because the person who started it may no longer import
 * orders. Only an import still queued, of this company, started by this
 * person; returns whether it stopped one.
 */
export async function refuseImport(db: TransactionalDatabase, actor: ImportActor, importId: string, reason: string): Promise<boolean> {
  return withTenant(db, actor.orgId, async (q) => {
    const { rows } = await q<{ id: string }>(
      `UPDATE sales.imports SET status = 'refused', stop_reason = $4 WHERE org_id = $1 AND id = $2 AND started_by = $3 AND status = 'queued' RETURNING id`,
      [actor.orgId, importId, actor.userId, reason],
    );
    return rows.length === 1;
  });
}

/**
 * For the dead-letter queue: records every row of a message that still has
 * no outcome as failed, with the reason, so the import can finish. Rows
 * already written are left as they are. Returns how many rows it marked.
 */
export async function failUnfinishedRows(db: TransactionalDatabase, actor: ImportActor, message: ImportMessage, reason: string): Promise<number> {
  return withTenant(db, actor.orgId, async (q) => {
    const head = (
      await q<{ started_by: string; total_rows: unknown }>(`SELECT started_by, total_rows FROM sales.imports WHERE org_id = $1 AND id = $2 FOR UPDATE`, [
        actor.orgId,
        message.importId,
      ])
    ).rows[0];
    if (!head || String(head.started_by) !== actor.userId) return 0;
    const rowNumbers = message.rows.map((r) => r.row).filter((n) => n <= Number(head.total_rows));
    const { rows } = await q<{ row_number: unknown }>(
      `INSERT INTO sales.import_rows (org_id, import_id, row_number, outcome, reason)
       SELECT $1, $2, n, 'failed', $4 FROM unnest($3::int[]) AS n
       ON CONFLICT DO NOTHING
       RETURNING row_number`,
      [actor.orgId, message.importId, rowNumbers, reason],
    );
    return rows.length;
  });
}

async function recordRow(q: TxQuery, orgId: string, importId: string, row: number, outcome: { orderId: string } | { failed: string }): Promise<void> {
  if ("orderId" in outcome) {
    await q(`INSERT INTO sales.import_rows (org_id, import_id, row_number, outcome, order_id) VALUES ($1, $2, $3, 'imported', $4)`, [orgId, importId, row, outcome.orderId]);
  } else {
    await q(`INSERT INTO sales.import_rows (org_id, import_id, row_number, outcome, reason) VALUES ($1, $2, $3, 'failed', $4)`, [orgId, importId, row, outcome.failed]);
  }
}

/**
 * One order with one line, for this company. The product must already exist
 * (looked up by SKU); its current price is used. The customer is the oldest
 * one with exactly this name and city, or a new one.
 */
async function writeOrder(q: TxQuery, orgId: string, v: ImportRowValues): Promise<string> {
  const product = (
    await q<{ id: string; unit_price_cents: unknown }>(`SELECT id, unit_price_cents FROM sales.products WHERE org_id = $1 AND sku = $2`, [orgId, v.sku])
  ).rows[0];
  if (!product) throw new RowRefusal(`No product with SKU ${v.sku} exists in this company. Create the product first, then import this row again.`);

  let customerId = (
    await q<{ id: string }>(
      `SELECT id FROM sales.customers WHERE org_id = $1 AND name = $2 AND city IS NOT DISTINCT FROM $3 ORDER BY created_at, id LIMIT 1`,
      [orgId, v.customerName, v.city],
    )
  ).rows[0]?.id;
  if (!customerId) {
    customerId = (await q<{ id: string }>(`INSERT INTO sales.customers (org_id, name, city) VALUES ($1, $2, $3) RETURNING id`, [orgId, v.customerName, v.city])).rows[0]!.id;
  }

  let orderId: string;
  try {
    orderId = (
      await q<{ id: string }>(
        `INSERT INTO sales.orders (org_id, order_number, customer_id, status, ordered_at) VALUES ($1, $2, $3, $4, now()) RETURNING id`,
        [orgId, v.orderNumber, customerId, v.status],
      )
    ).rows[0]!.id;
  } catch (err) {
    // UNIQUE (org_id, order_number): only this company's numbers can collide.
    if (isUniqueViolation(err)) throw new RowRefusal(`An order numbered ${v.orderNumber} already exists in this company.`);
    throw err;
  }
  await q(`INSERT INTO sales.order_items (org_id, order_id, line_no, product_id, quantity, unit_price_cents) VALUES ($1, $2, 1, $3, $4, $5)`, [
    orgId,
    orderId,
    product.id,
    v.quantity,
    Number(product.unit_price_cents),
  ]);
  return String(orderId);
}
