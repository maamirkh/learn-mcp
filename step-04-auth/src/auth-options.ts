// Better Auth configuration for Stockroom's MCP server.
//
// This file builds the options object only. src/auth.ts passes in the Worker's
// D1 database and secrets; scripts/generate-auth-schema.mjs passes in an empty
// in-memory database to generate migrations. Keeping one copy of the plugin
// list here means the database schema can never drift from the running config.
// It must not import "cloudflare:workers" or other local files, so that plain
// Node can load it for the schema script.
import type { BetterAuthOptions } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { jwt, organization } from "better-auth/plugins";
import { mcp } from "@better-auth/mcp";

// ----- Redirect URIs -----
// The only places a sign-in may send a user back to. Both come from the
// clients' official docs (checked 2026-12-01):
// - Claude (claude.ai, Desktop, mobile, Cowork): "register exactly this
//   redirect URI": https://claude.com/docs/connectors/building/authentication
// - ChatGPT uses this stable URI when the authorization server identifies
//   itself in every authorization response (RFC 9207), which Better Auth does:
//   https://developers.openai.com/apps-sdk/build/auth
// If either client changes its callback, sign-in fails with a clear error and
// we update this list. We never fall back to accepting any URI.
export const PRODUCTION_REDIRECT_URIS = [
  "https://claude.ai/api/mcp/auth_callback",
  "https://chatgpt.com/connector_platform_oauth_redirect",
] as const;

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** True when this server itself runs on a loopback address (`wrangler dev`, tests). */
export function isDevelopmentServer(baseURL: string): boolean {
  return LOOPBACK_HOSTS.has(new URL(baseURL).hostname);
}

/**
 * Decides whether a client may use a redirect URI. Exact match against the
 * production list. Loopback callbacks (the MCP Inspector, local tools) are
 * accepted only while the server itself runs on localhost, so a deployed
 * server never sends a token to someone's local machine.
 */
export function isAllowedRedirectUri(uri: string, baseURL: string): boolean {
  if ((PRODUCTION_REDIRECT_URIS as readonly string[]).includes(uri)) return true;
  if (!isDevelopmentServer(baseURL)) return false;
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return false;
  }
  return (
    url.protocol === "http:" &&
    LOOPBACK_HOSTS.has(url.hostname) &&
    url.username === "" &&
    url.password === "" &&
    url.hash === ""
  );
}

// ----- Companies -----

export type Membership = { organizationId: string; role: string };

export type AuthDeps = {
  /** The server's public origin, e.g. https://learn-mcp-step-04.<you>.workers.dev */
  baseURL: string;
  /** Signs cookies, the OAuth query and encrypts the JWT signing keys. */
  secret: string;
  /** D1 in the Worker, an in-memory SQLite database in the schema script. */
  database: BetterAuthOptions["database"];
  /** Reads a user's company memberships fresh from the database. */
  listMemberships: (userId: string) => Promise<Membership[]>;
};

