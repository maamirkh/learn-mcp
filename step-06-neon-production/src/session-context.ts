import { env } from "cloudflare:workers";
import { pickCompany } from "./auth-options";
import { getAuth } from "./auth";
import { type Role, toRole } from "./identity";

// GET /session-context: what the company picker and consent pages show about
// the signed-in person. Everything comes from the server side: the session
// cookie is checked by Better Auth, and companies and roles are read from D1.
// The browser sends no company id or role, and nothing here changes data.
//
// The "active" company uses the same rule as the consent flow (pickCompany),
// so the consent page names exactly the company the access token will carry.

type CompanyView = { id: string; name: string; role: Role };

export async function sessionContext(request: Request): Promise<Response> {
  const session = await getAuth().api.getSession({ headers: request.headers });
  if (!session) return json({ error: "Not signed in." }, 401);

  const { results } = await env.DB.prepare(
    `SELECT m."organizationId" AS organizationId, m."role" AS role, o."name" AS name
     FROM "member" m JOIN "organization" o ON o."id" = m."organizationId"
     WHERE m."userId" = ? ORDER BY m."createdAt"`,
  )
    .bind(session.user.id)
    .all<{ organizationId: string; role: string; name: string }>();

  // Same role mapping as /mcp (owner counts as admin); an unknown role is left out.
  const companies: (CompanyView & { organizationId: string })[] = [];
  for (const row of results) {
    const role = toRole(row.role);
    if (role) companies.push({ organizationId: row.organizationId, id: row.organizationId, name: row.name, role });
  }
  const active = pickCompany(companies, session.session.activeOrganizationId);

  return json({
    user: { name: session.user.name, email: session.user.email },
    companies: companies.map(({ id, name, role }) => ({ id, name, role })),
    active: active ? { id: active.id, name: active.name, role: active.role } : null,
  });
}

function json(body: unknown, status = 200): Response {
  // Personal data for one person: never cache it, and send no CORS headers,
  // so no other site's script can read it.
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}
