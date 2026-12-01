import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { assertStrongSecret, isAllowedRedirectUri } from "../src/auth-options";
import { getAuth } from "../src/auth";
import {
  BASE,
  CLAUDE_CALLBACK,
  type ConnectedUser,
  get,
  mcp,
  pkce,
  postJson,
  register,
  sessionCookie,
  signUpAndConnect,
} from "./helpers";

// The security review's tests (step 04, README instruction 8). Each block
// checks one area; the "fix" tests failed before the matching fix.

const RESOURCE = `${BASE}/mcp`;
const ISSUER = `${BASE}/api/auth`;

let user: ConnectedUser;
beforeAll(async () => {
  user = await signUpAndConnect("Sec");
});

// Signs a token with the server's real signing key, so each test can change
// exactly one claim and show that claim alone gets the token refused.
async function signedToken(overrides: Record<string, unknown>): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const payload: Record<string, unknown> = {
    sub: user.userId,
    org_id: user.orgId,
    azp: "test-client",
    aud: RESOURCE,
    iss: ISSUER,
    iat: now,
    exp: now + 600,
    scope: "offline_access",
    ...overrides,
  };
  for (const [key, value] of Object.entries(payload)) if (value === undefined) delete payload[key];
  const { token } = await getAuth().api.signJWT({ body: { payload } });
  return token;
}

const toolsList = (token: string) => mcp(token, "tools/list", {});

describe("access token validation on /mcp", () => {
  it("accepts a correctly signed token with the right claims (the control case)", async () => {
    expect((await toolsList(await signedToken({}))).status).toBe(200);
  });

  it("refuses an expired token", async () => {
    const past = Math.floor(Date.now() / 1000) - 3600;
    expect((await toolsList(await signedToken({ iat: past - 600, exp: past }))).status).toBe(401);
  });

  it("refuses a token for another resource (wrong audience)", async () => {
    expect((await toolsList(await signedToken({ aud: `${BASE}/some-other-api` }))).status).toBe(401);
    expect((await toolsList(await signedToken({ aud: "https://evil.example/mcp" }))).status).toBe(401);
  });

  it("refuses a token from another issuer", async () => {
    expect((await toolsList(await signedToken({ iss: "https://evil.example/api/auth" }))).status).toBe(401);
  });

  it("refuses a token without the client (azp) claim", async () => {
    expect((await toolsList(await signedToken({ azp: undefined }))).status).toBe(401);
  });

  it("refuses an unsigned token (alg: none)", async () => {
    const encode = (value: object) =>
      btoa(JSON.stringify(value)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const now = Math.floor(Date.now() / 1000);
    const unsigned = `${encode({ alg: "none", typ: "JWT" })}.${encode({
      sub: user.userId,
      org_id: user.orgId,
      azp: "x",
      aud: RESOURCE,
      iss: ISSUER,
      exp: now + 600,
    })}.`;
    expect((await toolsList(unsigned)).status).toBe(401);
  });

  it("never lets a client mint tokens over HTTP", async () => {
    // signJWT is server-only, and the session-to-JWT /token endpoint is disabled.
    const signJwt = await postJson("/api/auth/sign-jwt", { payload: { sub: "x" } });
    expect(signJwt.status).toBe(404);
    expect((await get("/api/auth/token")).status).toBe(404);
  });
});

describe("dynamic client registration limits", () => {
  it("refuses scopes beyond offline_access", async () => {
    const response = await exports.default.fetch(
      new Request(`${BASE}/api/auth/oauth2/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "cf-connecting-ip": "203.0.113.70" },
        body: JSON.stringify({
          client_name: "Greedy",
          redirect_uris: [CLAUDE_CALLBACK],
          token_endpoint_auth_method: "none",
          scope: "offline_access openid profile email",
        }),
      }),
    );
    expect(response.status).toBe(400);
  });

  it("refuses the client_credentials grant", async () => {
    const response = await exports.default.fetch(
      new Request(`${BASE}/api/auth/oauth2/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "cf-connecting-ip": "203.0.113.71" },
        body: JSON.stringify({
          client_name: "Machine",
          redirect_uris: [CLAUDE_CALLBACK],
          token_endpoint_auth_method: "client_secret_post",
          grant_types: ["client_credentials"],
        }),
      }),
    );
    expect(response.status).toBe(400);
  });

  it("refuses an authorization request without PKCE", async () => {
    const client = (await (await register([CLAUDE_CALLBACK])).json()) as { client_id: string };
    const response = await get(
      `/api/auth/oauth2/authorize?${new URLSearchParams({
        response_type: "code",
        client_id: client.client_id,
        redirect_uri: CLAUDE_CALLBACK,
        scope: "offline_access",
        state: "s",
        resource: RESOURCE,
      })}`,
    );
    // Never sent on to sign in: either an error page or an error back to the client.
    const location = response.headers.get("Location") ?? "";
    expect(location).not.toContain("/sign-in");
    if (location) expect(new URL(location, BASE).searchParams.get("error")).toBeTruthy();
  });
});

