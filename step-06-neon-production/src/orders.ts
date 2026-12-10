import { forTenant } from "./db";

// create_order's SQL, kept apart from the read-only queries in src/sales.ts
// because it is the server's only write. The rules:
//
//   * One transaction, opened by forTenant (src/db.ts) for `orgId`. The order
//     and all its items are inserted together, or nothing is: any refusal or
//     error rolls the whole order back.
//   * The company is always `orgId`, from the verified identity, never input.
//     forTenant sets app.tenant_id to it for this transaction only, so the
//     row-level security policies' WITH CHECK refuses any row for another
//     company, and every lookup and insert also filters on it.
//   * The price is copied by Postgres itself: each item's unit_price comes from
//     products.current_unit_price in the same INSERT ... SELECT, inside the same
//     transaction, never from a value the model sends.
//   * Only verified prices are used. Migration 0006 backfilled inferred prices
//     from past sales; until an owner verifies or sets a price with
//     npm run catalog:prices, the product can't be ordered.
//   * Historical rows are never changed: this file only inserts.
//   * A product or customer that doesn't exist and one that belongs to another
//     company get the same "not found" message.

export const MAX_ITEMS = 50;
export const MAX_QUANTITY = 10_000;

export type NewOrder = {
  orderNumber: string;
  /** YYYY-MM-DD, already checked: a real date, not in the future. */
  orderDate: string;
  /** The customer's email, or their exact name. */
  customer: string;
  /** The city to record on the order, or null to reuse the customer's latest one. */
  city: string | null;
  /** Distinct products (case-insensitive), each with a whole quantity. */
  items: { product: string; quantity: number }[];
};

export type CreatedOrder = {
  order_number: string;
  order_date: string;
  customer: string;
  city: string;
  items: { product: string; quantity: number; unit_price: string; line_total: string }[];
  total: string;
};

/** A refusal the model can fix: nothing was written, and the message says what to change. */
export class OrderRefused extends Error {}

// Postgres reports a duplicate key as SQLSTATE 23505 with the constraint's name.
function isDuplicateOrderNumber(error: unknown): boolean {
  const e = error as { code?: unknown; constraint_name?: unknown } | null;
  return e?.code === "23505" && e.constraint_name === "orders_org_id_order_number_key";
}

function cents(value: string): number {
  return Math.round(Number(value) * 100);
}

