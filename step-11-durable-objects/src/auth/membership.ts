// The one place that reads a person's current membership in a company from
// D1. Used per request (src/auth/context.ts) and at every OAuth token issue
// and refresh (src/auth/options.ts), so all three see the same answer.
export type Role = "owner" | "admin" | "member";

const ROLES: readonly Role[] = ["owner", "admin", "member"];

/** The member's current role, or null if they are not a member (or the role is unknown). */
export async function currentRole(db: D1Database, orgId: string, userId: string): Promise<Role | null> {
  const row = await db
    .prepare('select "role" from "member" where "organizationId" = ? and "userId" = ?')
    .bind(orgId, userId)
    .first<{ role: string }>();
  if (!row) return null;
  // Fail closed on a role this code does not know.
  return ROLES.includes(row.role as Role) ? (row.role as Role) : null;
}

/** The companies a person currently belongs to, for the company-selection page. */
export async function listMemberships(
  db: D1Database,
  userId: string,
): Promise<{ orgId: string; name: string; role: string }[]> {
  const { results } = await db
    .prepare(
      'select o."id" as orgId, o."name" as name, m."role" as role from "member" m join "organization" o on o."id" = m."organizationId" where m."userId" = ? order by o."name"',
    )
    .bind(userId)
    .all<{ orgId: string; name: string; role: string }>();
  return results;
}

/** Better Auth stores several roles as one comma-separated string. */
export const hasOwnerRole = (role: string): boolean =>
  role
    .split(",")
    .map((r) => r.trim())
    .includes("owner");

/** The member row's CURRENT role, read from D1 now, or null if the row is gone. */
export async function memberRoleById(db: D1Database, memberId: string): Promise<string | null> {
  const row = await db.prepare('select "role" from "member" where "id" = ?').bind(memberId).first<{ role: string }>();
  return row ? row.role : null;
}
