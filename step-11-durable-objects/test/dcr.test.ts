// Dynamic Client Registration (RFC 7591) at /api/auth/oauth2/register, and
// what a dynamically registered client can and cannot do afterwards: exact
// redirect-URI matching, PKCE with S256, the company-bound code flow, and /mcp.
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { stubbedFetch } from "./helpers/tenant-catalog-stub";
import { BASE, type Browser, getCode, jwtPart, newBrowser, pkce, REDIRECT_URI, RESOURCE, token } from "./helpers/oauth-flow";

const ISSUER = `${BASE}/api/auth`;
const REGISTER = `${ISSUER}/oauth2/register`;

/** What a typical MCP client sends: a public client using PKCE. */
const goodMetadata = (over: Record<string, unknown> = {}) => ({
  client_name: "Local DCR test client",
  redirect_uris: [REDIRECT_URI],
  token_endpoint_auth_method: "none",
  grant_types: ["authorization_code", "refresh_token"],
  response_types: ["code"],
  scope: "openid offline_access",
  ...over,
});

/**
 * A fresh client IP (IPv6 documentation range) for each registration, as
 * Cloudflare's edge would set it, so these tests never reach the
 * per-IP registration rate limit (tested in rate-limit.test.ts).
 */
const freshIp = () => `2001:db8::${crypto.getRandomValues(new Uint16Array(3)).reduce((a, n) => `${a}:${n.toString(16)}`, "").slice(1)}`;

/** Registers with no session and no initial access token, as an MCP client does. */
async function register(body: unknown, raw = false) {
  return exports.default.fetch(REGISTER, {
    method: "POST",
    headers: { host: "localhost", "content-type": "application/json", "cf-connecting-ip": freshIp() },
    body: raw ? (body as string) : JSON.stringify(body),
  });
}

async function registerOk(over: Record<string, unknown> = {}) {
  const res = await register(goodMetadata(over));
  expect(res.status).toBe(201);
  return (await res.json()) as Record<string, unknown> & { client_id: string };
}

async function authorizeWith(browser: Browser, params: Record<string, string>) {
  const q = new URLSearchParams({
    response_type: "code",
    redirect_uri: REDIRECT_URI,
    scope: "openid offline_access",
    state: "state-123",
    code_challenge_method: "S256",
    resource: RESOURCE,
    ...params,
  });
  for (const [k, v] of Object.entries(params)) if (v === "") q.delete(k);
  const res = await browser.fetch(`/api/auth/oauth2/authorize?${q}`, { headers: { accept: "text/html", "sec-fetch-mode": "navigate" } });
  expect([302, 303]).toContain(res.status);
  return new URL(res.headers.get("location")!, BASE);
}

async function signedInBrowser() {
  const b = newBrowser();
  await b.signUp();
  const orgId = await b.createCompany("DCR Test Co");
  return { b, orgId };
}

