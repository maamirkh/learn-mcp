https://learn-mcp-step-07.step01.workers.dev/mcp

# Step 07 notes: multi-tenancy

**Done when** one deployed server serves many companies using only the company in the verified token: each person sees and changes only the company they connected to, shared-tier companies are kept apart by row-level security and an enterprise company by its own database, a new company works with the tools right after it is created, and the cross-tenant tests plus live checks in Claude and ChatGPT show every attempt to reach another company refused.

## What I built

The Step 06 sales server, made multi-tenant. The design decisions and the cross-tenant test plan are in [TENANCY.md](TENANCY.md).

- **Tenant context.** Each `/mcp` request resolves `{ userId, orgId, role, tier }` once (`src/auth/mcp-auth.ts`), from the verified OAuth access token plus the current membership in D1. Handlers get it from `authInfo`, never from tool arguments.
- **Tenants catalog.** `stockroom.tenants` in the shared Neon database (migrations 0004 and 0005) is the only source of a company's tier, status and dedicated database key. A company with no row is refused with a 403, and there is no default tier.
- **Tenant router** (`src/data/tenant-router.ts`, `src/data/database-map.ts`):
  - A shared-tier company goes to `HYPERDRIVE_SHARED`, with row-level security.
  - An enterprise company goes only to the Hyperdrive binding that the fixed map gives for its database key (`enterprise_1` → `HYPERDRIVE_ENTERPRISE_1`).
  - It fails closed and never falls back to the shared database.
  - On a dedicated database, every transaction first reads `stockroom_migrations.database_identity` (migration 0007). It stops unless that database says it is the company's key.
