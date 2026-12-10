// OAuth flow with Stockroom's company-selection step, run entirely inside the
// local Workers runtime: no browser and no real OAuth client. A test client is
// registered on the server side, and each browser step (authorize, choose a
// company, consent) is a plain HTTP request carrying the session cookie.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  authorize,
  getCode,
  jwtPart,
  newBrowser,
  pkce,
  REDIRECT_URI,
  registerClient,
  RESOURCE,
  token,
  verifySignature,
} from "./helpers/oauth-flow";

describe("OAuth with company selection", () => {
  it("binds the chosen company to the access and refresh tokens, and refuses refresh after removal", async () => {
    const clientId = await registerClient();
    const alice = newBrowser();
    const aliceId = await alice.signUp();
    await alice.createCompany("Alpha Wholesale");
    const second = await alice.createCompany("Second Branch");

    // Choose the second company on purpose, so the claim can't be a default.
    const { verifier, challenge } = await pkce();
    const code = await getCode(alice, clientId, challenge, second);

    const issued = await token({ grant_type: "authorization_code", code, redirect_uri: REDIRECT_URI, client_id: clientId, code_verifier: verifier, resource: RESOURCE });
    expect(issued.status).toBe(200);
    const access = issued.body.access_token!;
    expect(await verifySignature(access)).toBe(true);
    expect(jwtPart(access, 0).typ).toBe("at+jwt");
    const claims = jwtPart(access, 1);
    expect(claims).toMatchObject({ sub: aliceId, tenant: second, role: "owner", azp: clientId });
    // Audience is the MCP endpoint (plus Better Auth's userinfo, because the
    // test asks for the openid scope).
    expect([claims.aud].flat()).toContain(RESOURCE);
    expect(issued.body.refresh_token).toBeTruthy();

    // The company is stored with the refresh token too.
    const stored = await env.AUTH_DB.prepare('select "referenceId" from "oauthRefreshToken" where "userId" = ?').bind(aliceId).first<{ referenceId: string }>();
    expect(stored?.referenceId).toBe(second);

    // Refresh keeps the same company and re-reads the role.
    await env.AUTH_DB.prepare('update "member" set "role" = ? where "organizationId" = ? and "userId" = ?').bind("member", second, aliceId).run();
    const refreshed = await token({ grant_type: "refresh_token", refresh_token: issued.body.refresh_token!, client_id: clientId, resource: RESOURCE });
    expect(refreshed.status).toBe(200);
    expect(jwtPart(refreshed.body.access_token!, 1)).toMatchObject({ tenant: second, role: "member" });

    // Removed from the company: the next refresh is refused.
    await env.AUTH_DB.prepare('delete from "member" where "organizationId" = ? and "userId" = ?').bind(second, aliceId).run();
    const refused = await token({ grant_type: "refresh_token", refresh_token: refreshed.body.refresh_token!, client_id: clientId, resource: RESOURCE });
    expect(refused.status).toBe(400);
    expect(refused.body.error).toBe("invalid_grant");
    expect(refused.body.access_token).toBeUndefined();
  });

  it("a non-member cannot choose another company, even by editing the form", async () => {
    const clientId = await registerClient();
    const alice = newBrowser();
    await alice.signUp();
    const alpha = await alice.createCompany("Alpha Wholesale");
    const bob = newBrowser();
    await bob.signUp();
    await bob.createCompany("Bravo Retail");

    const { challenge } = await pkce();
    const selectUrl = await authorize(bob, clientId, challenge);
    const page = await (await bob.fetch(selectUrl.pathname + selectUrl.search)).text();
    expect(page).not.toContain(alpha); // Alice's company is never offered to Bob.

    const forged = await bob.fetch("/oauth/select-company", { form: { organizationId: alpha, oauth_query: selectUrl.search.slice(1) } });
    expect(forged.status).toBe(403);
    expect(forged.headers.get("location")).toBeNull();

    // Skipping the page and asking Better Auth to continue anyway only sends
    // Bob back to the company step: no code is issued.
    const skipped = await bob.fetch("/api/auth/oauth2/continue", { json: { postLogin: true, oauth_query: selectUrl.search.slice(1) } });
    const next = ((await skipped.json()) as { url?: string }).url ?? "";
    expect(next).not.toContain("code=");
  });

  it("refuses a company-selection POST from another site or with a tampered query", async () => {
    const clientId = await registerClient();
    const carol = newBrowser();
    await carol.signUp();
    const org = await carol.createCompany("Charlie Supply");
    const { challenge } = await pkce();
    const selectUrl = await authorize(carol, clientId, challenge);

    const crossSite = await carol.fetch("/oauth/select-company", {
      form: { organizationId: org, oauth_query: selectUrl.search.slice(1) },
      headers: { origin: "https://evil.example.test" },
    });
    expect(crossSite.status).toBe(403);

    const tampered = selectUrl.search.slice(1).replace(/state=[^&]*/, "state=changed");
    const bad = await carol.fetch("/oauth/select-company", { form: { organizationId: org, oauth_query: tampered } });
    expect(bad.status).toBe(400);
  });

  it("offers no client management or session-JWT routes over HTTP", async () => {
    const u = newBrowser();
    await u.signUp();
    // Registration itself is open (see dcr.test.ts); reading, changing,
    // deleting or rotating a client is not, even when signed in.
    for (const path of [
      "/api/auth/oauth2/create-client",
      "/api/auth/oauth2/update-client",
      "/api/auth/oauth2/delete-client",
      "/api/auth/oauth2/get-clients",
      "/api/auth/oauth2/client/rotate-secret",
    ]) {
      const res = await u.fetch(path, { json: { redirect_uris: [REDIRECT_URI], client_name: "x" } });
      expect(res.status, path).toBe(404);
    }
    const getClient = await u.fetch("/api/auth/oauth2/get-client?client_id=x");
    expect(getClient.status).toBe(404);
    const jwtRoute = await u.fetch("/api/auth/token");
    expect(jwtRoute.status).toBe(404);
  });
});