describe("authorization server metadata", () => {
  it("advertises the registration endpoint and only the supported grants, S256 and no CIMD", async () => {
    for (const path of ["/.well-known/oauth-authorization-server/api/auth", "/.well-known/openid-configuration/api/auth"]) {
      const res = await exports.default.fetch(`${BASE}${path}`, { headers: { host: "localhost" } });
      expect(res.status, path).toBe(200);
      const m = (await res.json()) as Record<string, unknown>;
      expect(m.registration_endpoint, path).toBe(REGISTER);
      expect(m.grant_types_supported, path).toEqual(["authorization_code", "refresh_token"]);
      expect(m.response_types_supported, path).toEqual(["code"]);
      expect(m.code_challenge_methods_supported, path).toEqual(["S256"]);
      expect(m.token_endpoint_auth_methods_supported, path).toContain("none");
      expect(m.client_id_metadata_document_supported, path).toBeFalsy();
    }
  });

  it("advertises exactly the scopes registration accepts, on every metadata document", async () => {
    const docs = ["/.well-known/oauth-authorization-server/api/auth", "/.well-known/openid-configuration/api/auth", "/api/auth/.well-known/openid-configuration"];
    for (const path of docs) {
      const m = (await (await exports.default.fetch(`${BASE}${path}`, { headers: { host: "localhost" } })).json()) as { scopes_supported?: string[] };
      expect(m.scopes_supported, path).toEqual(["openid", "offline_access"]);
      // Every advertised scope, alone and all together, can be registered.
      const advertised = m.scopes_supported!;
      for (const scope of [...advertised, advertised.join(" ")]) {
        const res = await register(goodMetadata({ scope }));
        expect(res.status, `${path}: ${scope}`).toBe(201);
        // The client gets what it asked for, and nothing that is not advertised
        // (Better Auth adds offline_access for clients with the refresh grant).
        const granted = (((await res.json()) as { scope?: string }).scope ?? "").split(" ");
        for (const s of scope.split(" ")) expect(granted, `${path}: ${scope}`).toContain(s);
        for (const s of granted) expect(advertised, `${path}: ${scope}`).toContain(s);
      }
    }
  });
});

describe("registration as Claude sends it", () => {
  // Claude's hosted apps register as a public client with this callback and
  // request the 401's scope plus offline_access (claude.com connector docs).
  const CLAUDE_CALLBACK = "https://claude.ai/api/mcp/auth_callback";
  const claude = (over: Record<string, unknown> = {}) => ({
    client_name: "Claude",
    redirect_uris: [CLAUDE_CALLBACK],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
    scope: "openid offline_access",
    ...over,
  });

  it("registers a public client with no secret", async () => {
    const res = await register(claude());
    expect(res.status).toBe(201);
    const c = (await res.json()) as Record<string, unknown>;
    expect(typeof c.client_id).toBe("string");
    expect(c.client_secret).toBeUndefined();
    expect(c.token_endpoint_auth_method).toBe("none");
    expect(c.redirect_uris).toEqual([CLAUDE_CALLBACK]);
    expect(c.grant_types).toEqual(["authorization_code", "refresh_token"]);
    expect(c.response_types).toEqual(["code"]);
    expect(c.scope).toBe("openid offline_access");
  });

  it("refuses profile and email, alone or with supported scopes, the same way", async () => {
    for (const scope of ["profile", "email", "openid profile", "openid email", "openid profile email offline_access"]) {
      const res = await register(claude({ scope }));
      expect(res.status, scope).toBe(400);
      expect(((await res.json()) as { error?: string }).error, scope).toBe("invalid_scope");
    }
  });
});

