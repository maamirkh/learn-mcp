// Reading sales_summary results in the widget, and the chart arithmetic.
// Pure functions, no React, so the rules are easy to test.
import { toolResultText, type ToolResult } from "../shared/host";

export const STATUSES = ["pending", "paid", "shipped", "cancelled"] as const;
export type Status = (typeof STATUSES)[number];

/** structuredContent.summary, as sales_summary returns it. */
export interface SalesSummary {
  from: string | null;
  to: string | null;
  /** Orders that are not cancelled. */
  orderCount: number;
  /** Revenue of orders that are not cancelled, in cents. */
  revenueCents: number;
  cancelledCount: number;
  byStatus: Record<Status, number>;
  /** At most three, by revenue. */
  topProducts: { sku: string; product: string; quantity: number; revenueCents: number }[];
}

export type ReadResult = { kind: "summary"; summary: SalesSummary } | { kind: "error"; message: string } | { kind: "text"; text: string };

const isCount = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
const isDateOrNull = (v: unknown) => v === null || typeof v === "string";

function summaryFrom(value: unknown): SalesSummary | null {
  if (typeof value !== "object" || value === null) return null;
  const s = (value as { summary?: unknown }).summary as Record<string, unknown> | undefined;
  if (typeof s !== "object" || s === null) return null;
  const byStatus = s.byStatus as Record<string, unknown> | undefined;
  const top = s.topProducts;
  if (!isDateOrNull(s.from) || !isDateOrNull(s.to) || !isCount(s.orderCount) || !isCount(s.revenueCents) || !isCount(s.cancelledCount)) return null;
  if (typeof byStatus !== "object" || byStatus === null || !STATUSES.every((k) => isCount(byStatus[k]))) return null;
  if (!Array.isArray(top)) return null;
  for (const p of top as Record<string, unknown>[]) {
    if (typeof p !== "object" || p === null || typeof p.sku !== "string" || typeof p.product !== "string" || !isCount(p.quantity) || !isCount(p.revenueCents)) return null;
  }
  return s as unknown as SalesSummary;
}

/** structuredContent first; then JSON in the text; then the text as it is. */
export function readSummaryResult(result: ToolResult): ReadResult {
  const text = toolResultText(result);
  if (result.isError) return { kind: "error", message: text ?? "The tool reported an error." };
  const structured = summaryFrom(result.structuredContent);
  if (structured) return { kind: "summary", summary: structured };
  if (text !== null) {
    try {
      const parsed = summaryFrom(JSON.parse(text));
      if (parsed) return { kind: "summary", summary: parsed };
    } catch {
      // Not JSON: sales_summary's normal text.
    }
    return { kind: "text", text };
  }
  return { kind: "error", message: "The tool returned no summary the chart can read." };
}

/** The same test the tool uses before it says "No sales data". */
export const isEmpty = (s: SalesSummary) => s.orderCount === 0 && s.cancelledCount === 0;

/** Cents as a plain decimal, exactly as sales_summary's text does (no currency yet). */
export const money = (cents: number) => (cents / 100).toFixed(2);

/**
 * A bar's share of the longest bar, 0 to 1. Safe for empty data, a single
 * value and zeros: never NaN or Infinity.
 */
export function share(value: number, max: number): number {
  if (!Number.isFinite(value) || !Number.isFinite(max) || max <= 0 || value <= 0) return 0;
  return Math.min(value / max, 1);
}

export const maxOf = (values: number[]) => values.reduce((m, v) => (Number.isFinite(v) && v > m ? v : m), 0);

/** The date filter sales_summary accepts: from and to, YYYY-MM-DD, inclusive. */
export interface SummaryQuery {
  from?: string;
  to?: string;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export function queryFrom(args: Record<string, unknown> | null | undefined): SummaryQuery {
  const q: SummaryQuery = {};
  if (typeof args?.from === "string" && ISO_DATE.test(args.from)) q.from = args.from;
  if (typeof args?.to === "string" && ISO_DATE.test(args.to)) q.to = args.to;
  return q;
}

/** A problem with a date range the user typed, or null when the tool will accept it. */
export function rangeProblem(from: string, to: string): string | null {
  if (from && !ISO_DATE.test(from)) return "Use the date format YYYY-MM-DD.";
  if (to && !ISO_DATE.test(to)) return "Use the date format YYYY-MM-DD.";
  if (from && to && from > to) return "The start date must be on or before the end date.";
  return null;
}

/** The range in words, as the tool's text puts it. */
export function rangeLabel(from: string | null, to: string | null): string {
  return from || to ? `from ${from ?? "the start"} to ${to ?? "today"}` : "all time";
}

/** SVG text does not wrap, so long names are shortened (the table shows them in full). */
export function shorten(label: string, max = 22): string {
  const chars = Array.from(label);
  return chars.length <= max ? label : `${chars.slice(0, max - 1).join("")}…`;
}
