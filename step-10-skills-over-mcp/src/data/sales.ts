// Read-only sales queries for one company. A SalesReader is created per
// request from the verified tenant context (src/index.ts), so the company is
// fixed before any tool runs and no method takes a company as input.
import { type TransactionalDatabase, withTenant } from "./tenant-db";

export const ORDER_STATUSES = ["pending", "paid", "shipped", "cancelled"] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export type OrderSummary = {
  orderNumber: string;
  status: OrderStatus;
  orderedAt: string;
  customer: string;
  lineCount: number;
  totalCents: number;
};

export type OrderDetail = OrderSummary & {
  city: string | null;
  items: { lineNo: number; sku: string; product: string; quantity: number; unitPriceCents: number; lineTotalCents: number }[];
};

export type SalesSummary = {
  from: string | null;
  to: string | null;
  orderCount: number;
  revenueCents: number;
  cancelledCount: number;
  byStatus: Record<OrderStatus, number>;
  topProducts: { sku: string; product: string; quantity: number; revenueCents: number }[];
};

/** What the order form (Step 09) needs to offer: customers and products, by name. */
export type OrderFormOptions = {
  customers: { id: string; name: string }[];
  products: { sku: string; name: string; priceCents: number }[];
  /** True when the company has more than the limit and the list was cut short. */
  customersTruncated: boolean;
  productsTruncated: boolean;
};

/** At most this many customers and this many products go to the order form. */
export const ORDER_FORM_LIST_MAX = 100;

export interface SalesReader {
  listOrders(args: { status?: OrderStatus; limit: number }): Promise<OrderSummary[]>;
  getOrder(orderNumber: string): Promise<OrderDetail | null>;
  salesSummary(args: { from?: string; to?: string }): Promise<SalesSummary>;
  orderFormOptions(): Promise<OrderFormOptions>;
}

// Postgres returns bigint sums as strings (node-postgres) or bigints.
const num = (v: unknown): number => (v === null || v === undefined ? 0 : Number(v));
const iso = (v: unknown): string => (v instanceof Date ? v.toISOString() : new Date(String(v)).toISOString());

