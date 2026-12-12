// Step 11 Worker entry point: a minimal stateless MCP server at /mcp, with
// Better Auth and Stockroom's own sign-in pages. The request handling lives
// in src/worker.ts; this file wires in the real dependencies.

// Must stay the first import. Better Auth loads its database adapters with
// dynamic import(), so a bundler may wrap zod in a deferred initializer. The
// MCP SDK builds zod schemas as soon as it loads, and if nothing has run that
// initializer yet, the Worker fails to start with "ZodLazy is not a
// constructor". A tiny module that imports zod, loaded first, runs the
// initializer before every other module. The esbuild bundle of earlier steps
// needed this. The Vite bundle that cf builds now also starts without it, so
// here it only guards against a change in module order. The other tests load
// modules one by one; test/node/worker-starts.test.ts checks the real bundle.
import { zodReady } from "./zod-init";
import { createWorker } from "./worker";
import { createTenantCatalog } from "./data/tenants";

if (!zodReady) throw new Error("zod failed to initialize");

export default createWorker({
  // Company tiers come from the tenants catalog in the shared Neon database.
  tenantCatalog: (shared) => createTenantCatalog(shared),
});

// Cloudflare finds a Durable Object class by its export from the entry module
// (the "exports" entry in cloudflare.config.ts names it).
export { UserState } from "./state/user-state";