describe("registration", () => {
  it("registers a public client without a session and returns server-chosen values", async () => {
    const c = await registerOk({ grant_types: ["authorization_code", "refresh_token", "urn:ietf:params:oauth:grant-type:device_code"] });
    expect(typeof c.client_id).toBe("string");
    expect(c.client_id.length).toBeGreaterThanOrEqual(16);
    expect(c.client_secret).toBeUndefined();
    expect(c.redirect_uris).toEqual([REDIRECT_URI]);
    expect(c.token_endpoint_auth_method).toBe("none");
    // Grants this server does not issue are dropped, not stored.
    expect(c.grant_types).toEqual(["authorization_code", "refresh_token"]);
    expect(c.response_types).toEqual(["code"]);
    // Every registration gets a new ID, even with identical metadata.
    const again = await registerOk();
    expect(again.client_id).not.toBe(c.client_id);
  });

  it("accepts a native client with a loopback redirect URI", async () => {
    const c = await registerOk({ application_type: "native", redirect_uris: ["http://127.0.0.1:33418/callback"] });
    expect(c.redirect_uris).toEqual(["http://127.0.0.1:33418/callback"]);
  });

  it("refuses malformed or over-reaching registrations", async () => {
    const cases: [string, unknown, string[]][] = [
      ["no redirect URIs", goodMetadata({ redirect_uris: [] }), ["invalid_redirect_uri", "invalid_client_metadata", "invalid_request"]],
      ["javascript: redirect", goodMetadata({ redirect_uris: ["javascript:alert(1)"] }), ["invalid_redirect_uri"]],
      ["redirect with a fragment", goodMetadata({ redirect_uris: [`${REDIRECT_URI}#x`] }), ["invalid_redirect_uri"]],
      ["redirect with credentials", goodMetadata({ redirect_uris: ["https://user:pw@client.example.test/cb"] }), ["invalid_redirect_uri"]],
      ["plain http on a public host", goodMetadata({ redirect_uris: ["http://client.example.test/callback"] }), ["invalid_redirect_uri"]],
      ["loopback for a web client", goodMetadata({ redirect_uris: ["http://127.0.0.1:8080/callback"] }), ["invalid_redirect_uri"]],
      ["unsupported application type", goodMetadata({ application_type: "service" }), ["invalid_client_metadata", "invalid_request"]],
      ["asking to skip consent", goodMetadata({ skip_consent: true }), ["invalid_client_metadata", "invalid_request"]],
      ["a scope outside the allowed set", goodMetadata({ scope: "openid email" }), ["invalid_scope"]],
      ["another resource", goodMetadata({ resources: ["https://other.example.test/mcp"] }), ["invalid_target"]],
      ["client_credentials without authentication", goodMetadata({ grant_types: ["client_credentials"], response_types: [] }), ["invalid_client_metadata"]],
      ["only unsupported grants", goodMetadata({ grant_types: ["implicit"] }), ["invalid_client_metadata", "invalid_request"]],
      ["code response without the code grant", goodMetadata({ grant_types: ["refresh_token"] }), ["invalid_client_metadata"]],
      ["unknown auth method", goodMetadata({ token_endpoint_auth_method: "magic" }), ["invalid_client_metadata", "invalid_request"]],
    ];
    for (const [label, body, errors] of cases) {
      const res = await register(body);
      expect(res.status, label).toBe(400);
      const err = (await res.json()) as { error?: string; code?: string };
      expect(errors, `${label}: ${JSON.stringify(err)}`).toContain(err.error ?? err.code?.toLowerCase());
    }
    const notJson = await register("{not json", true);
    expect(notJson.status).toBeGreaterThanOrEqual(400);
    expect(notJson.status).toBeLessThan(500);
  });

  it("links every dynamic client to the /mcp resource only", async () => {
    const c = await registerOk();
    const { b } = await signedInBrowser();
    const { challenge } = await pkce();
    const other = await authorizeWith(b, { client_id: c.client_id, code_challenge: challenge, resource: "https://other.example.test/mcp" });
    expect(other.origin + other.pathname).toBe(REDIRECT_URI);
    expect(other.searchParams.get("error")).toBe("invalid_target");
    expect(other.searchParams.get("code")).toBeNull();
  });
});

