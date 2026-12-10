import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { listCompanyMembers } from "./company";
import { getIdentity } from "./identity";
import { createOrder, MAX_ITEMS, MAX_QUANTITY, OrderRefused } from "./orders";
import {
  checkDateRange,
  COMPARISONS,
  CursorError,
  decodeCursor,
  listOrders,
  MAX_PAGE,
  MAX_RANGE_YEARS,
  MAX_ROWS,
  QUESTIONS,
  RANKED_QUESTIONS,
  readSchema,
  runComparison,
  runQuestion,
  SCHEMA_TABLES,
  type Comparison,
  type CursorPosition,
  type OrderFilters,
  type PeriodSummary,
  type Question,
  type Row,
  type SchemaResult,
} from "./sales";

// Tool names, descriptions and schemas are prompts for the model:
// they tell it when to call a tool and what to pass. Each description says
// when to use the tool and which sibling tool to use instead.
//
// From step 5 the server's business data is Stockroom's sales, in Neon. The
// sales tools (three from step 5, plus list_orders and get_sales_summary from
// step 6) are read-only, run fixed SQL (src/sales.ts) and always use
// the signed-in user's verified company. No input field takes a company, a
// user or SQL; anything else the model sends is stripped and never read.

// get_my_access returns ids and the role the server looked up, nothing secret.
const myAccessOutput = z.object({
  userId: z.string(),
  orgId: z.string(),
  role: z.enum(["admin", "member"]),
});

const listCompanyMembersOutput = z.object({
  orgId: z.string(),
  members: z.array(
    z.object({
      userId: z.string(),
      name: z.string(),
      email: z.string(),
      role: z.enum(["admin", "member"]),
      joinedAt: z.string(),
    }),
  ),
  truncated: z.boolean(),
});

// Annotations are hints for the host (Claude, ChatGPT), not rules the server
// enforces. Every tool sets all four, so no host has to assume the worst case.
// Every tool here only reads, so a host may run it without asking.
// openWorldHint is false everywhere: the tools only touch this server's own databases.
const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

// ----- Schemas for the sales tools -----

// A result row: column name to value. Values are strings (money and dates,
// exact), numbers (counts) or null. Left open ({} in JSON Schema) on purpose:
// the columns differ per question, and the `columns` field lists them.
const rowSchema = z.record(z.string(), z.unknown());

const isoDate = (bound: string) =>
  z.iso
    .date({ error: `The ${bound} date must be a calendar date written YYYY-MM-DD, for example 2025-07-01.` })
    .optional()
    .describe(
      `Optional ${bound} of the date range on the order date, inclusive, as YYYY-MM-DD. ` +
        `Leave it out for no ${bound === "start" ? "start" : "end"} limit. ` +
        `When both start and end are given, the start must not be after the end, and the range may span at most ${MAX_RANGE_YEARS} years.`,
    );

const describeSchemaInput = z.object({
  table: z
    .enum(SCHEMA_TABLES)
    .optional()
    .describe("Describe only this table or view. Leave it out to describe all of them."),
});

const describeSchemaOutput = z.object({
  tables: z.array(
    z.object({
      name: z.string(),
      kind: z.enum(["table", "view"]),
      comment: z.string(),
      rowsInYourCompany: z.number().int(),
      columns: z.array(z.object({ name: z.string(), type: z.string(), nullable: z.boolean(), comment: z.string() })),
      primaryKey: z.array(z.string()),
      uniqueKeys: z.array(z.array(z.string())),
      foreignKeys: z.array(
        z.object({
          columns: z.array(z.string()),
          references: z.object({ table: z.string(), columns: z.array(z.string()) }),
        }),
      ),
    }),
  ),
});

const answerQuestionInput = z.object({
  question: z
    .enum(QUESTIONS)
    .describe(
      "Which question to answer: " +
        "monthly_revenue (revenue and orders per month); " +
        "revenue_by_category (revenue per product category); " +
        "top_products_by_revenue and top_products_by_quantity (best-selling products); " +
        "best_customers (customers by revenue); " +
        "revenue_by_city (revenue by the customer's city on each order); " +
        "average_order_value (orders, revenue and average order value); " +
        "repeat_customers (only customers with more than one order: how many orders, first and last order); " +
        "price_changes (products sold at more than one price, and when); " +
        "unallocated_amounts (amounts from old mixed-product lines that were never split by product).",
    ),
  from: isoDate("start"),
  to: isoDate("end"),
  limit: z
    .number()
    .int({ error: "The limit must be a whole number from 1 to 20." })
    .min(1, { error: "The limit must be at least 1." })
    .max(20, { error: "The limit can be at most 20." })
    .default(5)
    .describe(
      "How many to return for the ranking questions (top_products_by_revenue, top_products_by_quantity, " +
        "best_customers), 1 to 20. Defaults to 5. Ignored by the other questions.",
    ),
});

const answerQuestionOutput = z.object({
  question: z.enum(QUESTIONS),
  from: z.string().optional(),
  to: z.string().optional(),
  limit: z.number().int().optional(),
  columns: z.array(z.string()),
  rows: z.array(rowSchema),
  truncated: z.boolean(),
  totals: z.object({ orders: z.number().int(), revenue: z.string(), unallocated: z.string() }),
  notes: z.array(z.string()),
});

// ----- list_orders and get_sales_summary (step 6) -----

// A "contains" search filter. The text is matched with ILIKE as a parameter,
// with % and _ escaped, so it can never act as SQL or as a wildcard.
const containsFilter = (what: string, description: string) =>
  z
    .string()
    .trim()
    .min(1, { error: `The ${what} filter can't be empty. Leave it out to include every ${what}.` })
    .max(100, { error: `The ${what} filter can be at most 100 characters.` })
    .optional()
    .describe(description);

