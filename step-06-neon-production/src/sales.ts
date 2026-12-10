import type postgres from "postgres";
import { z } from "zod";
import { forTenant } from "./db";

// All the SQL behind the three read-only sales tools lives here, so it can be
// reviewed in one place. The rules every query follows:
//
//   * Fixed SQL. Each query is a tagged template, sql`... ${value} ...`, so every
//     value travels as a parameter. Nothing the model writes ever becomes SQL,
//     and no table or column name comes from input.
//   * The company is always `orgId`, taken by the caller from the verified
//     identity (getIdentity), never from tool input. Every query over business
//     rows filters on it, and every join matches org_id on both sides, mirroring
//     the composite keys from migration 0004.
//   * Each tool call runs in a read-only transaction, so even a mistaken write
//     would be refused by Postgres itself.
//   * Money and dates are cast to text in SQL: Postgres numeric arrives as an
//     exact string ("24595.75"), never a rounded float.
//
// Two documented exceptions read no company's rows:
//   * describe_schema's catalog queries read Postgres metadata (column names,
//     keys, comments) for a fixed allowlist of tables. Its row counts are scoped.
//   * compare_designs reads staging.flat_sales, the shared synthetic sample
//     spreadsheet from migration 0001. It has no org_id and holds no company's data.

/** One result row as Postgres returns it: column name to value (text, number, boolean, array or null). */
export type Row = Record<string, unknown>;

// The most rows a list-style answer returns. Queries ask for one more, so the
// tool can tell "exactly 50" from "more than 50" and say so instead of
// silently cutting the list.
export const MAX_ROWS = 50;

// The transaction handle every query is built on.
type Sql = postgres.TransactionSql;
// One fixed query, built but not yet sent, so several can share a transaction.
type Query = postgres.PendingQuery<postgres.Row[]>;

// Runs a fixed set of queries in one read-only transaction for one company and
// returns each query's rows, in order. forTenant (src/db.ts) sets app.tenant_id
// to `orgId` for this transaction only, so row-level security applies to every
// query here, and the queries' own org_id filters are a second guard. `orgId`
// always comes from the caller's verified identity, never from tool input.
async function readOnly(orgId: string, build: (sql: Sql) => Query[]): Promise<Row[][]> {
  return forTenant(orgId, "read only", async (tx) => (await Promise.all(build(tx))) as unknown as Row[][]);
}

// ---------------------------------------------------------------- describe_schema

// The only objects describe_schema shows. staging, schema_migrations and other
// schemas are never described.
export const SCHEMA_TABLES = [
  "categories",
  "customers",
  "products",
  "orders",
  "order_items",
  "unallocated_amounts",
  "sales_amounts",
] as const;
export type SchemaTable = (typeof SCHEMA_TABLES)[number];

export type SchemaRows = {
  objects: Row[];
  columns: Row[];
  constraints: Row[];
  counts: Row;
};

/**
 * Either the schema, or the allowlisted objects missing from this Neon branch
 * (the migrations haven't all been applied), so the tool can say so plainly.
 */
export type SchemaResult = ({ ok: true } & SchemaRows) | { ok: false; missing: SchemaTable[] };

