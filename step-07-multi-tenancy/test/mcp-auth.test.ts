// /mcp with access tokens: each check on the token, and the per-request D1
// membership and role re-check.
//
// To test one claim at a time with a VALID signature, a test-only Ed25519 key
// is added to the jwks table and used to sign hand-made tokens. A control
// test shows a correct hand-made token is accepted, so each refusal below is
// caused by the one claim that was changed.
import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { createAuth } from "../src/auth/auth";
import { authenticateMcp } from "../src/auth/mcp-auth";
import { stubbedFetch, stubCatalog, testTenants } from "./helpers/tenant-catalog-stub";
import { b64url, BASE, issueTokens, jwtPart, RESOURCE } from "./helpers/oauth-flow";

const ISSUER = `${BASE}/api/auth`;

async function callPing(accessToken: string, extraHeaders: Record<string, string> = {}, url = `${BASE}/mcp`, fetcher = stubbedFetch) {
  return fetcher(url, {
    method: "POST",
    headers: {
      host: "localhost",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${accessToken}`,
      ...extraHeaders,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "ping", arguments: {} } }),
  });
}

function expectInvalidToken(res: Response) {
  expect(res.status).toBe(401);
  const challenge = res.headers.get("www-authenticate") ?? "";
  expect(challenge).toContain('error="invalid_token"');
  expect(challenge).toContain("resource_metadata=");
}

// A test-only signing key, registered in the jwks table so the verifier trusts it.
let testKey: { kid: string; privateKey: CryptoKey };
let real: Awaited<ReturnType<typeof issueTokens>>;
/** The consent ID (grant claim) of `real`'s token. */
let realGrant: string;

const grantOf = async (userId: string, clientId: string, orgId: string) =>
  (await env.AUTH_DB.prepare('select "id" from "oauthConsent" where "userId" = ? and "clientId" = ? and "referenceId" = ?').bind(userId, clientId, orgId).first<{ id: string }>())!.id;

async function sign(header: Record<string, unknown>, payload: Record<string, unknown>, key = testKey) {
  const enc = (o: unknown) => b64url(new TextEncoder().encode(JSON.stringify(o)));
  const input = `${enc({ alg: "EdDSA", kid: key.kid, ...header })}.${enc(payload)}`;
  const sig = await crypto.subtle.sign({ name: "Ed25519" }, key.privateKey, new TextEncoder().encode(input));
  return `${input}.${b64url(sig)}`;
}

/** Claims shaped exactly like a real access token (see test/oauth.test.ts). */
function goodClaims(over: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1000);
  return {
    iss: ISSUER,
    aud: [RESOURCE, `${ISSUER}/oauth2/userinfo`],
    sub: real.userId,
    azp: real.clientId,
    client_id: real.clientId,
    tenant: real.orgId,
    grant: realGrant,
    role: "owner",
    scope: "openid offline_access",
    iat: now,
    exp: now + 600,
    jti: crypto.randomUUID(),
    ...over,
  };
}

async function newKey() {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const jwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
  return { kid: `test-${crypto.randomUUID()}`, privateKey: pair.privateKey, publicJwk: { kty: jwk.kty, crv: jwk.crv, x: jwk.x } };
}

describe("/mcp with access tokens", () => {
  beforeAll(async () => {
    // A real flow first, so Better Auth has minted its own signing key.
    real = await issueTokens();
    realGrant = await grantOf(real.userId, real.clientId, real.orgId);
    const k = await newKey();
    // Older than the real key, so Better Auth keeps signing with its own key.
    await env.AUTH_DB.prepare('insert into "jwks" ("id", "publicKey", "privateKey", "createdAt", "alg", "crv") values (?, ?, ?, ?, ?, ?)')
      .bind(k.kid, JSON.stringify(k.publicJwk), "test-only-not-a-private-key", "2000-01-01T00:00:00.000Z", "EdDSA", "Ed25519")
      .run();
    testKey = k;
  }, 60_000);

  it("accepts a valid token from the real flow and runs ping", async () => {
    const res = await callPing(real.access);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("is reachable");
  });

  it("control: accepts a correct hand-made token signed with the test key", async () => {
    const res = await callPing(await sign({ typ: "at+jwt" }, goodClaims()));
    expect(res.status).toBe(200);
  });

  it("refuses a token whose signature was tampered with", async () => {
    const [h, p, s] = real.access.split(".");
    const flipped = s!.slice(0, -2) + (s!.at(-2) === "A" ? "B" : "A") + s!.at(-1);
    expectInvalidToken(await callPing(`${h}.${p}.${flipped}`));
    // Same signature, edited payload (claiming another company).
    const forgedPayload = b64url(new TextEncoder().encode(JSON.stringify({ ...jwtPart(real.access, 1), tenant: "someone-else" })));
    expectInvalidToken(await callPing(`${h}.${forgedPayload}.${s}`));
  });

  it("refuses a token signed by a key this server does not know", async () => {
    const stranger = await newKey();
    expectInvalidToken(await callPing(await sign({ typ: "at+jwt" }, goodClaims(), stranger)));
  });

  it("refuses the wrong issuer", async () => {
    expectInvalidToken(await callPing(await sign({ typ: "at+jwt" }, goodClaims({ iss: "https://other-issuer.example.test/api/auth" }))));
  });

  it("refuses the wrong audience", async () => {
    expectInvalidToken(await callPing(await sign({ typ: "at+jwt" }, goodClaims({ aud: `${ISSUER}/oauth2/userinfo` }))));
    expectInvalidToken(await callPing(await sign({ typ: "at+jwt" }, goodClaims({ aud: "https://other-server.example.test/mcp" }))));
  });

  it("refuses the wrong token type", async () => {
    expectInvalidToken(await callPing(await sign({ typ: "JWT" }, goodClaims())));
    expectInvalidToken(await callPing(await sign({}, goodClaims())));
  });

  it("refuses a missing or unknown client claim", async () => {
    const { azp: _azp, ...noAzp } = goodClaims();
    expectInvalidToken(await callPing(await sign({ typ: "at+jwt" }, noAzp)));
    expectInvalidToken(await callPing(await sign({ typ: "at+jwt" }, goodClaims({ azp: "no-such-client", client_id: "no-such-client" }))));
  });

  it("refuses a token for a disabled client", async () => {
    const other = await issueTokens();
    await env.AUTH_DB.prepare('update "oauthClient" set "disabled" = 1 where "clientId" = ?').bind(other.clientId).run();
    expectInvalidToken(await callPing(other.access));
  });

  it("refuses a token without a company claim", async () => {
    const { tenant: _t, ...noTenant } = goodClaims();
    expectInvalidToken(await callPing(await sign({ typ: "at+jwt" }, noTenant)));
  });

  it("refuses an expired token", async () => {
    const past = Math.floor(Date.now() / 1000) - 3600;
    expectInvalidToken(await callPing(await sign({ typ: "at+jwt" }, goodClaims({ iat: past - 600, exp: past }))));
  });

  it("refuses a valid token once the user is removed from the company", async () => {
    const t = await issueTokens();
    expect((await callPing(t.access)).status).toBe(200);
    await env.AUTH_DB.prepare('delete from "member" where "organizationId" = ? and "userId" = ?').bind(t.orgId, t.userId).run();
    const res = await callPing(t.access);
    expectInvalidToken(res);
    expect(res.headers.get("www-authenticate")).toContain("no longer a member");
  });

  it("carries the consent's ID as the grant claim, and refuses a missing, foreign or replaced grant", async () => {
    const t = await issueTokens();
    const grant = await grantOf(t.userId, t.clientId, t.orgId);
    expect(jwtPart(t.access, 1).grant).toBe(grant);
    const claims = (over: Record<string, unknown>) => goodClaims({ sub: t.userId, azp: t.clientId, client_id: t.clientId, tenant: t.orgId, grant, ...over });
    expect((await callPing(await sign({ typ: "at+jwt" }, claims({})))).status).toBe(200);

    const { grant: _g, ...noGrant } = claims({});
    expectInvalidToken(await callPing(await sign({ typ: "at+jwt" }, noGrant)));
    // Another person's consent ID, even a real one, never stands in.
    expectInvalidToken(await callPing(await sign({ typ: "at+jwt" }, claims({ grant: realGrant }))));
    expectInvalidToken(await callPing(await sign({ typ: "at+jwt" }, claims({ grant: "" }))));

    // Same person, app and company, consent deleted and created again with
    // the SAME createdAt second: the old grant ID is refused, the new one works.
    const row = await env.AUTH_DB.prepare('select * from "oauthConsent" where "id" = ?').bind(grant).first<Record<string, unknown>>();
    const fresh = crypto.randomUUID();
    await env.AUTH_DB.batch([
      env.AUTH_DB.prepare('delete from "oauthConsent" where "id" = ?').bind(grant),
      env.AUTH_DB.prepare(`insert into "oauthConsent" (${Object.keys(row!).map((k) => `"${k}"`).join(", ")}) values (${Object.keys(row!).map(() => "?").join(", ")})`).bind(
        ...Object.entries(row!).map(([k, v]) => (k === "id" ? fresh : v)),
      ),
    ]);
    const old = await callPing(t.access);
    expectInvalidToken(old);
    expect(old.headers.get("www-authenticate")).toContain("disconnected");
    expectInvalidToken(await callPing(await sign({ typ: "at+jwt" }, claims({}))));
    expect((await callPing(await sign({ typ: "at+jwt" }, claims({ grant: fresh })))).status).toBe(200);
  });

  it("uses the current D1 role, not the role inside the token, after a demotion", async () => {
    const t = await issueTokens();
    expect(jwtPart(t.access, 1).role).toBe("owner");
    await env.AUTH_DB.prepare('update "member" set "role" = ? where "organizationId" = ? and "userId" = ?').bind("member", t.orgId, t.userId).run();
    const req = new Request(`${BASE}/mcp`, { method: "POST", headers: { authorization: `Bearer ${t.access}` } });
    const result = await authenticateMcp(req, env, createAuth(env), stubCatalog);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.context.role).toBe("member");
  });

  it("refuses a correctly signed token whose company the user does not belong to", async () => {
    const other = await issueTokens(); // another person's company
    const forged = await sign({ typ: "at+jwt" }, goodClaims({ tenant: other.orgId }));
    const res = await callPing(forged);
    expectInvalidToken(res);
    expect(res.headers.get("www-authenticate")).toContain("no longer a member");
    // Control: the same token with the user's own company is accepted.
    expect((await callPing(await sign({ typ: "at+jwt" }, goodClaims()))).status).toBe(200);
  });

  it("refuses malformed company or user IDs in a correctly signed token", async () => {
    for (const over of [
      { tenant: `${real.orgId}:settings` },
      { tenant: "../other" },
      { tenant: "a".repeat(129) },
      { sub: `${real.userId}:x` },
      { sub: "user id" },
    ]) {
      const res = await callPing(await sign({ typ: "at+jwt" }, goodClaims(over)));
      expectInvalidToken(res);
      expect(res.headers.get("www-authenticate"), JSON.stringify(over)).toContain("malformed claims");
    }
  });

  it("reads the tier from the tenants catalog, and refuses a company with no row, a closed company or an unreadable catalog", async () => {
    const t = await issueTokens();
    const req = () => new Request(`${BASE}/mcp`, { method: "POST", headers: { authorization: `Bearer ${t.access}` } });
    const catalog = stubCatalog;
    try {
      testTenants.set(t.orgId, Object.freeze({ tier: "enterprise", status: "active", databaseKey: "enterprise_1" }));
      const ok = await authenticateMcp(req(), env, createAuth(env), catalog);
      expect(ok.ok && ok.context.tier).toBe("enterprise");

      // A tier claim in a correctly signed token is ignored: only the catalog counts.
      const claimed = await authenticateMcp(
        new Request(`${BASE}/mcp`, { method: "POST", headers: { authorization: `Bearer ${await sign({ typ: "at+jwt" }, goodClaims({ sub: t.userId, azp: t.clientId, client_id: t.clientId, tenant: t.orgId, grant: await grantOf(t.userId, t.clientId, t.orgId), tier: "shared" }))}` } }),
        env,
        createAuth(env),
        catalog,
      );
      expect(claimed.ok && claimed.context.tier).toBe("enterprise");

      testTenants.set(t.orgId, null);
      let res = await callPing(t.access);
      expect(res.status).toBe(403);
      expect(((await res.json()) as { error_description: string }).error_description).toContain("not set up");

      testTenants.set(t.orgId, Object.freeze({ tier: "shared", status: "closed", databaseKey: null }));
      res = await callPing(t.access);
      expect(res.status).toBe(403);
      expect(((await res.json()) as { error_description: string }).error_description).toContain("closed");

      testTenants.set(t.orgId, "down");
      res = await callPing(t.access);
      expect(res.status).toBe(503);
      expect(res.headers.get("retry-after")).toBe("30");
    } finally {
      testTenants.delete(t.orgId);
    }
    expect((await callPing(t.access)).status).toBe(200);
  });

  it("the real entry point fails closed when the tenants catalog cannot be reached", async () => {
    // exports.default uses the real catalog, and the worker tests have no
    // Postgres behind Hyperdrive: a valid token gets 503, never a default tier.
    const res = await callPing(real.access, {}, `${BASE}/mcp`, (u, i) => exports.default.fetch(u, i));
    expect(res.status).toBe(503);
  });

  it("does not read the catalog for a token that fails the membership check", async () => {
    const t = await issueTokens();
    testTenants.set(t.orgId, Object.freeze({ tier: "shared", status: "active", databaseKey: null }));
    await env.AUTH_DB.prepare('delete from "member" where "organizationId" = ? and "userId" = ?').bind(t.orgId, t.userId).run();
    // Removal wins over a catalog row: 401, not a 200 or a 403.
    expectInvalidToken(await callPing(t.access));
    testTenants.delete(t.orgId);
  });

  it("takes the company only from the token, never from headers or the query string", async () => {
    const other = await issueTokens(); // a company the first user does not belong to
    const req = new Request(`${BASE}/mcp?org_id=${other.orgId}&tenant=${other.orgId}`, {
      method: "POST",
      headers: { authorization: `Bearer ${real.access}`, "x-organization-id": other.orgId, "x-tenant": other.orgId },
    });
    const result = await authenticateMcp(req, env, createAuth(env), stubCatalog);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.context.orgId).toBe(real.orgId);
      expect(result.authInfo.extra).toEqual({ tenant: result.context });
    }
  });
});

describe("discovery metadata", () => {
  const get = (path: string) => exports.default.fetch(`${BASE}${path}`, { headers: { host: "localhost" } });

  it("serves Protected Resource Metadata at the path-inserted URL and the root", async () => {
    for (const path of ["/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-protected-resource"]) {
      const res = await get(path);
      expect(res.status, path).toBe(200);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body.resource).toBe(RESOURCE);
      expect(body.authorization_servers).toEqual([ISSUER]);
      expect(body.bearer_methods_supported).toEqual(["header"]);
      expect(body.scopes_supported).not.toContain("offline_access");
    }
  });

  it("serves authorization server metadata at every URL clients try for the issuer", async () => {
    for (const path of [
      "/.well-known/oauth-authorization-server/api/auth",
      "/.well-known/openid-configuration/api/auth",
      "/api/auth/.well-known/openid-configuration",
    ]) {
      const res = await get(path);
      expect(res.status, path).toBe(200);
      const body = (await res.json()) as Record<string, unknown>;
      // Clients must reject metadata whose issuer differs from the one they used.
      expect(body.issuer, path).toBe(ISSUER);
      expect(body.authorization_endpoint).toBe(`${ISSUER}/oauth2/authorize`);
      expect(body.token_endpoint).toBe(`${ISSUER}/oauth2/token`);
      expect(body.code_challenge_methods_supported).toContain("S256");
    }
  });
});