const listOrdersInput = z.object({
  from: isoDate("start"),
  to: isoDate("end"),
  customer: containsFilter(
    "customer",
    'Optional. Only orders for customers whose name or email contains this text, ignoring case, for example "lakeside". ' +
      "Leave it out to include every customer.",
  ),
  product: containsFilter(
    "product",
    'Optional. Only orders with at least one item whose product name contains this text, ignoring case, for example "receipt paper". ' +
      "Leave it out to include every product.",
  ),
  limit: z
    .number()
    .int({ error: `The limit must be a whole number from 1 to ${MAX_PAGE}.` })
    .min(1, { error: "The limit must be at least 1." })
    .max(MAX_PAGE, { error: `The limit can be at most ${MAX_PAGE}.` })
    .default(20)
    .describe(`How many orders per page, 1 to ${MAX_PAGE}. Defaults to 20.`),
  cursor: z
    .string()
    .min(1, { error: "The cursor can't be empty. Leave it out for the first page." })
    .max(600, { error: "The cursor is too long to be one list_orders returned." })
    .optional()
    .describe(
      "Leave it out for the first page. For the next page, pass next_cursor from the previous result exactly as " +
        "it was, with the same from, to, customer and product.",
    ),
});

const orderRow = z.object({
  order_number: z.string(),
  order_date: z.string(),
  customer: z.string(),
  city: z.string(),
  items: z.number().int(),
  total: z.string(),
});

const listOrdersOutput = z.object({
  from: z.string().optional(),
  to: z.string().optional(),
  customer: z.string().optional(),
  product: z.string().optional(),
  limit: z.number().int(),
  orders: z.array(orderRow),
  matching_orders: z.number().int(),
  next_cursor: z.string().nullable(),
  notes: z.array(z.string()),
});

const SUMMARY_GROUPS = ["month", "product", "customer"] as const;
type SummaryGroup = (typeof SUMMARY_GROUPS)[number];

// get_sales_summary reuses answer_business_question's queries: one grouping,
// one fixed query.
const SUMMARY_QUESTION: Record<SummaryGroup, Question> = {
  month: "monthly_revenue",
  product: "top_products_by_revenue",
  customer: "best_customers",
};

const salesSummaryInput = z.object({
  group_by: z
    .enum(SUMMARY_GROUPS)
    .describe(
      "How to group the totals: month (revenue and orders per month, oldest first); " +
        "product (products by revenue, highest first); customer (customers by revenue, highest first).",
    ),
  from: isoDate("start"),
  to: isoDate("end"),
  limit: z
    .number()
    .int({ error: "The limit must be a whole number from 1 to 20." })
    .min(1, { error: "The limit must be at least 1." })
    .max(20, { error: "The limit can be at most 20." })
    .default(10)
    .describe(
      `For product and customer: how many of the top groups to return, 1 to 20. Defaults to 10. ` +
        `Ignored for month, which returns every month with sales, up to ${MAX_ROWS}.`,
    ),
});

const salesSummaryOutput = z.object({
  group_by: z.enum(SUMMARY_GROUPS),
  from: z.string().optional(),
  to: z.string().optional(),
  limit: z.number().int().optional(),
  columns: z.array(z.string()),
  rows: z.array(rowSchema),
  more_groups: z.boolean(),
  totals: z.object({ orders: z.number().int(), revenue: z.string(), unallocated: z.string() }),
  notes: z.array(z.string()),
});

// ----- create_order (step 6) -----

// The one tool that writes. It adds a new order, so it is not read-only, but it
// never changes or deletes existing data (not destructive). Calling it twice
// with the same arguments doesn't create two orders, because the second call is
// refused for the duplicate order number, but it doesn't succeed twice either,
// so it isn't marked idempotent: hosts should confirm with the user first.
const WRITE_NEW = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
};

const createOrderInput = z.object({
  order_number: z
    .string()
    .trim()
    .regex(/^[A-Z]{2,5}-\d{1,10}$/, {
      error: "The order number must be 2 to 5 capital letters, a hyphen and digits, for example SO-1043.",
    })
    .describe("The new order's number, unique in your company: capital letters, a hyphen and digits, for example SO-1043."),
  order_date: z.iso
    .date({ error: "The order date must be a calendar date written YYYY-MM-DD, for example 2025-07-01." })
    .optional()
    .describe("The order date as YYYY-MM-DD, not in the future. Leave it out for today (UTC)."),
  customer: z
    .string()
    .trim()
    .min(1, { error: "The customer can't be empty: give their email or exact name." })
    .max(254, { error: "The customer can be at most 254 characters." })
    .describe("An existing customer's email, or their exact name (as list_orders shows it). New customers can't be added here."),
  city: z
    .string()
    .trim()
    .min(1, { error: "The city can't be empty. Leave it out to reuse the customer's latest city." })
    .max(80, { error: "The city can be at most 80 characters." })
    .optional()
    .describe("The city to record on this order. Leave it out to reuse the city from the customer's latest order."),
  items: z
    .array(
      z.object({
        product: z
          .string()
          .trim()
          .min(1, { error: "Each item needs a product name." })
          .max(120, { error: "A product name can be at most 120 characters." })
          .describe("The exact product name, ignoring case."),
        quantity: z
          .number()
          .int({ error: `Each quantity must be a whole number from 1 to ${MAX_QUANTITY}.` })
          .min(1, { error: "Each quantity must be at least 1." })
          .max(MAX_QUANTITY, { error: `Each quantity can be at most ${MAX_QUANTITY}.` })
          .describe(`How many units, a whole number from 1 to ${MAX_QUANTITY}.`),
      }),
    )
    .min(1, { error: "An order needs at least one item." })
    .max(MAX_ITEMS, { error: `An order can have at most ${MAX_ITEMS} items.` })
    .refine((items) => new Set(items.map((i) => i.product.toLowerCase())).size === items.length, {
      error: "Each product may appear only once. Combine repeated products into one item with the total quantity.",
    })
    .describe(`The products and quantities, 1 to ${MAX_ITEMS} distinct products. Prices are never sent: each item gets the product's verified catalog price.`),
});

