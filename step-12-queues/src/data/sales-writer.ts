// Creating sales records for one company: customers, products and orders
// with their lines (neon/migrations/0008 gives the Worker's role INSERT on
// exactly the columns written here, and nothing else).
//
// Like the SalesReader (src/data/sales.ts), a SalesWriter is built per
// request from the verified tenant context (src/worker.ts), so the company is
// fixed before any tool runs and no method takes a company as input. Every
// write runs inside withTenant() in read-write mode, so:
// - row-level security's WITH CHECK refuses a row for any other company;
// - every statement of one call is one transaction: an order and all its
//   lines are created together or not at all.
//
// Who may write: an owner or admin of the company. `authorize` is run first
// on every call and reads the caller's CURRENT role (src/worker.ts reads it
// from D1), so a demotion or removal since the token was issued takes effect
// on the next call, whatever the tool list showed.
//
// Prices: an order line's unit price is the product's price when the order
// is created, read from the database, never taken from the caller.
import type { McpTenantContext } from "../auth/mcp-auth";
import { currentRole, type Role } from "../auth/membership";
import type { OrderDetail, OrderStatus } from "./sales";
import { type TransactionalDatabase, type TxQuery, withTenant } from "./tenant-db";

/** Statuses a new order may start in. Shipping and cancelling are not done by these tools. */
export const NEW_ORDER_STATUSES = ["pending", "paid"] as const satisfies readonly OrderStatus[];
export type NewOrderStatus = (typeof NEW_ORDER_STATUSES)[number];

/** Roles that may create sales records. */
export const SALES_WRITER_ROLES: readonly Role[] = ["owner", "admin"];

// Limits, checked by the tool schemas and again here. Together they keep any
// order total well inside a JavaScript safe integer and a Postgres bigint:
// 50 lines x 10,000 units x 99,999,999 cents < 2^53.
export const MAX_ORDER_LINES = 50;
export const MAX_LINE_QUANTITY = 10_000;
export const MAX_UNIT_PRICE_CENTS = 99_999_999;
export const NAME_MAX = 200;
export const CITY_MAX = 100;

export const ORDER_NUMBER_SHAPE = /^[A-Za-z0-9-]{1,32}$/;
/** New SKUs: a letter or digit, then letters, digits, ".", "_" or "-", up to 64 characters. */
export const SKU_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type SalesWriteErrorCode = "forbidden" | "not_found" | "conflict" | "invalid";

/** A refusal the caller can act on. Its message names only this company's data. */
export class SalesWriteError extends Error {
  constructor(
    readonly code: SalesWriteErrorCode,
    message: string,
    readonly detail: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "SalesWriteError";
  }
}

export type CreatedCustomer = { customerId: string; name: string; city: string | null; createdAt: string };
export type CreatedProduct = { productId: string; sku: string; name: string; unitPriceCents: number; createdAt: string };
export type CreatedOrder = OrderDetail & { customerId: string };

export type NewOrder = {
  orderNumber: string;
  customerId: string;
  status: NewOrderStatus;
  items: { sku: string; quantity: number }[];
};

export interface SalesWriter {
  createCustomer(input: { name: string; city?: string | null }): Promise<CreatedCustomer>;
  createProduct(input: { sku: string; name: string; unitPriceCents: number }): Promise<CreatedProduct>;
  createOrder(input: NewOrder): Promise<CreatedOrder>;
  /**
   * The saved order, if an earlier attempt to create exactly this one, started
   * at startedAt (ms), did save it; null otherwise. For submit_draft's retries.
   */
  findSavedOrder(input: NewOrder, startedAt: number): Promise<CreatedOrder | null>;
}

/** How far the database's clock may run behind the clock startedAt came from. */
const CLOCK_SKEW_MS = 60_000;

const iso = (v: unknown): string => (v instanceof Date ? v.toISOString() : new Date(String(v)).toISOString());
const num = (v: unknown): number => Number(v);

/** A Postgres unique-constraint violation (SQLSTATE 23505). */
const isUniqueViolation = (err: unknown): boolean => typeof err === "object" && err !== null && (err as { code?: unknown }).code === "23505";

function cleanText(value: unknown, max: number, field: string): string {
  const s = typeof value === "string" ? value.trim() : "";
  if (s.length < 1 || s.length > max) throw new SalesWriteError("invalid", `${field} must be 1 to ${max} characters.`);
  return s;
}

