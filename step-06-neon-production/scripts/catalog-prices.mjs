// catalog-prices.mjs: review, verify and set products.current_unit_price, the
// catalog price create_order copies into new order items. OWNER ONLY: it
// connects with the owner role from .env.owner.dev / .env.owner.stable, never
// through the Worker, and no MCP tool can change a price.
//
//   npm run catalog:prices        -- --org <orgId> [command] [options]   step-06-dev
//   npm run catalog:prices:stable -- --org <orgId> [command] [options]   step-06
//
// Commands (list is the default):
//   list                               every product with its price, whether it
//                                      is verified, and its latest known sale price
//   verify --product <id> | --all      confirm the current price as it is
//   set --product <id> --price 12.50   set a new price (and mark it verified)
//   infer                              fill products with NO price from their latest
//                                      known sale price, unverified (for example
//                                      after npm run db:seed)
//
// Every command except list only shows what it would change, until you add --yes.
//
// Why "verify": migration 0006 filled current_unit_price from each product's
// latest known sale price. Those are INFERRED starting values, not confirmed
// catalog prices, so create_order refuses any product whose price is NULL or
// unverified. Review the list, then verify or correct each price.
//
// Rules this script keeps:
//   * It only ever updates public.products, one company at a time. It never
//     changes order_items.unit_price: past sales keep the price they had.
//   * Each run is one transaction that first sets app.tenant_id to the chosen
//     company (set_config(..., true)), so it also works under row-level security
//     (migration 0007) for an owner role without BYPASSRLS.
//   * Values travel as parameters, never as SQL text.
//   * The connection string is never printed.
//
// Your company id (orgId) is shown by the get_my_access tool in Claude, or use
// demo-company for the demo data.
import { parseArgs } from "node:util";
import { Pool, neonConfig } from "@neondatabase/serverless";
import { fail, redact, loadTarget } from "./lib/target.mjs";

neonConfig.webSocketConstructor = globalThis.WebSocket;

const USAGE =
  "Usage: npm run catalog:prices -- --org <orgId> [list | verify --product <id> | verify --all | " +
  "set --product <id> --price <12.50> | infer] [--yes]";
const COMMANDS = ["list", "verify", "set", "infer"];
// Up to 99,999,999.99, at most two decimals: the range of numeric(10, 2).
const PRICE = /^\d{1,8}(\.\d{1,2})?$/;

function readArgs() {
  let values, positionals;
  try {
    ({ values, positionals } = parseArgs({
      options: {
        target: { type: "string" },
        org: { type: "string" },
        product: { type: "string" },
        price: { type: "string" },
        all: { type: "boolean", default: false },
        yes: { type: "boolean", default: false },
      },
      strict: true,
      allowPositionals: true,
    }));
  } catch (error) {
    fail(`${error.message}\n${USAGE}`);
  }
  const command = positionals[0] ?? "list";
  if (positionals.length > 1 || !COMMANDS.includes(command)) fail(`Unknown command "${positionals.join(" ")}".\n${USAGE}`);
  if (values.target !== "dev" && values.target !== "stable") fail("Use npm run catalog:prices or catalog:prices:stable.");
  const org = values.org?.trim();
  if (!org) fail(`--org is required: the company id (get_my_access shows it).\n${USAGE}`);

  let productId = null;
  if (values.product !== undefined) {
    if (!/^\d{1,9}$/.test(values.product)) fail("--product must be a product id number from the list.");
    productId = Number(values.product);
  }
  if (command === "verify" && (productId === null) === !values.all) fail("verify needs either --product <id> or --all.");
  if (command === "set") {
    if (productId === null) fail("set needs --product <id>.");
    if (values.price === undefined || !PRICE.test(values.price)) {
      fail("set needs --price, a number with at most two decimals, for example --price 12.50.");
    }
  }
  if ((command === "list" || command === "infer") && (productId !== null || values.all || values.price !== undefined)) {
    fail(`${command} takes no --product, --all or --price.`);
  }
  return { target: values.target, org, command, productId, price: values.price ?? null, all: values.all, write: values.yes };
}

// The same rule as migration 0006: newest order date, then newest order.
const LATEST_SALE = `
  (select i.unit_price
     from public.order_items as i
     join public.orders as o on o.org_id = i.org_id and o.order_id = i.order_id
    where i.org_id = p.org_id and i.product_id = p.product_id and i.unit_price is not null
    order by o.order_date desc, o.order_id desc
    limit 1)`;