const createOrderOutput = z.object({
  order_number: z.string(),
  order_date: z.string(),
  customer: z.string(),
  city: z.string(),
  items: z.array(z.object({ product: z.string(), quantity: z.number().int(), unit_price: z.string(), line_total: z.string() })),
  total: z.string(),
});

// Today's date in UTC as YYYY-MM-DD: the latest order date create_order accepts.
function todayUtc(): string {
  return new Date().toISOString().slice(0, 10);
}

const compareDesignsInput = z.object({
  comparison: z
    .enum(COMPARISONS)
    .describe(
      "Which example to compare: " +
        "customer_city (why the spreadsheet gave Lakeside Grocers two cities); " +
        "product_price (why Thermal Receipt Paper has two prices); " +
        "revenue_by_product (what mixed-product cells do to revenue by product); " +
        "delete_anomaly (why deleting one sale could lose a customer and a product); " +
        "total_revenue (both designs give the same total).",
    ),
});

const designSide = z.object({ source: z.string(), rows: z.array(rowSchema), finding: z.string() });

const compareDesignsOutput = z.object({
  comparison: z.enum(COMPARISONS),
  flat: designSide,
  normalized: designSide,
  anomaly: z.string(),
  matches: z.boolean(),
  notes: z.array(z.string()),
});

// ----- Errors -----
// A tool error is a normal result with isError: true. The model reads the text
// and can try again, so every message says what went wrong and what to do next.
// (Invalid input never reaches these handlers: the SDK checks it against the
// schema first and returns the schema's messages as a tool error.)

function toolError(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }] };
}

// The admin-only tool's answer to a member: the tool equivalent of HTTP 403.
// It says what is missing and what to do, so the model can explain it.
function forbidden(tool: string) {
  return toolError(
    `403 Forbidden: ${tool} needs the admin role in this company, and you are a member. ` +
      "Ask a company admin to run it, or to give you the admin role.",
  );
}

// Only these fields of a database error are logged: the Postgres error code,
// the server routine that raised it and the constraint's name. The message,
// detail, hint, query text and parameters can carry row values (a customer's
// email, an order number, a price), so they never reach the logs.
export function safeErrorFields(error: unknown): { code?: string; routine?: string; constraint_name?: string } {
  const e = typeof error === "object" && error !== null ? (error as Record<string, unknown>) : {};
  const pick = (key: string) => (typeof e[key] === "string" ? (e[key] as string) : undefined);
  return { code: pick("code"), routine: pick("routine"), constraint_name: pick("constraint_name") };
}

// If Neon fails, the SDK would otherwise send the raw exception text to the
// model, which may expose internal details and gives it nothing to act on. Log
// the safe fields for us, and give the model a safe message it can act on.
function databaseError(action: string, error: unknown) {
  console.error(`Neon error while trying to ${action}:`, safeErrorFields(error));
  return toolError(
    `Couldn't ${action} because the sales database failed. Try again in a moment. ` +
      "If it keeps failing, the database migrations may not have been applied to this Neon branch.",
  );
}

const NOT_SEEDED =
  "This company has no sales data yet. A company owner or admin can copy the demo data into it with the " +
  "seed script (npm run db:seed), then ask again.";

// ----- Small helpers for the summaries -----

function columnsOf(rows: Row[]): string[] {
  return rows.length > 0 ? Object.keys(rows[0]) : [];
}

// Money arrives as exact strings like "438.00". Whole cents are exact in a
// JavaScript number at these sizes, so sums are done in cents.
function cents(value: unknown): number {
  return Math.round(Number(value) * 100);
}
function money(totalCents: number): string {
  return (totalCents / 100).toFixed(2);
}

function asTable(rows: Row[]): string {
  return JSON.stringify(rows, null, 2);
}

// The last day of the month that is `months` after a YYYY-MM month.
function monthEnd(month: string, months: number): string {
  const [year, mon] = month.split("-").map(Number);
  // Day 0 of the following month is the last day of the month we want.
  const end = new Date(Date.UTC(year, mon - 1 + months + 1, 0));
  return end.toISOString().slice(0, 10);
}