/** Adds one day to a YYYY-MM-DD date, for an inclusive "to" date. */
function nextDay(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

export function createSalesReader(db: TransactionalDatabase, orgId: string): SalesReader {
  const read = <T>(fn: Parameters<typeof withTenant<T>>[2]) => withTenant(db, orgId, fn, { readOnly: true });

  return {
    listOrders: ({ status, limit }) =>
      read(async (q) => {
        const { rows } = await q(
          `SELECT o.order_number, o.status, o.ordered_at, c.name AS customer,
                  count(i.line_no)::int AS line_count,
                  coalesce(sum(i.quantity * i.unit_price_cents), 0)::bigint AS total_cents
             FROM sales.orders o
             JOIN sales.customers c ON c.org_id = o.org_id AND c.id = o.customer_id
             LEFT JOIN sales.order_items i ON i.org_id = o.org_id AND i.order_id = o.id
            WHERE o.org_id = $1 AND ($2::text IS NULL OR o.status = $2)
            GROUP BY o.org_id, o.id, c.name
            ORDER BY o.ordered_at DESC, o.order_number DESC
            LIMIT $3`,
          [orgId, status ?? null, limit],
        );
        return rows.map((r) => ({
          orderNumber: String(r.order_number),
          status: r.status as OrderStatus,
          orderedAt: iso(r.ordered_at),
          customer: String(r.customer),
          lineCount: num(r.line_count),
          totalCents: num(r.total_cents),
        }));
      }),

    getOrder: (orderNumber) =>
      read(async (q) => {
        const head = await q(
          `SELECT o.id, o.order_number, o.status, o.ordered_at, c.name AS customer, c.city
             FROM sales.orders o
             JOIN sales.customers c ON c.org_id = o.org_id AND c.id = o.customer_id
            WHERE o.org_id = $1 AND o.order_number = $2`,
          [orgId, orderNumber],
        );
        const order = head.rows[0];
        if (!order) return null;
        const { rows } = await q(
          `SELECT i.line_no, p.sku, p.name AS product, i.quantity, i.unit_price_cents
             FROM sales.order_items i
             JOIN sales.products p ON p.org_id = i.org_id AND p.id = i.product_id
            WHERE i.org_id = $1 AND i.order_id = $2
            ORDER BY i.line_no`,
          [orgId, order.id],
        );
        const items = rows.map((r) => ({
          lineNo: num(r.line_no),
          sku: String(r.sku),
          product: String(r.product),
          quantity: num(r.quantity),
          unitPriceCents: num(r.unit_price_cents),
          lineTotalCents: num(r.quantity) * num(r.unit_price_cents),
        }));
        return {
          orderNumber: String(order.order_number),
          status: order.status as OrderStatus,
          orderedAt: iso(order.ordered_at),
          customer: String(order.customer),
          city: order.city === null ? null : String(order.city),
          lineCount: items.length,
          totalCents: items.reduce((s, i) => s + i.lineTotalCents, 0),
          items,
        };
      }),

    salesSummary: ({ from, to }) =>
      read(async (q) => {
        const range = [orgId, from ?? null, to ? nextDay(to) : null];
        const where = `o.org_id = $1
            AND ($2::date IS NULL OR o.ordered_at >= $2::date)
            AND ($3::date IS NULL OR o.ordered_at < $3::date)`;
        const totals = await q(
          `SELECT o.status, count(DISTINCT o.id)::int AS orders,
                  coalesce(sum(i.quantity * i.unit_price_cents), 0)::bigint AS revenue
             FROM sales.orders o
             LEFT JOIN sales.order_items i ON i.org_id = o.org_id AND i.order_id = o.id
            WHERE ${where}
            GROUP BY o.status`,
          range,
        );
        const top = await q(
          `SELECT p.sku, p.name AS product, sum(i.quantity)::bigint AS quantity,
                  sum(i.quantity * i.unit_price_cents)::bigint AS revenue
             FROM sales.orders o
             JOIN sales.order_items i ON i.org_id = o.org_id AND i.order_id = o.id
             JOIN sales.products p ON p.org_id = i.org_id AND p.id = i.product_id
            WHERE ${where} AND o.status <> 'cancelled'
            GROUP BY p.org_id, p.id, p.sku, p.name
            ORDER BY revenue DESC, p.sku
            LIMIT 3`,
          range,
        );
        const byStatus = Object.fromEntries(ORDER_STATUSES.map((s) => [s, 0])) as Record<OrderStatus, number>;
        let revenueCents = 0;
        for (const r of totals.rows) {
          const status = r.status as OrderStatus;
          byStatus[status] = num(r.orders);
          // Cancelled orders are counted but earn nothing.
          if (status !== "cancelled") revenueCents += num(r.revenue);
        }
        return {
          from: from ?? null,
          to: to ?? null,
          orderCount: byStatus.pending + byStatus.paid + byStatus.shipped,
          revenueCents,
          cancelledCount: byStatus.cancelled,
          byStatus,
          topProducts: top.rows.map((r) => ({ sku: String(r.sku), product: String(r.product), quantity: num(r.quantity), revenueCents: num(r.revenue) })),
        };
      }),

    // Both lists in one read-only transaction. One row more than the limit is
    // asked for, so the form can say when a list was cut short.
    orderFormOptions: () =>
      read(async (q) => {
        const customers = await q(
          `SELECT c.id, c.name
             FROM sales.customers c
            WHERE c.org_id = $1
            ORDER BY c.name, c.id
            LIMIT $2`,
          [orgId, ORDER_FORM_LIST_MAX + 1],
        );
        const products = await q(
          `SELECT p.sku, p.name, p.unit_price_cents
             FROM sales.products p
            WHERE p.org_id = $1
            ORDER BY p.name, p.sku
            LIMIT $2`,
          [orgId, ORDER_FORM_LIST_MAX + 1],
        );
        return {
          customers: customers.rows.slice(0, ORDER_FORM_LIST_MAX).map((r) => ({ id: String(r.id), name: String(r.name) })),
          products: products.rows.slice(0, ORDER_FORM_LIST_MAX).map((r) => ({ sku: String(r.sku), name: String(r.name), priceCents: num(r.unit_price_cents) })),
          customersTruncated: customers.rows.length > ORDER_FORM_LIST_MAX,
          productsTruncated: products.rows.length > ORDER_FORM_LIST_MAX,
        };
      }),
  };
}
