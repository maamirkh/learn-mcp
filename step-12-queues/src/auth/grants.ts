// A person's app connections ("grants"). Each one is the consent they gave an
// OAuth client (an app such as MCP Inspector) for ONE company, plus the tokens
// issued under it. Better Auth stores the company as the consent's and the
// tokens' referenceId (see the header of src/auth/options.ts).
//
// Disconnecting deletes the consent, the refresh tokens and any stored opaque
// access tokens for that person, app and company, as one D1 batch (all or
// nothing). Access tokens for /mcp are JWTs that Better Auth cannot revoke,
// so /mcp also requires the consent to still exist (src/auth/mcp-auth.ts):
// once it is gone, the app's next call is refused, not up to an hour later.
//
// Every query is scoped to the signed-in person's own user ID. A consent ID
// from a form is only a choice: it is used only if it belongs to that person.

const GRANT_TABLES = ["oauthAccessToken", "oauthRefreshToken", "oauthConsent"] as const;

export type ConnectedApp = {
  consentId: string;
  clientId: string;
  orgId: string | null;
  /** The company's name, or null if the company no longer exists. */
  companyName: string | null;
  /** YYYY-MM-DD, or "" if the stored date can't be read. */
  connectedOn: string;
};

function day(value: unknown): string {
  if (value === null || value === undefined || value === "") return "";
  const d = new Date(typeof value === "number" || /^\d+$/.test(String(value)) ? Number(value) : String(value));
  return Number.isNaN(d.getTime()) ? "" : d.toISOString().slice(0, 10);
}

/** The apps this person has connected, newest first, with the company each one works in. */
export async function listConnectedApps(db: D1Database, userId: string): Promise<ConnectedApp[]> {
  const { results } = await db
    .prepare(
      'select c."id" as consentId, c."clientId" as clientId, c."referenceId" as orgId, o."name" as companyName, c."createdAt" as createdAt from "oauthConsent" c left join "organization" o on o."id" = c."referenceId" where c."userId" = ? order by c."createdAt" desc',
    )
    .bind(userId)
    .all<{ consentId: string; clientId: string; orgId: string | null; companyName: string | null; createdAt: unknown }>();
  return results.map((r) => ({ consentId: r.consentId, clientId: r.clientId, orgId: r.orgId, companyName: r.companyName, connectedOn: day(r.createdAt) }));
}

/**
 * Disconnects one app from one company, for this person only. Returns false
 * (and changes nothing) if the consent is not this person's.
 */
export async function disconnectApp(db: D1Database, userId: string, consentId: string): Promise<boolean> {
  const consent = await db
    .prepare('select "clientId", "referenceId" from "oauthConsent" where "id" = ? and "userId" = ?')
    .bind(consentId, userId)
    .first<{ clientId: string; referenceId: string | null }>();
  if (!consent) return false;
  // `is ?` matches a null referenceId too, so nothing is left behind.
  await db.batch(
    GRANT_TABLES.map((table) =>
      db.prepare(`delete from "${table}" where "userId" = ? and "clientId" = ? and "referenceId" is ?`).bind(userId, consent.clientId, consent.referenceId),
    ),
  );
  return true;
}

/** Disconnects every app this person has connected, in every company. */
export async function disconnectAllApps(db: D1Database, userId: string): Promise<void> {
  await db.batch(GRANT_TABLES.map((table) => db.prepare(`delete from "${table}" where "userId" = ?`).bind(userId)));
}

/** Disconnects every app from one company for this person (used when they leave it). */
export async function disconnectCompanyApps(db: D1Database, userId: string, orgId: string): Promise<void> {
  await db.batch(GRANT_TABLES.map((table) => db.prepare(`delete from "${table}" where "userId" = ? and "referenceId" = ?`).bind(userId, orgId)));
}
