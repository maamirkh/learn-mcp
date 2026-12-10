// Signing out and disconnecting apps: what each one revokes on the server,
// and what it leaves alone. Access tokens for /mcp are JWTs Better Auth
// cannot revoke, so /mcp also requires the app's consent for that person and
// company (src/auth/mcp-auth.ts); disconnecting deletes it with the tokens
// (src/auth/grants.ts).
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { BASE, Browser, authorize, getCode, issueTokens, jwtPart, newBrowser, pkce, REDIRECT_URI, registerClient, RESOURCE, token } from "./helpers/oauth-flow";
import { stubbedFetch } from "./helpers/tenant-catalog-stub";

const PASSWORD = "local-test-password-123";

async function ping(access: string) {
  return stubbedFetch(`${BASE}/mcp`, {
    method: "POST",
    headers: { host: "localhost", "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${access}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "ping", arguments: {} } }),
  });
}

async function tokensFor(browser: Browser, clientId: string, orgId: string) {
  const { verifier, challenge } = await pkce();
  const code = await getCode(browser, clientId, challenge, orgId);
  const issued = await token({ grant_type: "authorization_code", code, redirect_uri: REDIRECT_URI, client_id: clientId, code_verifier: verifier, resource: RESOURCE });
  expect(issued.status).toBe(200);
  return { access: issued.body.access_token!, refresh: issued.body.refresh_token! };
}

const refresh = (refreshToken: string, clientId: string) => token({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: clientId, resource: RESOURCE });

async function count(table: string, userId: string, orgId?: string) {
  const row = await env.AUTH_DB.prepare(`select count(*) as n from "${table}" where "userId" = ?${orgId ? ' and "referenceId" = ?' : ""}`)
    .bind(...(orgId ? [userId, orgId] : [userId]))
    .first<{ n: number }>();
  return row!.n;
}

const consentId = async (userId: string, orgId: string) =>
  (await env.AUTH_DB.prepare('select "id" from "oauthConsent" where "userId" = ? and "referenceId" = ?').bind(userId, orgId).first<{ id: string }>())!.id;

function expectDisconnected(res: Response) {
  expect(res.status).toBe(401);
  expect(res.headers.get("www-authenticate")).toContain('error="invalid_token"');
  expect(res.headers.get("www-authenticate")).toContain("disconnected");
}

describe("connected apps on the account page", () => {
  it("lists the app with its company and client ID, and Disconnect revokes it on the server at once", async () => {
    const t = await issueTokens();
    const account = await t.browser.fetch("/account");
    expect(account.status).toBe(200);
    const html = await account.text();
    expect(html).toContain("Connected apps");
    expect(html).toContain("Token Test Co");
    expect(html).toContain(t.clientId);
    expect(html).toMatch(/connected \d{4}-\d{2}-\d{2}/);
    expect(html).toContain('action="/account/disconnect-app"');

    expect((await ping(t.access)).status).toBe(200);
    const out = await t.browser.fetch("/account/disconnect-app", { form: { consent: await consentId(t.userId, t.orgId) } });
    expect(out.status).toBe(303);
    expect(out.headers.get("location")).toBe("/account?disconnected=1");

    // The still-unexpired access token is refused on its next request, and
    // the refresh token no longer works.
    expectDisconnected(await ping(t.access));
    const refreshed = await refresh(t.refresh, t.clientId);
    expect(refreshed.status).toBe(400);
    expect(refreshed.body.error).toBe("invalid_grant");
    for (const table of ["oauthConsent", "oauthRefreshToken", "oauthAccessToken"]) expect(await count(table, t.userId)).toBe(0);

    const after = await (await t.browser.fetch("/account?disconnected=1")).text();
    expect(after).toContain("The app was disconnected.");
    expect(after).toContain("No apps are connected to your account.");
    // Still signed in: disconnecting an app is not signing out.
    expect((await t.browser.fetch("/api/context")).status).not.toBe(401);
  });

  it("disconnects one company only, and never another person's grants", async () => {
    const t = await issueTokens();
    const orgB = await t.browser.createCompany("Second Co");
    const b = await tokensFor(t.browser, t.clientId, orgB);
    const stranger = await issueTokens();

    await t.browser.fetch("/account/disconnect-app", { form: { consent: await consentId(t.userId, t.orgId) } });
    expectDisconnected(await ping(t.access));
    // The same app in the person's other company keeps working.
    expect((await ping(b.access)).status).toBe(200);
    expect((await refresh(b.refresh, t.clientId)).status).toBe(200);
    // Someone else's connection is untouched.
    expect((await ping(stranger.access)).status).toBe(200);
  });

  it("keeps a token from before a disconnect refused after the same app reconnects to the same company at once", async () => {
    const t = await issueTokens();
    const orgB = await t.browser.createCompany("Second Co");
    const b = await tokensFor(t.browser, t.clientId, orgB);
    const stranger = await issueTokens();

    // No waiting: disconnect and reconnect straight away, usually within the
    // same second the old token was issued.
    await t.browser.fetch("/account/disconnect-app", { form: { consent: await consentId(t.userId, t.orgId) } });
    const again = await tokensFor(t.browser, t.clientId, t.orgId);
    const oldClaims = jwtPart(t.access, 1);
    const newClaims = jwtPart(again.access, 1);
    // Same user, same client, same company; the old token has not expired.
    expect(newClaims).toMatchObject({ sub: oldClaims.sub, azp: oldClaims.azp, tenant: oldClaims.tenant });
    expect(oldClaims.exp as number).toBeGreaterThan(Date.now() / 1000);
    expect(newClaims.grant).not.toBe(oldClaims.grant);
    expect(newClaims.grant).toBe(await consentId(t.userId, t.orgId));

    expectDisconnected(await ping(t.access));
    expect((await ping(again.access)).status).toBe(200);
    // A refresh keeps the new grant; the old token stays refused afterwards.
    const refreshed = await refresh(again.refresh, t.clientId);
    expect(refreshed.status).toBe(200);
    expect(jwtPart(refreshed.body.access_token!, 1).grant).toBe(newClaims.grant);
    expect((await ping(refreshed.body.access_token!)).status).toBe(200);
    expectDisconnected(await ping(t.access));
    // The person's other company and other people are untouched.
    expect((await ping(b.access)).status).toBe(200);
    expect((await ping(stranger.access)).status).toBe(200);
  });

  it("refuses another person's consent ID, a GET and a form from another site, changing nothing", async () => {
    const victim = await issueTokens();
    const attacker = await issueTokens();
    const victimConsent = await consentId(victim.userId, victim.orgId);

    const res = await attacker.browser.fetch("/account/disconnect-app", { form: { consent: victimConsent } });
    expect(res.status).toBe(404);
    expect(await count("oauthConsent", victim.userId)).toBe(1);

    expect((await victim.browser.fetch(`/account/disconnect-app?consent=${victimConsent}`)).status).toBe(404);
    const crossSite = await victim.browser.fetch("/account/disconnect-app", { form: { consent: victimConsent }, headers: { origin: "https://evil.example.test" } });
    expect(crossSite.status).toBe(403);
    expect(await count("oauthConsent", victim.userId)).toBe(1);
    expect((await ping(victim.access)).status).toBe(200);

    // Signed out: sent to sign in, nothing disconnected.
    const anon = await new Browser("nobody@example.test").fetch("/account/disconnect-app", { form: { consent: victimConsent } });
    expect(anon.status).toBe(303);
    expect(anon.headers.get("location")).toBe("/sign-in");
    expect(await count("oauthConsent", victim.userId)).toBe(1);
  });
});

describe("signing out", () => {
  it("plain sign-out ends the browser session on the server and leaves connected apps working", async () => {
    const t = await issueTokens();
    const before = t.browser.cookie;
    const out = await t.browser.fetch("/sign-out", { form: {} });
    expect(out.status).toBe(303);
    expect(out.headers.get("location")).toBe("/sign-in");
    // The old session cookie no longer works, even if a copy of it is replayed.
    const replay = new Browser(t.browser.email);
    replay.cookie = before;
    expect((await replay.fetch("/api/context")).status).toBe(401);
    // App access is separate: it stays until the app is disconnected.
    expect((await ping(t.access)).status).toBe(200);
    expect((await refresh(t.refresh, t.clientId)).status).toBe(200);
  });

  it("sign out and disconnect all apps revokes every grant in every company, then ends the session", async () => {
    const t = await issueTokens();
    const orgB = await t.browser.createCompany("Second Co");
    const b = await tokensFor(t.browser, t.clientId, orgB);
    const stranger = await issueTokens();

    const account = await (await t.browser.fetch("/account")).text();
    expect(account).toContain('name="apps" value="disconnect"');
    const before = t.browser.cookie;
    const out = await t.browser.fetch("/sign-out", { form: { apps: "disconnect" } });
    expect(out.status).toBe(303);
    expect(out.headers.get("location")).toBe("/sign-in");

    expectDisconnected(await ping(t.access));
    expectDisconnected(await ping(b.access));
    expect((await refresh(t.refresh, t.clientId)).status).toBe(400);
    expect((await refresh(b.refresh, t.clientId)).status).toBe(400);
    for (const table of ["oauthConsent", "oauthRefreshToken", "oauthAccessToken"]) expect(await count(table, t.userId)).toBe(0);
    const replay = new Browser(t.browser.email);
    replay.cookie = before;
    expect((await replay.fetch("/api/context")).status).toBe(401);
    expect((await ping(stranger.access)).status).toBe(200);
  });

  it("offers 'Not you?' on the app-connection pages, and continues the same connection with another account", async () => {
    const clientId = await registerClient();
    const first = newBrowser();
    await first.signUp();
    const orgFirst = await first.createCompany("First Person Co");
    const { challenge } = await pkce();
    const selectUrl = await authorize(first, clientId, challenge);
    const query = selectUrl.search.slice(1);

    const select = await (await first.fetch(selectUrl.pathname + selectUrl.search)).text();
    expect(select).toContain('<form method="post" action="/sign-out" class="alt">');
    expect(select).toContain("Sign out and use another account");

    // Consent page offers it too.
    const chosen = await first.fetch("/oauth/select-company", { form: { organizationId: orgFirst, oauth_query: query } });
    const consentUrl = new URL(chosen.headers.get("location")!, BASE);
    const consent = await (await first.fetch(consentUrl.pathname + consentUrl.search)).text();
    expect(consent).toContain('action="/sign-out" class="alt"');

    const out = await first.fetch("/sign-out", { form: { oauth_query: consentUrl.search.slice(1) } });
    expect(out.status).toBe(303);
    const back = new URL(out.headers.get("location")!, BASE);
    expect(back.pathname).toBe("/sign-in");
    expect(back.search).toBe(consentUrl.search);
    expect((await first.fetch("/api/context")).status).toBe(401);

    // Another person signs in on the same browser and carries on with the same connection.
    const second = new Browser(`second-${crypto.randomUUID().slice(0, 8)}@example.test`);
    await second.signUp();
    const orgSecond = await second.createCompany("Second Person Co");
    first.cookie = "";
    const signedIn = await first.fetch("/sign-in", { form: { email: second.email, password: PASSWORD, oauth_query: back.search.slice(1) } });
    expect(signedIn.status).toBe(303);
    const next = new URL(signedIn.headers.get("location")!, BASE);
    expect(next.pathname).toBe("/oauth/select-company");
    const page = await (await first.fetch(next.pathname + next.search)).text();
    expect(page).toContain(second.email);
    expect(page).toContain("Second Person Co");
    expect(page).not.toContain("First Person Co");
    expect(page).not.toContain(orgFirst);
    expect(orgSecond).toBeTruthy();
  });

  it("a tampered OAuth query on sign-out is ignored: plain sign-out to /sign-in", async () => {
    const t = await issueTokens();
    const out = await t.browser.fetch("/sign-out", { form: { oauth_query: "client_id=x&redirect_uri=https%3A%2F%2Fevil.example.test%2Fcb&sig=bad" } });
    expect(out.status).toBe(303);
    expect(out.headers.get("location")).toBe("/sign-in");
  });
});

describe("leaving a company", () => {
  it("deletes the leaver's app grants for that company only", async () => {
    const owner = await issueTokens();
    const leaver = await issueTokens();
    // Make the leaver a member of the owner's company too, then connect the app there.
    await env.AUTH_DB.prepare('insert into "member" ("id", "organizationId", "userId", "role", "createdAt") values (?, ?, ?, ?, ?)')
      .bind(crypto.randomUUID(), owner.orgId, leaver.userId, "member", new Date().toISOString())
      .run();
    const there = await tokensFor(leaver.browser, leaver.clientId, owner.orgId);
    expect((await ping(there.access)).status).toBe(200);
    expect(await count("oauthConsent", leaver.userId, owner.orgId)).toBe(1);

    const left = await leaver.browser.fetch("/api/auth/organization/leave", { json: { organizationId: owner.orgId } });
    expect(left.status).toBe(200);
    for (const table of ["oauthConsent", "oauthRefreshToken", "oauthAccessToken"]) expect(await count(table, leaver.userId, owner.orgId)).toBe(0);
    expect((await ping(there.access)).status).toBe(401);
    // Their connection to their own company stays.
    expect(await count("oauthConsent", leaver.userId, leaver.orgId)).toBe(1);
    expect((await ping(leaver.access)).status).toBe(200);
  });

  it("an owner who tries to leave is refused, and keeps their grants", async () => {
    const t = await issueTokens();
    const res = await t.browser.fetch("/api/auth/organization/leave", { json: { organizationId: t.orgId } });
    expect(res.status).toBe(403);
    expect(await count("oauthConsent", t.userId, t.orgId)).toBe(1);
    expect((await ping(t.access)).status).toBe(200);
  });
});
