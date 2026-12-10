// Better Auth options shared by the Worker (src/auth/auth.ts) and the script
// that writes D1 migrations (scripts/generate-auth-migration.mjs). Keeping
// them in one place means the tables in migrations/ always match the plugins
// the Worker actually runs.
//
// How a company is bound to an OAuth token (verified against
// @better-auth/oauth-provider 1.7.29 source and docs):
// 1. /oauth2/authorize sends a signed-in user to our company-selection page
//    (postLogin.page) every time.
// 2. That page lets them pick only from their current D1 memberships and sets
//    it as the session's active company (Better Auth re-checks membership).
// 3. postLogin.consentReferenceId re-checks that membership in D1 and returns
//    the company ID. Better Auth stores it as the consent's referenceId and
//    copies it onto the authorization code, the access token and the refresh
//    token.
// 4. customAccessTokenClaims receives that referenceId at every issue and
//    every refresh, re-reads the membership and role from D1, and only then
//    adds the company claims. No membership: no token.
import { APIError, createAuthMiddleware, getSessionFromCtx } from "better-auth/api";
import type { BetterAuthOptions } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { oauthProvider } from "@better-auth/oauth-provider";
// ".ts" extension so the Node migration script can load this file directly.
import { disconnectCompanyApps } from "./grants.ts";
import { currentRole, hasOwnerRole, memberRoleById } from "./membership.ts";
import { enforceRegistrationLimit } from "./rate-limit.ts";

export type AuthDeps = {
  /** Where this Worker is served, e.g. http://localhost:8787. */
  baseURL: string;
  /**
   * The auth D1 database, for membership checks inside OAuth hooks. Null only
   * in the migration generator, where no hook ever runs.
   */
  db: D1Database | null;
  /**
   * Cloudflare rate limiter for client registration (DCR_RATE_LIMITER).
   * Absent only in the migration generator, where no request is served.
   */
  registrationLimiter?: RateLimit | null;
};

/** The protected resource tokens are issued for: this Worker's MCP endpoint. */
export function mcpResource(baseURL: string): string {
  return new URL("/mcp", baseURL).toString();
}

// Claim names in the access token. Plain names under our control; reserved
// JWT claims (iss, sub, aud, exp...) are owned by Better Auth.
export const TENANT_CLAIM = "tenant";
export const ROLE_CLAIM = "role";
/**
 * The ID of the consent (oauthConsent row) a token was issued under. A
 * reconnect after a disconnect creates a new row with a new random ID, so a
 * token of the old grant never matches again, whatever the timing.
 */
export const GRANT_CLAIM = "grant";

function needDb(deps: AuthDeps): D1Database {
  if (!deps.db) throw new Error("auth hook ran without a database");
  return deps.db;
}

