// Seeds one fictional demo company's sales data into a REAL Better Auth
// organization, for trying the tools on the step-10 branch.
//
// The rows are the same fictional rows as neon/seed/demo.sql (a test checks
// they match), with org_id replaced by the organization ID the operator gives.
// Row IDs are reused as they are: every primary key starts with org_id, so the
// same demo IDs in two organizations never collide.
//
// Safety:
// - One transaction. SET LOCAL ROLE stockroom_owner first, so forced
//   row-level security applies even though the owner connection (neondb_owner
//   on Neon) has BYPASSRLS; then app.tenant_id is set transaction-locally
//   before any sales table is read or written. Every statement also names
//   the organization in its WHERE or VALUES.
// - A transaction-level advisory lock, so two seed runs cannot interleave.
// - Dry run by default (a READ ONLY transaction that is rolled back).
// - Empty organization: seed. Exactly the demo rows already: "already
//   seeded", no writes. Anything else: refuse, with counts only. Values of
//   rows that are not demo rows are never shown.
import { MigrationError, type MigrationSession } from "./neon-migrator.ts";

type Customer = { id: string; name: string; city: string | null };
// description: the plain sentence search by meaning uses (Step 08, migration 0010).
type Product = { id: string; sku: string; name: string; unitPriceCents: number; description: string };
type Order = { id: string; orderNumber: string; customerId: string; status: string; orderedAt: string };
type Item = { orderId: string; lineNo: number; productId: string; quantity: number; unitPriceCents: number };
export type DemoDataset = { label: string; customers: Customer[]; products: Product[]; orders: Order[]; items: Item[] };

const A = (kind: number, n: number) => `a${kind}000000-0000-4000-8000-00000000000${n}`;
const B = (kind: number, n: number) => `b${kind}000000-0000-4000-8000-00000000000${n}`;

export const DEMO_DATASETS: Readonly<Record<"harbor" | "ridgeline", DemoDataset>> = {
  harbor: {
    label: "Harbor Supply (demo)",
    customers: [
      { id: A(1, 1), name: "Bayside Hardware (demo)", city: "Port Example" },
      { id: A(1, 2), name: "Cedar Lane Builders (demo)", city: "Sample City" },
      { id: A(1, 3), name: "Dockside Paints (demo)", city: "Port Example" },
    ],
    products: [
      { id: A(2, 1), sku: "HS-ROPE-10", name: "Marine rope, 10 m", unitPriceCents: 2499, description: "Ten metres of braided marine rope for mooring boats and tying down heavy loads, resistant to salt water." },
      { id: A(2, 2), sku: "HS-CLEAT-S", name: "Steel cleat, small", unitPriceCents: 899, description: "A small stainless steel cleat that bolts to a dock or deck so a rope can be tied off quickly." },
      { id: A(2, 3), sku: "HS-TARP-L", name: "Canvas tarp, large", unitPriceCents: 5450, description: "A large waterproof canvas tarpaulin for covering cargo, boats or equipment outdoors in rain and sun." },
    ],
    orders: [
      { id: A(3, 1), orderNumber: "SO-1001", customerId: A(1, 1), status: "shipped", orderedAt: "2026-11-02T09:15:00.000Z" },
      { id: A(3, 2), orderNumber: "SO-1002", customerId: A(1, 2), status: "paid", orderedAt: "2026-11-10T14:30:00.000Z" },
      { id: A(3, 3), orderNumber: "SO-1003", customerId: A(1, 3), status: "cancelled", orderedAt: "2026-11-18T11:00:00.000Z" },
      { id: A(3, 4), orderNumber: "SO-1004", customerId: A(1, 1), status: "pending", orderedAt: "2026-12-01T08:45:00.000Z" },
    ],
    items: [
      { orderId: A(3, 1), lineNo: 1, productId: A(2, 1), quantity: 4, unitPriceCents: 2499 },
      { orderId: A(3, 1), lineNo: 2, productId: A(2, 2), quantity: 10, unitPriceCents: 899 },
      { orderId: A(3, 2), lineNo: 1, productId: A(2, 3), quantity: 2, unitPriceCents: 5450 },
      { orderId: A(3, 3), lineNo: 1, productId: A(2, 1), quantity: 1, unitPriceCents: 2499 },
      { orderId: A(3, 4), lineNo: 1, productId: A(2, 2), quantity: 6, unitPriceCents: 899 },
      { orderId: A(3, 4), lineNo: 2, productId: A(2, 3), quantity: 1, unitPriceCents: 5450 },
    ],
  },
  ridgeline: {
    label: "Ridgeline Retail (demo)",
    customers: [
      { id: B(1, 1), name: "Summit Outfitters (demo)", city: "Highland Example" },
      { id: B(1, 2), name: "Valley Home Goods (demo)", city: "Sample Valley" },
    ],
    products: [
      { id: B(2, 1), sku: "RR-LAMP-01", name: "Desk lamp", unitPriceCents: 3999, description: "An adjustable desk lamp with a warm LED light for reading and working at a desk." },
      { id: B(2, 2), sku: "RR-RUG-02", name: "Wool rug, 2 x 3 m", unitPriceCents: 18900, description: "A soft wool rug, two by three metres, that warms and quiets a living room floor." },
    ],
    orders: [
      { id: B(3, 1), orderNumber: "SO-1001", customerId: B(1, 1), status: "paid", orderedAt: "2026-11-05T10:00:00.000Z" },
      { id: B(3, 2), orderNumber: "SO-1002", customerId: B(1, 2), status: "shipped", orderedAt: "2026-11-20T16:20:00.000Z" },
      { id: B(3, 3), orderNumber: "SO-2001", customerId: B(1, 1), status: "pending", orderedAt: "2026-12-02T12:00:00.000Z" },
    ],
    items: [
      { orderId: B(3, 1), lineNo: 1, productId: B(2, 2), quantity: 1, unitPriceCents: 18900 },
      { orderId: B(3, 2), lineNo: 1, productId: B(2, 1), quantity: 3, unitPriceCents: 3999 },
      { orderId: B(3, 3), lineNo: 1, productId: B(2, 1), quantity: 2, unitPriceCents: 3999 },
      { orderId: B(3, 3), lineNo: 2, productId: B(2, 2), quantity: 1, unitPriceCents: 18900 },
    ],
  },
};

