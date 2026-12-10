import { env } from "cloudflare:workers";
import { type ConnectedUser, signInAndConnect, signUpAndConnect } from "../helpers";

// Connects a fresh user to one of the fixture companies (matrix-a, matrix-b,
// matrix-w). The test D1 is local and starts empty on every run, so the
// company is added there with the fixture's id, and the user joins it as owner,
// then connects through the company picker like a real user would.
export async function connectTo(orgId: string, name: string): Promise<ConnectedUser> {
  const personal = await signUpAndConnect(name);
  const now = new Date().toISOString();
  await env.DB.prepare(`INSERT INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?, ?, ?, ?)`)
    .bind(orgId, `Fixture ${orgId}`, `${orgId}-${crypto.randomUUID()}`, now)
    .run();
  await env.DB.prepare(`INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, 'owner', ?)`)
    .bind(crypto.randomUUID(), orgId, personal.userId, now)
    .run();
  const user = await signInAndConnect(personal.email, orgId);
  if (user.orgId !== orgId) throw new Error(`Connected to ${user.orgId}, not ${orgId}.`);
  return user;
}