export function sharedAuthOptions(deps: AuthDeps) {
  return {
    appName: "Stockroom",
    // Email and password only for now, used locally to create test users.
    emailAndPassword: { enabled: true },
    // The JWT plugin signs OAuth access tokens. Its own /token route and
    // set-auth-jwt header would hand browser session JWTs signed with the same
    // keys, so both are off (Better Auth's OAuth Provider Mode guidance).
    disabledPaths: [
      "/token",
      // No OAuth client management over HTTP. Clients register themselves
      // through /oauth2/register (DCR, below) and can never read, change or
      // delete a client afterwards.
      "/oauth2/create-client",
      "/oauth2/update-client",
      "/oauth2/delete-client",
      "/oauth2/get-client",
      "/oauth2/get-clients",
      "/oauth2/client/rotate-secret",
    ],
    // Better Auth records the client IP on sessions (and uses it for its own
    // rate limiter). By default it reads X-Forwarded-For, which the client can
    // fill in. Behind Cloudflare, CF-Connecting-IP is set by the edge.
    advanced: { ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] } },
    hooks: {
      // Open client registration is limited per client IP (src/auth/rate-limit.ts).
      // ctx.path is the route Better Auth matched, so every URL spelling that
      // reaches the registration endpoint is counted, and nothing else is.
      before: createAuthMiddleware(async (ctx) => {
        if (ctx.path === "/oauth2/register") {
          await enforceRegistrationLimit(deps.registrationLimiter, ctx.request?.headers ?? ctx.headers);
          return;
        }
        // Owners are never removed (see beforeRemoveMember below). Leaving is
        // the other way a member row is deleted, and Better Auth's
        // /organization/leave runs no member hooks, so it is checked here:
        // an owner cannot leave. Without this, two owners leaving at the same
        // moment could both pass Better Auth's "not the only owner" count.
        if (ctx.path === "/organization/leave") {
          const session = await getSessionFromCtx(ctx);
          const orgId = (ctx.body as { organizationId?: unknown } | undefined)?.organizationId;
          if (!session || typeof orgId !== "string") return; // the route itself refuses these
          if ((await currentRole(needDb(deps), orgId, session.user.id)) === "owner") {
            throw new APIError("FORBIDDEN", { code: "OWNER_CANNOT_LEAVE", message: "An owner cannot leave the company." });
          }
        }
      }),
      // Leaving a company runs no member hooks, so its app grants are cleaned
      // up here, as afterRemoveMember does for a removal. Only once the person
      // is really no longer a member: a refused or failed leave changes
      // nothing. Access already stops without this (membership is checked on
      // every /mcp request and at every token issue and refresh); this
      // deletes the leftover consent and tokens for that company only.
      after: createAuthMiddleware(async (ctx) => {
        if (ctx.path !== "/organization/leave") return;
        const session = await getSessionFromCtx(ctx).catch(() => null);
        const orgId = (ctx.body as { organizationId?: unknown } | undefined)?.organizationId;
        if (!session || typeof orgId !== "string" || !orgId) return;
        const db = needDb(deps);
        if ((await currentRole(db, orgId, session.user.id)) !== null) return;
        try {
          await disconnectCompanyApps(db, session.user.id, orgId);
        } catch (err) {
          console.error(JSON.stringify({ event: "grant_cleanup_failed", orgId, error: err instanceof Error ? err.name : "unknown" }));
        }
      }),
    },
    plugins: [
      // Companies (organizations), members with roles (owner, admin, member)
      // and invitations. It also adds session.activeOrganizationId.
      organization({
        // Deleting a company is off until there is a deletion flow for it.
        // Better Auth's /organization/delete removes the company, its members
        // and invitations from D1 only. The company's tenants catalog row
        // (still 'active') and its business data in Neon, in the shared or its
        // own dedicated database, would be left behind with nothing in D1
        // pointing at them, and D1 and Neon cannot change in one transaction.
        // A real flow must close the tenant first (status 'closed', which
        // already refuses every /mcp request), export and delete its Neon
        // data, and only then remove it from D1. Better Auth answers 404
        // ORGANIZATION_DELETION_DISABLED, for browser and server calls alike.
        disableOrganizationDeletion: true,
        // Invitations are accepted on /accept-invitation with the link the
        // inviting admin is given (no email is sent from this step). Signing
        // in as the invited email is required as well as the link.
        organizationHooks: {
          // Owners are never removed, through any route: remove_member (MCP)
          // and the browser API (/api/auth/organization/remove-member) alike.
          // This is what keeps a company from losing its last owners:
          // Better Auth's own "not the only owner" check counts owners and
          // then deletes, with no transaction (D1 has none), so concurrent
          // removals could each pass it. Refused here instead whenever the
          // member's role is owner, both in the row Better Auth read and in
          // D1 now. Moving ownership needs its own explicit flow (not built).
          beforeRemoveMember: async ({ member }) => {
            const now = await memberRoleById(needDb(deps), member.id);
            if (hasOwnerRole(String(member.role)) || (now !== null && hasOwnerRole(now))) {
              throw new APIError("FORBIDDEN", { code: "OWNER_CANNOT_BE_REMOVED", message: "Owners cannot be removed from a company." });
            }
          },
          // Owners keep their role: with no ownership-transfer flow yet, an
          // owner's role can only gain roles, never lose "owner". Better
          // Auth's own check that a company keeps an owner counts owners and
          // then updates, with no transaction, so two owners demoting each
          // other at once could both pass it. Applies to every role change
          // (browser API, server-side auth.api.updateMemberRole; no MCP tool
          // changes roles). Checked on the row Better Auth read and in D1 now.
          beforeUpdateMemberRole: async ({ member, newRole }) => {
            const now = await memberRoleById(needDb(deps), member.id);
            const isOwner = hasOwnerRole(String(member.role)) || (now !== null && hasOwnerRole(now));
            if (isOwner && !hasOwnerRole(String(newRole))) {
              throw new APIError("FORBIDDEN", { code: "OWNER_CANNOT_BE_DEMOTED", message: "An owner's role cannot be changed until ownership transfer exists." });
            }
          },
          // A removed member already loses /mcp access on their next request,
          // and cannot get new tokens: membership is re-checked on every
          // /mcp request and at every token issue and refresh
          // (customAccessTokenClaims below). This also deletes what is left
          // of their app access to that company: refresh tokens, stored
          // opaque access tokens and the consent, which all carry the company
          // as their referenceId. The three deletes run as one D1 batch (all
          // or nothing). If it fails, the removal itself has already happened
          // and stays reported as done: the leftover rows grant nothing,
          // because of the checks above. Logged with safe fields only.
          afterRemoveMember: async ({ member }) => {
            const db = needDb(deps);
            try {
              await db.batch(
                ["oauthAccessToken", "oauthRefreshToken", "oauthConsent"].map((table) =>
                  db.prepare(`delete from "${table}" where "userId" = ? and "referenceId" = ?`).bind(member.userId, member.organizationId),
                ),
              );
            } catch (err) {
              console.error(JSON.stringify({ event: "grant_cleanup_failed", orgId: member.organizationId, error: err instanceof Error ? err.name : "unknown" }));
            }
          },
        },
      }),
      jwt({ disableSettingJwtHeader: true }),
      oauthProvider({
        loginPage: "/sign-in",
        consentPage: "/oauth/consent",
        // Only the user-facing flows. No client_credentials: every token acts
        // for a person in a company.
        grantTypes: ["authorization_code", "refresh_token"],
        // The scopes this server supports, advertised as scopes_supported in
        // its metadata and the only ones a client may request. Exactly the
        // dynamic-registration defaults below: Better Auth's default list
        // also advertises profile and email, which registration refuses, and
        // clients that register with the advertised scopes (MCP SDKs fall
        // back to them) then failed with invalid_scope.
        scopes: ["openid", "offline_access"],
        // Access tokens are JWTs for this resource (when a client sends
        // `resource`), so the MCP endpoint can verify them with the JWKS.
        resources: [mcpResource(deps.baseURL)],
        // Better Auth is built per request on Workers; "process" avoids
        // re-reading the resources table on every request. Safe here because
        // the Worker only ever uses one auth database.
        resourceSeedScope: "process",
        // Dynamic Client Registration (RFC 7591) at POST /api/auth/oauth2/register,
        // advertised as registration_endpoint in the authorization-server
        // metadata. MCP clients register before anyone has signed in, so
        // registration is open (no session or initial access token). What an
        // open registrant can get is kept small:
        // - only the grants above (authorization_code, refresh_token); Better
        //   Auth drops any other grant a client asks for, and refuses
        //   client_credentials outright for unauthenticated registrations;
        // - only the scopes below;
        // - only this server's /mcp resource;
        // - PKCE with S256 on every authorization (require_pkce: false is
        //   refused, and public clients always need PKCE);
        // - redirect URIs checked at registration (no fragments, credentials
        //   or reserved schemes; https for web clients) and matched exactly at
        //   authorization (loopback port aside, for native clients only);
        // - skip_consent cannot be set by a registrant, so every client goes
        //   through our company and consent pages.
        // Client Metadata Documents (CIMD) are not enabled.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        clientRegistrationDefaultScopes: ["openid", "offline_access"],
        clientRegistrationRequirePKCE: true,
        clientRegistrationDefaultApplicationType: "web",
        clientRegistrationDefaultResources: [mcpResource(deps.baseURL)],
        // The HTTP client-management routes are disabled above, so the only
        // signed-in client action left is "create" (the server-only admin
        // endpoint, and /oauth2/register when called with a session).
        clientPrivileges: ({ action }) => action === "create",
        postLogin: {
          page: "/oauth/select-company",
          // Always show the company step on a fresh authorization, so the
          // person sees and confirms which company the app will act for.
          // On return, accept only if the session's company is a current
          // membership: `isContinuation` alone proves nothing (it is just a
          // flag the page sends).
          shouldRedirect: async ({ user, session, isContinuation }) => {
            if (!isContinuation) return true;
            const orgId = session.activeOrganizationId;
            if (typeof orgId !== "string" || !orgId) return true;
            return (await currentRole(needDb(deps), orgId, user.id)) === null;
          },
          // The company bound to this consent, its code and its tokens.
          consentReferenceId: async ({ user, session }) => {
            const orgId = session.activeOrganizationId;
            if (typeof orgId !== "string" || !orgId) {
              throw new APIError("FORBIDDEN", { message: "Select a company before continuing." });
            }
            if ((await currentRole(needDb(deps), orgId, user.id)) === null) {
              throw new APIError("FORBIDDEN", { message: "You are not a member of the selected company." });
            }
            return orgId;
          },
        },
        // Runs at token issue AND at every refresh (Better Auth passes the
        // referenceId stored on the refresh token). Re-checking here means a
        // removed member cannot refresh, and a demoted admin's next token
        // carries the new role.
        customAccessTokenClaims: async ({ user, referenceId }) => {
          if (!user || !referenceId) {
            throw new APIError("BAD_REQUEST", {
              error: "invalid_grant",
              error_description: "This token is not bound to a company.",
            });
          }
          const role = await currentRole(needDb(deps), referenceId, user.id);
          if (!role) {
            throw new APIError("BAD_REQUEST", {
              error: "invalid_grant",
              error_description: "You are no longer a member of this company.",
            });
          }
          return { [TENANT_CLAIM]: referenceId, [ROLE_CLAIM]: role };
        },
        // Ties every access token to the exact consent it was issued under.
        // customAccessTokenClaims above is not told the client, so this uses
        // the provider's claims extension, which is (Better Auth runs it at
        // every issue and every refresh, before customAccessTokenClaims). No
        // current consent for this person, app and company: no token.
        // /mcp then requires that row to still exist (src/auth/mcp-auth.ts).
        extensions: [
          {
            claims: {
              accessToken: async ({ user, client, referenceId }) => {
                if (!user || !referenceId) return {}; // customAccessTokenClaims refuses these
                const consent = await needDb(deps)
                  .prepare('select "id" from "oauthConsent" where "userId" = ? and "clientId" = ? and "referenceId" = ?')
                  .bind(user.id, client.clientId, referenceId)
                  .first<{ id: string }>();
                if (!consent) {
                  throw new APIError("BAD_REQUEST", {
                    error: "invalid_grant",
                    error_description: "This app is no longer connected to this company.",
                  });
                }
                return { [GRANT_CLAIM]: consent.id };
              },
            },
          },
        ],
      }),
    ],
  } satisfies BetterAuthOptions;
}
