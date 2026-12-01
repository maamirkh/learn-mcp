// Workaround for a bundling problem, imported first in src/index.ts.
//
// Better Auth's OAuth provider loads one of its own files with a dynamic
// import(). Because of that, esbuild (which Wrangler uses to bundle) wraps zod
// so it only initialises when first asked for. The MCP SDK uses zod at load
// time without asking for it first, so `wrangler dev` and `wrangler deploy`
// crash at start-up with "ZodLazy is not a constructor". (The Vitest tests
// bundle with Vite and are not affected.)
//
// Using zod here, before anything else, makes the bundle initialise zod
// first. (A bare `import "zod"` is not enough: zod is marked side-effect free,
// so the bundler drops an import that uses nothing.) Remove this file once the
// crash no longer happens without it.
import { z } from "zod";

z.string();