function checkOrder(input: NewOrder): NewOrder {
  if (typeof input.orderNumber !== "string" || !ORDER_NUMBER_SHAPE.test(input.orderNumber)) {
    throw new SalesWriteError("invalid", "Order numbers use letters, digits and dashes, up to 32 characters.");
  }
  if (typeof input.customerId !== "string" || !UUID_SHAPE.test(input.customerId)) throw new SalesWriteError("invalid", "The customer ID is not valid.");
  if (!NEW_ORDER_STATUSES.includes(input.status)) throw new SalesWriteError("invalid", "A new order is pending or paid.");
  if (!Array.isArray(input.items) || input.items.length < 1 || input.items.length > MAX_ORDER_LINES) {
    throw new SalesWriteError("invalid", `An order needs 1 to ${MAX_ORDER_LINES} lines.`);
  }
  const seen = new Set<string>();
  for (const item of input.items) {
    if (typeof item?.sku !== "string" || !SKU_SHAPE.test(item.sku)) throw new SalesWriteError("invalid", "A line has a SKU that is not valid.");
    if (!Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > MAX_LINE_QUANTITY) {
      throw new SalesWriteError("invalid", `Each line's quantity must be a whole number from 1 to ${MAX_LINE_QUANTITY}.`);
    }
    if (seen.has(item.sku)) throw new SalesWriteError("invalid", `SKU ${item.sku} appears on more than one line. Put it on one line with the total quantity.`, { sku: item.sku });
    seen.add(item.sku);
  }
  return input;
}

/**
 * The authorization check for a request: the caller's current role in this
 * company, read from D1 now. Refuses anyone who is no longer a member and
 * anyone who is not an owner or admin.
 */
export function requireSalesWriter(db: D1Database, ctx: Pick<McpTenantContext, "orgId" | "userId">): () => Promise<void> {
  return async () => {
    const role = await currentRole(db, ctx.orgId, ctx.userId);
    if (!role) throw new SalesWriteError("forbidden", "You are no longer a member of this company. Reconnect and choose a company you belong to.");
    if (!SALES_WRITER_ROLES.includes(role)) {
      throw new SalesWriteError("forbidden", `Only an owner or admin of this company can create customers, products and orders. Your role here is ${role}.`, {
        required: SALES_WRITER_ROLES,
        role,
      });
    }
  };
}

