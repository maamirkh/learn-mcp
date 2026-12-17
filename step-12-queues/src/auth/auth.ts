// The Better Auth instance for this Worker, on the D1 database bound as AUTH_DB.
// D1 holds auth data only (users, sessions, companies, members, invitations,
// OAuth clients, consents, tokens and signing keys); business data goes to
// Neon in later prompts.
import { betterAuth } from "better-auth";
import { sharedAuthOptions } from "./options";

export function createAuth(env: Env) {
  return betterAuth({
    ...sharedAuthOptions({ baseURL: env.BETTER_AUTH_URL, db: env.AUTH_DB, registrationLimiter: env.DCR_RATE_LIMITER }),
    // Better Auth detects a D1 binding and uses its built-in D1 dialect.
    // D1 has no interactive transactions, so Better Auth uses batch() instead.
    database: env.AUTH_DB,
    secret: env.BETTER_AUTH_SECRET,
    baseURL: env.BETTER_AUTH_URL,
  });
}

export type Auth = ReturnType<typeof createAuth>;
