// The queue consumers for order imports (Step 12), in the same Worker that
// serves /mcp (src/worker.ts routes each batch here by its queue's name).
//
// For each message of learn-mcp-step-12-order-imports:
//   1. Read the body strictly (src/imports/message.ts) and its tenant
//      envelope strictly (src/tenant.ts). The company and person come only
//      from the envelope, never from a CSV value.
//   2. Pick the company's database through the tenants catalog and the
//      tenant router (src/data/tenant-router.ts), exactly as /mcp does.
//   3. Re-check in D1, now, that the person is still a member of that company
//      with a role that may import orders (owner or admin). If not, stop the
//      import with a reason and write nothing: authority is checked right
//      before the write, never taken from when the import began.
//   4. Write the rows (src/data/imports.ts): idempotent per (import, row).
//
// Each message is acknowledged or retried on its own, so one bad message never
// makes the other messages in the batch run again:
// - ack: written, stopped, or a message that can never succeed (wrong shape,
//   forged envelope, unknown company). Retrying those would change nothing.
// - retry, with a growing delay: anything else, such as Neon or D1 being
//   unreachable. After maxRetries (cloudflare.config.ts) the queue moves the
//   message to the dead-letter queue, whose consumer marks its rows failed so
//   the import still finishes.
//
// Logs carry the company, import, request and outcome, never row values.
import { currentRole } from "../auth/membership";
import { failUnfinishedRows, refuseImport, writeImportBatch } from "../data/imports";
import { SALES_WRITER_ROLES } from "../data/sales-writer";
import { pgDatabase, type TransactionalDatabase } from "../data/tenant-db";
import { databaseFor, storageFor } from "../data/tenant-router";
import type { TenantCatalog } from "../data/tenants";
import { parseTenantEnvelope, type TenantEnvelope } from "../tenant";
import { type ImportMessage, parseImportMessage } from "./message";

export type ImportConsumerDeps = {
  tenantCatalog(shared: TransactionalDatabase, env: Env): TenantCatalog;
  openDatabase?(connectionString: string): TransactionalDatabase;
};

/** A message that can never succeed. Acknowledged and logged, never retried. */
export class PermanentImportError extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = "PermanentImportError";
  }
}

export const DEAD_LETTER_REASON = "This row's batch still failed after several tries (the database may have been unavailable), so it was set aside. Import this row again.";

/** Seconds before a retry: 30, 60, 120..., at most 5 minutes. */
export const retryDelaySeconds = (attempts: number) => Math.min(300, 30 * 2 ** Math.max(0, attempts - 1));

type Handled = Readonly<{ envelope: TenantEnvelope; message: ImportMessage; database: TransactionalDatabase }>;

/** Steps 1 and 2: the strict message, its envelope, and the company's database. */
async function open(body: unknown, env: Env, deps: ImportConsumerDeps): Promise<Handled> {
  let message: ImportMessage;
  let envelope: TenantEnvelope;
  try {
    message = parseImportMessage(body);
    envelope = parseTenantEnvelope(message.tenant);
  } catch {
    throw new PermanentImportError("malformed_message");
  }
  const openDb = deps.openDatabase ?? ((cs: string) => pgDatabase(cs));
  const record = await deps.tenantCatalog(openDb(env.HYPERDRIVE_SHARED.connectionString), env).lookup(envelope.orgId);
  if (!record) throw new PermanentImportError("company_not_set_up");
  let database: TransactionalDatabase;
  try {
    database = databaseFor(storageFor(record), env, openDb);
  } catch {
    throw new PermanentImportError("company_database_unavailable");
  }
  return { envelope, message, database };
}

/** Handles one order-import message; returns what happened, for the log. */
export async function handleImportMessage(body: unknown, env: Env, deps: ImportConsumerDeps): Promise<{ outcome: string; envelope: TenantEnvelope; importId: string } & Record<string, unknown>> {
  const { envelope, message, database } = await open(body, env, deps);
  const actor = { orgId: envelope.orgId, userId: envelope.userId };
  const base = { envelope, importId: message.importId };

  // Step 3: who may act, decided by D1 now.
  const role = await currentRole(env.AUTH_DB, envelope.orgId, envelope.userId);
  if (!role || !SALES_WRITER_ROLES.includes(role)) {
    const reason = !role
      ? "Stopped: the person who started this import is no longer a member of this company, so the remaining rows were not imported."
      : `Stopped: the person who started this import is now a ${role} of this company, and only an owner or admin can import orders, so the remaining rows were not imported.`;
    const stopped = await refuseImport(database, actor, message.importId, reason);
    return { ...base, outcome: "refused", stopped };
  }

  // Step 4.
  const result = await writeImportBatch(database, actor, message);
  return { ...base, outcome: result.kind, ...(result.kind === "written" ? { imported: result.imported, failed: result.failed, alreadyDone: result.alreadyDone } : {}) };
}

/** Handles one dead-letter message: marks its unfinished rows failed. */
export async function handleDeadLetterMessage(body: unknown, env: Env, deps: ImportConsumerDeps) {
  const { envelope, message, database } = await open(body, env, deps);
  // Only bookkeeping: no order is written here, so no role is needed, but the
  // import must still be this company's and this person's.
  const marked = await failUnfinishedRows(database, { orgId: envelope.orgId, userId: envelope.userId }, message, DEAD_LETTER_REASON);
  return { envelope, importId: message.importId, outcome: "dead_lettered", marked };
}

/** Runs handle for each message, acking or retrying each one on its own. */
async function consume(
  batch: MessageBatch<unknown>,
  event: string,
  handle: (body: unknown) => Promise<{ envelope: TenantEnvelope; importId: string } & Record<string, unknown>>,
): Promise<void> {
  for (const msg of batch.messages) {
    try {
      const { envelope, importId, ...rest } = await handle(msg.body);
      console.log(JSON.stringify({ event, orgId: envelope.orgId, requestId: envelope.requestId, importId, attempts: msg.attempts, ...rest }));
      msg.ack();
    } catch (err) {
      if (err instanceof PermanentImportError) {
        // No company in this log line: the envelope was not trusted.
        console.error(JSON.stringify({ event, outcome: "dropped", reason: err.reason, messageId: msg.id }));
        msg.ack();
      } else {
        console.error(JSON.stringify({ event, outcome: "retry", messageId: msg.id, attempts: msg.attempts, error: err instanceof Error ? err.name : "unknown" }));
        msg.retry({ delaySeconds: retryDelaySeconds(msg.attempts) });
      }
    }
  }
}

export const consumeOrderImports = (batch: MessageBatch<unknown>, env: Env, deps: ImportConsumerDeps) =>
  consume(batch, "order_import_batch", (body) => handleImportMessage(body, env, deps));

export const consumeOrderImportDeadLetters = (batch: MessageBatch<unknown>, env: Env, deps: ImportConsumerDeps) =>
  consume(batch, "order_import_dead_letter", (body) => handleDeadLetterMessage(body, env, deps));
