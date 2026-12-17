// Guards /mcp: every request must carry a valid OAuth access token issued by
// this Worker's own authorization server for this MCP endpoint (MCP
// authorization spec 2026-07-28, RFC 6750, RFC 8707, RFC 9068, RFC 9728).
//
// Checks, in order:
// 1. `Authorization: Bearer <token>` header only (never a query parameter).
// 2. Signature against this Worker's JWKS (read in-process from D1), plus
//    iss = <base>/api/auth, aud includes <base>/mcp, exp not passed,
//    typ header = at+jwt, and an `azp` claim (Better Auth's verifier).
// 3. The claims this server relies on are present and well formed:
//    sub (user), azp (client), tenant (company bound at consent).
// 4. The client named by azp still exists in D1 and is not disabled.
// 5. The user is still a member of that company in D1, and their CURRENT role
//    is read from D1 (the role inside the token can be up to an hour old).
// 6. The app is still connected: the exact consent the token was issued
//    under (its `grant` claim) still exists in D1, for this user, client and
//    company. Disconnecting an app deletes it (src/auth/grants.ts); access
//    tokens are JWTs Better Auth cannot revoke, so this is what makes a
//    disconnect take effect on the next request. A reconnect creates a new
//    consent with a new ID, so a token from before it never works again.
// 7. The company's tier and status are read from the tenants catalog in Neon
//    (src/data/tenants.ts). No row, a closed company or an unreadable row is
//    refused: there is no default tier.
//
// The company comes only from the verified `tenant` claim. Headers, query
// parameters and tool arguments can never set or change it.
import { createAuthClient } from "better-auth/client";
import { oauthProviderResourceClient } from "@better-auth/oauth-provider/resource-client";
import type { AuthInfo } from "@modelcontextprotocol/server";
import type { Auth } from "./auth";
import { currentRole, type Role } from "./membership";
import { GRANT_CLAIM, mcpResource, TENANT_CLAIM } from "./options";
import { isTenantId } from "../tenant";
import type { TenantCatalog, TenantRecord, Tier } from "../data/tenants";

export type McpTenantContext = Readonly<{
  userId: string;
  orgId: string;
  role: Role;
  tier: Tier;
  clientId: string;
  requestId: string;
}>;

export type McpAuthResult =
  // tenantRecord is for the router only (src/worker.ts); tools never see it.
  | { ok: true; context: McpTenantContext; authInfo: AuthInfo; tenantRecord: TenantRecord }
  | { ok: false; response: Response };

/** Better Auth's issuer for this Worker (the auth handler lives at /api/auth). */
export function issuerFor(baseURL: string): string {
  return new URL("/api/auth", baseURL).toString();
}

/** Where this MCP endpoint's Protected Resource Metadata is served (RFC 9728, path-inserted). */
export function resourceMetadataUrl(baseURL: string): string {
  return new URL("/.well-known/oauth-protected-resource/mcp", baseURL).toString();
}

/** Scopes this resource asks for. No offline_access: refresh is not a resource requirement (spec). */
export const MCP_SCOPES = ["openid"] as const;

/**
 * A 401 with the RFC 6750 / RFC 9728 challenge. With no token at all, no
 * error code is sent (RFC 6750 §3.1); with a bad one, error="invalid_token".
 */
export function unauthorized(baseURL: string, error?: { description: string }): Response {
  const parts = [`resource_metadata="${resourceMetadataUrl(baseURL)}"`, `scope="${MCP_SCOPES.join(" ")}"`];
  if (error) parts.push(`error="invalid_token"`, `error_description="${error.description.replace(/["\\]/g, "")}"`);
  return new Response(JSON.stringify({ error: error ? "invalid_token" : "unauthorized", error_description: error?.description ?? "Sign in to use this server." }), {
    status: 401,
    headers: {
      "content-type": "application/json",
      "www-authenticate": `Bearer ${parts.join(", ")}`,
      // Browser-based clients need to read the challenge on a cross-origin 401.
      "access-control-allow-origin": "*",
      "access-control-expose-headers": "WWW-Authenticate",
    },
  });
}

/** A JSON 403 or 503 for a valid token whose company cannot be served. */
function refused(status: 403 | 503, description: string): Response {
  return new Response(JSON.stringify({ error: status === 403 ? "forbidden" : "temporarily_unavailable", error_description: description }), {
    status,
    headers: { "content-type": "application/json", "access-control-allow-origin": "*", ...(status === 503 ? { "retry-after": "30" } : {}) },
  });
}

