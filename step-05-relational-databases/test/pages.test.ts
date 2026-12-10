import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  BASE,
  CHATGPT_CALLBACK,
  CLAUDE_CALLBACK,
  authorizeQuery,
  decodeJwt,
  exchangeCode,
  get,
  mcp,
  pkce,
  postJson,
  register,
  sessionCookie,
} from "./helpers";

// The sign-in, company and consent pages, and signing out of the browser session.

const PASSWORD = "correct horse battery staple";

describe("auth pages", () => {
  for (const path of ["/sign-in", "/select-company", "/consent"]) {
    it(`${path} is a self-contained, accessible page under a strict CSP`, async () => {
      const response = await get(path);
      expect(response.status).toBe(200);
      const csp = response.headers.get("Content-Security-Policy") ?? "";
      expect(csp).toContain("default-src 'none'");
      expect(csp).toMatch(/script-src 'nonce-[0-9a-f]{32}'/);
      expect(csp).toContain("frame-ancestors 'none'");
      const html = await response.text();
      // No external assets: nothing loads from another site.
      expect(html).not.toMatch(/(src|href)="https?:/);
      // No inline style attributes, which the CSP would block.
      expect(html).not.toMatch(/\sstyle="/);
      expect(html).toContain('<html lang="en">');
      expect(html).toContain('name="viewport"');
      // Errors are announced to screen readers.
      expect(html).toContain('role="alert"');
      // Every input has a label.
      for (const [, id] of html.matchAll(/<input id="([^"]+)"/g)) expect(html).toContain(`for="${id}"`);
    });
  }

  it("keeps the 12-character password rule on the sign-in page", async () => {
    const html = await (await get("/sign-in")).text();
    expect(html).toContain('minlength="12"');
    expect(html).toContain("At least 12 characters.");
  });

  it("offers sign-out on the pages that need a session", async () => {
    for (const path of ["/sign-in", "/select-company", "/consent"]) {
      expect(await (await get(path)).text(), path).toContain('id="sign-out"');
    }
  });

  it("gets a fresh nonce on every response", async () => {
    const nonce = async () =>
      (await get("/sign-in")).headers.get("Content-Security-Policy")!.match(/nonce-([0-9a-f]+)/)![1];
    expect(await nonce()).not.toBe(await nonce());
  });

  it("still enforces the 12-character minimum on the server", async () => {
    const response = await postJson("/api/auth/sign-up/email", {
      name: "Short",
      email: `short-${crypto.randomUUID()}@example.com`,
      password: "elevenchars",
    });
    expect(response.status).toBe(400);
    expect(((await response.json()) as { code?: string }).code).toBe("PASSWORD_TOO_SHORT");
  });
});

describe("sign-out", () => {
  async function signUp() {
    const response = await postJson("/api/auth/sign-up/email", {
      name: "Sam",
      email: `sam-${crypto.randomUUID()}@example.com`,
      password: PASSWORD,
    });
    return sessionCookie(response);
  }

  it("deletes the browser session and clears its cookie", async () => {
    const cookie = await signUp();
    expect(((await (await get("/api/auth/get-session", cookie)).json()) as { user?: unknown })?.user).toBeTruthy();

    const signOut = await postJson("/api/auth/sign-out", {}, cookie);
    expect(signOut.status).toBe(200);
    const cleared = signOut.headers.getSetCookie().find((c) => c.includes("session_token"));
    expect(cleared).toMatch(/Max-Age=0/i);

    // The old cookie no longer works, because the session row is gone.
    expect(await (await get("/api/auth/get-session", cookie)).json()).toBeNull();
  });

  it("refuses a sign-out posted from another site", async () => {
    const cookie = await signUp();
    const response = await exports.default.fetch(
      new Request(`${BASE}/api/auth/sign-out`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "https://evil.example", Cookie: cookie },
        body: "{}",
      }),
    );
    expect(response.status).toBe(403);
    expect(((await (await get("/api/auth/get-session", cookie)).json()) as { user?: unknown })?.user).toBeTruthy();
  });

  it("refuses sign-out with GET", async () => {
    const cookie = await signUp();
    expect((await get("/api/auth/sign-out", cookie)).status).not.toBe(200);
  });

  it("signs out only the browser: an app's existing tokens keep working", async () => {
    // Connect Claude, then sign out of the browser session used to connect.
    const client = (await (await register([CLAUDE_CALLBACK])).json()) as { client_id: string };
    const { verifier, challenge } = await pkce();
    const toSignIn = await get(`/api/auth/oauth2/authorize?${authorizeQuery(client.client_id, challenge)}`);
    const signInUrl = new URL(toSignIn.headers.get("Location")!, BASE);
    const signUpResponse = await postJson("/api/auth/sign-up/email", {
      name: "Tia",
      email: `tia-${crypto.randomUUID()}@example.com`,
      password: PASSWORD,
      oauth_query: signInUrl.search.slice(1),
    });
    const cookie = sessionCookie(signUpResponse);
    const consentUrl = new URL(((await signUpResponse.json()) as { url: string }).url, BASE);
    const consent = await postJson(
      "/api/auth/oauth2/consent",
      { accept: true, oauth_query: consentUrl.search.slice(1) },
      cookie,
    );
    const code = new URL(((await consent.json()) as { url: string }).url).searchParams.get("code")!;
    const tokens = (await (await exchangeCode(client.client_id, code, verifier)).json()) as {
      access_token: string;
      refresh_token: string;
    };
    expect(decodeJwt(tokens.access_token).sub).toBeTruthy();

    expect((await postJson("/api/auth/sign-out", {}, cookie)).status).toBe(200);

    // The access token is a signed JWT checked without a database lookup, so
    // it stays valid until it expires (at most 1 hour).
    expect((await mcp(tokens.access_token, "tools/list", {})).status).toBe(200);

    // The refresh token was issued with offline_access, which Better Auth
    // deliberately keeps alive after the browser session ends (OIDC
    // Back-Channel Logout §2.7), so the app can still get new access tokens.
    const refreshed = await exports.default.fetch(
      new Request(`${BASE}/api/auth/oauth2/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: tokens.refresh_token,
          client_id: client.client_id,
          resource: `${BASE}/mcp`,
        }),
      }),
    );
    expect(refreshed.status).toBe(200);
  });
});

describe("GET /session-context (company and role shown on the picker and consent pages)", () => {
  async function signUp(name: string) {
    const response = await postJson("/api/auth/sign-up/email", {
      name,
      email: `${name.toLowerCase()}-${crypto.randomUUID()}@example.com`,
      password: PASSWORD,
    });
    const cookie = sessionCookie(response);
    const { user } = (await response.json()) as { user: { id: string } };
    return { cookie, userId: user.id };
  }

  async function context(cookie?: string, query = "") {
    const response = await get(`/session-context${query}`, cookie);
    // `any`: the tests read fields by name.
    return { status: response.status, body: (await response.json()) as any, headers: response.headers };
  }

  it("answers 401 when nobody is signed in", async () => {
    expect((await context()).status).toBe(401);
  });

  it("names the only company and its role for a one-company user (picker skipped)", async () => {
    const { cookie } = await signUp("Uma");
    const { status, body, headers } = await context(cookie);
    expect(status).toBe(200);
    expect(headers.get("Cache-Control")).toBe("no-store");
    expect(headers.get("Access-Control-Allow-Origin")).toBeNull();
    expect(body.companies).toHaveLength(1);
    expect(body.active).toMatchObject({ name: "Uma's company", role: "admin" });
  });

  it("follows the server-side choice for a two-company user, with each company's own role", async () => {
    const { cookie, userId } = await signUp("Vik");
    const second = crypto.randomUUID();
    const now = new Date().toISOString();
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?, ?, ?, ?)`).bind(
        second,
        "Lahore Traders",
        `lt-${second}`,
        now,
      ),
      env.DB.prepare(
        `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, 'member', ?)`,
      ).bind(crypto.randomUUID(), second, userId, now),
    ]);

    // Two companies and none chosen yet: no active company to show.
    let { body } = await context(cookie);
    expect(body.companies.map((c: { name: string; role: string }) => `${c.name}:${c.role}`).sort()).toEqual(
      ["Lahore Traders:member", "Vik's company:admin"].sort(),
    );
    expect(body.active).toBeNull();

    // Choosing Lahore Traders (the picker's own call) makes it active, as a member.
    expect((await postJson("/api/auth/organization/set-active", { organizationId: second }, cookie)).status).toBe(200);
    ({ body } = await context(cookie));
    expect(body.active).toMatchObject({ id: second, name: "Lahore Traders", role: "member" });

    // A company id or role in the URL changes nothing.
    ({ body } = await context(cookie, `?organizationId=${crypto.randomUUID()}&role=admin`));
    expect(body.active).toMatchObject({ id: second, role: "member" });
  });

  it("doesn't trust a session pointing at a company the user isn't in", async () => {
    const { cookie, userId } = await signUp("Wes");
    // Add a second membership so the one-company shortcut doesn't apply, then
    // point the session at a company Wes doesn't belong to.
    const mine = crypto.randomUUID(), stranger = crypto.randomUUID();
    const now = new Date().toISOString();
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?, ?, ?, ?)`).bind(mine, "Mine", `m-${mine}`, now),
      env.DB.prepare(`INSERT INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?, ?, ?, ?)`).bind(stranger, "Not mine", `n-${stranger}`, now),
      env.DB.prepare(
        `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, 'member', ?)`,
      ).bind(crypto.randomUUID(), mine, userId, now),
      env.DB.prepare(`UPDATE "session" SET "activeOrganizationId" = ? WHERE "userId" = ?`).bind(stranger, userId),
    ]);
    const { body } = await context(cookie);
    expect(body.active).toBeNull();
    expect(body.companies.map((c: { name: string }) => c.name)).not.toContain("Not mine");
  });

  it("puts the 'Connecting for' box on the picker and consent pages", async () => {
    for (const path of ["/select-company", "/consent"]) {
      const html = await (await get(path)).text();
      expect(html, path).toContain('id="company-box"');
      expect(html, path).toContain("/session-context");
    }
  });
});

// "You'll return to <host>" is shown only for a callback registered for the
// client in the link. Anyone can craft a link with any redirect_uri. The host
// is never written into the page's HTML: the page asks /return-host for it after
// loading, so the raw sign-in and consent pages name no other site.
describe("return-to host on the sign-in and consent pages", () => {
  const THIRD_PARTY_HOSTS = ["claude.ai", "claude.com", "chatgpt.com", "openai.com", "anthropic.com"];
  const hostFor = async (clientId: string, redirectUri: string) => {
    const response = await get(`/return-host?${new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri })}`);
    // Display only: a JSON answer, never a redirect, never cached.
    expect(response.status).toBe(200);
    expect(response.headers.get("Location")).toBeNull();
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    return ((await response.json()) as { host: string }).host;
  };

  it("keeps every third-party host out of the raw HTML, even for a real Claude or ChatGPT sign-in", async () => {
    for (const callback of [CLAUDE_CALLBACK, CHATGPT_CALLBACK]) {
      const { client_id } = (await (await register([callback])).json()) as { client_id: string };
      const { challenge } = await pkce();
      // The exact page Better Auth sends the browser to, with its signed query.
      const toSignIn = await get(`/api/auth/oauth2/authorize?${authorizeQuery(client_id, challenge, callback)}`);
      const signInUrl = new URL(toSignIn.headers.get("Location")!, BASE);
      expect(signInUrl.pathname).toBe("/sign-in");
      for (const path of ["/sign-in", "/consent", "/select-company"]) {
        const html = await (await get(`${path}${signInUrl.search}`)).text();
        for (const host of THIRD_PARTY_HOSTS) expect(html, `${path} ${host}`).not.toContain(host);
        expect(html, path).not.toContain("RETURN_HOST");
      }
      for (const path of ["/sign-in", "/consent"]) {
        expect(await (await get(`${path}${signInUrl.search}`)).text(), path).toContain("/return-host");
      }
    }
  });

  it("answers the host of a callback registered for this client", async () => {
    const claude = (await (await register([CLAUDE_CALLBACK])).json()) as { client_id: string };
    const chatgpt = (await (await register([CHATGPT_CALLBACK])).json()) as { client_id: string };
    expect(await hostFor(claude.client_id, CLAUDE_CALLBACK)).toBe("claude.ai");
    expect(await hostFor(chatgpt.client_id, CHATGPT_CALLBACK)).toBe("chatgpt.com");
  });

  it("answers nothing for an untrusted or tampered redirect_uri", async () => {
    const { client_id } = (await (await register([CLAUDE_CALLBACK])).json()) as { client_id: string };
    for (const uri of [
      "https://evil.example/cb",
      "https://claude.ai.evil.example/api/mcp/auth_callback",
      `${CLAUDE_CALLBACK}/extra`,
      `${CLAUDE_CALLBACK}?next=https://evil.example`,
    ]) {
      expect(await hostFor(client_id, uri), uri).toBe("");
    }
  });

  it("answers nothing for an allowed callback the client didn't register, an unknown client, or no query", async () => {
    const { client_id } = (await (await register([CHATGPT_CALLBACK])).json()) as { client_id: string };
    expect(await hostFor(client_id, CLAUDE_CALLBACK)).toBe("");
    expect(await hostFor("no-such-client", CLAUDE_CALLBACK)).toBe("");
    const bare = await get("/return-host");
    expect(((await bare.json()) as { host: string }).host).toBe("");
  });

  it("still refuses an authorization request for an unregistered or tampered callback", async () => {
    const { client_id } = (await (await register([CLAUDE_CALLBACK])).json()) as { client_id: string };
    const { challenge } = await pkce();
    for (const uri of [
      "https://evil.example/cb",
      CHATGPT_CALLBACK,
      "https://claude.ai.evil.example/api/mcp/auth_callback",
      `${CLAUDE_CALLBACK}/extra`,
    ]) {
      const response = await get(`/api/auth/oauth2/authorize?${authorizeQuery(client_id, challenge, uri)}`);
      const location = response.headers.get("Location") ?? "";
      // Better Auth's own check: an error page on this server, never the sign-in page or the callback.
      expect(new URL(location, BASE).origin, uri).toBe(BASE);
      expect(new URL(location, BASE).searchParams.get("error"), uri).toBe("invalid_redirect");
      expect(location, uri).not.toContain("/sign-in");
      expect(location.startsWith(uri), uri).toBe(false);
    }
  });
});