export async function readSchema(orgId: string): Promise<SchemaResult> {
  const names = [...SCHEMA_TABLES];
  // First check that every allowlisted object exists. The row counts below
  // name all of them, and on a branch with missing migrations a count over a
  // missing table would fail the whole transaction with an unhelpful error.
  const [present] = await readOnly(orgId, (sql) => [
    // The allowlist travels as one text parameter and is split in SQL, so no array type parsing is needed.
    // Metadata only (unscoped by design): which allowlisted objects exist.
    sql`select c.relname as table_name
          from pg_class as c
          join pg_namespace as n on n.oid = c.relnamespace
         where n.nspname = 'public' and c.relname = any(string_to_array(${names.join(",")}, ','))
           and c.relkind in ('r', 'v')`,
  ]);
  const missing = SCHEMA_TABLES.filter((name) => !present.some((row) => row.table_name === name));
  if (missing.length > 0) return { ok: false, missing };

  const [objects, columns, constraints, counts] = await readOnly(orgId, (sql) => [
    // Metadata only (unscoped by design): which allowlisted objects exist, and their comments.
    sql`select c.relname as table_name,
               case c.relkind when 'v' then 'view' else 'table' end as kind,
               obj_description(c.oid, 'pg_class') as comment
          from pg_class as c
          join pg_namespace as n on n.oid = c.relnamespace
         where n.nspname = 'public' and c.relname = any(string_to_array(${names.join(",")}, ','))`,
    // Metadata only: columns, types, nullability and column comments.
    sql`select c.table_name, c.column_name, c.data_type, (c.is_nullable = 'YES') as nullable,
               col_description(format('public.%I', c.table_name)::regclass, c.ordinal_position::int) as comment
          from information_schema.columns as c
         where c.table_schema = 'public' and c.table_name = any(string_to_array(${names.join(",")}, ','))
         order by c.table_name, c.ordinal_position`,
    // Metadata only: primary (p), unique (u) and foreign (f) keys, with columns in key order.
    sql`select rel.relname as table_name, con.contype::text as type,
               array(select a.attname::text
                       from unnest(con.conkey) with ordinality as k(attnum, n)
                       join pg_attribute as a on a.attrelid = con.conrelid and a.attnum = k.attnum
                      order by k.n) as columns,
               ref.relname as ref_table,
               array(select a.attname::text
                       from unnest(con.confkey) with ordinality as k(attnum, n)
                       join pg_attribute as a on a.attrelid = con.confrelid and a.attnum = k.attnum
                      order by k.n) as ref_columns
          from pg_constraint as con
          join pg_class as rel on rel.oid = con.conrelid
          join pg_namespace as ns on ns.oid = rel.relnamespace
          left join pg_class as ref on ref.oid = con.confrelid
         where ns.nspname = 'public' and rel.relname = any(string_to_array(${names.join(",")}, ','))
           and con.contype in ('p', 'u', 'f')
         order by rel.relname, con.contype, con.conname`,
    // Business rows: counted for the caller's company only.
    sql`select (select count(*)::int from public.categories          where org_id = ${orgId}) as categories,
               (select count(*)::int from public.customers           where org_id = ${orgId}) as customers,
               (select count(*)::int from public.products            where org_id = ${orgId}) as products,
               (select count(*)::int from public.orders              where org_id = ${orgId}) as orders,
               (select count(*)::int from public.order_items         where org_id = ${orgId}) as order_items,
               (select count(*)::int from public.unallocated_amounts where org_id = ${orgId}) as unallocated_amounts,
               (select count(*)::int from public.sales_amounts       where org_id = ${orgId}) as sales_amounts`,
  ]);
  return { ok: true, objects, columns, constraints, counts: counts[0] };
}

// ---------------------------------------------------------------- answer_business_question

export const QUESTIONS = [
  "monthly_revenue",
  "revenue_by_category",
  "top_products_by_revenue",
  "top_products_by_quantity",
  "best_customers",
  "revenue_by_city",
  "average_order_value",
  "repeat_customers",
  "price_changes",
  "unallocated_amounts",
] as const;
export type Question = (typeof QUESTIONS)[number];

/** Questions whose answer is a top-N ranking and so use `limit`. */
export const RANKED_QUESTIONS: readonly Question[] = [
  "top_products_by_revenue",
  "top_products_by_quantity",
  "best_customers",
];

export type QuestionParams = {
  orgId: string;
  /** Inclusive ISO dates on orders.order_date, or null for no bound. */
  from: string | null;
  to: string | null;
  /** Ranking size, 1 to 20 (ranked questions only). */
  limit: number;
};

// ----- Date range rules -----
// The tool's schema already asks for YYYY-MM-DD, but the rules are enforced
// here too, next to the SQL, so no query ever runs with a bad range:
//   * each date must be a real calendar date written YYYY-MM-DD (2025-02-30 is refused);
//   * from must not be after to;
//   * a range with both ends given may span at most MAX_RANGE_YEARS years.
// A range with one open end has no length to check; for monthly_revenue the
// 50-month rule (MAX_ROWS) still applies, and it refuses instead of cutting.

export const MAX_RANGE_YEARS = 5;

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