function bearerToken(request: Request): string | null {
  const header = request.headers.get("authorization");
  if (!header) return null;
  const match = /^Bearer ([A-Za-z0-9\-._~+/]+=*)$/.exec(header.trim());
  return match?.[1] ?? null;
}

const isNonEmptyString = (v: unknown): v is string => typeof v === "string" && v.length > 0;

export async function authenticateMcp(request: Request, env: Env, auth: Auth, catalog: TenantCatalog): Promise<McpAuthResult> {
  const base = env.BETTER_AUTH_URL;
  const fail = (description?: string) => ({ ok: false as const, response: unauthorized(base, description ? { description } : undefined) });

  if (new URL(request.url).searchParams.has("access_token")) {
    return fail("Send the access token in the Authorization header, never in the URL.");
  }
  const token = bearerToken(request);
  if (!token) return fail();

  // No jwksUrl: the resource client reads the signing keys in-process from
  // this Worker's own auth instance (a Worker cannot fetch its own URL).
  const resourceClient = createAuthClient({ baseURL: base, plugins: [oauthProviderResourceClient(auth)] });
  let claims: Record<string, unknown>;
  try {
    claims = await resourceClient.verifyBearerToken(token, {
      verifyOptions: {
        issuer: issuerFor(base),
        audience: mcpResource(base),
        typ: "at+jwt",
        requiredClaims: ["azp", "sub", "exp", TENANT_CLAIM, GRANT_CLAIM],
      },
    });
  } catch {
    // Don't echo the verifier's reason: it can describe the token's contents.
    return fail("The access token is invalid or expired.");
  }

  const { sub, azp } = claims;
  const tenant = claims[TENANT_CLAIM];
  if (!isNonEmptyString(sub) || !isNonEmptyString(azp) || !isNonEmptyString(tenant)) {
    return fail("The access token is missing required claims.");
  }
  // IDs this server issued have one fixed shape. Anything else is refused
  // before it is used in a query or a tenant-scoped name.
  if (!isTenantId(sub) || !isTenantId(tenant)) {
    return fail("The access token has malformed claims.");
  }

  const client = await env.AUTH_DB.prepare('select "disabled" from "oauthClient" where "clientId" = ?')
    .bind(azp)
    .first<{ disabled: number | null }>();
  if (!client || client.disabled) return fail("The app this token was issued to is not allowed.");

  const role = await currentRole(env.AUTH_DB, tenant, sub);
  if (!role) {
    // The grant no longer holds. 401 (not 403) so the client signs in again,
    // where the person can choose a company they still belong to.
    return fail("You are no longer a member of the company this token was issued for.");
  }

  // The grant itself must still stand: the person (or a removal or leave)
  // may have disconnected this app from this company since the token was
  // issued. The token names its consent by ID; that exact row must still
  // exist, for the same user, client and company as the token. A reconnect
  // creates a new row with a new ID, so an older token stays refused.
  const grant = claims[GRANT_CLAIM];
  const consent = isNonEmptyString(grant)
    ? await env.AUTH_DB.prepare('select 1 as ok from "oauthConsent" where "id" = ? and "userId" = ? and "clientId" = ? and "referenceId" = ?')
        .bind(grant, sub, azp, tenant)
        .first<{ ok: number }>()
    : null;
  if (!consent) return fail("This app was disconnected from the company. Connect it again to continue.");

  // The tier comes only from the catalog, for the company the token names
  // and the membership check just confirmed.
  let record;
  try {
    record = await catalog.lookup(tenant);
  } catch (err) {
    console.error(JSON.stringify({ event: "tenant_catalog_unavailable", orgId: tenant, error: err instanceof Error ? err.name : "unknown" }));
    return { ok: false, response: refused(503, "This company's settings could not be read right now. Try again shortly.") };
  }
  if (!record) return { ok: false, response: refused(403, "This company is not set up on Stockroom yet. Ask its owner to finish setup.") };
  if (record.status !== "active") return { ok: false, response: refused(403, "This company is closed on Stockroom.") };

  const context: McpTenantContext = Object.freeze({
    userId: sub,
    orgId: tenant,
    role,
    tier: record.tier,
    clientId: azp,
    requestId: crypto.randomUUID(),
  });
  const authInfo: AuthInfo = {
    token,
    clientId: azp,
    scopes: typeof claims.scope === "string" ? claims.scope.split(" ").filter(Boolean) : [],
    ...(typeof claims.exp === "number" ? { expiresAt: claims.exp } : {}),
    resource: new URL(mcpResource(base)),
    // Tools read the tenant context from here, never from their arguments.
    extra: { tenant: context },
  };
  return { ok: true, context, authInfo, tenantRecord: record };
}
