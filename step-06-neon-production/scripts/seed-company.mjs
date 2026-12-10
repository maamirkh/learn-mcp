// seed-company.mjs: copy the demo company's sales data into your own company.
//
//   npm run db:seed        -- --email you@example.com --d1 local  [--org-slug s] [--yes]
//   npm run db:seed:stable -- --email you@example.com --d1 remote [--org-slug s] [--yes]
//
// db:seed writes to the step-06-dev branch (.env.owner.dev); db:seed:stable writes
// to the step-06 branch (.env.owner.stable), both as the owner role. Without --yes nothing is written: the script
// only checks and prints what it would do.
//
// Steps:
//   1. Find your company in the step 06 auth database (D1, learn-mcp-step-06-auth
//      only), where you are owner or admin. --d1 local reads the copy wrangler dev
//      uses; --d1 remote reads the Cloudflare copy.
//   2. In Neon, in one transaction holding an advisory lock for your company,
//      always under a tenant context (set_config('app.tenant_id', ..., true)),
//      the same way the Worker's forTenant() works:
//        a. Demo context: read the demo company's rows into JavaScript and check
//           they are as migration 0004 left them.
//        b. Your company's context: read your rows and compare them with the
//           demo rows in JavaScript.
//             * No rows at all: copy (with --yes) or print the plan.
//             * Rows that match the demo value for value: already seeded.
//             * Anything else: stop and write nothing. The script never
//               overwrites or deletes your data.
//        c. Still in your company's context: insert the demo rows from
//           JavaScript. No statement reads another company's rows, so once
//           migration 0007 is applied, row-level security (USING and WITH CHECK)
//           holds even if the owner role does not bypass it.
//   3. After copying, check everything again before COMMIT: your company in its
//      own context, then the demo in the demo context. Any failure rolls back.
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
const D1_NAME = "learn-mcp-step-06-auth";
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
  if (!values.email) fail("--email is required: the email you signed up with in the step 06 server.");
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
      (d1 === "local" ? " Sign up at http://localhost:8787 with npm run dev first." : " Sign up on the deployed step 06 server first."));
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

// Every read and write runs under a tenant context, the same way the Worker's
// forTenant() does: set_config(..., true) lasts until the end of the transaction,
// and calling it again switches company. Once migration 0007 is applied, the
// row-level security policy only shows (USING) and only accepts (WITH CHECK)
// rows of that company, for every role that does not bypass row-level security.
async function setTenant(client, orgId) {
  const { rows } = await client.query("select set_config('app.tenant_id', $1, true) as tenant", [orgId]);
  if (rows[0].tenant !== orgId) stop("Could not set the tenant context.");
}

// A read for one company must run under that company's context. The queries
// also keep "where org_id = $1", so they give the same answer before 0007.
async function requireTenant(client, orgId) {
  const { rows } = await client.query("select current_setting('app.tenant_id', true) as tenant");
  if (rows[0].tenant !== orgId) stop(`Internal error: a query for ${orgId} ran under another tenant context.`);
}

// Each projection is the table's content by natural keys, with no generated ids,
// so two companies can be compared value by value in JavaScript. Dates and money
// are cast to text so they compare exactly. Column order is fixed by the SELECT.
const PROJECTIONS = {
  categories: `select c.name from public.categories as c where c.org_id = $1`,
  customers: `select c.name, c.email from public.customers as c where c.org_id = $1`,
  products: `select p.name, c.name as category
               from public.products as p
               join public.categories as c on c.org_id = p.org_id and c.category_id = p.category_id
              where p.org_id = $1`,
  orders: `select o.order_number, o.order_date::text as order_date, c.email as customer_email, o.customer_city_at_order
             from public.orders as o
             join public.customers as c on c.org_id = o.org_id and c.customer_id = o.customer_id
            where o.org_id = $1`,
  unallocated_amounts: `select o.order_number, u.source_row_no, u.amount::text as amount
                          from public.unallocated_amounts as u
                          join public.orders as o on o.org_id = u.org_id and o.order_id = u.order_id
                         where u.org_id = $1`,
  order_items: `select o.order_number, p.name as product, i.quantity, i.unit_price::text as unit_price, i.source_row_no
                  from public.order_items as i
                  join public.orders as o on o.org_id = i.org_id and o.order_id = i.order_id
                  join public.products as p on p.org_id = i.org_id and p.product_id = i.product_id
                 where i.org_id = $1`,
};

