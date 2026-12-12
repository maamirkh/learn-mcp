// The order form's rules, as pure functions: reading open_order_form's result,
// checking a draft with the same limits create_order uses, the estimated
// total, the create_order arguments, and reading the created order back.
import { toolResultText, type ToolResult } from "../shared/host";

// The same limits as create_order (src/data/sales-writer.ts and its schema).
export const ORDER_NUMBER_SHAPE = /^[A-Za-z0-9-]{1,32}$/;
export const MAX_ORDER_LINES = 50;
export const MAX_LINE_QUANTITY = 10_000;
export const STATUSES = ["pending", "paid"] as const;
export type NewStatus = (typeof STATUSES)[number];

export interface Customer {
  id: string;
  name: string;
}
export interface Product {
  sku: string;
  name: string;
  priceCents: number;
}

/** open_order_form's structuredContent. */
export interface FormOptions {
  canCreateOrders: boolean;
  customers: Customer[];
  products: Product[];
  customersTruncated: boolean;
  productsTruncated: boolean;
}

export type ReadOptions = { kind: "options"; options: FormOptions } | { kind: "error"; message: string } | { kind: "text"; text: string };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

function optionsFrom(v: unknown): FormOptions | null {
  if (!isObj(v) || typeof v.canCreateOrders !== "boolean" || !Array.isArray(v.customers) || !Array.isArray(v.products)) return null;
  if (!v.customers.every((c) => isObj(c) && typeof c.id === "string" && typeof c.name === "string")) return null;
  if (!v.products.every((p) => isObj(p) && typeof p.sku === "string" && typeof p.name === "string" && typeof p.priceCents === "number" && Number.isFinite(p.priceCents))) return null;
  return {
    canCreateOrders: v.canCreateOrders,
    customers: v.customers as Customer[],
    products: v.products as Product[],
    customersTruncated: v.customersTruncated === true,
    productsTruncated: v.productsTruncated === true,
  };
}

/** structuredContent first; then JSON in the text; then the text as it is. */
export function readOptionsResult(result: ToolResult): ReadOptions {
  const text = toolResultText(result);
  if (result.isError) return { kind: "error", message: text ?? "The tool reported an error." };
  const structured = optionsFrom(result.structuredContent);
  if (structured) return { kind: "options", options: structured };
  if (text !== null) {
    try {
      const parsed = optionsFrom(JSON.parse(text));
      if (parsed) return { kind: "options", options: parsed };
    } catch {
      // Not JSON: the tool's text for clients without screens.
    }
    return { kind: "text", text };
  }
  return { kind: "error", message: "The tool returned nothing the form can use." };
}

export interface DraftLine {
  /** A stable key for React; not sent anywhere. */
  key: number;
  sku: string;
  /** Kept as typed, so an empty or half-typed box is not lost. */
  quantity: string;
}

export interface Draft {
  orderNumber: string;
  customerId: string;
  status: NewStatus;
  lines: DraftLine[];
}

const two = (n: number) => String(n).padStart(2, "0");

/** A likely-new order number: SO- plus the date and time to the second, e.g. SO-20261211-143205, so "Create another" right after a create suggests a new one. */
export function suggestOrderNumber(now: Date): string {
  return `SO-${now.getFullYear()}${two(now.getMonth() + 1)}${two(now.getDate())}-${two(now.getHours())}${two(now.getMinutes())}${two(now.getSeconds())}`;
}

export const newDraft = (now: Date, key = 1): Draft => ({ orderNumber: suggestOrderNumber(now), customerId: "", status: "pending", lines: [{ key, sku: "", quantity: "1" }] });

export interface DraftErrors {
  orderNumber?: string;
  customer?: string;
  lines?: string;
  /** Per line, by its key. */
  line: Record<number, { sku?: string; quantity?: string }>;
}

export const hasErrors = (e: DraftErrors) => Boolean(e.orderNumber || e.customer || e.lines || Object.keys(e.line).length > 0);

export function validate(draft: Draft, options: FormOptions): DraftErrors {
  const errors: DraftErrors = { line: {} };
  if (!ORDER_NUMBER_SHAPE.test(draft.orderNumber)) errors.orderNumber = "Order numbers use letters, digits and dashes, up to 32 characters.";
  if (!options.customers.some((c) => c.id === draft.customerId)) errors.customer = "Choose a customer.";
  if (draft.lines.length === 0) errors.lines = "An order needs at least one line.";
  if (draft.lines.length > MAX_ORDER_LINES) errors.lines = `An order can have at most ${MAX_ORDER_LINES} lines.`;
  const seen = new Set<string>();
  for (const l of draft.lines) {
    const e: { sku?: string; quantity?: string } = {};
    if (!options.products.some((p) => p.sku === l.sku)) e.sku = "Choose a product.";
    else if (seen.has(l.sku)) e.sku = "This product is already on another line.";
    seen.add(l.sku);
    const q = Number(l.quantity);
    if (!/^\d+$/.test(l.quantity.trim()) || !Number.isInteger(q) || q < 1 || q > MAX_LINE_QUANTITY) e.quantity = `Enter a whole number from 1 to ${MAX_LINE_QUANTITY}.`;
    if (e.sku || e.quantity) errors.line[l.key] = e;
  }
  return errors;
}

/** The estimated total in cents, from the listed prices, for the lines that are filled in. */
export function estimateCents(draft: Draft, products: Product[]): number {
  const price = new Map(products.map((p) => [p.sku, p.priceCents]));
  let total = 0;
  for (const l of draft.lines) {
    const q = Number(l.quantity);
    const p = price.get(l.sku);
    if (p !== undefined && Number.isInteger(q) && q >= 1 && q <= MAX_LINE_QUANTITY) total += p * q;
  }
  return total;
}

/** Exactly what create_order takes: no prices, no company, no user. */
export interface CreateOrderArgs {
  order_number: string;
  customer_id: string;
  status: NewStatus;
  items: { sku: string; quantity: number }[];
}

export const toArguments = (draft: Draft): CreateOrderArgs => ({
  order_number: draft.orderNumber.trim(),
  customer_id: draft.customerId,
  status: draft.status,
  items: draft.lines.map((l) => ({ sku: l.sku, quantity: Number(l.quantity) })),
});

/** create_order's structuredContent.order, the fields the form shows. */
export interface CreatedOrder {
  orderNumber: string;
  status: string;
  customer: string;
  totalCents: number;
  items: { lineNo: number; sku: string; product: string; quantity: number; unitPriceCents: number; lineTotalCents: number }[];
}

export type ReadCreated = { kind: "created"; order: CreatedOrder } | { kind: "error"; message: string };

export function readCreateResult(result: ToolResult): ReadCreated {
  const text = toolResultText(result);
  if (result.isError) return { kind: "error", message: text ?? "The order was not created." };
  const o = isObj(result.structuredContent) ? result.structuredContent.order : undefined;
  if (isObj(o) && typeof o.orderNumber === "string" && typeof o.totalCents === "number" && Array.isArray(o.items)) return { kind: "created", order: o as unknown as CreatedOrder };
  // Created, but without the details: say so with the tool's own words.
  return { kind: "error", message: text ?? "The server's answer could not be read. Check list_orders before trying again." };
}

/** Cents as a plain decimal, as the tools write it (no currency yet). */
export const money = (cents: number) => (cents / 100).toFixed(2);
