// seed-company.mjs: copy the demo company's sales data into your own company.
//
//   npm run db:seed        -- --email you@example.com --d1 local  [--org-slug s] [--yes]
//   npm run db:seed:stable -- --email you@example.com --d1 remote [--org-slug s] [--yes]
//
// db:seed writes to the Neon dev branch (.dev.vars); db:seed:stable writes to the
// step-05 branch (.dev.vars.stable). Without --yes nothing is written: the script
// only checks and prints what it would do.
//
// Steps:
//   1. Find your company in the step 05 auth database (D1, learn-mcp-step-05-auth
//      only), where you are owner or admin. --d1 local reads the copy wrangler dev
//      uses; --d1 remote reads the Cloudflare copy.
//   2. In Neon, in one transaction holding an advisory lock for your company:
//      check the demo company is intact, then look at your company's rows.
//        * No rows at all: copy (with --yes) or print the plan.
//        * Rows that match the demo value for value: already seeded, nothing to do.
//        * Anything else: stop and write nothing. The script never overwrites or
//          deletes your data.
//   3. After copying, check everything again before COMMIT. Any failure rolls back.
//
// The connection string is never printed.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { Pool, neonConfig } from "@neondatabase/serverless";
import { fail, redact, loadTarget } from "./lib/target.mjs";

neonConfig.webSocketConstructor = globalThis.WebSocket;

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const D1_NAME = "learn-mcp-step-05-auth";
const DEMO = "demo-company";
const TABLES = ["categories", "customers", "products", "orders", "unallocated_amounts", "order_items"];
const EXPECTED = { categories: 4, customers: 6, products: 10, orders: 42, unallocated_amounts: 3, order_items: 86 };
const EXPECTED_VIEW_ROWS = 83;
const EXPECTED_TOTAL = "24595.75";

// Fixed query: no user input goes into SQL. The email is matched in JavaScript.
const D1_SQL =
  'SELECT o.id AS org_id, o.slug AS org_slug, o.name AS org_name, m.role AS role, u.email AS email ' +
  'FROM "member" AS m ' +
  'JOIN "organization" AS o ON o.id = m.organizationId ' +
  'JOIN "user" AS u ON u.id = m.userId';

// ---------------------------------------------------------------- arguments

