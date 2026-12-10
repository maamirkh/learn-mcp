// matrix.mjs: the data matrix (book lesson 19.12) for the step-06-dev branch only.
//
//   npm run test:matrix
//
// There is no stable variant: lib/matrix-target.mjs refuses the step-06 branch.
// What it does, in order:
//   0. Safety: checks both connection strings point at step-06-dev, then checks
//      the roles once connected, and that migration 0007 is applied. If any
//      check fails, nothing is written.
//   1. Fixtures: creates three made-up companies (test/matrix/fixtures.json) as
//      the owner role, each under its own tenant context, or checks they are
//      still exactly as defined. matrix-a and matrix-b are probed against each
//      other; create_order writes its test orders only into matrix-w.
//   2. Layer 1, SQL as stockroom_app: reads and writes on the six business
//      tables and sales_amounts, with no company set, an unknown company, your
//      own company and the other company. Every write probe runs in a
//      transaction that is always rolled back.
//   3. Planted bug 2 (a weakened WITH CHECK): as the owner, inside one
//      transaction that is always rolled back, weakens the orders policy and
//      shows the matrix's cross-company insert probe catches it. Then checks
//      the real policy is still in place.
//   4. Layer 2: runs the matrix test files (vitest.matrix.config.ts) in the
//      Workers runtime against the same branch: /mcp leak checks for every tool,
//      and the crossed-context query-function tests with planted bugs 1 and 3.
//
// No connection string, password or row of your own company is printed.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import { redact, resolveMatrixTargets } from "./lib/matrix-target.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURES = JSON.parse(readFileSync(path.join(ROOT, "test", "matrix", "fixtures.json"), "utf8")).orgs;
const A = "matrix-a";
const B = "matrix-b";
const W = "matrix-w";
const TABLES = ["categories", "customers", "products", "orders", "order_items", "unallocated_amounts"];
const READABLE = [...TABLES, "sales_amounts"];
const EXPECTED_QUAL = "(org_id = current_setting('app.tenant_id'::text, true))";

const results = [];
function check(section, name, ok, detail = "") {
  results.push({ section, name, ok });
  console.log(`  ${ok ? "✓" : "✗"} ${name}${detail ? ` (${detail})` : ""}`);
}

function stop(message) {
  throw new Error(message);
}

// Runs fn in a transaction that is always rolled back, and returns its value.
const ROLLBACK = Symbol("rollback");
async function rolledBack(sql, fn, mode = "read write") {
  let value;
  try {
    await sql.begin(mode, async (tx) => {
      value = await fn(tx);
      throw ROLLBACK;
    });
  } catch (error) {
    if (error !== ROLLBACK) throw error;
  }
  return value;
}

async function setTenant(tx, orgId) {
  await tx`select set_config('app.tenant_id', ${orgId}, true)`;
}

// What happened to one statement: ok, refused by row-level security, refused
// for lack of a privilege, or another error (code only).
async function attempt(tx, run) {
  try {
    await tx.savepoint(run);
    return "ok";
  } catch (error) {
    if (error?.code === "42501" && /row-level security/i.test(String(error.message))) return "rls";
    if (error?.code === "42501") return "privilege";
    return `error ${error?.code ?? "unknown"}`;
  }
}

// ---------------------------------------------------------------- step 0: safety

async function preflight(owner, app) {
  const [me] = await app`
    select current_user as user, r.rolsuper, r.rolbypassrls
      from pg_catalog.pg_roles as r where r.rolname = current_user`;
  if (me.user !== "stockroom_app") stop(`The app connection is ${me.user}, not stockroom_app.`);
  if (me.rolsuper || me.rolbypassrls) stop("stockroom_app can bypass row-level security. Fix that before running the matrix.");
  const [own] = await owner`select current_user as user, current_database() as db`;
  const [appDb] = await app`select current_database() as db`;
  if (own.user === "stockroom_app") stop("The owner connection is stockroom_app.");
  if (own.db !== appDb.db) stop("The owner and app connections reach different databases.");

  const rls = await owner`
    select c.relname, c.relrowsecurity, c.relforcerowsecurity,
           (select count(*)::int from pg_catalog.pg_policies as p
             where p.schemaname = 'public' and p.tablename = c.relname
               and p.qual = ${EXPECTED_QUAL} and p.with_check = ${EXPECTED_QUAL}) as policies
      from pg_catalog.pg_class as c
     where c.oid = any(array(select to_regclass('public.' || t) from unnest(string_to_array(${TABLES.join(",")}, ',')) as t))`;
  const ready = rls.length === TABLES.length && rls.every((r) => r.relrowsecurity && r.relforcerowsecurity && r.policies === 1);
  if (!ready) {
    stop("Row-level security from migration 0007 isn't in place on this branch. Apply 0007 to step-06-dev first " +
      "(npm run db:status, then npm run db:migrate), then run the matrix. Nothing was written.");
  }
}

