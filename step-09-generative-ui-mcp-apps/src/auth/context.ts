// Resolves who is calling and for which company, once per request.
//
// For now the caller is identified by a Better Auth session cookie, and the
// company is the session's active organization, which Better Auth only lets a
// user set to a company they belong to. MCP requests will use the OAuth access
// token instead (its company claim is bound at consent); the membership
// re-check below stays the same for both.
//
// The company never comes from a header, query string, body or tool input.
import type { Auth } from "./auth";
import { currentRole, type Role } from "./membership";

export type { Role };

export type AuthContext = Readonly<{
  userId: string;
  orgId: string;
  role: Role;
}>;

export type AuthContextResult =
  | { ok: true; context: AuthContext }
  | { ok: false; status: 401 | 403; error: string };

export async function resolveAuthContext(
  request: Request,
  auth: Auth,
  db: D1Database,
): Promise<AuthContextResult> {
  const session = await auth.api.getSession({ headers: request.headers });
  if (!session) {
    return { ok: false, status: 401, error: "Sign in first." };
  }

  const orgId = session.session.activeOrganizationId;
  if (!orgId) {
    return { ok: false, status: 403, error: "No company is selected for this sign-in." };
  }

  // Re-check membership and read the current role on every request, so a
  // removed member or a demoted admin is affected on their next call, even
  // though their session still names the company.
  const role = await currentRole(db, orgId, session.user.id);
  if (!role) {
    return { ok: false, status: 403, error: "You are no longer a member of this company." };
  }

  return { ok: true, context: Object.freeze({ userId: session.user.id, orgId, role }) };
}
