// CSV parsing for bulk_import_orders (Step 12).
//
// The tool only checks what must hold for the whole file: its size, its
// header and how many rows it has. Each row's values are checked later, by
// the queue consumer (src/imports/rows.ts), so a bad row fails on its own,
// with a reason the user can read, instead of failing the whole file.
//
// The CSV arrives as text inside the tool call, so it passes through the
// model's context. That is why the limits are small. NOTES.md describes how
// this changes once clients support MCP's file uploads extension.

/** The columns, in this order. The header row must name exactly these. */
export const CSV_COLUMNS = ["order_number", "customer_name", "city", "sku", "quantity", "status"] as const;
/** At most this many characters of CSV text in one call. */
export const MAX_CSV_CHARS = 100_000;
/** At most this many data rows (not counting the header) in one import. */
export const MAX_IMPORT_ROWS = 1_000;
/** No single field may be longer than this (the longest real one is 200). */
const MAX_FIELD_CHARS = 1_000;

/** One data row: its 1-based number (the header is not counted) and its raw fields. */
export type CsvRow = { row: number; fields: string[] };

export class CsvError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CsvError";
  }
}

/**
 * Splits CSV text into records (RFC 4180: fields may be quoted, a quote
 * inside a quoted field is doubled, quoted fields may hold commas and line
 * breaks). Accepts \n and \r\n line endings and a leading byte order mark.
 */
function records(text: string): string[][] {
  const out: string[][] = [];
  let record: string[] = [];
  let field = "";
  let quoted = false;
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  const endField = () => {
    if (field.length > MAX_FIELD_CHARS) throw new CsvError(`A value in record ${out.length + 1} is longer than ${MAX_FIELD_CHARS} characters.`);
    record.push(field);
    field = "";
  };
  const endRecord = () => {
    endField();
    // A blank line is skipped, not counted as a row.
    if (!(record.length === 1 && record[0] === "")) out.push(record);
    record = [];
  };
  for (; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += c;
    } else if (c === '"' && field === "") quoted = true;
    else if (c === ",") endField();
    else if (c === "\n") endRecord();
    else if (c === "\r" && text[i + 1] === "\n") {
      endRecord();
      i++;
    } else field += c;
  }
  if (quoted) throw new CsvError("A quoted value is never closed. Check the quotes in the CSV.");
  if (field !== "" || record.length > 0) endRecord();
  return out;
}

/**
 * Checks the whole file and returns its data rows, numbered from 1. Throws
 * CsvError, with a message that says what to fix, when the file is too big,
 * has the wrong header, has no rows or too many.
 */
export function parseOrderCsv(text: string): CsvRow[] {
  if (typeof text !== "string" || text.trim() === "") throw new CsvError("The CSV is empty. Send a header row and at least one order row.");
  if (text.length > MAX_CSV_CHARS) {
    throw new CsvError(`The CSV is ${text.length} characters; the limit is ${MAX_CSV_CHARS}. Split it into smaller imports of at most ${MAX_IMPORT_ROWS} rows.`);
  }
  const all = records(text);
  const header = (all[0] ?? []).map((h) => h.trim().toLowerCase());
  if (header.length !== CSV_COLUMNS.length || header.some((h, i) => h !== CSV_COLUMNS[i])) {
    throw new CsvError(`The first row must be exactly this header: ${CSV_COLUMNS.join(",")}`);
  }
  const rows = all.slice(1);
  if (rows.length === 0) throw new CsvError("The CSV has a header but no order rows.");
  if (rows.length > MAX_IMPORT_ROWS) throw new CsvError(`The CSV has ${rows.length} order rows; the limit is ${MAX_IMPORT_ROWS} per import. Split it into smaller imports.`);
  return rows.map((fields, i) => ({ row: i + 1, fields }));
}