export type DatasetName = keyof typeof DEMO_DATASETS;

/** Advisory-lock key for demo seeding (the migration runner uses 7007, 1). */
export const SEED_LOCK_KEY: readonly [number, number] = [7007, 2];

// Same shape withTenant() accepts for a company ID.
const ORG_ID_SHAPE = /^[A-Za-z0-9_-]{1,128}$/;

export function checkTargetOrgId(orgId: string | undefined): string {
  if (!orgId) throw new MigrationError("Give the Better Auth organization ID with --org <id>.");
  if (!ORG_ID_SHAPE.test(orgId)) throw new MigrationError("That organization ID is not valid (letters, digits, - and _ only, up to 128).");
  if (/^demo-org-/i.test(orgId)) throw new MigrationError("demo-org-* IDs belong to the offline test seed. Use a real Better Auth organization ID.");
  return orgId;
}

type TableDiff = { table: string; expected: number; found: number; matching: number; missing: string[]; different: string[]; unexpected: number };
export type SeedOutcome =
  | { outcome: "would_seed" | "seeded"; orgId: string; dataset: DatasetName; counts: Record<string, number> }
  | { outcome: "already_seeded"; orgId: string; dataset: DatasetName; counts: Record<string, number> };

export class SeedRefused extends MigrationError {
  readonly diffs: TableDiff[];
  constructor(message: string, diffs: TableDiff[]) {
    super(message);
    this.name = "SeedRefused";
    this.diffs = diffs;
  }
}

const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : new Date(String(v)).toISOString());

// Each table as [demo key, comparable value] pairs. The key of a demo row is
// shown in a refusal (it is fictional); values of other rows never are.
function expectedRows(d: DemoDataset) {
  return {
    customers: d.customers.map((c) => [c.id, JSON.stringify([c.name, c.city])] as const),
    products: d.products.map((p) => [p.id, JSON.stringify([p.sku, p.name, p.unitPriceCents])] as const),
    orders: d.orders.map((o) => [o.id, JSON.stringify([o.orderNumber, o.customerId, o.status, o.orderedAt])] as const),
    order_items: d.items.map((i) => [`${i.orderId}#${i.lineNo}`, JSON.stringify([i.productId, i.quantity, i.unitPriceCents])] as const),
  };
}

async function foundRows(q: MigrationSession, orgId: string) {
  const customers = await q.query(`SELECT id::text AS id, name, city FROM sales.customers WHERE org_id = $1`, [orgId]);
  const products = await q.query(`SELECT id::text AS id, sku, name, unit_price_cents FROM sales.products WHERE org_id = $1`, [orgId]);
  const orders = await q.query(`SELECT id::text AS id, order_number, customer_id::text AS customer_id, status, ordered_at FROM sales.orders WHERE org_id = $1`, [orgId]);
  const items = await q.query(
    `SELECT order_id::text AS order_id, line_no, product_id::text AS product_id, quantity, unit_price_cents FROM sales.order_items WHERE org_id = $1`,
    [orgId],
  );
  return {
    customers: customers.rows.map((r) => [String(r.id), JSON.stringify([r.name, r.city ?? null])] as const),
    products: products.rows.map((r) => [String(r.id), JSON.stringify([r.sku, r.name, Number(r.unit_price_cents)])] as const),
    orders: orders.rows.map((r) => [String(r.id), JSON.stringify([r.order_number, r.customer_id, r.status, iso(r.ordered_at)])] as const),
    order_items: items.rows.map((r) => [`${r.order_id}#${Number(r.line_no)}`, JSON.stringify([r.product_id, Number(r.quantity), Number(r.unit_price_cents)])] as const),
  };
}

