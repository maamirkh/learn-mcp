// The order-import queue messages (Step 12): their names, shape and checks.
//
// One message carries up to ROWS_PER_MESSAGE rows of one import, plus the
// tenant envelope of the request that started it (src/tenant.ts). The
// company and person come only from that envelope, which the tool built from
// the verified token; nothing in the CSV can choose them. The consumer reads
// every message through parseImportMessage, so a message of any other shape
// (an old format, a hand-made one) is refused, not guessed at.
import { z } from "zod";
import { CSV_COLUMNS, MAX_IMPORT_ROWS } from "./csv";

/** The queues, named for this step so a later step that copies this config never takes these messages. */
export const ORDER_IMPORTS_QUEUE = "learn-mcp-step-12-order-imports";
export const ORDER_IMPORTS_DLQ = "learn-mcp-step-12-order-imports-dlq";

/** Rows per message: small enough for one short transaction, large enough to keep round trips down. */
export const ROWS_PER_MESSAGE = 50;
/** Messages per sendBatch call (the platform allows 100 messages and 256 KB per call). */
export const MESSAGES_PER_SEND = 10;

/** The message format's version. A consumer refuses any other. */
export const MESSAGE_VERSION = 1;

const rowSchema = z.strictObject({
  row: z.number().int().min(1).max(MAX_IMPORT_ROWS),
  // Raw text from the CSV. Checked value by value in src/imports/rows.ts.
  fields: z.array(z.string().max(1_000)).max(CSV_COLUMNS.length + 20),
});

export const importMessageSchema = z.strictObject({
  v: z.literal(MESSAGE_VERSION),
  // Checked again, strictly, by parseTenantEnvelope / openTenantEnvelope.
  tenant: z.unknown(),
  importId: z.uuid(),
  rows: z
    .array(rowSchema)
    .min(1)
    .max(ROWS_PER_MESSAGE)
    .refine((rows) => new Set(rows.map((r) => r.row)).size === rows.length, "Row numbers repeat within one message."),
});

export type ImportMessage = z.infer<typeof importMessageSchema>;

export class ImportMessageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ImportMessageError";
  }
}

/** The message body, checked. Throws ImportMessageError for any other shape. */
export function parseImportMessage(body: unknown): ImportMessage {
  const parsed = importMessageSchema.safeParse(body);
  if (!parsed.success) throw new ImportMessageError("The queue message is not an order-import message this Worker understands.");
  return parsed.data;
}

/** Splits rows into message-sized groups, in order. */
export function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}