- **Tenant-scoped helpers** (`src/tenant.ts`): `tenantKey()` for KV keys (`org:<orgId>:...`), `tenantObjectName()` for Durable Objects, and `TenantEnvelope` for background work.
- **withTenant()** (`src/data/tenant-db.ts`): one transaction per call, with the company set through `set_config('app.tenant_id', orgId, true)` (transaction-local). Every query also filters on `org_id = $1`.
- **Company tools, with settings per company** (migration 0006), cached in KV under `org:<orgId>:settings`.
- **Cross-tenant suite** in `tests/tenancy/`, plus tests per module in `test/` and `test/node/`.
- **Sales write tools,** beyond the Step 07 README (see the next section).
- **New companies register themselves on the shared tier** (migration 0009, `src/data/tenant-registration.ts`). When an owner creates a company on `/create-company`, the Worker adds its shared-tier row to the tenants catalog straight away, so it can connect from Claude with no SQL. A company made earlier is registered the first time its owner chooses it while connecting an app. See [TENANCY.md section 6](TENANCY.md#6-sign-in-and-a-companys-life).

### Sales write tools (this fork)

This fork extends the step with three owner- and admin-only tools that add sales records to the company a connection is signed in to: `create_customer`, `create_product` and `create_order` (an order and its lines in one transaction). Migration `0008_worker_creates_sales_records.sql` gives the Worker's database role `INSERT` on only the columns those tools write, with no `UPDATE` or `DELETE`. See [TENANCY.md section 8](TENANCY.md#8-sales-write-tools) for arguments, permissions, isolation and tests. (This note used to be in the step's README.md; it moved here so the bootcamp's README stays unchanged.)

### Tools

| Tool | Who can use it | What it does |
| --- | --- | --- |
| `ping` | everyone | Checks the server is reachable |
| `list_orders` | owner, admin, member | Recent orders of the signed-in company (read-only) |
| `get_order` | owner, admin, member | One order with its lines (read-only) |
| `sales_summary` | owner, admin, member | Sales totals for the company (read-only) |
| `list_my_companies` | owner, admin, member | Only the caller's own memberships |
| `get_company_settings` | owner, admin, member | The company's settings (read-only) |
| `update_company_settings` | owner, admin | Currency, fiscal year start, sales threshold |
| `invite_member` | owner, admin | Creates a signed invitation link (member or admin) |
| `remove_member` | owner, admin | Removes a member (never an owner), with confirmation |
| `create_customer` | owner, admin | Adds a customer and returns its ID |
| `create_product` | owner, admin | Adds a product (SKU unique per company, price as `24.99`) |
| `create_order` | owner, admin | Creates an order and all its lines in one transaction |

Owner and admin tools are hidden from members, but hiding them is not the protection: the role is read again from D1 on every call.

## Choices I made

- **Isolation model per tier:** shared tables with forced row-level security (`USING` and `WITH CHECK`) for most companies, and a dedicated Neon database for the enterprise tier. The same migrations go to every database.
- **The company only from the token.** It comes from the `tenant` claim bound at consent. No tool, header or query parameter can set it, and the strict schemas refuse any extra argument such as `orgId`.
- **Membership and role re-read from D1 on every request,** at every token issue and at every refresh. A removal or demotion works on the next call.
- **Disconnect works immediately:** the token carries the ID of its consent row, and `/mcp` requires that row to still exist.
- **Fail closed:** a missing or invalid catalog row, an unknown database key, a missing binding, or a database whose identity doesn't match all refuse the request.
- **Hyperdrive query caching off,** because a cache keys on SQL text and never sees the company set for the transaction.
- **KV for settings only, as a cache.** Neon holds the settings, and the cache key always starts with the company.
- **Order prices come from the database,** not from the caller. The order and its lines are saved together or not at all.
- **Least privilege:** the Worker connects as `stockroom_app` (no `BYPASSRLS`, not an owner). Its only `UPDATE` is on `tenant_settings`, and it can't delete anything.
- **Self-registration through one narrow database function.** The Worker's role still can't write the tenants catalog. It can only call `stockroom.register_shared_tenant()`, which takes no arguments (the company comes from the transaction), only adds a shared, active row, and never changes an existing one, so a closed or enterprise company stays as it is. Only an owner's action triggers it, never an admin's or member's, and a failure never breaks the sign-in pages.
- **OAuth scopes advertised and accepted are exactly `openid offline_access`.** Better Auth's default list also advertised `profile` and `email`, which registration refused.

## How to run it

Local development (from this folder):

1. `npm install`
2. Copy `.dev.vars.example` to `.dev.vars` and set your own `BETTER_AUTH_SECRET` and `BETTER_AUTH_URL`.
3. `npm run db:migrate:local` creates the local D1 auth tables.
4. Put the development Neon connection strings for the Worker's role in `.env.local` (git-ignored) as `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_SHARED` and `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE_1`.
5. `npm run dev`, then sign in at `http://localhost:8787` and connect MCP Inspector to `http://localhost:8787/mcp`.

Tests:

- `npm run typecheck`
- `npm test -- --isolate=false` (offline: local D1 and PGlite, never Neon or Cloudflare)

Neon migrations:

- The owner connection strings go in `.env.neon-owner` (git-ignored; see `neon/owner.env.example`).
- `npm run neon:status -- --db shared|enterprise_1` is read-only. `npm run neon:migrate -- --db shared|enterprise_1` applies pending migrations.
- **Check which endpoint the owner URL points at before running either.** The script does not say whether it is development or production.

Registering a company:

- **Shared tier: nothing to do.** A company registers itself when its owner creates it on `/account`, or the first time its owner chooses it while connecting an app (migration 0009).
- **Enterprise tier, closing a company, or a repair:** operator work. `npm run neon:tenant -- --org <organizationId> --tier enterprise --database enterprise_1 --branch step-07-dev` does a dry run, and `--yes` writes. It only targets the `step-07-dev` branch; in production this is a reviewed SQL transaction.
- A company with no catalog row still gets a 403 from `/mcp`.

Deploying:

1. `npx wrangler deploy --config wrangler.production.jsonc --dry-run`, and check the bindings it lists.
2. `npm run deploy`, which now runs `wrangler deploy --config wrangler.production.jsonc`.

## Test results

- **Automated (2026-12-09):** typecheck passed, and 324 of 324 tests passed in 33 files, including the cross-tenant suite and the self-registration tests.
- **Production, checked by me on 2026-12-09:** connected from Claude through OAuth, picked my company, and ran `list_orders`, `create_product` and `create_order`. All worked for my company.
- **Company self-registration in production (2026-12-09):** after migration 0009 and the redeploy, a company I connected from Claude as its owner registered itself on the shared tier, and the tools worked, with no SQL.
- **Production endpoints after the deploy:**
  - the discovery documents return 200;
  - `/mcp` without a token returns 401 with the `WWW-Authenticate` challenge;
  - `/` redirects to `/account`, and `/sign-in` returns 200.
- **ChatGPT (2026-12-09):** connected as a custom MCP server in production, signed in as a second user account (not the one used in Claude) and connected to ABC Corp. It listed that company's orders with a summary, and refused to show A&D Solutions' orders from the ABC Corp connection (it said to reconnect and choose A&D Solutions).
- **Claude, one company per connection (2026-12-09):** connected to S.A Trading International, it listed that company's orders and lines and would not run A&D Solutions' sales summary from that connection. Reconnected to A&D Solutions, it showed A&D Solutions' sales summary only.
- **Earlier local live checks** (two shared-tier companies, invitations, removal, member tool visibility) are in TENANCY.md under Results.

## Screenshots

All taken in production on 2026-12-09. Claude and ChatGPT were signed in as two different user accounts, each connected to a different company, and each saw only that company's data. Both refused to show another company's data from their connection.

| File | What it shows |
| --- | --- |
| `claude.png` | Claude, connected to S.A Trading International, asked for A&D Solutions' sales summary: it checks the connection's company with `list_my_companies` and refuses, saying to reconnect and choose A&D Solutions |
| `claude-07-02.png` | Claude, still on S.A Trading International: lists that company's orders (LIVE-001 and SO-001) with order lines, in PKR |
| `claude-07-03.png` | Claude, reconnected to A&D Solutions: that company's sales summary (2 orders, top products), noting it works only in A&D Solutions |
| `chatgpt.png` | ChatGPT, signed in as the second user and connected to ABC Corp: that company's order list (G-SO-001, G-SO-002) with totals |
| `chatgpt-07-02.png` | ChatGPT, still on ABC Corp, asked for A&D Solutions' order list: refuses and says to reconnect and choose A&D Solutions |

## Deployment and database status

- **Production Worker:** `learn-mcp-step-07`, deployed 2026-12-09, now version `4b6bc7e3-fea6-4069-b932-410ac26242a3` with company self-registration (previous version `1fc48320-d205-4914-85e7-29b48f9b3fba`), with the production D1, KV, both production Hyperdrive configs and the registration rate limiter.
- **Production shared Neon branch (`step-07`):** migrations 0001–0009 applied (0009 at 2026-12-09 09:37:48 UTC, confirmed with `neon:status`).
- **Production enterprise Neon branch (`step-07-enterprise`):** migration status not checked yet. No production company is on the enterprise tier yet.
- **Development branches:**
  - `step-07-enterprise-dev`: 0001–0009 applied, confirmed with `neon:status`.
  - `step-07-dev`: 0001–0009 applied, confirmed with `neon:status`.
- **Migration 0009 (self-registration) times, 2026-12-09 UTC:** `step-07-dev` 09:31:36, `step-07-enterprise-dev` 09:31:42, production `step-07` 09:37:48.

## Gaps and not done yet

- Optional per-company single sign-on is not built.
- Production enterprise (`step-07-enterprise`): migration status not checked, and enterprise routing not live-tested in production (no company is on that tier yet).
- Not tested live: a demoted admin calling `update_company_settings`, and confirming which database each company's queries reached (both are covered by the offline tests).
- Not committed, tagged (`step-07-done`) or submitted yet.
- Low-severity findings from the final audit:
  - `create_customer` and `create_product` are not idempotent, so a retry makes a duplicate. Orders are protected by their unique order number.
  - Sign-up is open and email addresses are not verified, so "signed in as the invited email" proves little. The signed invitation link is the real check.
  - The migration script can't tell production from development. It only uses whatever owner URL is configured.
  - The default `wrangler.jsonc` contains the production D1 and KV IDs, so a `--remote` command run without `--config` would hit production.
  - The database identity check can't tell the development enterprise database from the production one, because both record `enterprise_1`.

## What this step taught me

1. **Wrangler's default config is not the production config.** `wrangler deploy` with no `--config` reads `wrangler.jsonc`, which has the same Worker name. The deploy script now names `wrangler.production.jsonc`, and I run a dry run first.
2. **An owner connection file can point at production by mistake.** Migration 0008 reached production that way. It was harmless, but now I check the endpoint before every Neon command.
3. **Local D1 state is tied to `database_id`.** Changing the ID in `wrangler.jsonc` made my old local companies disappear. A separate local config (git-excluded) with the old ID brought them back.
4. **A new company needs a tenants catalog row.** Without it, Claude signed in fine but `/mcp` refused the request (403). Registering the company fixed it. Doing that by hand for every company didn't scale, so new shared-tier companies now register themselves through one narrow database function (migration 0009).
5. **Advertised OAuth scopes must match what registration accepts.** Claude's client registration failed while the metadata advertised `profile` and `email`.
6. **The database identity check is per target, not per environment.** It catches a binding pointed at the wrong database key, but not dev versus production. That still has to be checked in the Cloudflare dashboard.