// Caveats that keep the model from over-reading an answer.
function questionNotes(question: Question, summary: PeriodSummary): string[] {
  const notes: string[] = [];
  const unallocated = cents(summary.unallocated) > 0;
  switch (question) {
    case "monthly_revenue":
      notes.push(
        `monthly_revenue covers at most ${MAX_ROWS} months per answer. A range with sales in more than ` +
          `${MAX_ROWS} months is refused with a suggested narrower range, never cut short. Months with no sales are not listed.`,
      );
      if (unallocated) notes.push(`Includes ${summary.unallocated} of unallocated revenue from mixed-product lines; per-month totals are exact.`);
      break;
    case "revenue_by_category":
      if (unallocated) {
        notes.push(
          `${summary.unallocated} came from mixed-product lines and is shown as its own row: splitting it between ` +
            "categories would be a guess, because the source never recorded per-product prices.",
        );
      }
      break;
    case "top_products_by_revenue":
      if (unallocated) {
        notes.push(
          `Excludes ${summary.unallocated} of unallocated revenue from mixed-product lines, which can't be ` +
            "assigned to one product. Ask the unallocated_amounts question to see it.",
        );
      }
      break;
    case "top_products_by_quantity":
      if (summary.unknown_items > 0) {
        notes.push(
          `${summary.unknown_items} order item(s) from mixed-product lines have no recorded quantity and are not counted.`,
        );
      }
      break;
    case "best_customers":
    case "revenue_by_city":
    case "average_order_value":
      if (unallocated) notes.push(`Includes ${summary.unallocated} of unallocated revenue; totals are exact because each unallocated amount belongs to one order.`);
      if (question === "revenue_by_city") {
        notes.push("The city is the one recorded on each order (customer_city_at_order), so a customer who moved counts in each city they ordered from.");
      }
      break;
    case "price_changes":
      notes.push("unit_price is the price at the time of sale, kept on each order item, so past sales keep their real price.");
      break;
    case "unallocated_amounts":
      notes.push("These amounts were never split between products, because the source spreadsheet recorded only one total for the line.");
      break;
    case "repeat_customers":
      notes.push("Lists only customers with more than one order in the period; customers who ordered once are left out.");
      break;
  }
  return notes;
}

// Turns one comparison's rows into findings the model can explain.
function compareFindings(
  comparison: Comparison,
  flat: Row[],
  normalized: Row[],
): { flat: string; normalized: string; anomaly: string; matches: boolean } {
  const n = (value: unknown) => Number(value ?? 0);
  switch (comparison) {
    case "customer_city": {
      const flatRows = flat.reduce((sum, r) => sum + n(r.rows), 0);
      const flatOrders = flat.reduce((sum, r) => sum + n(r.orders), 0);
      const normOrders = normalized.reduce((sum, r) => sum + n(r.orders), 0);
      const flatList = flat.map((r) => `${r.city} ${r.rows} rows`).join(", ");
      const normList = normalized.map((r) => `${r.city} ${r.orders} orders`).join(", ");
      const sameByCity =
        flat.length === normalized.length &&
        flat.every((f) => normalized.some((r) => r.city === f.city && n(r.orders) === n(f.orders)));
      return {
        flat:
          `Lakeside Grocers is typed on ${flatRows} rows with ${flat.length} different cities (${flatList}), ` +
          `across ${flatOrders} orders. Changing its city means editing every one of those rows, and missing one leaves the data disagreeing.`,
        normalized:
          normalized.length === 0
            ? "Your company has no Lakeside Grocers orders."
            : `Lakeside Grocers is one customer row. The city is recorded once per order: ${normList} (${normOrders} orders).`,
        anomaly:
          "Update anomaly: the flat table repeats the customer's city on every row, so one move touches many rows. " +
          "The normalized design keeps one customer row and stores the city as it was on each order " +
          "(orders.customer_city_at_order), so history is kept and nothing is edited in many places.",
        matches: flatOrders === normOrders && sameByCity,
      };
    }
    case "product_price": {
      const flatList = flat.map((r) => `${r.unit_price} on ${r.rows} rows (${r.first_date} to ${r.last_date})`).join("; ");
      const normList = normalized.map((r) => `${r.unit_price} on ${r.items} items (${r.first_date} to ${r.last_date})`).join("; ");
      return {
        flat: `Thermal Receipt Paper has ${flat.length} different prices: ${flatList}.`,
        normalized:
          normalized.length === 0
            ? "Your company has no Thermal Receipt Paper sales."
            : `The products table has no price column. Each order item keeps the price at the time of sale: ${normList}.`,
        anomaly:
          "Not an error but history: the price went up on 2025-07-01. One catalog price would rewrite past sales, so the " +
          "normalized design keeps unit_price on each order item, a copy on purpose.",
        matches:
          flat.length === normalized.length &&
          flat.every((f) => normalized.some((r) => r.unit_price === f.unit_price && n(r.items) === n(f.rows))),
      };
    }
    case "revenue_by_product": {
      // Real product names never contain , ; or +, so those are cells listing several products.
      const fake = flat.filter((r) => /[,;+]/.test(String(r.product)));
      const flatTotal = flat.reduce((sum, r) => sum + cents(r.revenue), 0);
      const normTotal = normalized.reduce((sum, r) => sum + cents(r.revenue), 0);
      const unallocated = normalized.find((r) => String(r.product).startsWith("Unallocated"));
      const real = normalized.length - (unallocated ? 1 : 0);
      return {
        flat:
          `Grouping the flat table by product_name gives ${flat.length} "products", but ${fake.length} of them are ` +
          `cells listing several products, worth ${money(fake.reduce((sum, r) => sum + cents(r.revenue), 0))}: ` +
          `${fake.map((r) => `"${r.product}"`).join(", ")}. That revenue can't be assigned to a real product.`,
        normalized:
          normalized.length === 0
            ? "Your company has no sales data."
            : `${real} real products with allocated revenue` +
              (unallocated ? `, plus ${unallocated.revenue} kept once as unallocated instead of guessing a split.` : "."),
        anomaly:
          "First normal form is broken when one cell holds several values: the flat design invents products that don't " +
          "exist and hides which real products sold. The normalized design has one row per item and keeps the unsplit totals separately.",
        matches: flatTotal === normTotal,
      };
    }
    case "delete_anomaly": {
      const rowsList = flat.map((r) => `row ${r.row_no}`).join(", ");
      const customer = normalized.find((r) => r.kind === "customer");
      const product = normalized.find((r) => r.kind === "product");
      return {
        flat:
          `Hilltop Pharmacy and the Cold-Chain Temperature Logger appear only on ${flat.length} row(s) (${rowsList}). ` +
          "Deleting that sale would also delete the only record of the customer and of the product, and neither " +
          "could be recorded before it had a sale (an insert anomaly).",
        normalized:
          customer && product
            ? `Hilltop Pharmacy is its own customer row (${customer.linked_rows} order) and the logger its own product ` +
              `row (${product.linked_rows} order item). Removing the sale would leave both records in place.`
            : "Your company has no Hilltop Pharmacy customer or Cold-Chain Temperature Logger product.",
        anomaly:
          "Delete and insert anomalies: in the flat design, facts about different things (a customer, a product, a sale) " +
          "share one row, so they can only exist together. The normalized design gives each its own table.",
        matches: Boolean(customer && product),
      };
    }
    case "total_revenue": {
      const f = flat[0] ?? { rows: 0, total: "0.00" };
      const r = normalized[0] ?? { rows: 0, total: "0.00" };
      return {
        flat: `The flat table has ${f.rows} rows totalling ${f.total}.`,
        normalized: `sales_amounts has ${r.rows} amounts totalling ${r.total} for your company.`,
        anomaly:
          "No anomaly: this checks that normalizing lost or duplicated no money. A company seeded from the demo data " +
          "should match the flat table exactly.",
        matches: cents(f.total) === cents(r.total),
      };
    }
  }
}

