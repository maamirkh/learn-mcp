https://learn-mcp-step-06.step01.workers.dev/mcp

# Step 06 notes: production data tools on Neon

Step 05's sales server, made ready for real clients. It reaches Neon through Cloudflare Hyperdrive as a least-privilege role, has a branch per environment, pages and summarizes orders, records new orders in one transaction, and uses row-level security so Postgres itself keeps each company's rows apart. A data matrix proves the isolation and catches three planted bugs.

## What the server offers

| Tool | Kind | What it does |
| --- | --- | --- |
| `describe_schema` | read | The seven allowlisted tables and views, with row counts for your company only |
| `answer_business_question` | read | Ten fixed business questions (monthly revenue, top products, best customers, ...) with optional date range |
| `list_orders` | read, **new** | Orders newest first, filters (dates, customer, product), keyset cursor paging, at most 50 per page |
| `get_sales_summary` | read, **new** | Totals by month, product or customer |
| `create_order` | write, **new** | One new order with its items, all or nothing, at verified catalog prices |
| `compare_designs` | read | The flat spreadsheet next to the normalized tables, for teaching |
| `get_my_access`, `list_company_members` | read | Who you are and (admins only) who is in your company, from D1 |

The company always comes from the verified access token, never from tool input.

## Architecture and choices

- **Hyperdrive in front of Neon.** A Worker opens a new connection per request; Hyperdrive keeps a warm pool near Neon, so each request skips the TCP, TLS and auth round trips. The config (`learn-mcp-step-06-db`) points at the step-06 branch's **direct** (non-pooler) host, because Hyperdrive does its own pooling, and has **query caching disabled**: a cache keyed on the SQL text can't see `app.tenant_id`, so it could hand one company another company's rows (lesson 19.9). The driver is `postgres` (postgres.js), pinned to an exact version.
- **Two Neon branches.** `step-06` is production (the deployed Worker, through Hyperdrive). `step-06-dev` is for local work (`wrangler dev` reads `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` from `.env`). Both were created from step-05, so earlier steps keep working.
- **Two roles.** The owner role runs migrations and the owner scripts; its connection strings live only in `.env.owner.dev` and `.env.owner.stable`, never in `.dev.vars` or Hyperdrive. `stockroom_app` (migration 0005) is what the Worker uses: `NOBYPASSRLS`, no schema rights, `SELECT` on the business tables, `INSERT` only on `orders` and `order_items`, no `UPDATE`, `DELETE` or `TRUNCATE`.
- **Catalog price (migration 0006).** `products.current_unit_price` plus `current_unit_price_verified_at`. 0006 backfills each product's latest sale price as an *inferred* value, left unverified; `create_order` refuses a product whose price is missing or unverified. An owner reviews and verifies prices with `npm run catalog:prices[:stable]`. `order_items.unit_price` stays the price at the time of sale and is never changed by a catalog update.
- **`create_order`** checks the order number, finds the customer by email or exact name, reuses the customer's latest city unless one is given, looks up all products at once and reports every problem together, then inserts the order and copies each item's price from the verified catalog inside the same SQL statement. No price ever comes from input. A duplicate order number becomes a clear refusal.
- **Keyset pagination** in `list_orders`: the cursor holds the last `(order_date, order_id)` and the filters it was made for, never the company. A cursor copied from another company can only move a position inside your own orders.

## Row-level security (migration 0007)

