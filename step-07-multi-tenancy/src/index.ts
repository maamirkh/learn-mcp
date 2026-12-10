// Step 07 Worker entry point: a minimal stateless MCP server at /mcp, with
// Better Auth and Stockroom's own sign-in pages. The request handling lives
// in src/worker.ts; this file wires in the real dependencies.

// Must stay the first import. Better Auth loads its database adapters with
// dynamic import(), so the bundler (esbuild, via Wrangler) wraps zod in a
// deferred initializer. The MCP SDK builds zod schemas as soon as it loads,
// before anything has run that initializer, and the Worker fails to start with
// "ZodLazy is not a constructor". A tiny module that imports zod, loaded first,
// runs the initializer before every other module. The Vitest tests load
// modules one by one and never showed this; only the bundle does.
import { zodReady } from "./zod-init";
import { createWorker } from "./worker";
import { createTenantCatalog } from "./data/tenants";

if (!zodReady) throw new Error("zod failed to initialize");

export default createWorker({
  // Company tiers come from the tenants catalog in the shared Neon database.
  tenantCatalog: (shared) => createTenantCatalog(shared),
});