// The text half of a list_orders page. Some clients (Claude and ChatGPT among
// them) hand the model only the text content, not structuredContent, so the
// cursor for the next page must be in the text too, or the model cannot ask
// for page 2. The cursor carries only a position and the filters, never the
// company (see encodeCursor), so it is safe to show.
export function ordersPageText(
  orders: { order_number: string; order_date: string; customer: string; city: string; items: number; total: string }[],
  matching: number,
  nextCursor: string | null,
  isLaterPage: boolean,
): { text: string; notes: string[] } {
  const notes: string[] = [];
  if (matching === 0) notes.push("No orders match these filters. Try a wider date range or a shorter search text.");
  if (nextCursor) {
    notes.push(
      `More orders match (${matching} in all). Call list_orders again with the same filters and ` +
        "cursor set to next_cursor to see the next page.",
    );
  }
  const heading = isLaterPage
    ? `Next ${orders.length} of ${matching} matching order(s).`
    : `${orders.length} of ${matching} matching order(s), newest first.`;
  const lines = orders.map(
    (o) => `- ${o.order_number} ${o.order_date} ${o.customer} (${o.city}): ${o.items} item(s), total ${o.total}`,
  );
  const cursorLine = `next_cursor: ${nextCursor ?? "null (this is the last page)"}`;
  return { text: [heading, ...notes.map((n) => `Note: ${n}`), ...lines, cursorLine].join("\n"), notes };
}