- `ENABLE` and `FORCE ROW LEVEL SECURITY` on all six business tables, with one policy each: `USING` and `WITH CHECK` both `org_id = current_setting('app.tenant_id', true)`. With no company set, a query sees nothing and can insert nothing.
- `forTenant(orgId, mode, fn)` in `src/db.ts` is the only way into Neon. It opens a transaction, runs `set_config('app.tenant_id', $1, true)` with the verified company as a parameter, runs the tool's queries and commits. The setting ends with the transaction, so it can't leak to the next request on a pooled connection. The queries keep their own `org_id` filters as a second guard.
- Gaps from lesson 19.10: `sales_amounts` is `security_invoker`; the connector can reach no materialized view and no `SECURITY DEFINER` function; neither role may `TRUNCATE` (RLS doesn't apply to it); "not found" reads the same whether a row is missing or belongs to another company; and database errors are logged with only `code`, `routine` and `constraint_name`, never messages or values that could carry row data. 0007 checks all of this before it commits.
- RLS does not constrain a role with `BYPASSRLS` or superuser rights, even with `FORCE`, which is why the Worker never uses the owner role. The owner scripts still set the tenant context for every company they read or write (the seed script reads the demo under the demo's context, then writes under yours).

## The data matrix (`npm run test:matrix`)

Runs only against step-06-dev: it checks that the `.env` and `.env.owner.dev` strings point at the same branch, refuses the endpoint in `.env.owner.stable`, and refuses to start before 0007 is applied.

1. **Fixtures:** three made-up companies, `matrix-a`, `matrix-b` and `matrix-w` (where `create_order`'s test orders go), with markers (order numbers, cities, prices) found only in each company's rows.
2. **Layer 1, SQL as `stockroom_app`:** no company / empty / unknown company reads 0 rows in every table and `sales_amounts`; each company sees exactly its own rows and totals; cross-company inserts are refused by RLS; update, delete and truncate are refused everywhere.
3. **Layer 2, every tool through `/mcp`:** each result holds the caller's own figures and no marker of another company, including swapped cursors, filters on the other company's names, and `create_order` refusals that read word for word like a made-up name.
4. **Crossed-context tests:** the query functions run with the tenant context set to the *other* company. Correct code finds nothing; a missing `WHERE` leaks and is caught. A setup test confirms the swap really reaches the code before any crossed test runs.

Planted bugs, each caught before removal: **(1)** a query with no `WHERE` (caught by the crossed-context tests; RLS hides it from ordinary tests), **(2)** a policy weakened to `WITH CHECK (true)` inside a transaction that always rolls back (the cross-company insert probe catches it; a policy with `WITH CHECK` left out is still safe, because Postgres reuses `USING`), **(3)** a query outside `forTenant` (it sees no rows, so the "each company sees its own data" checks fail).

Result on step-06-dev: 47 of 47 matrix checks and 100 of 100 matrix tests passed. The regular suite (`npm test`, which never touches Neon) has 76 tests.

## How to run it

Local (uses step-06-dev):

```text
npm install
npm run db:status          # pending migrations on step-06-dev
npm run db:migrate
npm run dev                # http://localhost:8787 (use localhost, not 127.0.0.1)
npm run db:seed -- --email <you> --d1 local          # dry run; add --yes to copy the demo data
npm run catalog:prices -- --org <orgId> list         # then verify --all --yes
npm run typecheck && npm test
npm run test:matrix
```

Production (step-06): `npm run db:migrate:stable`, `npx wrangler d1 migrations apply learn-mcp-step-06-auth --remote`, then deploy with the auth secret uploaded in the same version (`npx wrangler deploy --secrets-file .dev.vars.production`, a git-ignored file holding a new `BETTER_AUTH_SECRET`). Seed and verify prices with the `:stable` scripts and `--d1 remote`. Your company id (`--org`) is shown by `get_my_access`.

Production seeding, in the order that worked:

```text
npm run db:seed:stable -- --email <you> --d1 remote            # dry run
npm run db:seed:stable -- --email <you> --d1 remote --yes      # 42 orders, 83 amounts totalling 24595.75
npm run catalog:prices:stable -- --org <orgId> infer --yes      # seeded products start with NO price
npm run catalog:prices:stable -- --org <orgId> verify --all --yes
npm run catalog:prices:stable -- --org <orgId> list             # expect 10 verified
```

Two lessons from that run:

- `.env.owner.stable` must hold the **owner role's** connection string (`neondb_owner`, the role that ran the migrations and owns the tables), not `stockroom_app`'s. With the wrong role the first insert failed with `permission denied for table categories`, and the whole transaction rolled back. The owner scripts now refuse a `stockroom_app` string before connecting, and the seed script prints `Connected as role …` and checks table privileges before writing.
- The seed copies products without a catalog price, so `verify --all` alone says "Nothing to change". Run `infer` first, then verify.

To confirm requests go through Hyperdrive: Cloudflare dashboard, Hyperdrive, `learn-mcp-step-06-db`, Metrics. Queries rise as the tools are used.

## Known issue: Chrome Safe Browsing warning

Chrome shows Google Safe Browsing's phishing warning on the Step 05 and Step 06 hostnames, including Step 06's form-less `/.well-known/oauth-authorization-server`, while Step 04 on the same `step01.workers.dev` subdomain opens normally. Because the warning appears before any page content loads, it is a verdict on the URL or hostname, so code changes can't clear it. Step 06 now keeps third-party return hosts out of the raw sign-in HTML (the host is fetched from `/return-host` after a server-side check) and serves Google's Search Console verification file at `/google9e254827f1db6f67.html`, so ownership can be verified and a review requested. No credentials are entered while the warning shows.

## Live test (10 December 2026)

Both clients were connected to the deployed `/mcp` through OAuth and tested against the seeded production company.

| Client | Screenshot | What it shows |
|---|---|---|
| Claude | `claude.png` | `list_orders`, 5 per page, newest first: 42 orders in all, SO-1042 down to SO-1038 |
| Claude | `claude-06-02.png` | `create_order` SO-2001 for Lakeside Grocers: 2 × Thermal Receipt Paper 80mm at the verified catalog price 26.50, total 53.00, city Islamabad carried over from the customer's latest order |
| ChatGPT | `chatgpt.png` | `get_sales_summary` by product: total revenue 24,648.75 over 43 orders (the seeded 24,595.75 plus Claude's SO-2001), with the 948.75 of unallocated revenue called out |
| ChatGPT | `chatgpt-06-02.png` | ChatGPT asked for confirmation before calling `create_order`, then saved SO-2002: 1 × Thermal Receipt Paper 80mm at 26.50 |
| Claude | `claude-06-03.png` | Paging after the fix: page 1 (SO-2002 to SO-1040) and page 2 (SO-1039 to SO-1035), fetched with `next_cursor`, 44 orders in all |
| ChatGPT | `chatgpt-06-03.png` | The same two pages in ChatGPT, with "Next cursor: available" for page 3 |

Both orders took their price from the catalog, never from the prompt, and ChatGPT's total shows the order Claude had just written. Both clients wrote to the same company, which is what row-level security allows: both connections belong to the same user and company.

**Found in testing: paging.** Neither client could fetch page 2 of `list_orders`. Claude said the reply had no cursor, and ChatGPT asked for the previous `next_cursor` to be pasted. The cursor was sent only in `structuredContent`, while the text content said that more pages exist but didn't include the cursor itself. Both clients appear to pass only the text to the model. **Fixed:** `ordersPageText()` in `src/tools.ts` now ends every page's text with `next_cursor: <value>`, or with `next_cursor: null (this is the last page)` on the last page. `test/list-orders.test.ts` checks both cases. The cursor carries only a position and the filters, never the company, so showing it is safe. After redeploying, both clients paged correctly (`claude-06-03.png`, `chatgpt-06-03.png`). Page 2 was asked for in the same prompt as page 1, because ChatGPT doesn't seem to keep an earlier turn's tool output: asked for "the next page" in a separate message, it said the cursor was no longer in its context.