describe("redirect URI matching", () => {
  it("never redirects to a URI the client did not register", async () => {
    const c = await registerOk();
    const { b } = await signedInBrowser();
    const { challenge } = await pkce();
    for (const redirect of [
      "https://attacker.example.test/callback",
      `${REDIRECT_URI}/extra`,
      `${REDIRECT_URI}?next=https://attacker.example.test`,
      `${REDIRECT_URI}#frag`,
      "https://client.example.test/CALLBACK",
      "https://client.example.test:8443/callback",
      "http://client.example.test/callback",
      "https://client.example.test.attacker.example/callback",
      "https://user@client.example.test/callback",
    ]) {
      const loc = await authorizeWith(b, { client_id: c.client_id, code_challenge: challenge, redirect_uri: redirect });
      // Errors about the redirect URI itself stay on this server's error page.
      expect(loc.origin, redirect).toBe(BASE);
      expect(loc.pathname, redirect).toBe("/api/auth/error");
      expect(loc.searchParams.get("code"), redirect).toBeNull();
    }
  });

  it("treats a registered wildcard-looking URI as a literal string, never a pattern", async () => {
    const c = await registerOk({ redirect_uris: ["https://*.example.test/callback"] });
    const { b } = await signedInBrowser();
    const { challenge } = await pkce();
    for (const redirect of ["https://attacker.example.test/callback", "https://client.example.test/callback"]) {
      const loc = await authorizeWith(b, { client_id: c.client_id, code_challenge: challenge, redirect_uri: redirect });
      expect(loc.origin + loc.pathname, redirect).toBe(`${BASE}/api/auth/error`);
    }
  });

  it("refuses a missing redirect URI and one registered only for another client", async () => {
    const mine = await registerOk();
    const theirs = await registerOk({ redirect_uris: ["https://theirs.example.test/callback"] });
    const { b } = await signedInBrowser();
    const { challenge } = await pkce();
    const missing = await authorizeWith(b, { client_id: mine.client_id, code_challenge: challenge, redirect_uri: "" });
    expect(missing.origin).toBe(BASE);
    expect(missing.searchParams.get("code")).toBeNull();
    const borrowed = await authorizeWith(b, { client_id: mine.client_id, code_challenge: challenge, redirect_uri: "https://theirs.example.test/callback" });
    expect(borrowed.origin + borrowed.pathname).toBe(`${BASE}/api/auth/error`);
    expect(theirs.client_id).not.toBe(mine.client_id);
  });

  it("refuses a code exchange whose redirect URI differs from the authorization", async () => {
    const c = await registerOk({ redirect_uris: [REDIRECT_URI, "https://client.example.test/other"] });
    const { b, orgId } = await signedInBrowser();
    const { verifier, challenge } = await pkce();
    const code = await getCode(b, c.client_id, challenge, orgId);
    const res = await token({ grant_type: "authorization_code", code, redirect_uri: "https://client.example.test/other", client_id: c.client_id, code_verifier: verifier, resource: RESOURCE });
    expect(res.status).toBe(400);
    expect(res.body.access_token).toBeUndefined();
  });
});

describe("PKCE", () => {
  it("requires an S256 code challenge at authorization", async () => {
    const c = await registerOk();
    const { b } = await signedInBrowser();
    const { challenge } = await pkce();
    for (const [label, params] of [
      ["no challenge", { client_id: c.client_id, code_challenge: "", code_challenge_method: "" }],
      ["plain method", { client_id: c.client_id, code_challenge: challenge, code_challenge_method: "plain" }],
      ["method without challenge", { client_id: c.client_id, code_challenge: "" }],
    ] as const) {
      const loc = await authorizeWith(b, params);
      // The redirect URI is registered, so the error goes back to the client.
      expect(loc.origin + loc.pathname, label).toBe(REDIRECT_URI);
      expect(loc.searchParams.get("error"), label).toBe("invalid_request");
      expect(loc.searchParams.get("code"), label).toBeNull();
    }
  });

  it("ignores a registrant's attempt to opt out of PKCE, public or confidential", async () => {
    // require_pkce is not part of the DCR request schema, so it is dropped.
    const { b } = await signedInBrowser();
    for (const over of [{ require_pkce: false }, { require_pkce: false, token_endpoint_auth_method: "client_secret_post" }]) {
      const c = await registerOk(over);
      expect(c.require_pkce, JSON.stringify(over)).not.toBe(false);
      const loc = await authorizeWith(b, { client_id: c.client_id, code_challenge: "", code_challenge_method: "" });
      expect(loc.origin + loc.pathname, JSON.stringify(over)).toBe(REDIRECT_URI);
      expect(loc.searchParams.get("error"), JSON.stringify(over)).toBe("invalid_request");
      expect(loc.searchParams.get("code")).toBeNull();
    }
  });

  it("requires the matching code verifier at the token endpoint", async () => {
    const c = await registerOk();
    const { b, orgId } = await signedInBrowser();
    const { challenge } = await pkce();
    const base = { grant_type: "authorization_code", redirect_uri: REDIRECT_URI, client_id: c.client_id, resource: RESOURCE };

    const noVerifier = await token({ ...base, code: await getCode(b, c.client_id, challenge, orgId) });
    expect(noVerifier.status).toBe(400);
    expect(noVerifier.body.access_token).toBeUndefined();

    // A second person, so the consent step runs again for this client.
    const other = await signedInBrowser();
    const wrong = await pkce();
    const badVerifier = await token({ ...base, code: await getCode(other.b, c.client_id, challenge, other.orgId), code_verifier: wrong.verifier });
    expect(badVerifier.status).toBe(400);
    expect(badVerifier.body.error).toBe("invalid_grant");
    expect(badVerifier.body.access_token).toBeUndefined();
  });
});

