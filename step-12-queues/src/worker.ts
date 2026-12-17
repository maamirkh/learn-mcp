// The Worker's request handling, built from its dependencies. src/index.ts
// is the entry point and passes the real ones. Better Auth (local D1) is
// mounted at /api/auth/*, with Stockroom's own account pages and the company
// and consent pages for OAuth. /mcp accepts only this server's own OAuth
// access tokens (src/auth/mcp-auth.ts). Its sales tools read Neon through
// Hyperdrive, one company per transaction (src/data/tenant-db.ts).
import { createMcpHandler } from "agents/mcp/server";
import { createAuth } from "./auth/auth";
import { resolveAuthContext } from "./auth/context";
import { handleAuthPage, isAuthPage } from "./auth/pages";
import { authenticateMcp, issuerFor, MCP_SCOPES } from "./auth/mcp-auth";
import { mcpResource } from "./auth/options";
import { oauthProviderAuthServerMetadata, oauthProviderOpenIdConfigMetadata } from "@better-auth/oauth-provider";
import { createServer, type McpRequestServices } from "./mcp/server";
import { createSalesReader } from "./data/sales";
import { createPolicySearch, type PolicySearch } from "./data/policies";
import { createPolicyAdmin, type PolicyAdmin, requirePolicyAdmin } from "./data/policy-admin";
import { embedderFor } from "./ai/select";
import { createSalesWriter, requireSalesWriter } from "./data/sales-writer";
import { pgDatabase, type TransactionalDatabase } from "./data/tenant-db";
import { registerSharedTenant } from "./data/tenant-registration";
import type { TenantCatalog } from "./data/tenants";
import { databaseFor, storageFor } from "./data/tenant-router";
import { createSettingsStore, type SettingsStore } from "./data/settings";
import { createPlaybookStore, type PlaybookStore } from "./data/playbook";
import { createCompanyService } from "./company/service";
import { userStateFor } from "./state/user-state-client";
import { tenantKey } from "./tenant";
import { createImportStore } from "./data/imports";
import { createImportService } from "./imports/service";
import { consumeOrderImportDeadLetters, consumeOrderImports } from "./imports/consumer";
import { ORDER_IMPORTS_DLQ, ORDER_IMPORTS_QUEUE } from "./imports/message";

// Created once at module level; it serves only the /mcp route. The factory
// (src/mcp/server.ts) builds a fresh McpServer per request from that
// request's verified authInfo, so nothing about one caller lingers.
const mcpHandler = createMcpHandler(createServer, { route: "/mcp" });

/**
 * What the Worker needs that tests must be able to replace: the tenants
 * catalog and how a database is opened. The worker tests have no Postgres, and module mocks do not reach
 * the Worker's own entry module there. Production passes the real catalog
 * (src/index.ts); nothing here can be switched by a request or by config.
 */
export type WorkerDeps = {
  /** The tenants catalog to read tiers from, given the shared database. */
  tenantCatalog(shared: TransactionalDatabase, env: Env): TenantCatalog;
  /**
   * Opens a database from a Hyperdrive connection string chosen by the
   * router (default: node-postgres). Tests pass a recorder or PGlite. It is
   * only ever given a connection string from a fixed binding.
   */
  openDatabase?(connectionString: string): TransactionalDatabase;
  /**
   * Builds the company's settings store on the routed database (default: the
   * Neon table plus the KV cache, src/data/settings.ts). The worker tests have
   * no Postgres and pass an in-memory store; the real one is tested on PGlite.
   */
  settingsStore?(opts: { db: TransactionalDatabase; orgId: string; cache: KVNamespace; cacheKey: string }): SettingsStore;
  /**
   * Puts a company on the shared tier in the tenants catalog when its owner
   * creates or chooses it (default: registerSharedTenant on the shared
   * database, src/data/tenant-registration.ts). Worker tests have no Postgres
   * and pass a recorder; the database function is tested on PGlite.
   */
  registerTenant?(env: Env, orgId: string): Promise<unknown>;
  /**
   * Builds the company's playbook store on the routed database (default: the
   * Neon table, src/data/playbook.ts). Worker tests have no Postgres; the real
   * one is tested on PGlite.
   */
  playbookStore?(opts: { db: TransactionalDatabase; orgId: string }): PlaybookStore;
};