describe("fix: signed-in users can't manage OAuth clients or resources", () => {
  it("refuses /oauth2/create-client for a signed-in user, even with an allowed callback", async () => {
    const signUp = await postJson("/api/auth/sign-up/email", {
      name: "Eve",
      email: `eve-${crypto.randomUUID()}@example.com`,
      password: "correct horse battery staple",
    });
    const cookie = sessionCookie(signUp);
    const evil = await postJson(
      "/api/auth/oauth2/create-client",
      { redirect_uris: ["https://evil.example/cb"], client_name: "Evil" },
      cookie,
    );
    expect(evil.status).toBe(401);
    const allowed = await postJson(
      "/api/auth/oauth2/create-client",
      { redirect_uris: [CLAUDE_CALLBACK], client_name: "Sneaky" },
      cookie,
    );
    expect(allowed.status).toBe(401);
  });

  it("refuses the OAuth resource admin endpoint for a signed-in user", async () => {
    const signUp = await postJson("/api/auth/sign-up/email", {
      name: "Mal",
      email: `mal-${crypto.randomUUID()}@example.com`,
      password: "correct horse battery staple",
    });
    const cookie = sessionCookie(signUp);
    const response = await postJson(
      "/api/auth/admin/oauth2/resources",
      { identifier: "https://evil.example/api", name: "Evil" },
      cookie,
    );
    expect([401, 403, 404]).toContain(response.status);
  });

  it("still lets Claude register through DCR", async () => {
    expect((await register([CLAUDE_CALLBACK])).status).toBe(201);
  });
});

describe("redirect URI allowlist", () => {
  const PROD = "https://learn-mcp-step-04.example.workers.dev";
  const DEV = "http://localhost:8787";

  it("allows exactly the Claude and ChatGPT callbacks in production", () => {
    expect(isAllowedRedirectUri("https://claude.ai/api/mcp/auth_callback", PROD)).toBe(true);
    expect(isAllowedRedirectUri("https://chatgpt.com/connector_platform_oauth_redirect", PROD)).toBe(true);
    for (const uri of [
      "https://claude.ai/api/mcp/auth_callback?next=evil",
      "https://claude.ai/api/mcp/auth_callback#x",
      "https://claude.ai/api/mcp/auth_callback/",
      "http://claude.ai/api/mcp/auth_callback",
      "https://claude.ai.evil.example/api/mcp/auth_callback",
      "https://chatgpt.com/connector/oauth/abc123",
      "http://localhost:6274/oauth/callback",
      "http://127.0.0.1:6274/oauth/callback",
    ]) {
      expect(isAllowedRedirectUri(uri, PROD), uri).toBe(false);
    }
  });

  it("allows loopback callbacks only while the server itself is on localhost", () => {
    expect(isAllowedRedirectUri("http://localhost:6274/oauth/callback", DEV)).toBe(true);
    expect(isAllowedRedirectUri("http://127.0.0.1:3118/callback", DEV)).toBe(true);
    for (const uri of [
      "http://localhost.evil.example/cb",
      "http://127.0.0.1.nip.io/cb",
      "https://localhost:6274/oauth/callback",
      "http://user:pass@localhost:6274/cb",
      "http://localhost:6274/cb#frag",
    ]) {
      expect(isAllowedRedirectUri(uri, DEV), uri).toBe(false);
    }
  });
});

describe("fix: a strong secret is required", () => {
  it("refuses a missing or short secret instead of using Better Auth's default", () => {
    expect(() => assertStrongSecret(undefined)).toThrow(/BETTER_AUTH_SECRET/);
    expect(() => assertStrongSecret("")).toThrow();
    expect(() => assertStrongSecret("short-secret")).toThrow();
    expect(assertStrongSecret("x".repeat(32))).toBe("x".repeat(32));
  });
});

describe("fix: CORS on /mcp", () => {
  it("answers a browser preflight without demanding a token", async () => {
    const response = await exports.default.fetch(
      new Request(RESOURCE, {
        method: "OPTIONS",
        headers: {
          Host: new URL(BASE).host,
          Origin: "http://localhost:6274",
          "Access-Control-Request-Method": "POST",
          "Access-Control-Request-Headers": "authorization, content-type",
        },
      }),
    );
    expect(response.status).toBeLessThan(300);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBeTruthy();
  });

  it("lets a browser client read the 401's WWW-Authenticate header", async () => {
    const response = await exports.default.fetch(new Request(RESOURCE, { method: "POST" }));
    expect(response.status).toBe(401);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(response.headers.get("Access-Control-Expose-Headers")).toContain("WWW-Authenticate");
  });

  it("still refuses a page on another site that holds a stolen token", async () => {
    const response = await exports.default.fetch(
      new Request(RESOURCE, {
        method: "POST",
        headers: {
          Host: new URL(BASE).host,
          Origin: "https://evil.example",
          Authorization: `Bearer ${user.accessToken}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: "{}",
      }),
    );
    expect(response.status).toBe(403);
  });
});

describe("PKCE helper sanity", () => {
  it("produces a 43-character S256 challenge", async () => {
    expect((await pkce()).challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
});
