import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  BASE,
  CHATGPT_CALLBACK,
  CLAUDE_CALLBACK,
  decodeJwt,
  get,
  pkce,
  postJson,
  register,
  sessionCookie,
} from "./helpers";

// These tests run the whole sign-in flow against the Worker in the local
// Workers runtime, with a local D1 database. Nothing touches Cloudflare.

describe("discovery metadata", () => {
  it("serves protected-resource metadata for /mcp", async () => {
    const response = await get("/.well-known/oauth-protected-resource/mcp");
    expect(response.status).toBe(200);
    const metadata = (await response.json()) as Record<string, unknown>;
    expect(metadata.resource).toBe(`${BASE}/mcp`);
    expect(metadata.authorization_servers).toEqual([`${BASE}/api/auth`]);
  });

  it("serves authorization-server metadata with DCR, PKCE and issuer identification, and no CIMD", async () => {
    const response = await get("/.well-known/oauth-authorization-server/api/auth");
    expect(response.status).toBe(200);
    const metadata = (await response.json()) as Record<string, unknown>;
    expect(metadata.issuer).toBe(`${BASE}/api/auth`);
    expect(metadata.registration_endpoint).toBe(`${BASE}/api/auth/oauth2/register`);
    expect(metadata.code_challenge_methods_supported).toEqual(["S256"]);
    expect(metadata.authorization_response_iss_parameter_supported).toBe(true);
    expect(metadata.grant_types_supported).toEqual(["authorization_code", "refresh_token"]);
    expect(metadata.scopes_supported).toEqual(["offline_access"]);
    // CIMD is deferred (see NOTES.md), so it must not be advertised.
    expect(metadata.client_id_metadata_document_supported).toBeUndefined();
  });
});

describe("dynamic client registration", () => {
  it("accepts Claude's and ChatGPT's callback URLs", async () => {
    expect((await register([CLAUDE_CALLBACK], "203.0.113.21")).status).toBe(201);
    expect((await register([CHATGPT_CALLBACK], "203.0.113.22")).status).toBe(201);
  });

  it("refuses any other callback URL", async () => {
    for (const uri of [
      "https://evil.example/callback",
      "https://claude.ai/api/mcp/auth_callback/extra",
      "https://chatgpt.com.evil.example/connector_platform_oauth_redirect",
    ]) {
      const response = await register([uri], "203.0.113.23");
      expect(response.status, uri).toBe(400);
      expect(((await response.json()) as { error?: string }).error).toBe("invalid_redirect_uri");
    }
    // One good URI doesn't let a bad one through.
    expect((await register([CLAUDE_CALLBACK, "https://evil.example/cb"], "203.0.113.24")).status).toBe(400);
  });

  it("accepts a localhost callback while the server itself runs on localhost", async () => {
    expect((await register(["http://localhost:6274/oauth/callback"], "203.0.113.25")).status).toBe(201);
  });

  it("rate limits registration per IP address", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 7; i++) statuses.push((await register([CLAUDE_CALLBACK], "203.0.113.99")).status);
    expect(statuses.slice(0, 5)).toEqual([201, 201, 201, 201, 201]);
    expect(statuses.at(-1)).toBe(429);
  });
});

