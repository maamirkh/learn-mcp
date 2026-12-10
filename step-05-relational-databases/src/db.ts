import { neon } from "@neondatabase/serverless";
import { env } from "cloudflare:workers";

// Neon Postgres is the business database from step 5 on. D1 still holds the
// auth data only (users, sessions, companies), and the two never mix.
//
// neon() sends each query as a single HTTPS request, which suits Workers: no
// TCP socket, no connection pool and nothing kept between requests. Step 6
// replaces this with Hyperdrive behind the same function, so tools don't change.
//
// Always write queries as tagged templates, sql`select ... where org_id = ${orgId}`:
// the values travel as parameters, never pasted into the SQL text. The company
// always comes from the verified identity (getIdentity), never from tool input.
// DATABASE_URL comes from .dev.vars locally (the dev branch) and from
// `npx wrangler secret put DATABASE_URL` in production (the step-05 branch).
export function getSql() {
  return neon(env.DATABASE_URL);
}
