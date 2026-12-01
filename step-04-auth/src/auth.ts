import { env } from "cloudflare:workers";
import { betterAuth } from "better-auth";
import { assertStrongSecret, buildAuthOptions, type Membership } from "./auth-options";

// Reads a user's memberships straight from D1 on every call, so a removal or a
// role change is seen at once. Never cached in the Worker's memory.
async function listMemberships(userId: string): Promise<Membership[]> {
  const { results } = await env.DB.prepare(
    `SELECT "organizationId", "role" FROM "member" WHERE "userId" = ? ORDER BY "createdAt"`,
  )
    .bind(userId)
    .all<Membership>();
  return results;
}

function createAuth() {
  return betterAuth(
    buildAuthOptions({
      baseURL: env.BETTER_AUTH_URL,
      secret: assertStrongSecret(env.BETTER_AUTH_SECRET),
      // Better Auth talks to D1 directly through its built-in Kysely adapter.
      database: env.DB,
      listMemberships,
    }),
  );
}

let instance: ReturnType<typeof createAuth> | undefined;

/**
 * The Better Auth instance. It is created on the first request rather than
 * when the Worker loads, because Better Auth reads D1 while starting up and
 * Workers only allow I/O inside a request. It is then reused by later requests
 * on this copy of the Worker. It holds configuration only: users, sessions,
 * clients and tokens all live in D1, so any copy can answer any request.
 */
export function getAuth() {
  instance ??= createAuth();
  return instance;
}