// The date as a UTC Date, or null if it isn't a real YYYY-MM-DD calendar date.
function parseIsoDate(value: string): Date | null {
  const match = ISO_DATE.exec(value);
  if (!match) return null;
  const [year, month, day] = match.slice(1).map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  // Date.UTC rolls 2025-02-30 over to 2025-03-02, so a round trip catches impossible dates.
  return date.toISOString().slice(0, 10) === value ? date : null;
}

/** Thrown by runQuestion if it is ever called with a range that breaks the rules. */
export class DateRangeError extends Error {}

/**
 * Checks a date range against the rules above. Returns null when it is valid,
 * or a message saying what is wrong and what to send instead.
 */
export function checkDateRange(from: string | null, to: string | null): string | null {
  const start = from === null ? null : parseIsoDate(from);
  const end = to === null ? null : parseIsoDate(to);
  if (from !== null && !start) {
    return `The start date "${from}" is not a valid calendar date. Use YYYY-MM-DD, for example 2025-07-01.`;
  }
  if (to !== null && !end) {
    return `The end date "${to}" is not a valid calendar date. Use YYYY-MM-DD, for example 2025-12-31.`;
  }
  if (start && end) {
    if (start > end) {
      return `The start date ${from} is after the end date ${to}. Swap them or choose a different range.`;
    }
    // The first day past the limit: the same calendar date MAX_RANGE_YEARS later.
    const limit = new Date(
      Date.UTC(start.getUTCFullYear() + MAX_RANGE_YEARS, start.getUTCMonth(), start.getUTCDate()),
    );
    if (end >= limit) {
      const lastAllowed = new Date(limit.getTime() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
      return (
        `The range ${from} to ${to} is longer than ${MAX_RANGE_YEARS} years. Ask for at most ` +
        `${MAX_RANGE_YEARS} years at a time, for example ${from} to ${lastAllowed}.`
      );
    }
  }
  return null;
}

// Each question is one fixed query. The date filter is written out in every
// query (rather than spliced in) so each one reads top to bottom as plain SQL.
// List-style queries fetch MAX_ROWS + 1 rows; see MAX_ROWS.
const QUESTION_SQL: Record<Question, (sql: Sql, p: QuestionParams) => Query> = {
  monthly_revenue: (sql, { orgId, from, to }) => sql`
    select to_char(date_trunc('month', o.order_date), 'YYYY-MM') as month,
           count(distinct o.order_id)::int as orders,
           sum(s.amount)::numeric(12, 2)::text as revenue,
           coalesce(sum(s.amount) filter (where s.allocated), 0)::numeric(12, 2)::text as allocated,
           coalesce(sum(s.amount) filter (where not s.allocated), 0)::numeric(12, 2)::text as unallocated
      from public.orders as o
      join public.sales_amounts as s on s.org_id = o.org_id and s.order_id = o.order_id
     where o.org_id = ${orgId}
       and (${from}::date is null or o.order_date >= ${from}::date)
       and (${to}::date is null or o.order_date <= ${to}::date)
     group by 1
     order by 1
     limit ${MAX_ROWS + 1}`,

  revenue_by_category: (sql, { orgId, from, to }) => sql`
    select category, revenue::text as revenue
      from (select c.name as category, sum(i.quantity * i.unit_price)::numeric(12, 2) as revenue, 0 as sort
              from public.order_items as i
              join public.orders as o on o.org_id = i.org_id and o.order_id = i.order_id
              join public.products as p on p.org_id = i.org_id and p.product_id = i.product_id
              join public.categories as c on c.org_id = p.org_id and c.category_id = p.category_id
             where i.org_id = ${orgId} and i.source_row_no is null
               and (${from}::date is null or o.order_date >= ${from}::date)
               and (${to}::date is null or o.order_date <= ${to}::date)
             group by c.name
            union all
            select 'Unallocated (mixed-product lines)', sum(u.amount)::numeric(12, 2), 1
              from public.unallocated_amounts as u
              join public.orders as o on o.org_id = u.org_id and o.order_id = u.order_id
             where u.org_id = ${orgId}
               and (${from}::date is null or o.order_date >= ${from}::date)
               and (${to}::date is null or o.order_date <= ${to}::date)
            having count(*) > 0) as t
     order by sort, t.revenue desc, category
     limit ${MAX_ROWS + 1}`,

  top_products_by_revenue: (sql, { orgId, from, to, limit }) => sql`
    select p.name as product, c.name as category,
           sum(i.quantity)::int as units,
           sum(i.quantity * i.unit_price)::numeric(12, 2)::text as revenue
      from public.order_items as i
      join public.orders as o on o.org_id = i.org_id and o.order_id = i.order_id
      join public.products as p on p.org_id = i.org_id and p.product_id = i.product_id
      join public.categories as c on c.org_id = p.org_id and c.category_id = p.category_id
     where i.org_id = ${orgId} and i.source_row_no is null
       and (${from}::date is null or o.order_date >= ${from}::date)
       and (${to}::date is null or o.order_date <= ${to}::date)
     group by p.name, c.name
     order by sum(i.quantity * i.unit_price) desc, p.name
     limit ${limit}`,

  top_products_by_quantity: (sql, { orgId, from, to, limit }) => sql`
    select p.name as product, c.name as category,
           sum(i.quantity)::int as units,
           count(distinct o.order_id)::int as orders
      from public.order_items as i
      join public.orders as o on o.org_id = i.org_id and o.order_id = i.order_id
      join public.products as p on p.org_id = i.org_id and p.product_id = i.product_id
      join public.categories as c on c.org_id = p.org_id and c.category_id = p.category_id
     where i.org_id = ${orgId} and i.quantity is not null
       and (${from}::date is null or o.order_date >= ${from}::date)
       and (${to}::date is null or o.order_date <= ${to}::date)
     group by p.name, c.name
     order by sum(i.quantity) desc, p.name
     limit ${limit}`,

  best_customers: (sql, { orgId, from, to, limit }) => sql`
    select cu.name as customer, cu.email,
           count(distinct o.order_id)::int as orders,
           sum(s.amount)::numeric(12, 2)::text as revenue
      from public.orders as o
      join public.customers as cu on cu.org_id = o.org_id and cu.customer_id = o.customer_id
      join public.sales_amounts as s on s.org_id = o.org_id and s.order_id = o.order_id
     where o.org_id = ${orgId}
       and (${from}::date is null or o.order_date >= ${from}::date)
       and (${to}::date is null or o.order_date <= ${to}::date)
     group by cu.customer_id, cu.name, cu.email
     order by sum(s.amount) desc, cu.name
     limit ${limit}`,

  revenue_by_city: (sql, { orgId, from, to }) => sql`
    select o.customer_city_at_order as city,
           count(distinct o.order_id)::int as orders,
           sum(s.amount)::numeric(12, 2)::text as revenue
      from public.orders as o
      join public.sales_amounts as s on s.org_id = o.org_id and s.order_id = o.order_id
     where o.org_id = ${orgId}
       and (${from}::date is null or o.order_date >= ${from}::date)
       and (${to}::date is null or o.order_date <= ${to}::date)
     group by o.customer_city_at_order
     order by sum(s.amount) desc, city
     limit ${MAX_ROWS + 1}`,

  average_order_value: (sql, { orgId, from, to }) => sql`
    select count(*)::int as orders,
           coalesce(sum(t.amount), 0)::numeric(12, 2)::text as revenue,
           case when count(*) = 0 then null else round(sum(t.amount) / count(*), 2)::text end as average_order_value
      from (select o.order_id, sum(s.amount) as amount
              from public.orders as o
              join public.sales_amounts as s on s.org_id = o.org_id and s.order_id = o.order_id
             where o.org_id = ${orgId}
               and (${from}::date is null or o.order_date >= ${from}::date)
               and (${to}::date is null or o.order_date <= ${to}::date)
             group by o.order_id) as t`,

  repeat_customers: (sql, { orgId, from, to }) => sql`
    select cu.name as customer,
           count(*)::int as orders,
           min(o.order_date)::text as first_order,
           max(o.order_date)::text as last_order
      from public.orders as o
      join public.customers as cu on cu.org_id = o.org_id and cu.customer_id = o.customer_id
     where o.org_id = ${orgId}
       and (${from}::date is null or o.order_date >= ${from}::date)
       and (${to}::date is null or o.order_date <= ${to}::date)
     group by cu.customer_id, cu.name
    having count(*) > 1
     order by count(*) desc, cu.name
     limit ${MAX_ROWS + 1}`,

  price_changes: (sql, { orgId, from, to }) => sql`
    select p.name as product,
           i.unit_price::text as unit_price,
           count(*)::int as items,
           min(o.order_date)::text as first_sold,
           max(o.order_date)::text as last_sold
      from public.order_items as i
      join public.orders as o on o.org_id = i.org_id and o.order_id = i.order_id
      join public.products as p on p.org_id = i.org_id and p.product_id = i.product_id
     where i.org_id = ${orgId} and i.unit_price is not null
       and (${from}::date is null or o.order_date >= ${from}::date)
       and (${to}::date is null or o.order_date <= ${to}::date)
       and i.product_id in (
             select i2.product_id
               from public.order_items as i2
               join public.orders as o2 on o2.org_id = i2.org_id and o2.order_id = i2.order_id
              where i2.org_id = ${orgId} and i2.unit_price is not null
                and (${from}::date is null or o2.order_date >= ${from}::date)
                and (${to}::date is null or o2.order_date <= ${to}::date)
              group by i2.product_id
             having count(distinct i2.unit_price) > 1)
     group by p.name, i.unit_price
     order by p.name, min(o.order_date)
     limit ${MAX_ROWS + 1}`,

  unallocated_amounts: (sql, { orgId, from, to }) => sql`
    select o.order_number,
           o.order_date::text as order_date,
           cu.name as customer,
           u.source_row_no,
           u.amount::text as amount,
           (select string_agg(p.name, ', ' order by p.name)
              from public.order_items as i
              join public.products as p on p.org_id = i.org_id and p.product_id = i.product_id
             where i.org_id = u.org_id and i.order_id = u.order_id and i.source_row_no = u.source_row_no) as products
      from public.unallocated_amounts as u
      join public.orders as o on o.org_id = u.org_id and o.order_id = u.order_id
      join public.customers as cu on cu.org_id = o.org_id and cu.customer_id = o.customer_id
     where u.org_id = ${orgId}
       and (${from}::date is null or o.order_date >= ${from}::date)
       and (${to}::date is null or o.order_date <= ${to}::date)
     order by o.order_date, u.source_row_no
     limit ${MAX_ROWS + 1}`,
};

/** Totals for the same company and period, used for the caveats in every answer. */
export type PeriodSummary = {
  /** Orders the company has at all, ignoring the date range. 0 means not seeded. */
  all_orders: number;
  orders: number;
  revenue: string;
  unallocated: string;
  unknown_items: number;
};

export async function runQuestion(
  question: Question,
  params: QuestionParams,
): Promise<{ rows: Row[]; summary: PeriodSummary }> {
  const { orgId, from, to } = params;
  // Defense in depth: the tool checks first and returns a friendly error, but
  // no query runs with a range that breaks the rules even if a caller forgets.
  const rangeProblem = checkDateRange(from, to);
  if (rangeProblem) throw new DateRangeError(rangeProblem);
  const [rows, summary] = await readOnly(orgId, (sql) => [
    QUESTION_SQL[question](sql, params),
    sql`select (select count(*)::int from public.orders where org_id = ${orgId}) as all_orders,
               count(distinct o.order_id)::int as orders,
               coalesce(sum(s.amount), 0)::numeric(12, 2)::text as revenue,
               coalesce(sum(s.amount) filter (where not s.allocated), 0)::numeric(12, 2)::text as unallocated,
               (select count(*)::int
                  from public.order_items as i
                  join public.orders as o2 on o2.org_id = i.org_id and o2.order_id = i.order_id
                 where i.org_id = ${orgId} and i.quantity is null
                   and (${from}::date is null or o2.order_date >= ${from}::date)
                   and (${to}::date is null or o2.order_date <= ${to}::date)) as unknown_items
          from public.orders as o
          left join public.sales_amounts as s on s.org_id = o.org_id and s.order_id = o.order_id
         where o.org_id = ${orgId}
           and (${from}::date is null or o.order_date >= ${from}::date)
           and (${to}::date is null or o.order_date <= ${to}::date)`,
  ]);
  return { rows, summary: summary[0] as unknown as PeriodSummary };
}

// ---------------------------------------------------------------- list_orders

// list_orders pages through the company's orders, newest first, with optional
// filters. It uses keyset ("seek") pagination: each page ends with a cursor
// holding the last order's (order_date, order_id), and the next page asks for
// rows strictly after that position. Unlike OFFSET, this stays fast on large
// tables and never skips or repeats an order when new ones are added meanwhile.
//
// The cursor is opaque to the model but not secret: base64url JSON with the
// position and the filters it was made for. It never holds the company, which
// always comes from the verified token, so a cursor copied from another company
// can only move a position inside the caller's own orders.

/** The most orders one page may return. */
export const MAX_PAGE = 50;

export type OrderFilters = {
  /** Inclusive ISO dates on orders.order_date, or null for no bound. */
  from: string | null;
  to: string | null;
  /** Part of a customer name or email, ignoring case, or null. */
  customer: string | null;
  /** Part of a product name, ignoring case, or null. Matches orders with at least one such item. */
  product: string | null;
};

/** Where the previous page ended: the last order's date and id. */
export type CursorPosition = { date: string; orderId: number };

/** Thrown when a cursor is malformed or was made for different filters. */
export class CursorError extends Error {}

const cursorSchema = z.object({
  v: z.literal(1),
  d: z.iso.date(),
  id: z.number().int().positive(),
  q: z.string(),
});

// The filters a cursor belongs to, so a cursor reused with other filters is
// refused instead of silently returning a confusing page.
function filterKey(filters: OrderFilters): string {
  return JSON.stringify([filters.from, filters.to, filters.customer, filters.product]);
}

// base64url over UTF-8, so customer names in any script survive the round trip.
function toBase64Url(text: string): string {
  let binary = "";
  for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(value: string): string {
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(base64 + "=".repeat((4 - (base64.length % 4)) % 4));
  return new TextDecoder().decode(Uint8Array.from(binary, (c) => c.charCodeAt(0)));
}

export function encodeCursor(position: CursorPosition, filters: OrderFilters): string {
  return toBase64Url(JSON.stringify({ v: 1, d: position.date, id: position.orderId, q: filterKey(filters) }));
}

/** Reads a cursor back, or throws CursorError with a message the model can act on. */
export function decodeCursor(cursor: string, filters: OrderFilters): CursorPosition {
  let parsed: z.infer<typeof cursorSchema>;
  try {
    parsed = cursorSchema.parse(JSON.parse(fromBase64Url(cursor)));
  } catch {
    throw new CursorError(
      "The cursor is not one list_orders returned. Pass next_cursor from the previous page exactly as it was, " +
        "or leave cursor out to start from the newest order.",
    );
  }
  if (parsed.q !== filterKey(filters)) {
    throw new CursorError(
      "The cursor was made for different filters. Repeat the call with the same from, to, customer and product " +
        "as the page it came from, or leave cursor out to start a new list with the new filters.",
    );
  }
  return { date: parsed.d, orderId: parsed.id };
}

// A filter word becomes an ILIKE pattern that matches it anywhere. %, _ and \
// typed by the user are escaped, so they match themselves instead of acting as
// wildcards. The pattern still travels as a parameter, never as SQL. (In the
// queries below, escape '\\' in the TypeScript source is one backslash in SQL.)
function containsPattern(text: string | null): string | null {
  return text === null ? null : `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

export type OrderPage = {
  /** One page of orders, newest first, without internal ids. */
  rows: Row[];
  /** Pass to the next call, or null when this is the last page. */
  nextCursor: string | null;
  /** How many orders match the filters in total (all pages). */
  matching: number;
  /** Orders the company has at all. 0 means not seeded. */
  allOrders: number;
};

export async function listOrders(
  orgId: string,
  filters: OrderFilters,
  limit: number,
  after: CursorPosition | null,
): Promise<OrderPage> {
  const { from, to } = filters;
  // Defense in depth, as in runQuestion: the tool checks first.
  const rangeProblem = checkDateRange(from, to);
  if (rangeProblem) throw new DateRangeError(rangeProblem);
  const customer = containsPattern(filters.customer);
  const product = containsPattern(filters.product);
  const afterDate = after?.date ?? null;
  const afterId = after?.orderId ?? null;

  const [rows, counts] = await readOnly(orgId, (sql) => [
    // One page plus one row, to know whether another page exists.
    sql`select o.order_id,
               o.order_number,
               o.order_date::text as order_date,
               cu.name as customer,
               o.customer_city_at_order as city,
               (select count(*)::int
                  from public.order_items as i
                 where i.org_id = o.org_id and i.order_id = o.order_id) as items,
               (select coalesce(sum(s.amount), 0)::numeric(12, 2)::text
                  from public.sales_amounts as s
                 where s.org_id = o.org_id and s.order_id = o.order_id) as total
          from public.orders as o
          join public.customers as cu on cu.org_id = o.org_id and cu.customer_id = o.customer_id
         where o.org_id = ${orgId}
           and (${from}::date is null or o.order_date >= ${from}::date)
           and (${to}::date is null or o.order_date <= ${to}::date)
           and (${customer}::text is null
                or cu.name ilike ${customer}::text escape '\\'
                or cu.email ilike ${customer}::text escape '\\')
           and (${product}::text is null or exists (
                 select 1
                   from public.order_items as i2
                   join public.products as p on p.org_id = i2.org_id and p.product_id = i2.product_id
                  where i2.org_id = o.org_id and i2.order_id = o.order_id
                    and p.name ilike ${product}::text escape '\\'))
           and (${afterDate}::date is null
                or (o.order_date, o.order_id) < (${afterDate}::date, ${afterId}::int))
         order by o.order_date desc, o.order_id desc
         limit ${limit + 1}`,
    // The same filters without the cursor: how many match across all pages.
    sql`select (select count(*)::int from public.orders where org_id = ${orgId}) as all_orders,
               count(*)::int as matching
          from public.orders as o
          join public.customers as cu on cu.org_id = o.org_id and cu.customer_id = o.customer_id
         where o.org_id = ${orgId}
           and (${from}::date is null or o.order_date >= ${from}::date)
           and (${to}::date is null or o.order_date <= ${to}::date)
           and (${customer}::text is null
                or cu.name ilike ${customer}::text escape '\\'
                or cu.email ilike ${customer}::text escape '\\')
           and (${product}::text is null or exists (
                 select 1
                   from public.order_items as i2
                   join public.products as p on p.org_id = i2.org_id and p.product_id = i2.product_id
                  where i2.org_id = o.org_id and i2.order_id = o.order_id
                    and p.name ilike ${product}::text escape '\\'))`,
  ]);

  const page = rows.slice(0, limit);
  const last = page.at(-1);
  const nextCursor =
    rows.length > limit && last
      ? encodeCursor({ date: String(last.order_date), orderId: Number(last.order_id) }, filters)
      : null;
  return {
    // order_id is internal (it only positions the cursor), so it isn't returned.
    rows: page.map(({ order_id: _internal, ...rest }) => rest),
    nextCursor,
    matching: Number(counts[0]?.matching ?? 0),
    allOrders: Number(counts[0]?.all_orders ?? 0),
  };
}

// ---------------------------------------------------------------- compare_designs

export const COMPARISONS = [
  "customer_city",
  "product_price",
  "revenue_by_product",
  "delete_anomaly",
  "total_revenue",
] as const;
export type Comparison = (typeof COMPARISONS)[number];

// The fixed teaching examples. They are constants in the SQL text's parameters,
// never input.
const LAKESIDE_NAME = "Lakeside Grocers";
const LAKESIDE_EMAIL = "orders@lakesidegrocers.example";
const RECEIPT_PAPER = "Thermal Receipt Paper 80mm (box of 50)";
const HILLTOP_NAME = "Hilltop Pharmacy";
const HILLTOP_EMAIL = "store@hilltoppharmacy.example";
const LOGGER = "Cold-Chain Temperature Logger";

// Each comparison is two fixed queries: the flat side reads the shared sample
// spreadsheet (staging.flat_sales, no org_id, no company's data); the
// normalized side reads only the caller's company.
const COMPARISON_SQL: Record<Comparison, (sql: Sql, orgId: string) => [Query, Query]> = {
  customer_city: (sql, orgId) => [
    sql`select customer_city as city,
               count(*)::int as rows,
               count(distinct order_number)::int as orders,
               min(order_date)::text as first_date,
               max(order_date)::text as last_date
          from staging.flat_sales
         where customer_name = ${LAKESIDE_NAME}
         group by customer_city
         order by min(order_date)`,
    sql`select o.customer_city_at_order as city,
               count(*)::int as orders,
               min(o.order_date)::text as first_date,
               max(o.order_date)::text as last_date,
               count(distinct c.customer_id)::int as customer_rows
          from public.orders as o
          join public.customers as c on c.org_id = o.org_id and c.customer_id = o.customer_id
         where o.org_id = ${orgId} and c.email = ${LAKESIDE_EMAIL}
         group by o.customer_city_at_order
         order by min(o.order_date)`,
  ],

  product_price: (sql, orgId) => [
    sql`select unit_price::text as unit_price,
               count(*)::int as rows,
               min(order_date)::text as first_date,
               max(order_date)::text as last_date
          from staging.flat_sales
         where product_name = ${RECEIPT_PAPER} and unit_price is not null
         group by unit_price
         order by min(order_date)`,
    sql`select i.unit_price::text as unit_price,
               count(*)::int as items,
               min(o.order_date)::text as first_date,
               max(o.order_date)::text as last_date
          from public.order_items as i
          join public.orders as o on o.org_id = i.org_id and o.order_id = i.order_id
          join public.products as p on p.org_id = i.org_id and p.product_id = i.product_id
         where i.org_id = ${orgId} and p.name = ${RECEIPT_PAPER} and i.unit_price is not null
         group by i.unit_price
         order by min(o.order_date)`,
  ],

  revenue_by_product: (sql, orgId) => [
    sql`select product_name as product,
               count(*)::int as rows,
               sum(line_total)::numeric(12, 2)::text as revenue
          from staging.flat_sales
         group by product_name
         order by product_name
         limit ${MAX_ROWS + 1}`,
    sql`select product, revenue::text as revenue
          from (select p.name as product, sum(i.quantity * i.unit_price)::numeric(12, 2) as revenue, 0 as sort
                  from public.order_items as i
                  join public.products as p on p.org_id = i.org_id and p.product_id = i.product_id
                 where i.org_id = ${orgId} and i.source_row_no is null
                 group by p.name
                union all
                select 'Unallocated (mixed-product lines)', sum(u.amount)::numeric(12, 2), 1
                  from public.unallocated_amounts as u
                 where u.org_id = ${orgId}
                having count(*) > 0) as t
         order by sort, product
         limit ${MAX_ROWS + 1}`,
  ],

  delete_anomaly: (sql, orgId) => [
    sql`select row_no, order_number, customer_name, product_name, line_total::text as line_total
          from staging.flat_sales
         where customer_name = ${HILLTOP_NAME} or product_name = ${LOGGER}
         order by row_no`,
    sql`select 'customer' as kind, c.name,
               (select count(*)::int from public.orders as o
                 where o.org_id = c.org_id and o.customer_id = c.customer_id) as linked_rows
          from public.customers as c
         where c.org_id = ${orgId} and c.email = ${HILLTOP_EMAIL}
        union all
        select 'product' as kind, p.name,
               (select count(*)::int from public.order_items as i
                 where i.org_id = p.org_id and i.product_id = p.product_id) as linked_rows
          from public.products as p
         where p.org_id = ${orgId} and p.name = ${LOGGER}`,
  ],

  total_revenue: (sql, orgId) => [
    sql`select count(*)::int as rows, coalesce(sum(line_total), 0)::numeric(12, 2)::text as total
          from staging.flat_sales`,
    sql`select count(*)::int as rows, coalesce(sum(amount), 0)::numeric(12, 2)::text as total
          from public.sales_amounts
         where org_id = ${orgId}`,
  ],
};

export async function runComparison(
  comparison: Comparison,
  orgId: string,
): Promise<{ flat: Row[]; normalized: Row[] }> {
  const [flat, normalized] = await readOnly(orgId, (sql) => COMPARISON_SQL[comparison](sql, orgId));
  return { flat, normalized };
}