describe("sign-in flow", () => {
  it("signs a new user in, creates their personal company and puts it in the access token", async () => {
    // 1. Claude registers itself.
    const client = (await (await register([CLAUDE_CALLBACK], "203.0.113.30")).json()) as { client_id: string };
    const { verifier, challenge } = await pkce();

    // 2. Claude sends the user to the authorize endpoint. No session yet, so
    //    Better Auth redirects to our sign-in page with a signed query.
    const authorize = new URLSearchParams({
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: CLAUDE_CALLBACK,
      scope: "offline_access",
      state: "state-123",
      code_challenge: challenge,
      code_challenge_method: "S256",
      resource: `${BASE}/mcp`,
    });
    const toSignIn = await get(`/api/auth/oauth2/authorize?${authorize}`);
    expect(toSignIn.status).toBe(302);
    const signInUrl = new URL(toSignIn.headers.get("Location")!, BASE);
    expect(signInUrl.pathname).toBe("/sign-in");

    // 3. The user creates an account on that page.
    const email = `ana-${crypto.randomUUID()}@example.com`;
    const signUp = await postJson("/api/auth/sign-up/email", {
      name: "Ana",
      email,
      password: "correct horse battery staple",
      oauth_query: signInUrl.search.slice(1),
    });
    expect(signUp.status).toBe(200);
    const cookie = sessionCookie(signUp);
    const afterSignUp = (await signUp.json()) as { url?: string };

    // 4. With one company there is no picker, so the flow moves to consent.
    const consentUrl = new URL(afterSignUp.url!, BASE);
    expect(consentUrl.pathname).toBe("/consent");

    // 5. The user allows access; Better Auth returns Claude's callback with a code.
    const consent = await postJson(
      "/api/auth/oauth2/consent",
      { accept: true, oauth_query: consentUrl.search.slice(1) },
      cookie,
    );
    expect(consent.status).toBe(200);
    const callback = new URL(((await consent.json()) as { url: string }).url);
    expect(callback.origin + callback.pathname).toBe(CLAUDE_CALLBACK);
    expect(callback.searchParams.get("state")).toBe("state-123");
    // RFC 9207: the issuer is named in the response (ChatGPT relies on this).
    expect(callback.searchParams.get("iss")).toBe(`${BASE}/api/auth`);
    const code = callback.searchParams.get("code")!;

    // 6. Claude swaps the code (and the PKCE verifier) for tokens.
    const token = await exports.default.fetch(
      new Request(`${BASE}/api/auth/oauth2/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          redirect_uri: CLAUDE_CALLBACK,
          client_id: client.client_id,
          code_verifier: verifier,
          resource: `${BASE}/mcp`,
        }),
      }),
    );
    expect(token.status).toBe(200);
    const tokens = (await token.json()) as { access_token: string; refresh_token?: string };
    expect(tokens.refresh_token).toBeTruthy();

    // 7. The access token is a JWT for this server's /mcp, carrying the company.
    const claims = decodeJwt(tokens.access_token);
    expect(claims.aud).toBe(`${BASE}/mcp`);
    expect(claims.iss).toBe(`${BASE}/api/auth`);
    expect(claims.azp).toBe(client.client_id);

    const membership = await env.DB.prepare(
      `SELECT m."organizationId", m."role", o."name" FROM "member" m
       JOIN "organization" o ON o."id" = m."organizationId"
       JOIN "user" u ON u."id" = m."userId" WHERE u."email" = ?`,
    )
      .bind(email)
      .first<{ organizationId: string; role: string; name: string }>();
    expect(membership).toMatchObject({ role: "owner", name: "Ana's company" });
    expect(claims.org_id).toBe(membership!.organizationId);
    expect(claims.sub).toBeTruthy();
  });

  it("makes a member of two companies pick one, and only one they belong to", async () => {
    // Ben signs up outside any OAuth flow, so only his personal company exists.
    const email = `ben-${crypto.randomUUID()}@example.com`;
    const password = "correct horse battery staple";
    const signUp = await postJson("/api/auth/sign-up/email", { name: "Ben", email, password });
    expect(signUp.status).toBe(200);
    const userId = ((await signUp.json()) as { user: { id: string } }).user.id;

    // An admin adds Ben to a second company (done straight in D1 here), and a
    // third company exists that Ben does not belong to.
    const second = crypto.randomUUID();
    const stranger = crypto.randomUUID();
    const now = new Date().toISOString();
    const addCompany = `INSERT INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?, ?, ?, ?)`;
    await env.DB.batch([
      env.DB.prepare(addCompany).bind(second, "Karachi Foods", `kf-${second}`, now),
      env.DB.prepare(
        `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)`,
      ).bind(crypto.randomUUID(), second, userId, "member", now),
      env.DB.prepare(addCompany).bind(stranger, "Someone Else Ltd", `se-${stranger}`, now),
    ]);

    // ChatGPT registers and sends Ben to sign in.
    const client = (await (await register([CHATGPT_CALLBACK], "203.0.113.40")).json()) as { client_id: string };
    const { verifier, challenge } = await pkce();
    const authorize = new URLSearchParams({
      response_type: "code",
      client_id: client.client_id,
      redirect_uri: CHATGPT_CALLBACK,
      scope: "offline_access",
      state: "s",
      code_challenge: challenge,
      code_challenge_method: "S256",
      resource: `${BASE}/mcp`,
    });
    const toSignIn = await get(`/api/auth/oauth2/authorize?${authorize}`);
    const signInUrl = new URL(toSignIn.headers.get("Location")!, BASE);
    const signIn = await postJson("/api/auth/sign-in/email", {
      email,
      password,
      oauth_query: signInUrl.search.slice(1),
    });
    expect(signIn.status).toBe(200);
    const cookie = sessionCookie(signIn);

    // Two companies, so Better Auth sends him to the picker.
    const pickerUrl = new URL(((await signIn.json()) as { url: string }).url, BASE);
    expect(pickerUrl.pathname).toBe("/select-company");
    const oauthQuery = pickerUrl.search.slice(1);

    // The picker lists only his two companies.
    const list = (await (await get("/api/auth/organization/list", cookie)).json()) as { id: string }[];
    expect(list).toHaveLength(2);
    expect(list.map((c) => c.id)).toContain(second);
    expect(list.map((c) => c.id)).not.toContain(stranger);

    // Picking a company he doesn't belong to is refused.
    const wrongPick = await postJson("/api/auth/organization/set-active", { organizationId: stranger }, cookie);
    expect(wrongPick.status).toBe(403);

    // Picking Karachi Foods continues to consent.
    const pick = await postJson("/api/auth/organization/set-active", { organizationId: second }, cookie);
    expect(pick.status).toBe(200);
    const next = await postJson("/api/auth/oauth2/continue", { postLogin: true, oauth_query: oauthQuery }, cookie);
    expect(next.status).toBe(200);
    const consentUrl = new URL(((await next.json()) as { url: string }).url, BASE);
    expect(consentUrl.pathname).toBe("/consent");

    const consent = await postJson(
      "/api/auth/oauth2/consent",
      { accept: true, oauth_query: consentUrl.search.slice(1) },
      cookie,
    );
    const code = new URL(((await consent.json()) as { url: string }).url).searchParams.get("code")!;
    const token = await exports.default.fetch(
      new Request(`${BASE}/api/auth/oauth2/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          redirect_uri: CHATGPT_CALLBACK,
          client_id: client.client_id,
          code_verifier: verifier,
          resource: `${BASE}/mcp`,
        }),
      }),
    );
    expect(token.status).toBe(200);
    const claims = decodeJwt(((await token.json()) as { access_token: string }).access_token);
    expect(claims.org_id).toBe(second);
  });

  it("refuses an authorization request whose redirect URI was not registered", async () => {
    const client = (await (await register([CLAUDE_CALLBACK], "203.0.113.31")).json()) as { client_id: string };
    const { challenge } = await pkce();
    const response = await get(
      `/api/auth/oauth2/authorize?${new URLSearchParams({
        response_type: "code",
        client_id: client.client_id,
        redirect_uri: CHATGPT_CALLBACK,
        code_challenge: challenge,
        code_challenge_method: "S256",
      })}`,
    );
    // Never redirected to the unregistered URI.
    expect(response.headers.get("Location") ?? "").not.toContain("chatgpt.com");
  });
});