export function createSalesWriter(db: TransactionalDatabase, orgId: string, authorize: () => Promise<void>): SalesWriter {
  // Read-write: no readOnly option. One call, one transaction.
  const write = <T>(fn: (q: TxQuery) => Promise<T>) => withTenant(db, orgId, fn);

  return {
    async createCustomer(input) {
      await authorize();
      const name = cleanText(input.name, NAME_MAX, "The customer name");
      const city = input.city === undefined || input.city === null ? null : cleanText(input.city, CITY_MAX, "The city");
      const row = await write(async (q) => {
        const { rows } = await q<{ id: string; name: string; city: string | null; created_at: unknown }>(
          `INSERT INTO sales.customers (org_id, name, city) VALUES ($1, $2, $3) RETURNING id, name, city, created_at`,
          [orgId, name, city],
        );
        return rows[0]!;
      });
      return { customerId: String(row.id), name: String(row.name), city: row.city === null ? null : String(row.city), createdAt: iso(row.created_at) };
    },

    async createProduct(input) {
      await authorize();
      if (typeof input.sku !== "string" || !SKU_SHAPE.test(input.sku)) {
        throw new SalesWriteError("invalid", "SKUs start with a letter or digit and use letters, digits, '.', '_' and '-', up to 64 characters.");
      }
      const name = cleanText(input.name, NAME_MAX, "The product name");
      if (!Number.isSafeInteger(input.unitPriceCents) || input.unitPriceCents < 0 || input.unitPriceCents > MAX_UNIT_PRICE_CENTS) {
        throw new SalesWriteError("invalid", "The unit price is not valid.");
      }
      try {
        const row = await write(async (q) => {
          const { rows } = await q<{ id: string; sku: string; name: string; unit_price_cents: unknown; created_at: unknown }>(
            `INSERT INTO sales.products (org_id, sku, name, unit_price_cents) VALUES ($1, $2, $3, $4) RETURNING id, sku, name, unit_price_cents, created_at`,
            [orgId, input.sku, name, input.unitPriceCents],
          );
          return rows[0]!;
        });
        return { productId: String(row.id), sku: String(row.sku), name: String(row.name), unitPriceCents: num(row.unit_price_cents), createdAt: iso(row.created_at) };
      } catch (err) {
        // UNIQUE (org_id, sku): only this company's SKUs can collide.
        if (isUniqueViolation(err)) throw new SalesWriteError("conflict", `A product with SKU ${input.sku} already exists in this company.`, { sku: input.sku });
        throw err;
      }
    },

    async createOrder(input) {
      await authorize();
      const order = checkOrder(input);
      try {
        return await write(async (q) => {
          // Row-level security hides other companies' customers, so another
          // company's customer ID gets the same answer as one that does not exist.
          const customer = (
            await q<{ id: string; name: string; city: string | null }>(`SELECT id, name, city FROM sales.customers WHERE org_id = $1 AND id = $2`, [orgId, order.customerId])
          ).rows[0];
          if (!customer) throw new SalesWriteError("not_found", "No customer with that ID was found in this company.", { customerId: order.customerId });

          const skus = order.items.map((i) => i.sku);
          const products = (
            await q<{ id: string; sku: string; name: string; unit_price_cents: unknown }>(
              `SELECT id, sku, name, unit_price_cents FROM sales.products WHERE org_id = $1 AND sku = ANY($2::text[])`,
              [orgId, skus],
            )
          ).rows;
          const bySku = new Map(products.map((p) => [String(p.sku), p]));
          const missing = skus.filter((s) => !bySku.has(s));
          if (missing.length > 0) {
            throw new SalesWriteError("not_found", `No product with SKU ${missing.join(", ")} was found in this company.`, { missingSkus: missing });
          }

          const created = (
            await q<{ id: string; ordered_at: unknown }>(
              `INSERT INTO sales.orders (org_id, order_number, customer_id, status, ordered_at) VALUES ($1, $2, $3, $4, now()) RETURNING id, ordered_at`,
              [orgId, order.orderNumber, customer.id, order.status],
            )
          ).rows[0]!;

          const items: CreatedOrder["items"] = [];
          for (const [index, item] of order.items.entries()) {
            const product = bySku.get(item.sku)!;
            const unitPriceCents = num(product.unit_price_cents);
            await q(
              `INSERT INTO sales.order_items (org_id, order_id, line_no, product_id, quantity, unit_price_cents) VALUES ($1, $2, $3, $4, $5, $6)`,
              [orgId, created.id, index + 1, product.id, item.quantity, unitPriceCents],
            );
            items.push({ lineNo: index + 1, sku: String(product.sku), product: String(product.name), quantity: item.quantity, unitPriceCents, lineTotalCents: item.quantity * unitPriceCents });
          }

          return {
            orderNumber: order.orderNumber,
            status: order.status,
            orderedAt: iso(created.ordered_at),
            customer: String(customer.name),
            customerId: String(customer.id),
            city: customer.city === null ? null : String(customer.city),
            lineCount: items.length,
            totalCents: items.reduce((s, i) => s + i.lineTotalCents, 0),
            items,
          };
        });
      } catch (err) {
        // UNIQUE (org_id, order_number): only this company's numbers can collide.
        if (isUniqueViolation(err)) throw new SalesWriteError("conflict", `Order ${order.orderNumber} already exists in this company.`, { orderNumber: order.orderNumber });
        throw err;
      }
    },

    async findSavedOrder(input, startedAt) {
      await authorize();
      const order = checkOrder(input);
      return withTenant(
        db,
        orgId,
        async (q) => {
          const head = (
            await q<{ id: string; status: string; ordered_at: unknown; customer_id: string; customer: string; city: string | null }>(
              `SELECT o.id, o.status, o.ordered_at, o.customer_id, c.name AS customer, c.city
                 FROM sales.orders o
                 JOIN sales.customers c ON c.org_id = o.org_id AND c.id = o.customer_id
                WHERE o.org_id = $1 AND o.order_number = $2`,
              [orgId, order.orderNumber],
            )
          ).rows[0];
          // The order number alone is not proof: someone may have used it long
          // before. It must also be the same order, saved since this attempt began.
          if (!head || String(head.customer_id) !== order.customerId.toLowerCase()) return null;
          if (Date.parse(iso(head.ordered_at)) < startedAt - CLOCK_SKEW_MS) return null;
          const { rows } = await q<{ line_no: unknown; sku: string; product: string; quantity: unknown; unit_price_cents: unknown }>(
            `SELECT i.line_no, p.sku, p.name AS product, i.quantity, i.unit_price_cents
               FROM sales.order_items i
               JOIN sales.products p ON p.org_id = i.org_id AND p.id = i.product_id
              WHERE i.org_id = $1 AND i.order_id = $2
              ORDER BY i.line_no`,
            [orgId, head.id],
          );
          if (rows.length !== order.items.length || rows.some((r, i) => String(r.sku) !== order.items[i]!.sku || num(r.quantity) !== order.items[i]!.quantity)) return null;
          const items = rows.map((r) => ({
            lineNo: num(r.line_no),
            sku: String(r.sku),
            product: String(r.product),
            quantity: num(r.quantity),
            unitPriceCents: num(r.unit_price_cents),
            lineTotalCents: num(r.quantity) * num(r.unit_price_cents),
          }));
          return {
            orderNumber: order.orderNumber,
            status: head.status as OrderStatus,
            orderedAt: iso(head.ordered_at),
            customer: String(head.customer),
            customerId: String(head.customer_id),
            city: head.city === null ? null : String(head.city),
            lineCount: items.length,
            totalCents: items.reduce((s, i) => s + i.lineTotalCents, 0),
            items,
          };
        },
        { readOnly: true },
      );
    },
  };
}