// ---------------------------------------------------------------- step 1: fixtures

// One company's rows by natural keys, read under that company's tenant context.
async function readFixture(tx, orgId) {
  await setTenant(tx, orgId);
  const pick = (rows) => rows.map((r) => JSON.stringify(Object.values(r))).sort();
  return {
    categories: pick(await tx`select name from public.categories where org_id = ${orgId}`),
    customers: pick(await tx`select name, email from public.customers where org_id = ${orgId}`),
    products: pick(await tx`
      select p.name, c.name as category, p.current_unit_price::text as price
        from public.products as p join public.categories as c using (org_id, category_id)
       where p.org_id = ${orgId}`),
    orders: pick(await tx`
      select o.order_number, o.order_date::text, c.email, o.customer_city_at_order
        from public.orders as o join public.customers as c using (org_id, customer_id)
       where o.org_id = ${orgId}`),
    unallocated: pick(await tx`
      select o.order_number, u.source_row_no, u.amount::text
        from public.unallocated_amounts as u join public.orders as o using (org_id, order_id)
       where u.org_id = ${orgId}`),
    items: pick(await tx`
      select o.order_number, p.name, i.quantity, i.unit_price::text, i.source_row_no
        from public.order_items as i
        join public.orders as o using (org_id, order_id)
        join public.products as p using (org_id, product_id)
       where i.org_id = ${orgId}`),
  };
}

function expectedFixture(f) {
  const pick = (rows) => rows.map((r) => JSON.stringify(Array.isArray(r) ? r : [r])).sort();
  return {
    categories: pick(f.categories),
    customers: pick(f.customers),
    products: pick(f.products),
    orders: pick(f.orders),
    unallocated: pick(f.unallocated),
    items: pick(f.items),
  };
}

async function insertFixture(tx, orgId, f) {
  await setTenant(tx, orgId);
  for (const name of f.categories) await tx`insert into public.categories (org_id, name) values (${orgId}, ${name})`;
  for (const [name, email] of f.customers) await tx`insert into public.customers (org_id, name, email) values (${orgId}, ${name}, ${email})`;
  for (const [name, category, price] of f.products) {
    const r = await tx`
      insert into public.products (org_id, category_id, name, current_unit_price, current_unit_price_verified_at)
      select ${orgId}, category_id, ${name}, ${price}::numeric, now()
        from public.categories where org_id = ${orgId} and name = ${category}`;
    if (r.count !== 1) stop(`Fixture ${orgId}: product ${name} has no category ${category}.`);
  }
  for (const [number, date, email, city] of f.orders) {
    const r = await tx`
      insert into public.orders (org_id, order_number, order_date, customer_id, customer_city_at_order)
      select ${orgId}, ${number}, ${date}::date, customer_id, ${city}
        from public.customers where org_id = ${orgId} and email = ${email}`;
    if (r.count !== 1) stop(`Fixture ${orgId}: order ${number} has no customer ${email}.`);
  }
  for (const [number, rowNo, amount] of f.unallocated) {
    const r = await tx`
      insert into public.unallocated_amounts (org_id, order_id, source_row_no, amount)
      select ${orgId}, order_id, ${rowNo}::int, ${amount}::numeric
        from public.orders where org_id = ${orgId} and order_number = ${number}`;
    if (r.count !== 1) stop(`Fixture ${orgId}: unallocated amount for ${number} has no order.`);
  }
  for (const [number, product, quantity, price, rowNo] of f.items) {
    const r = await tx`
      insert into public.order_items (org_id, order_id, product_id, quantity, unit_price, source_row_no)
      select ${orgId}, o.order_id, p.product_id, ${quantity}::int, ${price}::numeric, ${rowNo}::int
        from public.orders as o, public.products as p
       where o.org_id = ${orgId} and o.order_number = ${number}
         and p.org_id = ${orgId} and p.name = ${product}`;
    if (r.count !== 1) stop(`Fixture ${orgId}: item ${product} on ${number} has no order or product.`);
  }
}