// Inserts for the company in the current tenant context ($1), from the demo rows
// read into JavaScript. No statement reads another company's rows: generated ids
// are looked up by natural key among the target company's own rows. ORDER BY
// keeps the generated ids in the same order as the earlier version of this script.
const COPY_STEPS = [
  {
    table: "categories",
    columns: ["name"],
    sql: `insert into public.categories (org_id, name)
          select $1::text, t.name from unnest($2::text[]) as t(name) order by t.name`,
  },
  {
    table: "customers",
    columns: ["name", "email"],
    sql: `insert into public.customers (org_id, name, email)
          select $1::text, t.name, t.email from unnest($2::text[], $3::text[]) as t(name, email)
           order by t.name, t.email`,
  },
  {
    table: "products",
    columns: ["name", "category"],
    sql: `insert into public.products (org_id, category_id, name)
          select $1::text, c.category_id, t.name
            from unnest($2::text[], $3::text[]) as t(name, category)
            join public.categories as c on c.org_id = $1::text and c.name = t.category
           order by t.name`,
  },
  {
    table: "orders",
    columns: ["order_number", "order_date", "customer_email", "customer_city_at_order"],
    sql: `insert into public.orders (org_id, order_number, order_date, customer_id, customer_city_at_order)
          select $1::text, t.order_number, t.order_date, c.customer_id, t.city
            from unnest($2::text[], $3::date[], $4::text[], $5::text[]) as t(order_number, order_date, email, city)
            join public.customers as c on c.org_id = $1::text and c.email = t.email
           order by t.order_number`,
  },
  {
    table: "unallocated_amounts",
    columns: ["order_number", "source_row_no", "amount"],
    sql: `insert into public.unallocated_amounts (org_id, order_id, source_row_no, amount)
          select $1::text, o.order_id, t.source_row_no, t.amount
            from unnest($2::text[], $3::int[], $4::numeric[]) as t(order_number, source_row_no, amount)
            join public.orders as o on o.org_id = $1::text and o.order_number = t.order_number
           order by t.source_row_no`,
  },
  {
    table: "order_items",
    columns: ["order_number", "product", "quantity", "unit_price", "source_row_no"],
    sql: `insert into public.order_items (org_id, order_id, product_id, quantity, unit_price, source_row_no)
          select $1::text, o.order_id, p.product_id, t.quantity, t.unit_price, t.source_row_no
            from unnest($2::text[], $3::text[], $4::int[], $5::numeric[], $6::int[])
                   as t(order_number, product, quantity, unit_price, source_row_no)
            join public.orders as o on o.org_id = $1::text and o.order_number = t.order_number
            join public.products as p on p.org_id = $1::text and p.name = t.product
           order by o.order_id, p.product_id`,
  },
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

// Which role this connection logs in as, and whether it may read (and, with
// --yes, insert into) every table the copy touches. Catalog reads only. Stops
// with the role and the table owners named, never the connection string.
async function checkPrivileges(client, write, file) {
  const { rows } = await client.query(
    `select t as name, pg_catalog.pg_get_userbyid(c.relowner) as owner,
            has_table_privilege(c.oid, 'SELECT') as can_select,
            has_table_privilege(c.oid, 'INSERT') as can_insert,
            current_user as role
       from unnest($1::text[]) as t
       join pg_catalog.pg_class as c on c.oid = to_regclass('public.' || t)`,
    [[...TABLES, "sales_amounts"]],
  );
  const role = rows[0]?.role;
  console.log(`        Connected as role ${role}`);
  const missing = rows.filter((r) => !r.can_select || (write && r.name !== "sales_amounts" && !r.can_insert));
  if (missing.length === 0) return;
  const owners = [...new Set(rows.map((r) => r.owner))].join(", ");
  stop(
    `Role ${role} may not ${write ? "read and insert into" : "read"}: ${missing.map((r) => r.name).join(", ")}.\n` +
      `  The tables are owned by ${owners}. ${file} must hold the connection string of that owner role\n` +
      `  (the one the migrations ran as), not ${role}'s. Nothing was written.`,
  );
}

// Whether row-level security hides other companies from this role: true once
// 0007 has enabled and forced it on all six tables, for a role without
// superuser or BYPASSRLS. Catalog reads only; no company rows.
async function rlsApplies(client) {
  const { rows: role } = await client.query(
    "select rolsuper, rolbypassrls from pg_catalog.pg_roles where rolname = current_user");
  if (!role[0] || role[0].rolsuper || role[0].rolbypassrls) return false;
  const { rows } = await client.query(
    `select count(*)::int as n from pg_catalog.pg_class
      where oid = any(array(select to_regclass('public.' || t) from unnest($1::text[]) as t))
        and relrowsecurity and relforcerowsecurity`,
    [TABLES]);
  return rows[0].n === TABLES.length;
}

// Reads one company's counts, projections and sales_amounts totals. The caller
// must have set that company's tenant context first.
async function readCompany(client, orgId) {
  await requireTenant(client, orgId);
  const counts = {};
  const rows = {};
  for (const table of TABLES) {
    const count = await client.query(`select count(*)::int as n from public.${table} where org_id = $1`, [orgId]);
    counts[table] = count.rows[0].n;
    rows[table] = (await client.query(PROJECTIONS[table], [orgId])).rows;
  }
  const view = await client.query(
    `select count(*)::int as n, coalesce(sum(amount), 0)::text as total
       from public.sales_amounts where org_id = $1`, [orgId]);
  return { counts, rows, view: view.rows[0] };
}

// Rows of other companies, for the "nobody else changed" check. Only used when
// this role can see them (see rlsApplies); the tenant context does not matter then.
async function countOtherRows(client, orgId) {
  const counts = {};
  for (const table of TABLES) {
    const { rows } = await client.query(
      `select count(*)::int as n from public.${table} where org_id <> $1 and org_id <> $2`, [orgId, DEMO]);
    counts[table] = rows[0].n;
  }
  return counts;
}

// ---------------------------------------------------------------- comparing in JavaScript

// A row as a string key. The projections fix the column order, so equal rows
// give equal keys.
function rowKey(row) {
  return JSON.stringify(Object.values(row));
}

function tally(rows) {
  const counts = new Map();
  for (const row of rows) {
    const key = rowKey(row);
    const entry = counts.get(key);
    if (entry) entry.n++;
    else counts.set(key, { n: 1, row });
  }
  return counts;
}

// Rows in a that are not in b, as a multiset (like SQL EXCEPT ALL).
function minus(a, b) {
  const left = tally(a);
  const right = tally(b);
  const out = [];
  for (const [key, { n, row }] of left) {
    const extra = n - (right.get(key)?.n ?? 0);
    for (let i = 0; i < extra; i++) out.push(row);
  }
  return out;
}

// Compares two companies' projections table by table, both ways.
function diffCompanies(mine, demo) {
  const diffs = [];
  for (const table of TABLES) {
    const extra = minus(mine.rows[table], demo.rows[table]);
    const missing = minus(demo.rows[table], mine.rows[table]);
    if (extra.length || missing.length) diffs.push({ table, extra, missing });
  }
  return diffs;
}

function sameView(a, b) {
  return a.n === b.n && a.total === b.total;
}

function sameCounts(a, b) {
  return TABLES.every((t) => a[t] === b[t]);
}

function formatCounts(counts) {
  return TABLES.map((t) => `${t} ${counts[t]}`).join(", ");
}

// Printed to the owner's own terminal only, never to the Worker's logs.
function reportDiffs(diffs) {
  for (const d of diffs) {
    console.error(`  ${d.table}: ${d.extra.length} row(s) not in the demo, ${d.missing.length} demo row(s) missing`);
    for (const row of d.extra.slice(0, 3)) console.error(`    only in your company: ${JSON.stringify(row)}`);
    for (const row of d.missing.slice(0, 3)) console.error(`    only in the demo:     ${JSON.stringify(row)}`);
  }
}

function checkDemo(demo) {
  if (!sameCounts(demo.counts, EXPECTED)) {
    stop(`The demo company is not as migration 0004 left it.\n  expected: ${formatCounts(EXPECTED)}\n  found:    ${formatCounts(demo.counts)}`);
  }
  if (demo.view.n !== EXPECTED_VIEW_ROWS || demo.view.total !== EXPECTED_TOTAL) {
    stop(`The demo company's sales_amounts has ${demo.view.n} rows totalling ${demo.view.total}; expected ${EXPECTED_VIEW_ROWS} totalling ${EXPECTED_TOTAL}.`);
  }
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

    // No tenant context yet: catalog checks only, no company rows.
    await checkSchema(client);
    await checkPrivileges(client, args.write, target.file);
    const hidden = await rlsApplies(client);
    const othersBefore = hidden ? null : await countOtherRows(client, orgId);

    // Phase 1, demo context: read the demo company into JavaScript.
    await setTenant(client, DEMO);
    const demo = await readCompany(client, DEMO);
    checkDemo(demo);

    // Phase 2, your company's context: read your rows and compare in JavaScript.
    await setTenant(client, orgId);
    const before = await readCompany(client, orgId);
    const empty = TABLES.every((t) => before.counts[t] === 0);

    if (!empty) {
      const diffs = diffCompanies(before, demo);
      if (diffs.length === 0 && sameView(before.view, demo.view)) {
        console.log(`Already seeded: your company matches the demo value for value (${formatCounts(before.counts)}; ${before.view.n} amounts totalling ${before.view.total}). Nothing written.`);
        return;
      }
      console.error(`Your company already has sales data that does not match the demo (${formatCounts(before.counts)}).`);
      if (diffs.length) reportDiffs(diffs);
      else console.error(`  sales_amounts: ${before.view.n} rows totalling ${before.view.total}; expected ${demo.view.n} totalling ${demo.view.total}`);
      stop("Stopped without writing anything. The seed script never overwrites or deletes data.");
    }

    if (!args.write) {
      console.log("Your company has no sales data yet. With --yes the script would copy, in one transaction:");
      for (const table of TABLES) console.log(`  ${table}: ${demo.counts[table]} rows`);
      console.log(`Then check: ${EXPECTED_VIEW_ROWS} amounts totalling ${EXPECTED_TOTAL}, no differences from the demo, demo unchanged` +
        (hidden ? "." : ", other companies unchanged."));
      return;
    }

    // Still in your company's context: every insert is checked by WITH CHECK
    // once 0007 is applied, so a row for any other company would be refused.
    for (const step of COPY_STEPS) {
      await requireTenant(client, orgId);
      const source = demo.rows[step.table];
      const params = [orgId, ...step.columns.map((column) => source.map((row) => row[column]))];
      const result = await client.query(step.sql, params);
      if (result.rowCount !== source.length) {
        stop(`Copying ${step.table} wrote ${result.rowCount} rows; expected ${source.length}.`);
      }
      console.log(`  copied ${step.table}: ${result.rowCount}`);
    }

    // Checks before COMMIT, in your company's context. stop() throws, and the
    // finally block rolls back.
    const after = await readCompany(client, orgId);
    if (!sameCounts(after.counts, EXPECTED)) stop(`After copying, expected ${formatCounts(EXPECTED)} but found ${formatCounts(after.counts)}.`);
    const diffs = diffCompanies(after, demo);
    if (diffs.length) { reportDiffs(diffs); stop("After copying, your company differs from the demo."); }
    if (after.view.n !== EXPECTED_VIEW_ROWS || after.view.total !== EXPECTED_TOTAL) {
      stop(`After copying, sales_amounts has ${after.view.n} rows totalling ${after.view.total}; expected ${EXPECTED_VIEW_ROWS} totalling ${EXPECTED_TOTAL}.`);
    }

    // Back to the demo context: the demo must be exactly as read in phase 1.
    await setTenant(client, DEMO);
    const demoAfter = await readCompany(client, DEMO);
    if (!sameCounts(demoAfter.counts, demo.counts) || diffCompanies(demoAfter, demo).length || !sameView(demoAfter.view, demo.view)) {
      stop("The demo company changed during the copy.");
    }
    if (hidden) {
      console.log("  other companies: not visible to this role under row-level security; WITH CHECK only accepted rows for your company.");
    } else if (!sameCounts(await countOtherRows(client, orgId), othersBefore)) {
      stop("Another company's rows changed during the copy.");
    }

    await client.query("commit");
    open = false;
    console.log(`Seeded ${company.org_name}: ${formatCounts(after.counts)}; ${after.view.n} amounts totalling ${after.view.total}.`);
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
