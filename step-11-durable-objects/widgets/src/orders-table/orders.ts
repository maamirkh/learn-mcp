// Reading list_orders results in the widget. Pure functions, no React, so the
// rules (what counts as an error, when there may be more orders) are easy to test.
import { toolResultText, type ToolResult } from "../shared/host";

/** One row, as list_orders puts it in structuredContent.orders. */
export interface OrderRow {
  orderNumber: string;
  status: string;
  orderedAt: string;
  customer: string;
  lineCount: number;
  totalCents: number;
}

/** list_orders' own maximum: its input schema allows a limit of 1 to 50. */
export const MAX_ROWS = 50;
/** list_orders' default limit, used when the host does not send the arguments. */
export const DEFAULT_LIMIT = 20;

export type ReadResult =
  | { kind: "orders"; orders: OrderRow[] }
  | { kind: "error"; message: string }
  /** No structured rows: show the tool's own text summary instead. */
  | { kind: "text"; text: string };

const isRow = (v: unknown): v is OrderRow => {
  if (typeof v !== "object" || v === null) return false;
  const r = v as Record<string, unknown>;
  return (
    typeof r.orderNumber === "string" &&
    typeof r.status === "string" &&
    typeof r.orderedAt === "string" &&
    typeof r.customer === "string" &&
    typeof r.lineCount === "number" &&
    typeof r.totalCents === "number"
  );
};

function rowsFrom(value: unknown): OrderRow[] | null {
  if (typeof value !== "object" || value === null) return null;
  const orders = (value as { orders?: unknown }).orders;
  return Array.isArray(orders) && orders.every(isRow) ? orders : null;
}

/** structuredContent first; then JSON in the text; then the text as it is. */
export function readOrdersResult(result: ToolResult): ReadResult {
  const text = toolResultText(result);
  if (result.isError) return { kind: "error", message: text ?? "The tool reported an error." };
  const structured = rowsFrom(result.structuredContent);
  if (structured) return { kind: "orders", orders: structured };
  if (text !== null) {
    try {
      const parsed = rowsFrom(JSON.parse(text));
      if (parsed) return { kind: "orders", orders: parsed };
    } catch {
      // Not JSON: list_orders' normal text summary.
    }
    return { kind: "text", text };
  }
  return { kind: "error", message: "The tool returned no orders the table can read." };
}

/** The list_orders arguments the widget may pass back, checked. */
export interface OrdersQuery {
  status?: string;
  limit: number;
}

export function queryFrom(args: Record<string, unknown> | null | undefined): OrdersQuery {
  const limit = typeof args?.limit === "number" && Number.isInteger(args.limit) ? Math.min(Math.max(args.limit, 1), MAX_ROWS) : DEFAULT_LIMIT;
  return typeof args?.status === "string" ? { status: args.status, limit } : { limit };
}

/**
 * list_orders has no cursor: it returns the newest `limit` orders. A full page
 * below the 50-row cap means there may be more, and asking again with a bigger
 * limit returns them (newest first, so the rows already shown come first).
 */
export const mayHaveMore = (rowsReturned: number, limit: number) => rowsReturned >= limit && limit < MAX_ROWS;

export const nextQuery = (query: OrdersQuery, pageSize: number): OrdersQuery => ({ ...query, limit: Math.min(query.limit + pageSize, MAX_ROWS) });

/** Cents as a plain decimal, exactly as list_orders' text does (no currency yet). */
export const money = (cents: number) => (cents / 100).toFixed(2);