async function listProducts(client, org) {
  const { rows } = await client.query(
    `select p.product_id, p.name, c.name as category,
            p.current_unit_price::text as price,
            p.current_unit_price_verified_at as verified_at,
            ${LATEST_SALE}::text as latest_sale_price
       from public.products as p
       join public.categories as c on c.org_id = p.org_id and c.category_id = p.category_id
      where p.org_id = $1
      order by p.product_id`,
    [org],
  );
  return rows;
}

function printProducts(rows) {
  if (rows.length === 0) {
    console.log("\nThis company has no products. Check --org (get_my_access shows your company id).");
    return;
  }
  console.log("");
  console.table(
    rows.map((r) => ({
      id: r.product_id,
      product: r.name,
      category: r.category,
      price: r.price ?? "(none)",
      status: r.price === null ? "NO PRICE" : r.verified_at ? `verified ${r.verified_at.toISOString().slice(0, 10)}` : "UNVERIFIED (inferred)",
      "latest sale price": r.latest_sale_price ?? "(none)",
    })),
  );
  const unverified = rows.filter((r) => r.price !== null && !r.verified_at).length;
  const missing = rows.filter((r) => r.price === null).length;
  console.log(
    `${rows.length} product(s): ${rows.length - unverified - missing} verified, ${unverified} unverified, ${missing} with no price.` +
      (unverified + missing > 0 ? " create_order refuses unverified and missing prices." : ""),
  );
}

async function main() {
  const args = readArgs();
  const target = loadTarget(args.target); // prints the branch, never the connection string
  console.log(`Company: ${args.org}`);
  const pool = new Pool({ connectionString: target.connectionString });
  const client = await pool.connect();
  try {
    await client.query("begin");
    // The company for this transaction only, so row-level security (0007) lets
    // this script see and change exactly this company's rows.
    await client.query("select set_config('app.tenant_id', $1, true)", [args.org]);

    const before = await listProducts(client, args.org);
    if (args.command === "list") {
      printProducts(before);
      await client.query("rollback");
      return;
    }

    let sql;
    let params;
    if (args.command === "verify") {
      sql = `update public.products as p
                set current_unit_price_verified_at = now()
              where p.org_id = $1 and p.current_unit_price is not null
                and p.current_unit_price_verified_at is null
                and ($2::int is null or p.product_id = $2::int)
             returning p.product_id, p.name, p.current_unit_price::text as price`;
      params = [args.org, args.productId];
      if (args.productId !== null) {
        const row = before.find((r) => r.product_id === args.productId);
        if (!row) fail(`No product ${args.productId} in this company. Run list to see the ids.`);
        if (row.price === null) fail(`Product ${args.productId} has no price to verify. Use set --product ${args.productId} --price <price>.`);
        if (row.verified_at) fail(`Product ${args.productId}'s price is already verified.`);
      }
    } else if (args.command === "set") {
      if (!before.some((r) => r.product_id === args.productId)) fail(`No product ${args.productId} in this company. Run list to see the ids.`);
      sql = `update public.products as p
                set current_unit_price = $3::numeric(10, 2), current_unit_price_verified_at = now()
              where p.org_id = $1 and p.product_id = $2::int
             returning p.product_id, p.name, p.current_unit_price::text as price`;
      params = [args.org, args.productId, args.price];
    } else {
      // infer: only products with no price at all; never overwrites a price.
      sql = `update public.products as p
                set current_unit_price = ${LATEST_SALE}
              where p.org_id = $1 and p.current_unit_price is null
                and ${LATEST_SALE} is not null
             returning p.product_id, p.name, p.current_unit_price::text as price`;
      params = [args.org];
    }

    const { rows: changed } = await client.query(sql, params);
    const verb = { verify: "verified", set: "set and verified", infer: "given an inferred, unverified price" }[args.command];
    if (changed.length === 0) {
      console.log("\nNothing to change.");
      await client.query("rollback");
      return;
    }
    console.log(`\n${changed.length} product(s) ${args.write ? "" : "would be "}${verb}:`);
    for (const r of changed) {
      const old = before.find((b) => b.product_id === r.product_id);
      console.log(`  ${r.product_id}  ${r.name}: ${old?.price ?? "(none)"} -> ${r.price}`);
    }
    if (!args.write) {
      await client.query("rollback");
      console.log("\nNothing was written. Run the same command with --yes to apply it.");
      return;
    }
    await client.query("commit");
    console.log("\nSaved. order_items.unit_price (past sales) was not touched.");
    // Show the result, again inside a transaction scoped to this company.
    await client.query("begin");
    await client.query("select set_config('app.tenant_id', $1, true)", [args.org]);
    printProducts(await listProducts(client, args.org));
    await client.query("rollback");
  } catch (error) {
    await client.query("rollback").catch(() => {});
    fail(redact(error.message ?? error));
  } finally {
    client.release();
    await pool.end();
  }
}

await main();
