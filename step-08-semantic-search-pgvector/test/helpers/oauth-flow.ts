// Shared helpers for tests that run the local OAuth flow: a cookie-carrying
// "browser", a server-side test client, PKCE, the authorize -> choose company
// -> consent steps, and the token endpoint.
import { env, exports } from "cloudflare:workers";
import { expect } from "vitest";
import { createAuth } from "../../src/auth/auth";

export const BASE = "http://localhost";
export const RESOURCE = `${BASE}/mcp`;
export const REDIRECT_URI = "https://client.example.test/callback";

export class Browser {
  cookie = "";
  constructor(readonly email: string) {}

  async fetch(path: string, init: { method?: string; json?: unknown; form?: Record<string, string>; headers?: Record<string, string> } = {}) {
    const headers: Record<string, string> = { host: "localhost", origin: BASE, ...(this.cookie ? { cookie: this.cookie } : {}), ...init.headers };
    let body: string | undefined;
    if (init.json !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(init.json);
    } else if (init.form) {
      headers["content-type"] = "application/x-www-form-urlencoded";
      body = new URLSearchParams(init.form).toString();
    }
    const res = await exports.default.fetch(path.startsWith("http") ? path : `${BASE}${path}`, {
      method: init.method ?? (body !== undefined ? "POST" : "GET"),
      headers,
      body,
      redirect: "manual",
    });
    const jar = new Map(this.cookie.split("; ").filter(Boolean).map((c) => [c.slice(0, c.indexOf("=")), c.slice(c.indexOf("=") + 1)] as const));
    for (const c of res.headers.getSetCookie()) {
      const pair = c.split(";")[0] ?? "";
      const i = pair.indexOf("=");
      if (i > 0) jar.set(pair.slice(0, i), pair.slice(i + 1));
    }
    this.cookie = [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
    return res;
  }

  async signUp() {
    const res = await this.fetch("/api/auth/sign-up/email", { json: { email: this.email, password: "local-test-password-123", name: "Test" } });
    expect(res.status).toBe(200);
    return ((await res.json()) as { user: { id: string } }).user.id;
  }

  async createCompany(name: string) {
    const res = await this.fetch("/api/auth/organization/create", { json: { name, slug: `${name.toLowerCase().replace(/\W+/g, "-")}-${crypto.randomUUID().slice(0, 8)}` } });
    expect(res.status).toBe(200);
    return ((await res.json()) as { id: string }).id;
  }
}

export const b64url = (bytes: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export async function pkce() {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  return { verifier, challenge };
}

export async function registerClient(): Promise<string> {
  // Server-side only: the HTTP client-management routes are switched off.
  // Better Auth still wants a signed-in operator behind the call.
  const operator = newBrowser();
  await operator.signUp();
  const client = await createAuth(env).api.adminCreateOAuthClient({
    headers: new Headers({ cookie: operator.cookie }),
    body: {
      client_name: "Local test client",
      redirect_uris: [REDIRECT_URI],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      scope: "openid offline_access",
      resources: [RESOURCE],
    },
  });
  return client.client_id;
}

/** Starts an authorization and returns where Better Auth sends the browser. */
export async function authorize(browser: Browser, clientId: string, challenge: string) {
  const q = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    scope: "openid offline_access",
    state: "state-123",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: RESOURCE,
  });
  const res = await browser.fetch(`/api/auth/oauth2/authorize?${q}`, { headers: { accept: "text/html", "sec-fetch-mode": "navigate" } });
  expect([302, 303]).toContain(res.status);
  return new URL(res.headers.get("location")!, BASE);
}

export async function token(form: Record<string, string>) {
  const res = await exports.default.fetch(`${BASE}/api/auth/oauth2/token`, {
    method: "POST",
    headers: { host: "localhost", "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(form).toString(),
  });
  return { status: res.status, body: (await res.json()) as Record<string, string> };
}

export function jwtPart(jwt: string, i: 0 | 1): Record<string, unknown> {
  const s = jwt.split(".")[i]!.replace(/-/g, "+").replace(/_/g, "/");
  return JSON.parse(atob(s + "=".repeat((4 - (s.length % 4)) % 4)));
}

/** Checks the JWT signature against this Worker's published JWKS. */
export async function verifySignature(jwt: string): Promise<boolean> {
  const res = await exports.default.fetch(`${BASE}/api/auth/jwks`, { headers: { host: "localhost" } });
  const { keys } = (await res.json()) as { keys: (JsonWebKey & { kid: string })[] };
  const key = keys.find((k) => k.kid === jwtPart(jwt, 0).kid);
  if (!key) return false;
  const pub = await crypto.subtle.importKey("jwk", key, { name: "Ed25519" }, false, ["verify"]);
  const [h, p, sig] = jwt.split(".");
  const raw = Uint8Array.from(atob(sig!.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (sig!.length % 4)) % 4)), (c) => c.charCodeAt(0));
  return crypto.subtle.verify({ name: "Ed25519" }, pub, raw, new TextEncoder().encode(`${h}.${p}`));
}

/** Runs the whole browser flow for `browser`, choosing `orgId`, and returns the code. */
export async function getCode(browser: Browser, clientId: string, challenge: string, orgId: string) {
  const selectUrl = await authorize(browser, clientId, challenge);
  expect(selectUrl.pathname).toBe("/oauth/select-company");

  const page = await browser.fetch(selectUrl.pathname + selectUrl.search);
  expect(page.status).toBe(200);
  const html = await page.text();
  expect(html).toContain("Stockroom");
  expect(html).not.toMatch(/claude|chatgpt|openai|anthropic/i);

  const chosen = await browser.fetch("/oauth/select-company", { form: { organizationId: orgId, oauth_query: selectUrl.search.slice(1) } });
  expect(chosen.status).toBe(303);
  const consentUrl = new URL(chosen.headers.get("location")!, BASE);
  expect(consentUrl.pathname).toBe("/oauth/consent");

  const consentPage = await browser.fetch(consentUrl.pathname + consentUrl.search);
  expect(consentPage.status).toBe(200);
  expect(await consentPage.text()).not.toMatch(/claude|chatgpt|openai|anthropic/i);

  const allowed = await browser.fetch("/oauth/consent", { form: { accept: "yes", oauth_query: consentUrl.search.slice(1) } });
  expect(allowed.status).toBe(303);
  const back = new URL(allowed.headers.get("location")!);
  expect(back.origin + back.pathname).toBe(REDIRECT_URI);
  expect(back.searchParams.get("state")).toBe("state-123");
  return back.searchParams.get("code")!;
}

export const newBrowser = () => new Browser(`oauth-${crypto.randomUUID().slice(0, 8)}@example.test`);

/**
 * Runs the full local flow and returns real tokens bound to a fresh company
 * owned by a fresh user.
 */
export async function issueTokens() {
  const clientId = await registerClient();
  const browser = newBrowser();
  const userId = await browser.signUp();
  const orgId = await browser.createCompany("Token Test Co");
  const { verifier, challenge } = await pkce();
  const code = await getCode(browser, clientId, challenge, orgId);
  const issued = await token({ grant_type: "authorization_code", code, redirect_uri: REDIRECT_URI, client_id: clientId, code_verifier: verifier, resource: RESOURCE });
  expect(issued.status).toBe(200);
  return { clientId, browser, userId, orgId, access: issued.body.access_token!, refresh: issued.body.refresh_token! };
}