function diffTable(table: string, expected: readonly (readonly [string, string])[], found: readonly (readonly [string, string])[]): TableDiff {
  const want = new Map(expected);
  const have = new Map(found);
  const missing: string[] = [];
  const different: string[] = [];
  let matching = 0;
  for (const [key, value] of want) {
    const got = have.get(key);
    if (got === undefined) missing.push(key);
    else if (got !== value) different.push(key);
    else matching++;
  }
  const unexpected = [...have.keys()].filter((k) => !want.has(k)).length;
  return { table, expected: want.size, found: have.size, matching, missing, different, unexpected };
}

/** One line per table, counts plus at most three demo keys. */
export function formatDiffs(diffs: TableDiff[]): string[] {
  const few = (keys: string[]) => (keys.length ? ` (${keys.slice(0, 3).join(", ")}${keys.length > 3 ? ", ..." : ""})` : "");
  return diffs.map(
    (d) =>
      `${d.table}: expected ${d.expected}, found ${d.found}, matching ${d.matching}, missing ${d.missing.length}${few(d.missing)}, different ${d.different.length}${few(d.different)}, not demo rows ${d.unexpected}`,
  );
}

/**
 * Seeds `dataset` into organization `orgId`, or (write: false) reports what it
 * would do. Throws SeedRefused when the organization already has other data.
 */
export async function seedDemo(db: MigrationSession, options: { orgId: string; dataset: DatasetName; write: boolean }): Promise<SeedOutcome> {
  const orgId = checkTargetOrgId(options.orgId);
  const data = DEMO_DATASETS[options.dataset];
  if (!data) throw new MigrationError("Unknown dataset. Use harbor or ridgeline.");
  const counts = { customers: data.customers.length, products: data.products.length, orders: data.orders.length, order_items: data.items.length };

  await db.query("BEGIN");
  try {
    if (!options.write) await db.query("SET TRANSACTION READ ONLY");
    // Act as the table owner, which forced row-level security applies to,
    // instead of the connection's own role (which may bypass it).
    await db.query("SET LOCAL ROLE stockroom_owner");
    await db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    await db.query("SELECT pg_advisory_xact_lock($1, $2)", [...SEED_LOCK_KEY]);

    // This command writes the SHARED database. An enterprise company's data
    // belongs in its dedicated database, so never seed it here.
    const tier = await db.query(`SELECT tier FROM stockroom.tenants WHERE org_id = $1`, [orgId]);
    if (tier.rows[0]?.tier === "enterprise") {
      throw new MigrationError("This organization is on the enterprise tier. Its sales data belongs in its dedicated database, not the shared one. Nothing was changed.");
    }

    const found = await foundRows(db, orgId);
    const want = expectedRows(data);
    const diffs = (Object.keys(want) as (keyof typeof want)[]).map((t) => diffTable(t, want[t], found[t]));
    const total = diffs.reduce((n, d) => n + d.found, 0);
    const exact = diffs.every((d) => d.matching === d.expected && d.found === d.expected);

    if (exact) {
      await db.query("ROLLBACK");
      return { outcome: "already_seeded", orgId, dataset: options.dataset, counts };
    }
    if (total > 0) {
      throw new SeedRefused("This organization already has sales data that is not exactly the demo data. Nothing was changed.", diffs);
    }
    if (!options.write) {
      await db.query("ROLLBACK");
      return { outcome: "would_seed", orgId, dataset: options.dataset, counts };
    }

    for (const c of data.customers) {
      await db.query(`INSERT INTO sales.customers (org_id, id, name, city) VALUES ($1, $2, $3, $4)`, [orgId, c.id, c.name, c.city]);
    }
    for (const p of data.products) {
      await db.query(`INSERT INTO sales.products (org_id, id, sku, name, unit_price_cents, description) VALUES ($1, $2, $3, $4, $5, $6)`, [orgId, p.id, p.sku, p.name, p.unitPriceCents, p.description]);
    }
    for (const o of data.orders) {
      await db.query(`INSERT INTO sales.orders (org_id, id, order_number, customer_id, status, ordered_at) VALUES ($1, $2, $3, $4, $5, $6)`, [
        orgId,
        o.id,
        o.orderNumber,
        o.customerId,
        o.status,
        o.orderedAt,
      ]);
    }
    for (const i of data.items) {
      await db.query(`INSERT INTO sales.order_items (org_id, order_id, line_no, product_id, quantity, unit_price_cents) VALUES ($1, $2, $3, $4, $5, $6)`, [
        orgId,
        i.orderId,
        i.lineNo,
        i.productId,
        i.quantity,
        i.unitPriceCents,
      ]);
    }
    // Read back inside the same transaction before committing.
    const after = await foundRows(db, orgId);
    const check = (Object.keys(want) as (keyof typeof want)[]).map((t) => diffTable(t, want[t], after[t]));
    if (!check.every((d) => d.matching === d.expected && d.found === d.expected)) {
      throw new SeedRefused("The seeded rows did not read back exactly. Rolled back.", check);
    }
    await db.query("COMMIT");
    return { outcome: "seeded", orgId, dataset: options.dataset, counts };
  } catch (err) {
    await db.query("ROLLBACK").catch(() => {});
    throw err;
  }
}