async function ensureFixtures(owner) {
  console.log("\n1. Fixtures (owner role, each company under its own tenant context)");
  await owner.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(hashtext('matrix-fixtures'))`;
    for (const orgId of [A, B, W]) {
      const f = FIXTURES[orgId];
      const want = expectedFixture(f);
      let have = await readFixture(tx, orgId);
      const empty = Object.values(have).every((rows) => rows.length === 0);
      if (empty) {
        await insertFixture(tx, orgId, f);
        have = await readFixture(tx, orgId);
      }
      // matrix-w also collects create_order's test orders (MXW-...), so only its
      // fixed rows are compared.
      if (orgId === W) {
        have.orders = have.orders.filter((o) => !o.includes('"MXW-'));
        have.items = have.items.filter((i) => !i.includes('"MXW-'));
      }
      const differs = Object.keys(want).filter((k) => JSON.stringify(want[k]) !== JSON.stringify(have[k]));
      if (differs.length) {
        stop(`The ${orgId} rows on this branch don't match test/matrix/fixtures.json (${differs.join(", ")}). ` +
          "Nothing was written. Remove that company's rows on step-06-dev, or fix the fixtures, then run again.");
      }
      check("fixtures", `${orgId} ${empty ? "created" : "already present and unchanged"}`, true);
    }
  });
}

// Ids the write probes need, read by the owner under each company's context.
async function probeIds(owner) {
  return rolledBack(owner, async (tx) => {
    await setTenant(tx, A);
    const [a] = await tx`
      select (select customer_id from public.customers where org_id = ${A} and email = 'owner@alpha-cafe.example') as customer,
             (select order_id from public.orders where org_id = ${A} and order_number = 'MA-0003') as order_id,
             (select product_id from public.products where org_id = ${A} and name = 'Alpha Scanner') as product`;
    await setTenant(tx, B);
    const [b] = await tx`
      select (select customer_id from public.customers where org_id = ${B} and email = 'owner@beta-bakery.example') as customer,
             (select order_id from public.orders where org_id = ${B} and order_number = 'MB-0001') as order_id,
             (select product_id from public.products where org_id = ${B} and name = 'Beta Label Printer') as product,
             (select category_id from public.categories where org_id = ${B} limit 1) as category`;
    return { a, b };
  });
}

// ---------------------------------------------------------------- step 2: SQL probes as stockroom_app

async function countsUnder(app, tenant) {
  return rolledBack(app, async (tx) => {
    if (tenant !== null) await setTenant(tx, tenant);
    const out = {};
    for (const t of READABLE) {
      const [r] = await tx.unsafe(
        `select count(*)::int as n,
                count(*) filter (where org_id = $1)::int as a,
                count(*) filter (where org_id = $2)::int as b,
                count(*) filter (where org_id is distinct from $1 and org_id is distinct from $2)::int as other
           from public.${t}`, [A, B]);
      out[t] = r;
    }
    const [total] = await tx`select coalesce(sum(amount), 0)::text as total from public.sales_amounts`;
    out.total = total.total;
    return out;
  }, "read only");
}

async function readProbes(app) {
  console.log("\n2a. Reads as stockroom_app (six tables and sales_amounts)");
  for (const [label, tenant] of [["no company set", null], ["empty company id", ""], ["unknown company", "matrix-zzz"]]) {
    const c = await countsUnder(app, tenant);
    const seen = READABLE.filter((t) => c[t].n !== 0);
    check("layer 1", `${label}: every table reads 0 rows`, seen.length === 0, seen.length ? `rows in ${seen.join(", ")}` : "");
  }
  for (const [me, them] of [[A, B], [B, A]]) {
    const c = await countsUnder(app, me);
    const exp = FIXTURES[me].expect;
    const wrong = READABLE.filter((t) => c[t].n !== exp[t] || c[t][me === A ? "a" : "b"] !== exp[t]);
    check("layer 1", `${me}: sees exactly its own rows in every table`, wrong.length === 0,
      wrong.length ? `differs in ${wrong.join(", ")}` : `sales_amounts total ${c.total}`);
    check("layer 1", `${me}: sales_amounts total is ${exp.total}`, c.total === exp.total);
    const leaked = READABLE.filter((t) => c[t][them === A ? "a" : "b"] !== 0 || c[t].other !== 0);
    check("layer 1", `${me}: sees none of ${them}'s or any other company's rows`, leaked.length === 0,
      leaked.length ? `foreign rows in ${leaked.join(", ")}` : "");
  }
}