export function createWorker(deps: WorkerDeps) {
  return {
    async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
      const url = new URL(request.url);
      if (url.pathname === "/mcp") {
        // CORS preflight carries no credentials by design; let the handler answer it.
        if (request.method === "OPTIONS") return mcpHandler(request, env, ctx);
        // Every other request needs a valid access token, even for ping.
        const open = deps.openDatabase ?? ((cs: string) => pgDatabase(cs));
        // The tenants catalog lives in the shared database.
        const auth = createAuth(env);
        const result = await authenticateMcp(request, env, auth, deps.tenantCatalog(open(env.HYPERDRIVE_SHARED.connectionString), env));
        if (!result.ok) return result.response;
        // The router picks the company's database from its catalog row only
        // (src/data/tenant-router.ts), and fails closed: an enterprise company
        // never falls back to the shared database.
        let database: TransactionalDatabase;
        try {
          database = databaseFor(storageFor(result.tenantRecord), env, open);
        } catch (err) {
          console.error(
            JSON.stringify({ event: "tenant_routing_failed", orgId: result.context.orgId, requestId: result.context.requestId, error: err instanceof Error ? err.name : "unknown" }),
          );
          return Response.json(
            { error: "temporarily_unavailable", error_description: "This company's database is not available right now." },
            { status: 503, headers: { "retry-after": "30", "access-control-allow-origin": "*" } },
          );
        }
        // Business data for the verified company only. The reader is bound to
        // result.context.orgId here; tools get the reader, never a client.
        // Connecting is lazy: nothing touches the database until a tool reads,
        // and every read goes through withTenant() on the chosen database.
        const tenant = result.context;
        // Search by meaning (Step 08): same company, same routed database,
        // read-only. If the embedder is misconfigured (no AI binding, or the
        // test embedder on a deployed Worker), the search tools are left out
        // rather than failing every other tool.
        let policies: PolicySearch | undefined;
        let policyAdmin: PolicyAdmin | undefined;
        try {
          const embedder = embedderFor(env as Env & { EMBEDDER?: unknown });
          policies = createPolicySearch(database, tenant.orgId, embedder);
          // Adding documents: same company and database, and the caller's
          // current role in D1 must be owner or admin at the moment of the call.
          policyAdmin = createPolicyAdmin({
            db: database,
            orgId: tenant.orgId,
            userId: tenant.userId,
            embedder,
            authorize: requirePolicyAdmin(env.AUTH_DB, tenant),
            secret: env.BETTER_AUTH_SECRET,
          });
        } catch (err) {
          console.error(JSON.stringify({ event: "search_unavailable", orgId: tenant.orgId, requestId: tenant.requestId, error: err instanceof Error ? err.name : "unknown" }));
        }
        const services: McpRequestServices = {
          ...(policies ? { policies } : {}),
          ...(policyAdmin ? { policyAdmin } : {}),
          tenant,
          // Step 11: this person's own Durable Object in this company (draft
          // order and write-tool rate limit), named from the verified context.
          userState: userStateFor(env, tenant),
          sales: createSalesReader(database, tenant.orgId),
          // Creating customers, products and orders: bound to the same company
          // and database, read-write transactions through withTenant(), and
          // allowed only while the caller's current role in D1 is owner or admin.
          salesWriter: createSalesWriter(database, tenant.orgId, requireSalesWriter(env.AUTH_DB, tenant)),
          // Step 12: background order imports. Bound to the same company,
          // person and database; queued with this request's tenant envelope,
          // and allowed only while the caller's current role is owner or admin.
          imports: createImportService({
            tenant,
            store: createImportStore(database, tenant.orgId, tenant.userId),
            queue: env.ORDER_IMPORTS,
            authorize: requireSalesWriter(env.AUTH_DB, tenant),
          }),
          // Company tools: bound to this context's company and person. The
          // settings live in the same routed database as the sales data.
          company: createCompanyService({
            ctx: tenant,
            db: env.AUTH_DB,
            auth,
            secret: env.BETTER_AUTH_SECRET,
            baseURL: env.BETTER_AUTH_URL,
            settings: (deps.settingsStore ?? createSettingsStore)({ db: database, orgId: tenant.orgId, cache: env.SETTINGS_CACHE, cacheKey: tenantKey(tenant, "settings") }),
            // Step 10: the company playbook, in the same routed database. The
            // company-playbook skill is built from it for this company only.
            playbook: (deps.playbookStore ?? createPlaybookStore)({ db: database, orgId: tenant.orgId }),
          }),
        };
        return mcpHandler.fetch(request, { authInfo: { ...result.authInfo, extra: { ...result.authInfo.extra, ...services } } });
      }

      // Discovery documents MCP clients look for (MCP authorization spec):
      // Protected Resource Metadata (RFC 9728), at the path-inserted URL for
      // /mcp and at the root.
      if (
        request.method === "GET" &&
        (url.pathname === "/.well-known/oauth-protected-resource/mcp" || url.pathname === "/.well-known/oauth-protected-resource")
      ) {
        return Response.json(
          {
            resource: mcpResource(env.BETTER_AUTH_URL),
            authorization_servers: [issuerFor(env.BETTER_AUTH_URL)],
            bearer_methods_supported: ["header"],
            scopes_supported: [...MCP_SCOPES],
            resource_name: "Stockroom",
          },
          { headers: { "access-control-allow-origin": "*", "cache-control": "public, max-age=300" } },
        );
      }
      // Authorization Server Metadata for the issuer <base>/api/auth, at the
      // path-inserted URLs clients try first (RFC 8414 §3.1 and OIDC with path
      // insertion). Better Auth itself serves <base>/api/auth/.well-known/....
      if (request.method === "GET" && url.pathname === "/.well-known/oauth-authorization-server/api/auth") {
        return oauthProviderAuthServerMetadata(createAuth(env))(request);
      }
      if (request.method === "GET" && url.pathname === "/.well-known/openid-configuration/api/auth") {
        return oauthProviderOpenIdConfigMetadata(createAuth(env))(request);
      }
      if (url.pathname.startsWith("/api/auth/")) {
        // Better Auth's own endpoints: sign-up, sign-in, organization/*.
        return createAuth(env).handler(request);
      }
      if (isAuthPage(url.pathname) && (request.method === "GET" || request.method === "POST")) {
        // Stockroom's own account pages (sign in, sign up, create a company,
        // account) and the company and consent steps of the OAuth flow.
        // The pages get a way to register a company, never a database client.
        const open = deps.openDatabase ?? ((cs: string) => pgDatabase(cs));
        const registerTenant = deps.registerTenant ?? ((e: Env, orgId: string) => registerSharedTenant(open(e.HYPERDRIVE_SHARED.connectionString), orgId));
        const res = await handleAuthPage(request, url, createAuth(env), env, { registerTenant: (orgId) => registerTenant(env, orgId) });
        if (res) return res;
      }
      if (url.pathname === "/api/context" && request.method === "GET") {
        // Shows the caller their own resolved context (user, company, role),
        // so the active-company flow can be checked locally. Reveals nothing
        // about anyone else.
        const result = await resolveAuthContext(request, createAuth(env), env.AUTH_DB);
        return result.ok
          ? Response.json(result.context)
          : Response.json({ error: result.error }, { status: result.status });
      }
      if (request.method === "GET" || request.method === "HEAD") {
        // The site's front door: the account page, which sends anyone who is
        // not signed in on to /sign-in. Nothing else is served at "/".
        if (url.pathname === "/") return pageRedirect(303, "/account");
        // A page address typed with a trailing slash ("/sign-in/") goes to the
        // page itself, query kept (it may carry a signed app connection).
        // Only exact page names qualify, so the target is always one of our
        // own fixed paths, never another host.
        if (url.pathname.length > 1 && url.pathname.endsWith("/") && isAuthPage(url.pathname.slice(0, -1))) {
          return pageRedirect(308, url.pathname.slice(0, -1) + url.search);
        }
      }
      return new Response("Not found", { status: 404 });
    },

    // Step 12: the consumer side of the order-import queue and its dead-letter
    // queue (src/imports/consumer.ts). Both are triggers of this same Worker
    // (cloudflare.config.ts), so the code that sends a message and the code
    // that handles it always ship together.
    async queue(batch: MessageBatch<unknown>, env: Env): Promise<void> {
      if (batch.queue === ORDER_IMPORTS_QUEUE) return consumeOrderImports(batch, env, deps);
      if (batch.queue === ORDER_IMPORTS_DLQ) return consumeOrderImportDeadLetters(batch, env, deps);
      // Not a queue this Worker consumes: leave the messages to be retried
      // and, in the end, dead-lettered, rather than drop them unread.
      console.error(JSON.stringify({ event: "unknown_queue", queue: batch.queue, messages: batch.messages.length }));
      batch.retryAll();
    },
  } satisfies ExportedHandler<Env>;
}

/** A same-site redirect that no cache keeps. `location` is always one of this Worker's own paths. */
function pageRedirect(status: 303 | 308, location: string): Response {
  return new Response(null, { status, headers: { location, "cache-control": "no-store" } });
}
