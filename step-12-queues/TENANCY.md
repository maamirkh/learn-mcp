# TENANCY.md: Step 07 tenancy decision record

> Carried over from Step 07 unchanged. It records the Step 07 decisions, which Step 08 keeps; Step 08 additions (passages and embeddings under the same row-level security) are in section 9 at the end.

Status: **plan, written before any Step 07 code exists** (2026-12-04).

Step 07 is being built from scratch in this folder. No source or config was copied from Steps 05 or 06, so nothing below describes handlers that have been inspected. It describes the data surfaces the server *will* have and how the tenant context will reach each one. Sections marked **Results** are filled in when the cross-tenant suite runs (README Prompt 7).

> 🏬 **Stockroom's ask:** many small distributors on a shared plan, plus one large retailer that insists on its own database and its own sign-in, all served by one deployment, with no leak between them.

## Sources

- Book 18.9 *How does one connector serve many companies?* (what a tenant, membership and tenancy model are)
- Book 18.10 *Which company is this request for?* (the company comes only from a checked token)
- Book 18.12 *What can still leak after the token is checked?* (page handles, rate limits, log lines, no-data replies)
- Book 18.14 *How does a company come in, change and leave?* (create, invite, role change, remove, close)
- Book 19.7 *Shared tables, or a database per company?* (the three models and the default)
- Book 19.9 *What if the last call's company is still set?* (company per transaction, pooled-connection leak, cache isolation)
- Book 19.11 *How does each company keep its own rules and data?* (settings as data, no shared default)
- Book 19.12 *How do you prove the data stays apart?* (the data matrix and planted bugs)
- Field guides F7 (multi-tenant data checklist) and F9 (multi-tenant sign-in checklist)
- [Neon: multitenancy](https://neon.com/docs/guides/multitenancy)

## 1. The three isolation models compared

| | **Pool**: shared tables + row-level security | **Bridge**: schema per company | **Silo**: database (or Neon project) per company |
| --- | --- | --- | --- |
| **How companies are kept apart** | Every row carries `org_id`; Postgres policies on `current_setting('app.tenant_id', true)` hide other companies' rows on every query | One set of tables per company; the connection's `search_path` picks the schema | A separate database, or a separate Neon project with its own compute; the connection string picks it |
| **Isolation strength** | Enforced by the database on every row, so a query that forgets its `WHERE` still sees only its own company (19.7). Weakest *physical* separation: one bug in policies or roles affects everyone | Depends on the connection pointing at the right schema every time (19.7). A wrong `search_path` silently reads another company | Strongest physical separation. Still depends on the router choosing the right connection, so it needs a guard too |
| **Cost** | A few rows per company. Cheapest | A set of tables per company in one database; no compute saving over silo on Neon (Neon guide) | A database per company; a Neon project adds its own compute, but scales to zero when idle (Neon guide) |
| **Migrations** | One migration, run once (19.7) | The same migration once per schema; thousands of schemas strain the catalog | The same migration once per database; needs a runner and a `schema_version` per tenant (Neon guide) |
| **Noisy neighbours** | One company's heavy queries can slow everyone; mitigated with per-company rate limits (18.12) and indexes led by `org_id` | Shared compute, so same problem plus catalog bloat | A Neon project has its own compute, so "a spike in usage for one tenant doesn't affect others" (Neon guide). A second database on the *same* branch still shares compute |
| **Backups and restore** | One backup for all; restoring one company means restoring rows by `org_id` | Neon says schema-per-tenant "limits the potential of Neon features like instant Point-in-Time Recovery" | Per-company point-in-time recovery when each company is its own Neon project (Neon guide) |
| **Compliance and residency** | All companies in one region; hard to meet a "my data in my country" clause | Same region as the shared database | A Neon project can sit in a region the contract names (Neon guide; the hospital-chain example in 19.7) |
| **Export and deletion** | Export and delete by `org_id`; deleting must leave zero rows in every table (F7) | Copy or drop the schema | Copy or drop the database or project |
| **Operational load** | One database to run | Neon does not recommend it for SaaS unless the team already knows it, because it adds risk without lowering cost | A fleet to run: provisioning, a catalog of tenants, migration runs per tenant |

**Where the sources disagree.** Neon's guide prefers a project per tenant "if possible", because Neon makes projects cheap. The book (19.7) starts every company in shared tables and moves one out only "for a reason you can write down". The book's older Postgres crash course calls schema-per-tenant the "sweet spot"; this record follows the current book chapters (18 and 19) and the Neon guide, both of which advise against the bridge model here.

## 2. Decision

1. **Pool by default.** Every shared-plan company (Stockroom's small distributors) lives in the shared Neon database, in shared tables with row-level security enabled **and forced**, the company set for one transaction only.
2. **Silo for the enterprise tier.** A company on the `enterprise` tier (the large retailer) gets its own Neon database behind its own Hyperdrive config. For the bootcamp it is a second database; a client contract that names a region or needs independent compute would make it a separate Neon project instead. The code path is the same either way: only the connection changes.
3. **No bridge.** Schema-per-tenant adds the "right schema every time" risk without a cost or isolation advantage on Neon.
4. **Same schema, same guards everywhere.** The dedicated database gets the same numbered migrations, still carries `org_id` on every row and still forces row-level security. If the router ever hands the wrong company a dedicated connection, the policy still returns nothing.
5. **When a company moves from pool to silo:** only for a written reason (contract, residency, its own backup schedule, or measured load), recorded in its `tenants` row as a note.

## 3. The tenant context

One frozen object per request, built once, before any tool, resource or prompt handler runs:

```ts
type TenantContext = Readonly<{
  orgId: string;      // the company, only from the verified token's tenant claim
  userId: string;     // the person, from the token's subject
  role: "owner" | "admin" | "member"; // read from the membership table on THIS request
  tier: "shared" | "enterprise";      // read from the tenants catalog
  requestId: string;  // generated per request, for logs and envelopes
}>;
```

**How it is resolved, in order (fail closed at each step):**

1. **Verify the access token**: signature, `iss`, `aud` (this server's `/mcp` exactly) and `exp` (F9 item 11). No token or a bad one: 401 with the protected-resource metadata pointer.
2. **Read the tenant claim**. A token without one: 401 (18.10, F9 item 4). Nothing else may supply the company: no header, no URL segment, no tool argument, no model text (F9 items 1 to 3).
3. **Re-check membership and read the current role** from Better Auth's `member` table in D1, keyed by `(orgId, userId)`. No row: 403 "You are no longer a member of this company". This closes the gap in 18.14, where a removed person's token keeps working until it expires.
4. **Check the company is open** (`tenants.status = 'active'`). A closed company: 403.
5. **Read the tier and database binding** from the `tenants` catalog (section 5).
6. **Freeze the object** and pass it as an explicit argument to every handler. No module-level variable or cache holds a tenant, user, or anything stored under them (F9 item 6; book lesson 17.4). The MCP handler stays created once at module level, and the context travels per request.

**Membership decides which company's data a call may touch; the role decides what it may do there.** Admin-only tools check `ctx.role` and return a clear 403-style error listing what is needed.

## 4. Planned data surfaces and how each gets the tenant

No tool, resource or prompt will accept `org_id`, `user_id` or any company identifier as input. Input schemas are strict (unknown keys refused), so a smuggled `orgId` argument fails validation (F9 item 3).

### MCP tools (planned)

| Tool | Store | How the tenant reaches it | Role |
| --- | --- | --- | --- |
| `list_orders` (paged), `get_order` | Neon, via router | `withTenant(ctx, tx => ...)`: one transaction, `set_config('app.tenant_id', ctx.orgId, true)`, plus `org_id = $1` in every query | member |
| `list_customers`, `list_products` (paged) | Neon, via router | same | member |
| `sales_summary` (totals for a date range) | Neon, via router | same; compares against the company's own threshold from `tenant_settings` in the same transaction (19.11) | member |
| `list_my_companies` | D1 (`member` + `organization`) | `ctx.userId` only; marks which company this connection speaks for and says "reconnect to work in another company" | member |
| `get_company_settings` | KV cache, then Neon `tenant_settings` | KV key `tenantKey(ctx, "settings")` = `org:<orgId>:settings`; on miss, read inside `withTenant` | member |
| `update_company_settings` | Neon, then clear KV | `withTenant` write; delete `org:<orgId>:settings` after commit | admin, owner |
| `invite_member`, `remove_member` | D1 via Better Auth organization API | organization is always `ctx.orgId`; the invitee is an email, the removed member is chosen by email within `ctx.orgId` | admin, owner |
| `create_customer`, `create_product`, `create_order` | Neon, via router | `withTenant` read-write transaction bound to `ctx.orgId`; the order and its lines in one transaction (section 8) | admin, owner |

`get_order` with another company's ID returns exactly the same "not found" as an ID that exists nowhere (F7 item 8, 19.12).

### MCP resources (planned)

- `stockroom://orders/{orderNumber}` and `stockroom://company/settings`. The URI never names a company; the read handler resolves it inside `withTenant(ctx, ...)`, so a guessed URI from another company reads as not found.
- Any list or read result that depends on the caller is returned with `cacheScope: "private"`.

### MCP prompts (planned)

- At most one, such as `review_sales` with an optional date range. It takes no company argument, and any data it embeds is read with the caller's context. (AGENTS.md keeps prompts minimal after Step 03.)

### Stores and side channels

| Surface | Rule |
| --- | --- |
| **D1 (auth only)** | Better Auth tables: users, sessions, organizations, members, invitations, OAuth clients and tokens. Read for membership and role on every request |
| **Neon shared database** | Business tables with `org_id` in primary and foreign keys (composite keys, so an order cannot point at another company's customer), `ENABLE` + `FORCE ROW LEVEL SECURITY`, policies with `USING` and `WITH CHECK` on `current_setting('app.tenant_id', true)` |
| **Neon dedicated database** | Same migrations, same policies, one company's rows |
| **Database roles** | An owner role for migrations only; a connector role that is not the owner, not a superuser and has no `BYPASSRLS`; no `SECURITY DEFINER` function callable by it (F7 items 2 to 4) |
| **Hyperdrive** | One config per database, **query caching off** on every config, because a cache keys on SQL and parameters and never sees the `set_config` line (19.9, F7 item 7) |
| **Workers KV** | Settings cache only, keys built by `tenantKey()`, never by string concatenation in a tool |
| **Page cursors** | Opaque, sealed, carrying `orgId`, `userId` and a version; refused if either differs from the context (18.12 rule 4) |
| **Rate limits** | Counted per company with a smaller per-person limit inside it (18.12 rule 5) |
| **Logs** | One line per tool call, including refusals: `orgId`, `userId`, `requestId`, tool, outcome, duration. Never the token, inputs or results (18.12 rule 6) |
| **Errors** | Never reveal another company's existence or data; a company with no data yet gets a clear "No sales data is connected for this company yet", never an empty list or someone else's rows (18.12 rule 7) |
| **Later steps** | `tenantObjectName(ctx)` = `org:<orgId>:user:<userId>` for Durable Objects (step 11); `TenantEnvelope = { orgId, userId, requestId }` for queue messages, Workflow params, tasks and events, re-checked against the database when handled (steps 12 to 15) |

## 5. The tenant router

- A `tenants` catalog table in the shared database: `org_id` (primary key), `tier`, `db_binding`, `status`, `note`. It has row-level security like every other table, so the router reads it inside a transaction that has already set `app.tenant_id` to `ctx.orgId`.
- `db_binding` is checked against a fixed allowlist of Hyperdrive binding names declared in `cloudflare.config.ts` (for example `HYPERDRIVE_SHARED`, `HYPERDRIVE_ENTERPRISE_1`). A name never comes from input and is never built from a string.
- `getDb(ctx)` returns a client for the right database; tools only ever call `withTenant(ctx, fn)`. No tool code knows the tier.
- **Fail closed.** An unknown tier, a missing binding or a closed company is an error. The router never falls back to the shared database for an enterprise company.
- **Check which database was reached.** A binding can name the right config and still reach the wrong database: a dedicated Hyperdrive config, or a local connection override, pointing at the shared Neon branch. The connection string cannot show this, because every Hyperdrive binding gets its own generated host, and both branches use the same database name. So the migration runner records, in every database, which target it is (`stockroom_migrations.database_identity`: `shared`, `enterprise_1`, ...), and migration 0007 lets the Worker's role read that one row and nothing else in the ledger schema. Inside every transaction on a dedicated database, after `SET TRANSACTION READ ONLY` and before the company is set or any business table is read, the router reads that row and refuses to go on unless it names the company's database key (`src/data/tenant-router.ts`). A missing row, an unreadable table or another target is a routing error: the tool reports that the sales data could not be read, and nothing else runs. Comparing the dedicated and shared connection strings stays as a cheap first check only.
- **Migrations across every database.** An npm script reads the list of tenant databases from local, uncommitted environment values, applies the same numbered migrations in order, records `schema_version` per database, and refuses an edited migration. It runs as the owner role over a direct connection, not through Hyperdrive.

## 6. Sign-in and a company's life

**Sign-in design (first-party and transparent).** The sign-in and consent pages are Stockroom's own pages on the server's own host. They say plainly which app is asking, which company the person is choosing and what access is granted. They do not use another provider's name, logo or look, and they do not name chat products. The company picker lists only the person's memberships, and the server refuses to issue a token for a company the person does not belong to, even for a hand-crafted request (F9 item 14). The chosen company is sealed into the token as its tenant claim.

| Stage | Plan |
| --- | --- |
| **Create** | The person creates the company on the account page (`/create-company`) and becomes its owner. The Worker then puts it on the shared tier in the `tenants` catalog straight away, through `stockroom.register_shared_tenant()` (migration 0009, below), so an app can use it as soon as it connects. A company made before this (or through Better Auth's API) is registered the first time its owner chooses it while connecting an app; an admin or member choosing it never registers it. If registration fails, the page still works and `/mcp` answers 403 for that company until it is registered. Enterprise companies are still set up by the operator (`npm run neon:tenant`). There are no shared default settings: an owner or admin sets all three settings the first time with `update_company_settings` (19.11) |
| **Invite** | Admin or owner uses `invite_member`; the invitee signs in and accepts |
| **Work in another company** | Reconnect and pick the other company. No tool switches companies |
| **Role change** | Takes effect on the next request, because the role is read from the database every time. Refresh tokens and consent for that person and company are revoked so new scopes are approved (F9 item 15) |
| **Remove member** | Effective on the next request (membership re-check), and the person's refresh tokens for that company are deleted |
| **Close company** | `tenants.status = 'closed'` refuses every request at once; no new tokens are issued; consent and refresh tokens are deleted; export, then deletion leaving zero rows (F7 item 10) |
| **Optional SSO** | One company's OIDC provider linked to its organization with Better Auth's SSO plugin, landing staff in that company as `member` |

**Registering a company (migration 0009).** The Worker's role still has `SELECT` only on `stockroom.tenants`. Its one new right is `EXECUTE` on `stockroom.register_shared_tenant()`, a `SECURITY DEFINER` function owned by `stockroom_owner` with a fixed `search_path`. It takes no arguments: the company is the one `withTenant()` sets for the transaction from the verified company. It can only add a row that is `shared`, `active` and has no `database_key`, and it never updates, so a closed or enterprise company is left exactly as it is. Row-level security is forced on the catalog, so it applies to the function too. `/mcp` still only reads the catalog: no row is still 403.

**Rollout.** Apply 0009 with `npm run neon:migrate` to every target (shared and each dedicated database, because the runner applies every file everywhere) before deploying the Worker that calls it. Until then registration fails quietly (`tenant_register_failed` in the logs) and a new company gets 403 from `/mcp`, as before.

## 7. Cross-tenant test plan (`tests/tenancy/`)

Two seeded companies: **A** on the shared tier, **B** on the enterprise tier. Each attempt below must fail, and each check must be shown to fail against a planted bug before it counts (19.12).

1. With no company set, the connector role sees zero rows in every table; with a company set, every visible row is that company's.
2. A's token asks for B's order by guessed ID and by resource URI: same reply as a non-existent ID.
3. A tool call with an extra `orgId` argument naming B: refused by the schema.
4. A query with its `WHERE org_id` removed: row-level security still returns only A's rows.
5. A's KV settings key cannot be read through any tool as B, and `tenantKey()` cannot produce a key outside `org:<orgId>:`.
6. A token whose tenant claim names a company the user does not belong to: 403.
7. A removed member's still-valid token: refused on the next call. A demoted admin calling `update_company_settings`: refused.
8. One pooled connection used 200 times alternating A and B sees nothing between transactions.
9. Role check: no connector role can bypass policies; every business table has forced row-level security.
10. The router never sends A to B's dedicated database, and an unknown binding fails closed. A dedicated binding that reaches the shared database, or any database not recorded as that company's database key, fails closed before any business query.
11. A sealed page cursor from A is refused for B.
12. Every tool called as A returns nothing of B's, and concurrent A and B calls each get their own answers.

Planted bugs to prove the checks bite: a table without forced RLS; `set_config(..., false)`; a query without the company parameter; the connector using the owner role; a dropped composite foreign key; the router falling back to the shared database.

## 8. Sales write tools

Stockroom started read-only for sales data. Three tools now add records to the company a connection is signed in to, and nothing else:

| Tool | Arguments | What it does |
| --- | --- | --- |
| `create_customer` | `name` (1 to 200 characters), `city` (optional, up to 100) | Adds a customer and returns its ID, which `create_order` needs |
| `create_product` | `sku` (letter or digit first, then letters, digits, `.`, `_`, `-`, up to 64), `name` (1 to 200), `unit_price` (a plain amount such as `24.99`, up to `999999.99`) | Adds a product. A SKU is unique within a company |
| `create_order` | `order_number` (letters, digits and dashes, up to 32), `customer_id` (from `create_customer`), `items` (1 to 50 lines of `{ sku, quantity }`, quantity 1 to 10,000, each SKU once), `status` (`pending` by default, or `paid`) | Creates the order and all its lines together, or nothing |

**The workflow** in a chat: create a customer, create one or more products, then create an order for that customer's ID with lines that name the products' SKUs. `list_orders`, `get_order` and `sales_summary` show the new order at once.

**How the company is kept fixed.**

- The writer (`src/data/sales-writer.ts`) is built per request from the verified tenant context, like the reader. No method and no tool takes a company, user, ID, price or timestamp: the strict schemas refuse any extra argument.
- Every call is one `withTenant()` transaction in read-write mode on the company's routed database: `set_config('app.tenant_id', ctx.orgId, true)` first, `org_id = $1` in every statement, and forced row-level security's `WITH CHECK` refuses a row for any other company.
- `create_order` reads the customer and the products inside the same transaction. Another company's customer ID or SKU is invisible under row-level security, so it gets the same "not found" as one that does not exist. The composite foreign keys (0002) refuse cross-company references on their own as well.
- An order line's price is the product's price when the order is created, read from the database. The order's time is the database's `now()`.
- A failed line, an unknown SKU or customer, or a duplicate order number rolls the whole transaction back: no order without its lines.

**Who may write.** Owners and admins. The three tools are listed only to them (the role is read from D1 for each request), and the writer reads the caller's current role from D1 again on every call (`requireSalesWriter`), so a demotion or removal takes effect on the next call even with the same token. A member's direct call is refused as an unknown tool.

**Database permissions (migration 0008).** The Worker's role `stockroom_app` gets `INSERT` on exactly these columns, and still no `UPDATE`, `DELETE` or `TRUNCATE` anywhere:

| Table | Columns `stockroom_app` may insert |
| --- | --- |
| `sales.customers` | `org_id`, `name`, `city` |
| `sales.products` | `org_id`, `sku`, `name`, `unit_price_cents` |
| `sales.orders` | `org_id`, `order_number`, `customer_id`, `status`, `ordered_at` |
| `sales.order_items` | `org_id`, `order_id`, `line_no`, `product_id`, `quantity`, `unit_price_cents` |

Keys (`id`) and `created_at` keep their defaults, so a caller can never choose a row's ID. The tenants catalog and the migration ledger stay read-only to the Worker. The existing read tools still run in `READ ONLY` transactions.

**Tests.** `test/node/sales-writes.test.ts` (PGlite, as `stockroom_app`, real migrations): success paths, invalid input, duplicate SKUs and order numbers, missing and cross-company customers and SKUs, rollback after a failed line, role checks, row-level security on writes, and the read tools staying read-only. `test/sales-write-tools.test.ts` (Worker, real OAuth tokens and D1): the write transaction is bound to the token's company whatever the headers or query say, members do not see the tools, and the D1 role check on every call. `test/node/neon-rls.test.ts` checks the exact column grants and that updates and deletes are refused.

**Rollout.** Migration 0008 must be applied to every database (`npm run neon:migrate`, shared and each dedicated database) before a Worker version with these tools is deployed; without it, a create call is refused by Postgres with "permission denied" and the tool reports that nothing was saved.

## Results

Updated on 2026-12-09 (first recorded on 2026-12-05). Each category below is reported separately: offline tests, live manual tests, the production deployment, and work not yet done.

### Automated offline tests

**Passed:** 324 of 324 tests, across 33 test files, run locally on 2026-12-09 with `npm test -- --isolate=false`, and `npm run typecheck` passed. This includes the cross-tenant suite in `tests/tenancy/` the sales write tools (section 8) and shared-tier self-registration (migration 0009).

These tests use offline stand-ins only: a local D1 database for auth, and PGlite for Postgres (a shared database plus a separate dedicated database). They never connect to Neon or Cloudflare.

### Live manual tests on `step-07-dev` (shared tier)

Two companies, both on the shared tier, tested by hand with MCP Inspector against the Worker running locally under Wrangler, connected to the `step-07-dev` Neon database through the local Hyperdrive connection override:

| Check | Result |
| --- | --- |
| Each company sees only its own order list | Passed: 4 orders and 3 orders |
| A company asks for the other company's order | Passed: not returned |
| The error for another company's order matches the error for a made-up order number | Passed: same reply |
| Sales summaries | Passed: separate totals, 407.30 and 577.95 |
| `update_company_settings`, then reading the settings back, for one company | Passed |
| The other company's settings after that update | Passed: it still reported no settings (no leak) |
| `list_my_companies` | Passed: only the caller's own memberships |
| A test invitee accepts an invitation | Passed: joined the existing company; no new company was created |
| Tools shown to a member | Passed: `invite_member`, `remove_member` and `update_company_settings` were not shown; the read-only settings tool was still available |
| An owner removes the test member | Passed: the removed member could no longer access the MCP server |

### Production deployment

Deployed on 2026-12-09 as the Worker `learn-mcp-step-07` (first version `1fc48320-d205-4914-85e7-29b48f9b3fba`; redeployed the same day as version `4b6bc7e3-fea6-4069-b932-410ac26242a3` with shared-tier self-registration, migration 0009) with `wrangler.production.jsonc`: its own D1 database, the settings KV namespace, a production Hyperdrive config for the shared database (Neon branch `step-07`) and one for the dedicated enterprise database (Neon branch `step-07-enterprise`), each with query caching off.

| Check | Result |
| --- | --- |
| Discovery documents (protected resource and authorization server metadata) | Passed: 200, scopes `openid` and `offline_access`, PKCE S256 |
| `/mcp` without a token | Passed: 401 with the `WWW-Authenticate` challenge |
| Claude connects through OAuth, signs in and picks a company | Passed |
| Before migration 0009: a signed-in company with no tenants catalog row | Refused with 403, as designed |
| After migration 0009 and the redeploy: a company connected from Claude by its owner | Passed: it registered itself on the shared tier and the tools worked, with no SQL (2026-12-09) |
| `list_orders`, `create_product` and `create_order` from Claude, for the signed-in company | Passed |

### Migrations applied

| Neon branch | Role | Migrations |
| --- | --- | --- |
| `step-07` | production, shared | 0001 to 0009 (0009 at 2026-12-09 09:37:48 UTC) |
| `step-07-enterprise` | production, dedicated (`enterprise_1`) | not checked yet; no production company is on the enterprise tier |
| `step-07-dev` | development, shared | 0001 to 0009, recorded target `shared` (confirmed with `npm run neon:status` on 2026-12-09) |
| `step-07-enterprise-dev` | development, dedicated (`enterprise_1`) | 0001 to 0009, recorded target `enterprise_1` |

### Not completed (pending)

- **Live check of enterprise routing:** **Pending.** Migration 0007 is now applied to both development branches, so the router can read each dedicated database's identity (section 5). A live check that an enterprise company is served only from its own database, and that a dedicated binding pointed at the wrong database fails closed, has not been recorded here yet. The offline tests cover both.
- **Production enterprise database:** **Pending.** The migration status of `step-07-enterprise` has not been checked. It must have 0001 to 0009 before any production company is registered on the enterprise tier.
- **Other live checks from section 7:** **Pending.** A demoted admin calling `update_company_settings` has not been tested live. Nor has confirming which database each company's queries reached.
- **ChatGPT:** **Passed (2026-12-09, production).** Connected as a custom MCP server, signed in to one company: it listed only that company's orders, and refused another company's orders from that connection.
- **Optional SSO:** **Not built.** Per-company single sign-on (section 6) is optional for this step.

## 9. Step 08: search by meaning under the same tenancy

Search by meaning adds three new data surfaces. Each one gets the company the same way as every Step 07 surface: from the verified token, through `withTenant()`, never from an argument.

| Surface | Where | How the company is enforced |
| --- | --- | --- |
| `sales.policy_documents`, `sales.policy_passages` (0010) | Each company's own database: shared, or its dedicated one | `org_id` in every key; row-level security ENABLEd and FORCEd with `USING` and `WITH CHECK`; the Worker has `SELECT` only |
| `sales.products.description_embedding` (0010) | Same as products | The existing products policy |
| `sales.replace_policy_document()` (0010) | Each database | SECURITY DEFINER with a fixed `search_path`. It takes the company from `app.tenant_id` and raises an error without one. Only `stockroom_app` may execute it |
| Embedding calls (Workers AI) | Outside the database | The question text only. No company ID or stored data is sent, and nothing comes back that names a company |

- **Search** (`src/data/policies.ts`) filters on `org_id = $1` and on the embedding model, inside a read-only transaction with the company set. Row-level security hides the other companies' rows even if that filter were removed. The cross-tenant suite tests exactly that.
- **The HNSW index (0011) is approximate, but never crosses companies.** Every row it returns still passes row-level security and the `org_id` filter. The search turns on `hnsw.iterative_scan` so those filters can't cut a small company's results short.
- **A dedicated-tier company's passages are only in its own database.** `npm run embed` finds the company's database in the tenants catalog and checks that database's recorded identity before it writes.
- **Admins replace documents** through `add_policy_document`, owner or admin only. The role is re-read from D1 on each call, and replacing an existing document needs a confirmation code tied to the company, user, document, content and version.

### Results (Step 08)

- **Offline (2026-12-10):** the cross-tenant suite loads Harbor's policies for company A in the shared database and Ridgeline's for company B in the dedicated database, plus a decoy policy and product for B in the shared database. Each company gets only its own rule, including with the `org_id` filter removed, and an `org_id` argument is refused.
- **Production (2026-12-10):** in Claude, the Ridgeline Retail connection refused to give Harbor Supply's discount limit and said to reconnect as Harbor Supply. See NOTES.md for the live results and the Ridgeline demo-data issue.

## 10. Step 11: one Durable Object per person per company

`UserState` (`src/state/user-state.ts`) holds a person's draft order and their write-tool rate limit. It is not a business database: the order itself is saved in Neon by the same writer as `create_order`.

| Rule | How it is kept |
| --- | --- |
| Whose object | `userStateFor()` (`src/state/user-state-client.ts`) is the only way to one. The name is `tenantObjectName(ctx)`, `org:<orgId>:user:<userId>`, from the verified context. No tool takes a company, user, draft or object name |
| One person, two companies | Two objects: neither the draft nor the rate limit crosses |
| Who may do what | Any member: `add_to_draft`, `view_draft`, `clear_draft`, on their own draft only. `submit_draft` is listed to owners and admins like `create_order`, and the role is re-read from D1 at the save |
| Write limit | 20 write-tool calls per person per company in any 60 seconds, checked first in every tool not marked read-only. If the count can't be reached, the write is refused |
| Leftovers | An alarm clears a draft untouched for 24 hours and empties the object's storage |

**One draft, one order.** The order number given to `submit_draft` is stored in the object before anything is written to Neon, and the draft is cleared only after the order is saved. A retry looks for that order first (same number, customer and lines, saved since the attempt began), and `UNIQUE (org_id, order_number)` refuses a second one in any race. No migration was needed.

**Tests.** `test/user-state.test.ts` and `test/draft-tools.test.ts` (real Workers runtime), `test/node/submit-draft.test.ts` (PGlite) and the Step 11 section of `tests/tenancy/isolation.test.ts`.

## 11. Step 12: background order imports with a queue

`bulk_import_orders` records an import in Neon (`sales.imports`, migration 0013) and puts its rows on the `learn-mcp-step-12-order-imports` queue, 50 rows per message. The same Worker's `queue()` handler writes them later (`src/imports/consumer.ts`).

| Rule | How it is kept |
| --- | --- |
| Where the company comes from | Every message carries the tenant envelope `{ orgId, userId, requestId }`, built by `tenantEnvelope()` from the verified request. The CSV has no company column, and the consumer reads the envelope strictly (`parseTenantEnvelope`): an extra field such as a role is refused |
| Which database | The consumer looks the company up in the tenants catalog and goes through the tenant router, like `/mcp`. A shared-tier import is written to the shared database, an enterprise import to its dedicated database |
| Whose import | The consumer locks the import's row by company and ID, and writes only if the envelope's person started it. Another company's or another person's import is "not found", and nothing is written |
| Authority at run time | Before every batch, the consumer reads the person's current role in D1. If they were removed, or are no longer an owner or admin, the import is stopped with a reason and the rest of its batches write nothing, even if the person comes back later |
| Row-level security | Both new tables have `org_id`, composite keys and forced row-level security. The Worker's role may read them, insert the columns it writes, and update only an import's `status` and `stop_reason` |
| Who sees status | `get_import_status` shows only the caller's own imports in the company they are signed in to. Both import tools are listed to owners and admins only |
| Queue names | `learn-mcp-step-12-order-imports` and its dead-letter queue `-dlq`. A queue has one consumer, so a later step must use its own names |

**Idempotent writes.** Each CSV row gets one row in `sales.import_rows`, keyed by `(org_id, import_id, row_number)` and written in the same transaction as its order. A message delivered twice finds its rows already there and writes nothing. Rows that fail for a reason the user can fix are rolled back one by one (a savepoint per row) and recorded as failed with a fixed reason, which never repeats the row's text.

**Tests.** `test/node/order-imports.test.ts` (PGlite: duplicate delivery, a person removed or demoted mid-import, another person's import, ack and retry, dead-letter queue, status reports, the two tools over MCP), `test/queue-consumer.test.ts` (the real Workers runtime) and the Step 12 section of `tests/tenancy/isolation.test.ts` (company A in the shared database and B in its dedicated one, and an envelope changed to another company).