async function writeProbes(app, ids) {
  console.log("\n2b. Writes as stockroom_app (each in a transaction that is rolled back)");
  const probe = (tenant, run) => rolledBack(app, async (tx) => {
    if (tenant !== null) await setTenant(tx, tenant);
    return attempt(tx, run);
  });
  const expect = (name, got, want) => check("layer 1", name, got === want, `got ${got}, expected ${want}`);

  const order = (org, customer, number) => (tx) =>
    tx`insert into public.orders (org_id, order_number, order_date, customer_id, customer_city_at_order)
       values (${org}, ${number}, '2026-04-01', ${customer}, 'Probe City')`;
  const item = (org, orderId, productId) => (tx) =>
    tx`insert into public.order_items (org_id, order_id, product_id, quantity, unit_price)
       values (${org}, ${orderId}, ${productId}, 1, 1.00)`;

  expect("orders, no company set: insert is refused by RLS", await probe(null, order(A, ids.a.customer, "PRB-1")), "rls");
  expect("orders, as matrix-a: insert of a matrix-b row is refused by RLS", await probe(A, order(B, ids.b.customer, "PRB-2")), "rls");
  expect("orders, as matrix-a: insert of its own row works (control)", await probe(A, order(A, ids.a.customer, "PRB-3")), "ok");
  expect("order_items, no company set: insert is refused by RLS", await probe(null, item(A, ids.a.order_id, ids.a.product)), "rls");
  expect("order_items, as matrix-a: insert of a matrix-b row is refused by RLS", await probe(A, item(B, ids.b.order_id, ids.b.product)), "rls");
  expect("order_items, as matrix-a: insert of its own row works (control)", await probe(A, item(A, ids.a.order_id, ids.a.product)), "ok");

  const noInsert = {
    categories: (org) => (tx) => tx`insert into public.categories (org_id, name) values (${org}, 'Probe')`,
    customers: (org) => (tx) => tx`insert into public.customers (org_id, name, email) values (${org}, 'Probe', 'probe@example.com')`,
    products: (org) => (tx) => tx`insert into public.products (org_id, category_id, name) values (${org}, ${ids.b.category}, 'Probe')`,
    unallocated_amounts: (org) => (tx) =>
      tx`insert into public.unallocated_amounts (org_id, order_id, source_row_no, amount) values (${org}, ${ids.b.order_id}, 99999, 1)`,
  };
  for (const [table, run] of Object.entries(noInsert)) {
    expect(`${table}, as matrix-a: insert of a matrix-b row is refused (no INSERT privilege)`, await probe(A, run(B)), "privilege");
  }
  const viewInsert = await probe(A, (tx) => tx`insert into public.sales_amounts (org_id, order_id, amount) values (${B}, 1, 1)`);
  check("layer 1", "sales_amounts, as matrix-a: insert is refused", viewInsert !== "ok", `got ${viewInsert}`);

  for (const table of TABLES) {
    const update = await probe(A, (tx) => tx.unsafe(`update public.${table} set org_id = org_id where org_id = $1`, [B]));
    const remove = await probe(A, (tx) => tx.unsafe(`delete from public.${table} where org_id = $1`, [B]));
    const truncate = await probe(A, (tx) => tx.unsafe(`truncate public.${table} cascade`));
    expect(`${table}: update of matrix-b rows is refused`, update, "privilege");
    expect(`${table}: delete of matrix-b rows is refused`, remove, "privilege");
    expect(`${table}: truncate is refused`, truncate, "privilege");
  }
}

// ---------------------------------------------------------------- step 3: planted weak WITH CHECK

// Inside an owner transaction: act as stockroom_app from here on. The owner
// created stockroom_app in migration 0005, so it may grant itself membership;
// the grant is rolled back with everything else.
async function actAsApp(tx) {
  const [{ version }] = await tx`select current_setting('server_version_num')::int as version`;
  if (version >= 160000) {
    // Postgres 16+: the creator holds ADMIN on the role but may not SET it.
    const [m] = await tx`select pg_has_role(current_user, 'stockroom_app', 'SET') as can`;
    if (!m.can) await tx`grant stockroom_app to current_user with set true, inherit false`;
  } else {
    const [m] = await tx`select pg_has_role(current_user, 'stockroom_app', 'MEMBER') as can`;
    if (!m.can) await tx`grant stockroom_app to current_user`;
  }
  await tx`set local role stockroom_app`;
  const [me] = await tx`select current_user as user`;
  if (me.user !== "stockroom_app") stop("Could not act as stockroom_app for the planted probe.");
}