function readArgs() {
  let values;
  try {
    ({ values } = parseArgs({
      options: {
        target: { type: "string" },
        email: { type: "string" },
        d1: { type: "string" },
        "org-slug": { type: "string" },
        yes: { type: "boolean", default: false },
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (error) {
    fail(`${error.message}\nUsage: npm run db:seed -- --email <you@example.com> --d1 local|remote [--org-slug <slug>] [--yes]`);
  }
  if (values.target !== "dev" && values.target !== "stable") fail("--target must be dev or stable (use npm run db:seed or db:seed:stable).");
  if (!values.email) fail("--email is required: the email you signed up with in the step 05 server.");
  if (values.d1 !== "local" && values.d1 !== "remote") fail("--d1 must be local (the wrangler dev copy) or remote (the Cloudflare copy).");
  return {
    target: values.target,
    email: values.email.trim().toLowerCase(),
    d1: values.d1,
    orgSlug: values["org-slug"],
    write: values.yes,
  };
}

// ---------------------------------------------------------------- D1 lookup

// Removes // and /* */ comments and trailing commas, leaving strings untouched.
function stripJsonc(text) {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const next = text[i + 1];
    if (inString) {
      out += c;
      if (c === "\\") { out += next ?? ""; i++; }
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') { inString = true; out += c; continue; }
    if (c === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
      continue;
    }
    if (c === "/" && next === "*") {
      const end = text.indexOf("*/", i + 2);
      if (end === -1) fail("wrangler.jsonc has an unterminated /* comment.");
      i = end + 1;
      continue;
    }
    if (c === ",") {
      // Drop a comma that only has whitespace before the next } or ].
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j])) j++;
      if (text[j] === "}" || text[j] === "]") continue;
    }
    out += c;
  }
  return out;
}

function checkWranglerConfig() {
  let config;
  try {
    config = JSON.parse(stripJsonc(readFileSync(path.join(ROOT, "wrangler.jsonc"), "utf8")));
  } catch (error) {
    fail(`Could not read wrangler.jsonc: ${error.message}`);
  }
  const db = (config.d1_databases ?? []).find((d) => d.binding === "DB");
  if (!db) fail("wrangler.jsonc has no D1 database with binding DB.");
  if (db.database_name !== D1_NAME) {
    fail(`wrangler.jsonc binds DB to "${db.database_name}", not ${D1_NAME}. Refusing to look up companies anywhere else.`);
  }
}

function queryD1(where) {
  const wrangler = path.join(ROOT, "node_modules", "wrangler", "bin", "wrangler.js");
  let stdout;
  try {
    // No shell: arguments go to Wrangler exactly as written.
    stdout = execFileSync(
      process.execPath,
      [wrangler, "d1", "execute", D1_NAME, `--${where}`, "--json", "--command", D1_SQL],
      { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 10 * 1024 * 1024 },
    );
  } catch (error) {
    const detail = redact(String(error.stderr || error.stdout || error.message)).trim();
    fail(`Wrangler could not query the ${where} ${D1_NAME} database.\n${detail}`);
  }
  const start = stdout.indexOf("[");
  let parsed;
  try {
    parsed = JSON.parse(stdout.slice(start));
  } catch {
    fail(`Could not read Wrangler's JSON output from the ${where} ${D1_NAME} database.`);
  }
  const result = Array.isArray(parsed) ? parsed[0] : parsed;
  if (!result || result.success === false || !Array.isArray(result.results)) {
    fail(`Wrangler returned no results from the ${where} ${D1_NAME} database.`);
  }
  return result.results;
}

function pickCompany(rows, { email, d1, orgSlug }) {
  const mine = rows.filter((r) => String(r.email).toLowerCase() === email);
  if (mine.length === 0) {
    fail(`No account with that email in the ${d1} ${D1_NAME} database.` +
      (d1 === "local" ? " Sign up at http://localhost:8787 with npm run dev first." : " Sign up on the deployed step 05 server first."));
  }
  // Better Auth can store several roles as "owner,admin".
  const managed = mine.filter((r) => String(r.role).split(",").map((s) => s.trim()).some((role) => role === "owner" || role === "admin"));
  const allowed = managed.filter((r) => r.org_id !== DEMO && r.org_slug !== DEMO);
  if (allowed.length === 0) fail("You are not owner or admin of any company there (the demo company does not count).");

  let chosen;
  if (orgSlug) {
    chosen = allowed.find((r) => r.org_slug === orgSlug);
    if (!chosen) fail(`You are not owner or admin of a company with slug "${orgSlug}".\nYour companies: ${allowed.map((r) => r.org_slug).join(", ")}`);
  } else if (allowed.length === 1) {
    chosen = allowed[0];
  } else {
    fail(`You are owner or admin of ${allowed.length} companies. Choose one with --org-slug:\n` +
      allowed.map((r) => `  ${r.org_slug}  (${r.org_name}, ${r.role})`).join("\n"));
  }
  return chosen;
}

// ---------------------------------------------------------------- Neon queries

// Inside the transaction, errors are thrown (not process.exit) so the finally
// block rolls back and closes the connection.
function stop(message) {
  throw new Error(message);
}

// Each projection is the table's content by natural keys, with no generated ids,
// so two companies can be compared value by value. $P is the company parameter.
const PROJECTIONS = {
  categories: `select c.name from public.categories as c where c.org_id = $P`,
  customers: `select c.name, c.email from public.customers as c where c.org_id = $P`,
  products: `select p.name, c.name as category
               from public.products as p
               join public.categories as c on c.org_id = p.org_id and c.category_id = p.category_id
              where p.org_id = $P`,
  orders: `select o.order_number, o.order_date, c.email as customer_email, o.customer_city_at_order
             from public.orders as o
             join public.customers as c on c.org_id = o.org_id and c.customer_id = o.customer_id
            where o.org_id = $P`,
  unallocated_amounts: `select o.order_number, u.source_row_no, u.amount
                          from public.unallocated_amounts as u
                          join public.orders as o on o.org_id = u.org_id and o.order_id = u.order_id
                         where u.org_id = $P`,
  order_items: `select o.order_number, p.name as product, i.quantity, i.unit_price, i.source_row_no
                  from public.order_items as i
                  join public.orders as o on o.org_id = i.org_id and o.order_id = i.order_id
                  join public.products as p on p.org_id = i.org_id and p.product_id = i.product_id
                 where i.org_id = $P`,
};

const COPY_STEPS = [
  ["categories", `insert into public.categories (org_id, name)
                  select $1::text, d.name from public.categories as d
                   where d.org_id = $2 order by d.name`],
  ["customers", `insert into public.customers (org_id, name, email)
                 select $1::text, d.name, d.email from public.customers as d
                  where d.org_id = $2 order by d.name, d.email`],
  ["products", `insert into public.products (org_id, category_id, name)
                select $1::text, tc.category_id, d.name
                  from public.products as d
                  join public.categories as dc on dc.org_id = d.org_id and dc.category_id = d.category_id
                  join public.categories as tc on tc.org_id = $1::text and tc.name = dc.name
                 where d.org_id = $2 order by d.name`],
  ["orders", `insert into public.orders (org_id, order_number, order_date, customer_id, customer_city_at_order)
              select $1::text, d.order_number, d.order_date, tc.customer_id, d.customer_city_at_order
                from public.orders as d
                join public.customers as dc on dc.org_id = d.org_id and dc.customer_id = d.customer_id
                join public.customers as tc on tc.org_id = $1::text and tc.email = dc.email
               where d.org_id = $2 order by d.order_number`],
  ["unallocated_amounts", `insert into public.unallocated_amounts (org_id, order_id, source_row_no, amount)
                           select $1::text, tor.order_id, d.source_row_no, d.amount
                             from public.unallocated_amounts as d
                             join public.orders as dor on dor.org_id = d.org_id and dor.order_id = d.order_id
                             join public.orders as tor on tor.org_id = $1::text and tor.order_number = dor.order_number
                            where d.org_id = $2 order by d.source_row_no`],
  ["order_items", `insert into public.order_items (org_id, order_id, product_id, quantity, unit_price, source_row_no)
                   select $1::text, tor.order_id, tp.product_id, d.quantity, d.unit_price, d.source_row_no
                     from public.order_items as d
                     join public.orders as dor on dor.org_id = d.org_id and dor.order_id = d.order_id
                     join public.orders as tor on tor.org_id = $1::text and tor.order_number = dor.order_number
                     join public.products as dp on dp.org_id = d.org_id and dp.product_id = d.product_id
                     join public.products as tp on tp.org_id = $1::text and tp.name = dp.name
                    where d.org_id = $2 order by tor.order_id, tp.product_id`],
];

async function checkSchema(client) {
  const { rows } = await client.query(
    `select name, to_regclass('public.' || name) is not null as present
       from unnest($1::text[]) as t(name)`,
    [[...TABLES, "sales_amounts"]],
  );
  const missing = rows.filter((r) => !r.present).map((r) => r.name);
  if (missing.length) stop(`Missing in this Neon branch: ${missing.join(", ")}. Run the migrations first (npm run db:status).`);
}

async function countRows(client, orgId) {
  const counts = {};
  for (const table of TABLES) {
    const { rows } = await client.query(`select count(*)::int as n from public.${table} where org_id = $1`, [orgId]);
    counts[table] = rows[0].n;
  }
  return counts;
}

async function countOtherRows(client, orgId) {
  const counts = {};
  for (const table of TABLES) {
    const { rows } = await client.query(
      `select count(*)::int as n from public.${table} where org_id <> $1 and org_id <> $2`, [orgId, DEMO]);
    counts[table] = rows[0].n;
  }
  return counts;
}

async function viewTotals(client, orgId) {
  const { rows } = await client.query(
    `select count(*)::int as n, coalesce(sum(amount), 0)::text as total
       from public.sales_amounts where org_id = $1`, [orgId]);
  return rows[0];
}

// Compares one table of the target with the demo, both ways.
async function diffTable(client, table, orgId) {
  const target = PROJECTIONS[table].replaceAll("$P", "$1");
  const demo = PROJECTIONS[table].replaceAll("$P", "$2");
  const { rows } = await client.query(
    `with t as (${target}), d as (${demo}),
          extra   as (select * from t except all select * from d),
          missing as (select * from d except all select * from t)
     select (select count(*)::int from extra)   as extra,
            (select count(*)::int from missing) as missing,
            (select coalesce(json_agg(e), '[]') from (select * from extra   limit 3) as e) as extra_sample,
            (select coalesce(json_agg(m), '[]') from (select * from missing limit 3) as m) as missing_sample`,
    [orgId, DEMO],
  );
  return { table, ...rows[0] };
}

async function diffAll(client, orgId) {
  const diffs = [];
  for (const table of TABLES) diffs.push(await diffTable(client, table, orgId));
  return diffs.filter((d) => d.extra > 0 || d.missing > 0);
}

function sameCounts(a, b) {
  return TABLES.every((t) => a[t] === b[t]);
}

function formatCounts(counts) {
  return TABLES.map((t) => `${t} ${counts[t]}`).join(", ");
}

function reportDiffs(diffs) {
  for (const d of diffs) {
    console.error(`  ${d.table}: ${d.extra} row(s) not in the demo, ${d.missing} demo row(s) missing`);
    for (const row of d.extra_sample) console.error(`    only in your company: ${JSON.stringify(row)}`);
    for (const row of d.missing_sample) console.error(`    only in the demo:     ${JSON.stringify(row)}`);
  }
}

async function checkDemo(client) {
  const demoCounts = await countRows(client, DEMO);
  if (!sameCounts(demoCounts, EXPECTED)) {
    stop(`The demo company is not as migration 0004 left it.\n  expected: ${formatCounts(EXPECTED)}\n  found:    ${formatCounts(demoCounts)}`);
  }
  const view = await viewTotals(client, DEMO);
  if (view.n !== EXPECTED_VIEW_ROWS || view.total !== EXPECTED_TOTAL) {
    stop(`The demo company's sales_amounts has ${view.n} rows totalling ${view.total}; expected ${EXPECTED_VIEW_ROWS} totalling ${EXPECTED_TOTAL}.`);
  }
  return demoCounts;
}

// ---------------------------------------------------------------- main

async function main() {
  const args = readArgs();

  checkWranglerConfig();
  console.log(`Looking up your company in the ${args.d1} ${D1_NAME} database...`);
  const company = pickCompany(queryD1(args.d1), args);
  console.log(`Company: ${company.org_name} (slug ${company.org_slug}, id ${company.org_id}), your role: ${company.role}`);

  if (args.target === "dev" && args.d1 === "remote") {
    console.warn("Warning: dev branch with the remote D1. Usually local D1 goes with dev, and remote D1 with stable.");
  }
  if (args.target === "stable" && args.d1 === "local") {
    console.warn("Warning: stable branch with the local D1. Usually remote D1 goes with stable, and local D1 with dev.");
  }

  const target = loadTarget(args.target); // prints the branch and endpoint, never the connection string
  console.log(args.write ? "Mode: write (--yes)" : "Mode: dry run (nothing is written; add --yes to copy)");

  const orgId = company.org_id;
  const pool = new Pool({ connectionString: target.connectionString });
  const client = await pool.connect();
  let open = false;
  try {
    await client.query(args.write ? "begin" : "begin transaction read only");
    open = true;
    await client.query("select pg_advisory_xact_lock(hashtext($1))", [`seed:${orgId}`]);

    await checkSchema(client);
    const demoCounts = await checkDemo(client);
    const before = await countRows(client, orgId);
    const othersBefore = await countOtherRows(client, orgId);
    const empty = TABLES.every((t) => before[t] === 0);

    if (!empty) {
      const diffs = await diffAll(client, orgId);
      const view = await viewTotals(client, orgId);
      if (diffs.length === 0 && view.n === EXPECTED_VIEW_ROWS && view.total === EXPECTED_TOTAL) {
        console.log(`Already seeded: your company matches the demo value for value (${formatCounts(before)}; ${view.n} amounts totalling ${view.total}). Nothing written.`);
        return;
      }
      console.error(`Your company already has sales data that does not match the demo (${formatCounts(before)}).`);
      if (diffs.length) reportDiffs(diffs);
      else console.error(`  sales_amounts: ${view.n} rows totalling ${view.total}; expected ${EXPECTED_VIEW_ROWS} totalling ${EXPECTED_TOTAL}`);
      stop("Stopped without writing anything. The seed script never overwrites or deletes data.");
    }

    if (!args.write) {
      console.log("Your company has no sales data yet. With --yes the script would copy, in one transaction:");
      for (const table of TABLES) console.log(`  ${table}: ${demoCounts[table]} rows`);
      console.log(`Then check: ${EXPECTED_VIEW_ROWS} amounts totalling ${EXPECTED_TOTAL}, no differences from the demo, demo and other companies unchanged.`);
      return;
    }

    for (const [table, sql] of COPY_STEPS) {
      const result = await client.query(sql, [orgId, DEMO]);
      console.log(`  copied ${table}: ${result.rowCount}`);
    }

    // Checks before COMMIT. stop() throws, and the finally block rolls back.
    const after = await countRows(client, orgId);
    if (!sameCounts(after, EXPECTED)) stop(`After copying, expected ${formatCounts(EXPECTED)} but found ${formatCounts(after)}.`);
    const diffs = await diffAll(client, orgId);
    if (diffs.length) { reportDiffs(diffs); stop("After copying, your company differs from the demo."); }
    const view = await viewTotals(client, orgId);
    if (view.n !== EXPECTED_VIEW_ROWS || view.total !== EXPECTED_TOTAL) {
      stop(`After copying, sales_amounts has ${view.n} rows totalling ${view.total}; expected ${EXPECTED_VIEW_ROWS} totalling ${EXPECTED_TOTAL}.`);
    }
    if (!sameCounts(await countRows(client, DEMO), demoCounts)) stop("The demo company changed during the copy.");
    if (!sameCounts(await countOtherRows(client, orgId), othersBefore)) stop("Another company's rows changed during the copy.");

    await client.query("commit");
    open = false;
    console.log(`Seeded ${company.org_name}: ${formatCounts(after)}; ${view.n} amounts totalling ${view.total}.`);
  } finally {
    if (open) await client.query("rollback").catch(() => {});
    client.release();
    await pool.end();
  }
}

main().catch((error) => {
  console.error(redact(String(error?.message ?? error)));
  process.exitCode = 1;
});