export async function createOrder(orgId: string, order: NewOrder): Promise<CreatedOrder> {
  const duplicate = () =>
    new OrderRefused(
      `Order number ${order.orderNumber} is already used in your company. Nothing was saved. ` +
        "Choose a different order number (list_orders shows the existing ones) and try again.",
    );
  try {
    return await forTenant(orgId, "read write", async (tx) => {
      // 1. The order number must be new (the unique key also guards a race).
      const [taken] = await tx`
        select 1 as taken from public.orders
         where org_id = ${orgId} and order_number = ${order.orderNumber}`;
      if (taken) throw duplicate();

      // 2. The customer, by email or exact name, ignoring case.
      const customers = await tx`
        select customer_id, name
          from public.customers
         where org_id = ${orgId}
           and (lower(email) = lower(${order.customer}) or lower(name) = lower(${order.customer}))
         order by customer_id
         limit 2`;
      if (customers.length === 0) {
        throw new OrderRefused(
          `No customer "${order.customer}" was found in your company. Nothing was saved. ` +
            "Use the customer's email or their exact name as shown by list_orders. New customers can't be added from here.",
        );
      }
      if (customers.length > 1) {
        throw new OrderRefused(`More than one customer is named "${order.customer}". Nothing was saved. Use the customer's email instead.`);
      }
      const customerId = Number(customers[0].customer_id);
      const customerName = String(customers[0].name);

      // 3. The city recorded on the order: as given, or the customer's latest one.
      let city = order.city;
      if (city === null) {
        const [latest] = await tx`
          select customer_city_at_order as city
            from public.orders
           where org_id = ${orgId} and customer_id = ${customerId}
           order by order_date desc, order_id desc
           limit 1`;
        if (!latest) {
          throw new OrderRefused(`${customerName} has no earlier order to take a city from. Nothing was saved. Ask the user for the city and pass it.`);
        }
        city = String(latest.city);
      }

      // 4. The products and their catalog prices. All problems are reported at once.
      //    The names travel as one JSON text parameter. It is cast ::text first:
      //    with a bare ::jsonb, postgres.js would JSON-encode the string a second
      //    time and Postgres would see one JSON string instead of an array.
      const wanted = order.items.map((i) => i.product);
      const products = await tx`
        select product_id, name,
               current_unit_price::text as price,
               (current_unit_price_verified_at is not null) as verified
          from public.products
         where org_id = ${orgId}
           and lower(name) in (select lower(x) from jsonb_array_elements_text(${JSON.stringify(wanted)}::text::jsonb) as t(x))`;
      const byName = new Map(products.map((p) => [String(p.name).toLowerCase(), p]));
      const missing = wanted.filter((name) => !byName.has(name.toLowerCase()));
      const noPrice = products.filter((p) => p.price === null).map((p) => String(p.name));
      const unverified = products.filter((p) => p.price !== null && !p.verified).map((p) => String(p.name));
      const problems: string[] = [];
      if (missing.length > 0) {
        problems.push(
          `Not found in your company's products: ${missing.join(", ")}. Use the exact product names, as shown by get_sales_summary with group_by product.`,
        );
      }
      if (noPrice.length > 0) {
        problems.push(`No catalog price yet, so they can't be ordered: ${noPrice.join(", ")}. A company owner must set a price first.`);
      }
      if (unverified.length > 0) {
        problems.push(
          `Their catalog price was inferred from past sales and hasn't been verified yet: ${unverified.join(", ")}. ` +
            "A company owner must review and verify it (npm run catalog:prices) before these can be ordered.",
        );
      }
      if (problems.length > 0) {
        throw new OrderRefused(`Nothing was saved. ${problems.join(" ")} You can also remove those items and try again.`);
      }

      // 5. The order itself.
      const [created] = await tx`
        insert into public.orders (org_id, order_number, order_date, customer_id, customer_city_at_order)
        values (${orgId}, ${order.orderNumber}, ${order.orderDate}::date, ${customerId}, ${city})
        returning order_id`;
      const orderId = Number(created.order_id);

      // 6. Each item, with unit_price copied from the verified catalog price by
      //    Postgres in the same statement. No price ever comes from input.
      const items: CreatedOrder["items"] = [];
      for (const item of order.items) {
        const product = byName.get(item.product.toLowerCase())!;
        const [row] = await tx`
          insert into public.order_items (org_id, order_id, product_id, quantity, unit_price)
          select p.org_id, ${orderId}, p.product_id, ${item.quantity}, p.current_unit_price
            from public.products as p
           where p.org_id = ${orgId} and p.product_id = ${Number(product.product_id)}
             and p.current_unit_price is not null
             and p.current_unit_price_verified_at is not null
          returning unit_price::text as unit_price,
                    (quantity * unit_price)::numeric(12, 2)::text as line_total`;
        if (!row) {
          // The price was removed or unverified between step 4 and now.
          throw new OrderRefused(`The price of ${String(product.name)} changed while saving. Nothing was saved. Try again.`);
        }
        items.push({
          product: String(product.name),
          quantity: item.quantity,
          unit_price: String(row.unit_price),
          line_total: String(row.line_total),
        });
      }

      const totalCents = items.reduce((sum, i) => sum + cents(i.line_total), 0);
      return {
        order_number: order.orderNumber,
        order_date: order.orderDate,
        customer: customerName,
        city,
        items,
        total: (totalCents / 100).toFixed(2),
      };
    });
  } catch (error) {
    if (isDuplicateOrderNumber(error)) throw duplicate();
    throw error;
  }
}