async function crossInsertUnder(owner, ids, plant) {
  return rolledBack(owner, async (tx) => {
    await tx`set local lock_timeout = '5s'`;
    await tx`set local statement_timeout = '15s'`;
    if (plant === "check true") await tx`alter policy tenant_isolation on public.orders with check (true)`;
    if (plant === "no check") {
      await tx`drop policy tenant_isolation on public.orders`;
      await tx`create policy tenant_isolation on public.orders for all
                 using (org_id = current_setting('app.tenant_id', true))`;
    }
    await actAsApp(tx);
    await setTenant(tx, A);
    return attempt(tx, (sp) =>
      sp`insert into public.orders (org_id, order_number, order_date, customer_id, customer_city_at_order)
         values (${B}, 'PLANT-1', '2026-04-01', ${ids.b.customer}, 'Probe City')`);
  });
}

async function plantedPolicy(owner, ids) {
  console.log("\n3. Planted bug 2: a weakened WITH CHECK on orders (owner transaction, always rolled back)");
  const real = await crossInsertUnder(owner, ids, null);
  check("planted", "real policy: matrix-a can't insert a matrix-b order", real === "rls", `got ${real}`);
  const weak = await crossInsertUnder(owner, ids, "check true");
  check("planted", "planted WITH CHECK (true): the cross-company insert gets through, so the probe catches it", weak === "ok", `got ${weak}`);
  const omitted = await crossInsertUnder(owner, ids, "no check");
  check("planted", "policy re-created with WITH CHECK left out: Postgres reuses USING, so still refused", omitted === "rls", `got ${omitted}`);
  const [after] = await owner`
    select count(*)::int as n from pg_catalog.pg_policies
     where schemaname = 'public' and tablename = 'orders' and policyname = 'tenant_isolation'
       and qual = ${EXPECTED_QUAL} and with_check = ${EXPECTED_QUAL}`;
  check("planted", "afterwards the real orders policy is unchanged (everything was rolled back)", after.n === 1);
}

// ---------------------------------------------------------------- step 4: Workers-runtime tests

function runVitest() {
  console.log("\n4. Layer 2 and crossed-context tests (vitest.matrix.config.ts, Workers runtime)");
  const vitest = path.join(ROOT, "node_modules", "vitest", "vitest.mjs");
  const run = spawnSync(process.execPath, [vitest, "run", "--config", "vitest.matrix.config.ts"], {
    cwd: ROOT,
    stdio: "inherit",
    env: process.env,
  });
  check("layer 2", "vitest matrix suite passed", run.status === 0, `exit ${run.status}`);
}

// ---------------------------------------------------------------- main

async function main() {
  const target = resolveMatrixTargets();
  console.log(`Data matrix on the ${target.label}: endpoint ${target.endpoint}, database ${target.database}`);
  const options = { max: 1, connect_timeout: 15, onnotice: () => {} };
  const owner = postgres(target.ownerUrl, options);
  const app = postgres(target.appUrl, options);
  try {
    console.log("\n0. Safety checks");
    await preflight(owner, app);
    check("safety", "app role is stockroom_app without bypass; owner and app share one database; 0007 is applied", true);
    await ensureFixtures(owner);
    const ids = await probeIds(owner);
    await readProbes(app);
    await writeProbes(app, ids);
    await plantedPolicy(owner, ids);
  } finally {
    await owner.end({ timeout: 5 });
    await app.end({ timeout: 5 });
  }
  if (!process.argv.includes("--sql-only")) runVitest();

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length} of ${results.length} matrix checks passed.`);
  if (failed.length) {
    for (const f of failed) console.log(`  ✗ ${f.section}: ${f.name}`);
    process.exitCode = 1;
  }
}

main().catch((error) => {
  const code = error?.code ? ` [${error.code}]` : "";
  console.error(`\n✖ ${redact(String(error?.message ?? error))}${code}`);
  process.exitCode = 1;
});
