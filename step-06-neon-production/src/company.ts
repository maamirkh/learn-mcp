import { env } from "cloudflare:workers";
import type { Role } from "./identity";

// Company (tenant) data from the auth database. Every query takes the company
// id from the caller's verified identity, so it can only ever return people
// from the caller's own company.

export type CompanyMember = {
  userId: string;
  name: string;
  email: string;
  role: Role;
  joinedAt: string;
};

// Large enough for the small companies Stockroom sells to; a company with more
// people gets the first 200 and a note to say the list was cut.
export const MAX_LISTED_MEMBERS = 200;

/** The people in one company, owners and admins first, then by name. */
export async function listCompanyMembers(
  orgId: string,
): Promise<{ members: CompanyMember[]; truncated: boolean }> {
  const { results } = await env.DB.prepare(
    `SELECT u."id" AS userId, u."name" AS name, u."email" AS email, m."role" AS role, m."createdAt" AS joinedAt
     FROM "member" m JOIN "user" u ON u."id" = m."userId"
     WHERE m."organizationId" = ?
     ORDER BY CASE m."role" WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END, u."name"
     LIMIT ?`,
  )
    .bind(orgId, MAX_LISTED_MEMBERS + 1)
    .all<{ userId: string; name: string; email: string; role: string; joinedAt: string }>();
  const members = results.slice(0, MAX_LISTED_MEMBERS).map((row) => ({
    userId: row.userId,
    name: row.name,
    email: row.email,
    // Same mapping as identity.ts: owner and admin both show as admin.
    role: (row.role === "owner" || row.role === "admin" ? "admin" : "member") as Role,
    joinedAt: String(row.joinedAt),
  }));
  return { members, truncated: results.length > MAX_LISTED_MEMBERS };
}