// A slug must be unique, so the personal company's slug is built from the
// user's id rather than their name.
function personalCompanySlug(userId: string): string {
  return `personal-${userId.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
}

// The company this sign-in is for, re-checked against the database:
// - with exactly one membership, that company (no choice to make);
// - otherwise the session's active company, set by the /select-company page,
//   but only if the user really is a member of it. A session is just a
//   database row, so we never trust it on its own.
// Returns undefined when the user still has to pick.
async function chosenCompany(
  deps: AuthDeps,
  userId: string,
  activeOrganizationId: unknown,
): Promise<string | undefined> {
  return pickCompany(await deps.listMemberships(userId), activeOrganizationId)?.organizationId;
}

/**
 * The rule above, without the database call. The consent flow (which decides
 * the company in the token) and the pages (which show it) both use this, so
 * the page always names the company the token will carry.
 */
export function pickCompany<T extends Membership>(memberships: T[], activeOrganizationId: unknown): T | undefined {
  if (memberships.length === 1) return memberships[0];
  if (typeof activeOrganizationId !== "string" || activeOrganizationId === "") return undefined;
  return memberships.find((m) => m.organizationId === activeOrganizationId);
}

/**
 * Security review fix: refuse to start without a strong secret. If the secret
 * is missing, Better Auth silently falls back to a well-known default unless
 * NODE_ENV is "production", which a Worker doesn't set. Anyone knowing that
 * default could forge sessions and the signed sign-in query. So a missing or
 * short secret is a hard error instead.
 */
export function assertStrongSecret(secret: string | undefined): string {
  if (!secret || secret.length < 32) {
    throw new Error(
      "BETTER_AUTH_SECRET is missing or shorter than 32 characters. " +
        "Set a random one with `npx wrangler secret put BETTER_AUTH_SECRET` (or in .dev.vars locally).",
    );
  }
  return secret;
}

export function buildAuthOptions(deps: AuthDeps) {
  const mcpResource = `${deps.baseURL}/mcp`;

  return {
    // Where Better Auth lives. Its own endpoints are under /api/auth, and the
    // issuer in tokens and metadata is derived from this URL.
    baseURL: deps.baseURL,
    basePath: "/api/auth",
    secret: deps.secret,
    database: deps.database,
    // The JWT plugin's session-to-JWT endpoint isn't needed: OAuth clients get
    // their tokens from /oauth2/token. The Better Auth docs ask to disable it.
    disabledPaths: ["/token"],

    // Email and password is the only sign-in method (a choice for this step;
    // SSO comes later). Sign-up is open so testers can create accounts.
    emailAndPassword: { enabled: true, minPasswordLength: 12 },

    // Rate limits must survive across Worker copies, so they are stored in D1,
    // not in memory, and switched on in every environment, not only
    // production. Cloudflare sets cf-connecting-ip itself and overwrites any
    // value a client sends, so it is safe to key limits on it.
    rateLimit: { enabled: true, storage: "database" },
    advanced: { ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] } },

    databaseHooks: {
      user: {
        create: {
          // Every user belongs to a company. On sign-up we create a personal
          // company with the new user as its owner (treated as an admin).
          after: async (user, context) => {
            if (!context) return;
            const adapter = context.context.adapter;
            const now = new Date();
            const company = await adapter.create<{ id: string }>({
              model: "organization",
              data: {
                name: `${user.name}'s company`,
                slug: personalCompanySlug(user.id),
                createdAt: now,
              },
            });
            await adapter.create({
              model: "member",
              data: { organizationId: company.id, userId: user.id, role: "owner", createdAt: now },
            });
          },
        },
      },
    },

    // Registration requests may only use the allowed redirect URIs. Better
    // Auth checks redirect URIs again on every sign-in (validateRedirectUri
    // below); this stops a disallowed client from being stored at all.
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        if (ctx.path !== "/oauth2/register") return;
        const uris: unknown = ctx.body?.redirect_uris;
        const ok =
          Array.isArray(uris) &&
          uris.length > 0 &&
          uris.every((u) => typeof u === "string" && isAllowedRedirectUri(u, deps.baseURL));
        if (!ok) {
          throw new APIError("BAD_REQUEST", {
            error: "invalid_redirect_uri",
            error_description: "This server only accepts the Claude and ChatGPT callback URLs.",
          });
        }
      }),
    },

    plugins: [
      // Signs access tokens as JWTs, so /mcp can verify them with the public
      // key (no database call per request). The keys live in the jwks table.
      // The docs ask us to disable the session-to-JWT /token endpoint and the
      // set-auth-jwt header when using the OAuth provider.
      jwt({ disableSettingJwtHeader: true }),

      // Turns Better Auth into the OAuth 2.1 authorization server for our MCP
      // resource. It binds every token to `resource` (the token audience) and
      // serves the protected-resource metadata clients read after a 401.
      mcp({
        resource: mcpResource,
        // Our own pages (src/auth-pages.ts).
        loginPage: "/sign-in",
        consentPage: "/consent",

        // The smallest scope set. offline_access lets Claude and ChatGPT
        // refresh tokens instead of making the user sign in again every hour.
        // No openid, profile or email: the MCP server only needs the user id
        // (the token's sub), and openid would also add the userinfo endpoint
        // to the token's audience.
        scopes: ["offline_access"],
        // Only the grants an interactive client needs. No client_credentials:
        // there are no machine clients in this step.
        grantTypes: ["authorization_code", "refresh_token"],

        // Dynamic Client Registration is our only registration method (CIMD is
        // deferred, see NOTES.md). Open registration is needed because Claude
        // and ChatGPT register before the user signs in. It is fenced by the
        // redirect URI allowlist and the register rate limit below.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        // Security review fix: Better Auth's default lets ANY signed-in user
        // create, edit and delete OAuth clients (/oauth2/create-client and
        // friends) and manage OAuth resources, the token audiences
        // (/admin/oauth2/resources). Nobody needs that here: Claude and ChatGPT
        // register through DCR above, which these hooks don't affect. So the
        // management endpoints refuse everyone.
        clientPrivileges: async () => false,
        resourcePrivileges: async () => false,
        // Confidential clients must use PKCE too (public clients always must).
        clientRegistrationRequirePKCE: true,
        // Treat a client that omits application_type as native when it uses a
        // loopback callback (the Inspector in dev), web otherwise.
        clientRegistrationDefaultApplicationType: "infer",

        // Checked on every authorization request, not just at registration.
        validateRedirectUri: (uri, _registered, defaultResult) =>
          defaultResult && isAllowedRedirectUri(uri, deps.baseURL),

        // Built-in per-endpoint limits, written out so they are visible. The
        // register limit is the one that protects open registration.
        rateLimit: {
          register: { window: 60, max: 5 },
          authorize: { window: 60, max: 30 },
          token: { window: 60, max: 20 },
        },

        // After sign-in and before consent, the user picks which company they
        // are connecting for (src/auth-pages.ts, /select-company).
        postLogin: {
          page: "/select-company",
          // A user with only their personal company never sees the picker. A
          // member of several companies always picks, on every new connection,
          // and only continues once the pick is a company they belong to.
          shouldRedirect: async ({ user, session, isContinuation }) => {
            const memberships = await deps.listMemberships(user.id);
            if (memberships.length > 1 && !isContinuation) return true;
            return (await chosenCompany(deps, user.id, session.activeOrganizationId)) === undefined;
          },
          // Consent is remembered per company, so approving the connector for
          // one company does not approve it for another.
          consentReferenceId: async ({ user, session }) => {
            const active = await chosenCompany(deps, user.id, session.activeOrganizationId);
            if (!active) {
              throw new APIError("FORBIDDEN", { message: "Pick a company you belong to first." });
            }
            return active;
          },
        },

        // Put the chosen company in the access token. The role is NOT put in
        // the token: /mcp looks it up on every request, so a removal or
        // demotion takes effect on the next call.
        customAccessTokenClaims: ({ referenceId }) => (referenceId ? { org_id: referenceId } : {}),
      }),

      // Companies (tenants), members with roles, and invitations. Users can't
      // create extra companies themselves; their personal company is created
      // by the sign-up hook above.
      organization({ allowUserToCreateOrganization: false, creatorRole: "owner" }),
    ],
  } satisfies BetterAuthOptions;
}
