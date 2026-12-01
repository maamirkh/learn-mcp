import { env } from "cloudflare:workers";
import type { AuthInfo, ServerContext } from "@modelcontextprotocol/server";

// Who is calling, for one request. Built only from the verified access token
// and a fresh database lookup, never from tool arguments.
export type Role = "admin" | "member";

export type Identity = {
  /** The signed-in user (the token's `sub`). */
  userId: string;
  /** The company chosen when the user connected (the token's `org_id`). */
  orgId: string;
  /** The user's role in that company right now, read from D1 on this request. */
  role: Role;
  /** Which app is calling on the user's behalf (the token's `azp`). */
  clientId: string;
};

// Better Auth's organization plugin has three roles. Ours has two: the owner
// (the person whose personal company it is) has admin rights.
export function toRole(betterAuthRole: string): Role | null {
  if (betterAuthRole === "owner" || betterAuthRole === "admin") return "admin";
  if (betterAuthRole === "member") return "member";
  return null; // An unknown role gets no access rather than a guess.
}

/**
 * Turns verified token claims into an Identity, or null if the user no longer
 * belongs to the company in their token. The role is looked up on every
 * request, so removing or demoting someone takes effect on their next call,
 * even though their token is still valid.
 */
export async function resolveIdentity(claims: Record<string, unknown>): Promise<Identity | null> {
  const { sub, org_id, azp } = claims;
  if (typeof sub !== "string" || typeof org_id !== "string" || typeof azp !== "string") return null;
  const member = await env.DB.prepare(
    `SELECT "role" FROM "member" WHERE "userId" = ? AND "organizationId" = ?`,
  )
    .bind(sub, org_id)
    .first<{ role: string }>();
  const role = member ? toRole(member.role) : null;
  if (!role) return null;
  return { userId: sub, orgId: org_id, role, clientId: azp };
}

/** Packs the identity into the MCP SDK's standard per-request auth info. */
export function toAuthInfo(
  identity: Identity,
  token: string,
  claims: Record<string, unknown>,
  resource: string,
): AuthInfo {
  return {
    token,
    clientId: identity.clientId,
    scopes: typeof claims.scope === "string" ? claims.scope.split(" ").filter(Boolean) : [],
    ...(typeof claims.exp === "number" && { expiresAt: claims.exp }),
    resource: new URL(resource),
    extra: { identity },
  };
}

/**
 * Reads the caller's identity inside a tool, resource or prompt handler:
 *   async (args, ctx) => { const { userId, orgId, role } = getIdentity(ctx); ... }
 * Throws if it's missing, which can only happen if /mcp was reached without
 * the token check, so no handler ever runs as "nobody".
 */
export function getIdentity(ctx: Pick<ServerContext, "http">): Identity {
  const identity = ctx.http?.authInfo?.extra?.identity as Identity | undefined;
  if (!identity) throw new Error("No verified identity on this request.");
  return identity;
}

/** The owner of the caller's notes: their company and user id, nothing else. */
export function ownerOf(ctx: Pick<ServerContext, "http">): { orgId: string; userId: string } {
  const { orgId, userId } = getIdentity(ctx);
  return { orgId, userId };
}