describe("authorization-code flow with a dynamically registered client", () => {
  it("shows the server-issued client ID, not the self-chosen name, on the consent page", async () => {
    const c = await registerOk({ client_name: "Official Stockroom Admin Console" });
    const { b, orgId } = await signedInBrowser();
    const { challenge } = await pkce();
    const selectUrl = await authorizeWith(b, { client_id: c.client_id, code_challenge: challenge });
    expect(selectUrl.pathname).toBe("/oauth/select-company");
    const chosen = await b.fetch("/oauth/select-company", { form: { organizationId: orgId, oauth_query: selectUrl.search.slice(1) } });
    const consentUrl = new URL(chosen.headers.get("location")!, BASE);
    expect(consentUrl.pathname).toBe("/oauth/consent");
    const html = await (await b.fetch(consentUrl.pathname + consentUrl.search)).text();
    expect(html).toContain(c.client_id);
    expect(html).toContain("https://client.example.test");
    expect(html).not.toContain("Official Stockroom Admin Console");
  });

  it("issues company-bound tokens that /mcp accepts, and refreshes them", async () => {
    const c = await registerOk();
    const { b, orgId } = await signedInBrowser();
    const { verifier, challenge } = await pkce();
    const code = await getCode(b, c.client_id, challenge, orgId);
    const issued = await token({ grant_type: "authorization_code", code, redirect_uri: REDIRECT_URI, client_id: c.client_id, code_verifier: verifier, resource: RESOURCE });
    expect(issued.status).toBe(200);
    const claims = jwtPart(issued.body.access_token!, 1);
    expect(claims.iss).toBe(ISSUER);
    expect(claims.aud).toContain(RESOURCE);
    expect(claims.azp).toBe(c.client_id);
    expect(claims.tenant).toBe(orgId);
    expect(claims.role).toBe("owner");

    const mcp = (auth?: string) =>
      stubbedFetch(`${BASE}/mcp`, {
        method: "POST",
        headers: {
          host: "localhost",
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...(auth ? { authorization: `Bearer ${auth}` } : {}),
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "ping", arguments: {} } }),
      });
    expect((await mcp(issued.body.access_token)).status).toBe(200);
    // Still nothing without a token.
    const anon = await mcp();
    expect(anon.status).toBe(401);
    expect(anon.headers.get("www-authenticate")).toContain("resource_metadata=");

    const refreshed = await token({ grant_type: "refresh_token", refresh_token: issued.body.refresh_token!, client_id: c.client_id, resource: RESOURCE });
    expect(refreshed.status, JSON.stringify(refreshed.body)).toBe(200);
    expect(jwtPart(refreshed.body.access_token!, 1).tenant).toBe(orgId);

    // A code works once.
    const replay = await token({ grant_type: "authorization_code", code, redirect_uri: REDIRECT_URI, client_id: c.client_id, code_verifier: verifier, resource: RESOURCE });
    expect(replay.status).toBe(400);
    expect(replay.body.access_token).toBeUndefined();
  });
});