export function registerTools(server: McpServer): void {
  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales database",
      description:
        "Describes Stockroom's sales database: each table's columns, types, primary, unique and foreign keys, " +
        "comments, and how many rows your company has in each. Use it when the user asks how the data is organised, " +
        "what a table or column means, or wants the normalized (3NF) design explained. It returns structure, not sales " +
        "figures: for figures use answer_business_question, and to contrast with the old spreadsheet use compare_designs.",
      inputSchema: describeSchemaInput,
      outputSchema: describeSchemaOutput,
      annotations: READ_ONLY,
    },
    async ({ table }, ctx) => {
      // The company comes from the verified token, never from the arguments.
      const { orgId } = getIdentity(ctx);
      let result: SchemaResult;
      try {
        result = await readSchema(orgId);
      } catch (error) {
        return databaseError("describe the schema", error);
      }
      // readSchema checks that every allowlisted object exists before it counts
      // rows, so missing migrations get this message, not a generic database error.
      if (!result.ok) {
        return toolError(
          `This Neon branch is missing ${result.missing.join(", ")}. The migrations haven't all been applied here. ` +
            "First check which ones are pending, then apply them: on the dev branch run npm run db:status, " +
            "then npm run db:migrate; on the stable step-06 branch run npm run db:status:stable, " +
            "then npm run db:migrate:stable.",
        );
      }
      const schema = result;
      const wanted = table ? [table] : [...SCHEMA_TABLES];
      const tables = wanted.map((name) => {
        const object = schema.objects.find((o) => o.table_name === name)!;
        const keys = schema.constraints.filter((c) => c.table_name === name);
        return {
          name,
          kind: object.kind === "view" ? ("view" as const) : ("table" as const),
          comment: String(object.comment ?? ""),
          rowsInYourCompany: Number(schema.counts[name] ?? 0),
          columns: schema.columns
            .filter((c) => c.table_name === name)
            .map((c) => ({
              name: String(c.column_name),
              type: String(c.data_type),
              nullable: Boolean(c.nullable),
              comment: String(c.comment ?? ""),
            })),
          primaryKey: (keys.find((k) => k.type === "p")?.columns as string[] | undefined) ?? [],
          uniqueKeys: keys.filter((k) => k.type === "u").map((k) => k.columns as string[]),
          foreignKeys: keys
            .filter((k) => k.type === "f")
            .map((k) => ({
              columns: k.columns as string[],
              references: { table: String(k.ref_table), columns: k.ref_columns as string[] },
            })),
        };
      });
      const lines = tables.map((t) => {
        const fks = t.foreignKeys.map((f) => `(${f.columns.join(", ")}) -> ${f.references.table}`).join("; ");
        return (
          `- ${t.name} (${t.kind}, ${t.rowsInYourCompany} rows in your company): ` +
          `${t.columns.map((c) => c.name).join(", ")}` +
          (t.primaryKey.length ? `. Primary key (${t.primaryKey.join(", ")})` : "") +
          (fks ? `. Foreign keys ${fks}` : "") +
          "."
        );
      });
      return {
        content: [{ type: "text", text: `${tables.length} table(s) in the sales database:\n${lines.join("\n")}` }],
        structuredContent: { tables },
      };
    },
  );

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a sales question",
      description:
        "Answers one of ten fixed business questions about your company's sales, such as monthly revenue, top " +
        `products or best customers, optionally for a date range of at most ${MAX_RANGE_YEARS} years. ` +
        "Use it whenever the user asks for sales figures: " +
        "pick the closest question from the list, because it cannot run custom queries. Revenue includes amounts from " +
        "old mixed-product lines that were never split by product; answers by product or category report that amount " +
        "separately instead of guessing a split. Read the notes in the result before explaining the numbers. " +
        "For how the data is structured, use describe_schema.",
      inputSchema: answerQuestionInput,
      outputSchema: answerQuestionOutput,
      annotations: READ_ONLY,
    },
    async ({ question, from, to, limit }, ctx) => {
      // The company comes from the verified token, never from the arguments.
      const { orgId } = getIdentity(ctx);
      // Real YYYY-MM-DD dates, start not after end, at most MAX_RANGE_YEARS years
      // (rules in src/sales.ts). Refused here, before any query runs.
      const rangeProblem = checkDateRange(from ?? null, to ?? null);
      if (rangeProblem) return toolError(rangeProblem);
      const ranked = RANKED_QUESTIONS.includes(question);
      let result: Awaited<ReturnType<typeof runQuestion>>;
      try {
        result = await runQuestion(question, { orgId, from: from ?? null, to: to ?? null, limit });
      } catch (error) {
        return databaseError(`answer ${question}`, error);
      }
      const { rows, summary } = result;
      const totals = { orders: summary.orders, revenue: summary.revenue, unallocated: summary.unallocated };
      const echo = { question, ...(from && { from }), ...(to && { to }), ...(ranked && { limit }) };
      const period = from || to ? ` from ${from ?? "the first order"} to ${to ?? "the last order"}` : "";

      if (summary.all_orders === 0) {
        return {
          content: [{ type: "text", text: NOT_SEEDED }],
          structuredContent: { ...echo, columns: [], rows: [], truncated: false, totals, notes: [NOT_SEEDED] },
        };
      }

      // A partial time series would mislead, so monthly_revenue never cuts the
      // list: it refuses and suggests a range that fits.
      if (question === "monthly_revenue" && rows.length > MAX_ROWS) {
        const first = String(rows[0].month);
        return toolError(
          `Your company has sales in more than ${MAX_ROWS} months${period}, and monthly_revenue returns at most ` +
            `${MAX_ROWS} months per answer. Nothing was returned rather than a cut-off list. Ask again with a narrower ` +
            `range, for example from ${first}-01 to ${monthEnd(first, MAX_ROWS - 1)}, then continue from the next month.`,
        );
      }

      // Other list answers show the first MAX_ROWS rows and say plainly that more exist.
      const truncated = rows.length > MAX_ROWS;
      const shown = rows.slice(0, MAX_ROWS);
      const notes = questionNotes(question, summary);
      if (summary.orders === 0) notes.unshift(`No orders${period}.`);
      if (truncated) notes.unshift(`Showing the first ${MAX_ROWS} rows; more exist. Narrow the date range to see the rest.`);

      const heading = `${question}${period}: ${shown.length} row(s); ${summary.orders} orders, revenue ${summary.revenue}.`;
      return {
        content: [{ type: "text", text: `${heading}\n${notes.map((n) => `Note: ${n}`).join("\n")}\n${asTable(shown)}` }],
        structuredContent: { ...echo, columns: columnsOf(shown), rows: shown, truncated, totals, notes },
      };
    },
  );

  server.registerTool(
    "list_orders",
    {
      title: "List orders",
      description:
        "Lists your company's individual orders, newest first, one page at a time: order number, date, customer, " +
        "city, number of items and total. Filters by date range, customer (part of a name or email) and product " +
        "(orders containing a matching item). Use it when the user wants to see, find or browse orders. When " +
        "next_cursor is not null, more orders match: call again with the same filters and cursor set to next_cursor. " +
        "For totals by month, product or customer use get_sales_summary; for other figures use answer_business_question.",
      inputSchema: listOrdersInput,
      outputSchema: listOrdersOutput,
      annotations: READ_ONLY,
    },
    async ({ from, to, customer, product, limit, cursor }, ctx) => {
      // The company comes from the verified token, never from the arguments.
      const { orgId } = getIdentity(ctx);
      const rangeProblem = checkDateRange(from ?? null, to ?? null);
      if (rangeProblem) return toolError(rangeProblem);
      const filters: OrderFilters = {
        from: from ?? null,
        to: to ?? null,
        customer: customer ?? null,
        product: product ?? null,
      };
      // A bad cursor is refused here, before any query runs.
      let after: CursorPosition | null = null;
      if (cursor !== undefined) {
        try {
          after = decodeCursor(cursor, filters);
        } catch (error) {
          if (error instanceof CursorError) return toolError(error.message);
          throw error;
        }
      }
      let page: Awaited<ReturnType<typeof listOrders>>;
      try {
        page = await listOrders(orgId, filters, limit, after);
      } catch (error) {
        return databaseError("list orders", error);
      }
      const echo = {
        ...(from && { from }),
        ...(to && { to }),
        ...(customer && { customer }),
        ...(product && { product }),
        limit,
      };
      if (page.allOrders === 0) {
        return {
          content: [{ type: "text", text: NOT_SEEDED }],
          structuredContent: { ...echo, orders: [], matching_orders: 0, next_cursor: null, notes: [NOT_SEEDED] },
        };
      }
      const orders = page.rows.map((r) => ({
        order_number: String(r.order_number),
        order_date: String(r.order_date),
        customer: String(r.customer),
        city: String(r.city),
        items: Number(r.items),
        total: String(r.total),
      }));
      const { text, notes } = ordersPageText(orders, page.matching, page.nextCursor, after !== null);
      return {
        content: [{ type: "text", text }],
        structuredContent: { ...echo, orders, matching_orders: page.matching, next_cursor: page.nextCursor, notes },
      };
    },
  );

  server.registerTool(
    "get_sales_summary",
    {
      title: "Summarize sales by month, product or customer",
      description:
        "Totals your company's sales grouped by month, product or customer, optionally for a date range of at most " +
        `${MAX_RANGE_YEARS} years: revenue and orders per month, or the top products or customers by revenue. ` +
        "Use it for an overview or trend. Product totals leave out amounts from old mixed-product lines that were " +
        "never split by product; the notes say how much. For individual orders use list_orders; for other figures " +
        "(categories, cities, repeat customers, price changes) use answer_business_question.",
      inputSchema: salesSummaryInput,
      outputSchema: salesSummaryOutput,
      annotations: READ_ONLY,
    },
    async ({ group_by, from, to, limit }, ctx) => {
      // The company comes from the verified token, never from the arguments.
      const { orgId } = getIdentity(ctx);
      const rangeProblem = checkDateRange(from ?? null, to ?? null);
      if (rangeProblem) return toolError(rangeProblem);
      const question = SUMMARY_QUESTION[group_by];
      const ranked = group_by !== "month";
      let result: Awaited<ReturnType<typeof runQuestion>>;
      try {
        // Ranked groupings ask for one extra row, to say whether more groups exist.
        result = await runQuestion(question, { orgId, from: from ?? null, to: to ?? null, limit: limit + 1 });
      } catch (error) {
        return databaseError(`summarize sales by ${group_by}`, error);
      }
      const { rows, summary } = result;
      const totals = { orders: summary.orders, revenue: summary.revenue, unallocated: summary.unallocated };
      const echo = { group_by, ...(from && { from }), ...(to && { to }), ...(ranked && { limit }) };
      const period = from || to ? ` from ${from ?? "the first order"} to ${to ?? "the last order"}` : "";

      if (summary.all_orders === 0) {
        return {
          content: [{ type: "text", text: NOT_SEEDED }],
          structuredContent: { ...echo, columns: [], rows: [], more_groups: false, totals, notes: [NOT_SEEDED] },
        };
      }
      // As in answer_business_question, a time series is never cut short.
      if (!ranked && rows.length > MAX_ROWS) {
        const first = String(rows[0].month);
        return toolError(
          `Your company has sales in more than ${MAX_ROWS} months${period}, and a monthly summary returns at most ` +
            `${MAX_ROWS} months. Nothing was returned rather than a cut-off list. Ask again with a narrower range, ` +
            `for example from ${first}-01 to ${monthEnd(first, MAX_ROWS - 1)}, then continue from the next month.`,
        );
      }
      const more = ranked && rows.length > limit;
      const shown = ranked ? rows.slice(0, limit) : rows;
      const notes = questionNotes(question, summary);
      if (summary.orders === 0) notes.unshift(`No orders${period}.`);
      if (more) {
        notes.unshift(
          `Showing the top ${limit} ${group_by}s by revenue; more exist. Ask with a higher limit (at most 20) or a narrower range.`,
        );
      }
      const heading = `Sales by ${group_by}${period}: ${shown.length} row(s); ${summary.orders} orders, revenue ${summary.revenue}.`;
      return {
        content: [{ type: "text", text: `${heading}\n${notes.map((n) => `Note: ${n}`).join("\n")}\n${asTable(shown)}` }],
        structuredContent: { ...echo, columns: columnsOf(shown), rows: shown, more_groups: more, totals, notes },
      };
    },
  );

  server.registerTool(
    "create_order",
    {
      title: "Create an order",
      description:
        "Creates one new order for an existing customer in your company, with its items, in a single transaction: " +
        "either the whole order is saved or nothing is. Each item gets the product's verified catalog price; prices " +
        "are never sent. Use it only when the user clearly asks to record a new order, and confirm the order number, " +
        "customer, products and quantities with them first, because every successful call adds an order. It refuses, " +
        "saving nothing, if the order number is already used, the customer or a product isn't found, or a product has " +
        "no verified price; read the error, fix the input or ask the user, and try again. It can't change or delete " +
        "orders. To check existing orders use list_orders.",
      inputSchema: createOrderInput,
      outputSchema: createOrderOutput,
      annotations: WRITE_NEW,
    },
    async ({ order_number, order_date, customer, city, items }, ctx) => {
      // The company comes from the verified token, never from the arguments.
      // Any member of the company may record orders.
      const { orgId } = getIdentity(ctx);
      const today = todayUtc();
      const date = order_date ?? today;
      if (date > today) {
        return toolError(`The order date ${date} is in the future. Use today (${today}) or an earlier date. Nothing was saved.`);
      }
      if (date < "2000-01-01") {
        return toolError(`The order date ${date} is too far in the past. Use a date from 2000-01-01 on. Nothing was saved.`);
      }
      let created: Awaited<ReturnType<typeof createOrder>>;
      try {
        created = await createOrder(orgId, { orderNumber: order_number, orderDate: date, customer, city: city ?? null, items });
      } catch (error) {
        if (error instanceof OrderRefused) return toolError(error.message);
        return databaseError("create the order (nothing was saved)", error);
      }
      const lines = created.items.map((i) => `- ${i.quantity} x ${i.product} at ${i.unit_price} = ${i.line_total}`);
      return {
        content: [
          {
            type: "text",
            text:
              `Created order ${created.order_number} on ${created.order_date} for ${created.customer} (${created.city}), ` +
              `${created.items.length} item(s), total ${created.total}:\n${lines.join("\n")}`,
          },
        ],
        structuredContent: created,
      };
    },
  );

  server.registerTool(
    "compare_designs",
    {
      title: "Compare the flat spreadsheet with the normalized design",
      description:
        "Compares the old flat sales spreadsheet (staging.flat_sales, shared sample data) with your company's " +
        "normalized tables for one teaching example, and explains the anomaly the flat design causes. Use it when the " +
        "user asks why the data was normalized, why a customer had two cities, why a price changed, or why some revenue " +
        "is not assigned to a product. It is a teaching tool, not a sales report: for figures use answer_business_question.",
      inputSchema: compareDesignsInput,
      outputSchema: compareDesignsOutput,
      annotations: READ_ONLY,
    },
    async ({ comparison }, ctx) => {
      // The normalized side uses the verified company only. The flat side is the
      // shared sample spreadsheet, which belongs to no company.
      const { orgId } = getIdentity(ctx);
      let result: Awaited<ReturnType<typeof runComparison>>;
      try {
        result = await runComparison(comparison, orgId);
      } catch (error) {
        return databaseError(`compare the designs (${comparison})`, error);
      }
      const findings = compareFindings(comparison, result.flat, result.normalized);
      const notes = [
        "The flat side is staging.flat_sales: shared synthetic sample data from migration 0001, the same for every " +
          "company, with no company's data in it. The normalized side reads only your company's rows.",
      ];
      if (result.normalized.length === 0) {
        notes.push("Your company has no matching rows. If it hasn't been seeded from the demo data, the two sides can't match.");
      }
      const structured = {
        comparison,
        flat: { source: "staging.flat_sales (shared sample data)", rows: result.flat, finding: findings.flat },
        normalized: { source: "public tables (your company only)", rows: result.normalized, finding: findings.normalized },
        anomaly: findings.anomaly,
        matches: findings.matches,
        notes,
      };
      const text = [
        `Flat design: ${findings.flat}`,
        `Normalized design: ${findings.normalized}`,
        `Why it matters: ${findings.anomaly}`,
        `The two sides ${findings.matches ? "agree" : "do not agree"}.`,
        ...notes.map((n) => `Note: ${n}`),
      ].join("\n");
      return { content: [{ type: "text", text }], structuredContent: structured };
    },
  );

  server.registerTool(
    "get_my_access",
    {
      title: "Show my sign-in and role",
      description:
        "Returns who the user is signed in as for this connection: their user id, the company they connected " +
        "for, and their current role in it ('admin' or 'member'). Use it when the user asks which account or " +
        "company they are using, or what they are allowed to do. It takes no input.",
      inputSchema: z.object({}),
      outputSchema: myAccessOutput,
      annotations: READ_ONLY,
    },
    async (_args, ctx) => {
      // Everything here comes from the verified token and a fresh D1 lookup
      // (see src/identity.ts), never from what the model sends.
      const { userId, orgId, role } = getIdentity(ctx);
      return {
        content: [
          { type: "text", text: `Signed in as user ${userId}, for company ${orgId}, with the ${role} role.` },
        ],
        structuredContent: { userId, orgId, role },
      };
    },
  );

  server.registerTool(
    "list_company_members",
    {
      title: "List company members (admins only)",
      description:
        "Admins only. Returns the people in the user's current company: name, email, role ('admin' or 'member') " +
        "and when they joined. Use it when an admin asks who is in their company or who has which role. " +
        "A member who calls it gets a 403 error: tell them to ask a company admin. It takes no input.",
      inputSchema: z.object({}),
      outputSchema: listCompanyMembersOutput,
      annotations: READ_ONLY,
    },
    async (_args, ctx) => {
      // The role was looked up in D1 for this request, so a demoted admin is
      // refused at once. The company is the one from the token, never an argument.
      const { orgId, role } = getIdentity(ctx);
      if (role !== "admin") return forbidden("list_company_members");
      let result: Awaited<ReturnType<typeof listCompanyMembers>>;
      try {
        result = await listCompanyMembers(orgId);
      } catch (error) {
        console.error("D1 error while listing company members:", safeErrorFields(error));
        return toolError("Couldn't list the company's members because the database failed. Try again in a moment.");
      }
      const cut = result.truncated ? ` Only the first ${result.members.length} are shown.` : "";
      const lines = result.members.map((m) => `- ${m.name} <${m.email}>: ${m.role}`);
      return {
        content: [
          { type: "text", text: `${result.members.length} member(s) in this company.${cut}\n${lines.join("\n")}` },
        ],
        structuredContent: { orgId, ...result },
      };
    },
  );
}
