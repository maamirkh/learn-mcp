import { exports } from "cloudflare:workers";

// Shared helpers that drive the real sign-in flow against the local Worker,
// the same way Claude does: register, authorize, sign up, consent, token.

export const BASE = "http://localhost:8787";
export const CLAUDE_CALLBACK = "https://claude.ai/api/mcp/auth_callback";
export const CHATGPT_CALLBACK = "https://chatgpt.com/connector_platform_oauth_redirect";

// A fresh fake client address for each request, from a range reserved for
// documentation (never a real host). A counter, not a random number, so two
// requests in one test file never share an address and trip a rate limit.
let nextIp = 0;
function randomIp() {
  nextIp += 1;
  return `198.51.${100 + Math.floor(nextIp / 250)}.${(nextIp % 250) + 1}`;
}

export function get(path: string, cookie?: string) {
  return exports.default.fetch(
    new Request(BASE + path, { redirect: "manual", headers: cookie ? { Cookie: cookie } : {} }),
  );
}

export function postJson(path: string, body: unknown, cookie?: string) {
  return exports.default.fetch(
    new Request(BASE + path, {
      method: "POST",
      redirect: "manual",
      headers: {
        "Content-Type": "application/json",
        // Better Auth refuses cross-site POSTs, so a browser on our own pages
        // always sends this Origin.
        Origin: BASE,
        // Better Auth also rate limits sign-in and sign-up per IP address
        // (a few per 10 seconds), so each test request gets its own fake IP.
        "cf-connecting-ip": randomIp(),
        ...(cookie ? { Cookie: cookie } : {}),
      },
      body: JSON.stringify(body),
    }),
  );
}

// Registration is rate limited too (5 a minute per IP), so each call uses its
// own fake IP address unless a test chooses one.
export function register(redirectUris: string[], ip = randomIp()) {
  return exports.default.fetch(
    new Request(`${BASE}/api/auth/oauth2/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "cf-connecting-ip": ip },
      body: JSON.stringify({
        client_name: "Test client",
        redirect_uris: redirectUris,
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      }),
    }),
  );
}

// PKCE: the client keeps a random verifier and sends its SHA-256 hash.
export async function pkce() {
  const verifier = crypto.randomUUID() + crypto.randomUUID();
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const challenge = btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  return { verifier, challenge };
}

export function sessionCookie(response: Response): string {
  const cookies = response.headers.getSetCookie().map((c) => c.split(";")[0]);
  const session = cookies.find((c) => c.includes("session_token"));
  if (!session) throw new Error("No session cookie was set.");
  return session;
}

export function decodeJwt(token: string): Record<string, unknown> {
  const payload = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
  return JSON.parse(atob(payload));
}

export function authorizeQuery(clientId: string, challenge: string, redirectUri = CLAUDE_CALLBACK) {
  return new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    scope: "offline_access",
    state: "state-123",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: `${BASE}/mcp`,
  });
}

export async function exchangeCode(clientId: string, code: string, verifier: string, redirectUri = CLAUDE_CALLBACK) {
  return exports.default.fetch(
    new Request(`${BASE}/api/auth/oauth2/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: verifier,
        resource: `${BASE}/mcp`,
      }),
    }),
  );
}

export type ConnectedUser = { accessToken: string; userId: string; orgId: string; email: string };

/**
 * Signs a brand-new user up through Claude's flow and returns their access
 * token for /mcp, plus the ids in it. The user owns their personal company.
 */
export async function signUpAndConnect(name = "Tester"): Promise<ConnectedUser> {
  const client = (await (await register([CLAUDE_CALLBACK])).json()) as { client_id: string };
  const { verifier, challenge } = await pkce();
  const toSignIn = await get(`/api/auth/oauth2/authorize?${authorizeQuery(client.client_id, challenge)}`);
  const signInUrl = new URL(toSignIn.headers.get("Location")!, BASE);
  const email = `${name.toLowerCase()}-${crypto.randomUUID()}@example.com`;
  const signUp = await postJson("/api/auth/sign-up/email", {
    name,
    email,
    password: "correct horse battery staple",
    oauth_query: signInUrl.search.slice(1),
  });
  const cookie = sessionCookie(signUp);
  const consentUrl = new URL(((await signUp.json()) as { url: string }).url, BASE);
  const consent = await postJson(
    "/api/auth/oauth2/consent",
    { accept: true, oauth_query: consentUrl.search.slice(1) },
    cookie,
  );
  const code = new URL(((await consent.json()) as { url: string }).url).searchParams.get("code")!;
  const token = await exchangeCode(client.client_id, code, verifier);
  const { access_token } = (await token.json()) as { access_token: string };
  const claims = decodeJwt(access_token);
  return { accessToken: access_token, userId: String(claims.sub), orgId: String(claims.org_id), email };
}

/**
 * Signs an existing user in through a new connection, picking `orgId` on the
 * company picker when they belong to more than one company.
 */
export async function signInAndConnect(email: string, orgId: string): Promise<ConnectedUser> {
  const client = (await (await register([CLAUDE_CALLBACK])).json()) as { client_id: string };
  const { verifier, challenge } = await pkce();
  const toSignIn = await get(`/api/auth/oauth2/authorize?${authorizeQuery(client.client_id, challenge)}`);
  const signInUrl = new URL(toSignIn.headers.get("Location")!, BASE);
  const signIn = await postJson("/api/auth/sign-in/email", {
    email,
    password: "correct horse battery staple",
    oauth_query: signInUrl.search.slice(1),
  });
  const cookie = sessionCookie(signIn);
  let next = new URL(((await signIn.json()) as { url: string }).url, BASE);
  if (next.pathname === "/select-company") {
    await postJson("/api/auth/organization/set-active", { organizationId: orgId }, cookie);
    const resumed = await postJson("/api/auth/oauth2/continue", { postLogin: true, oauth_query: next.search.slice(1) }, cookie);
    next = new URL(((await resumed.json()) as { url: string }).url, BASE);
  }
  const consent = await postJson("/api/auth/oauth2/consent", { accept: true, oauth_query: next.search.slice(1) }, cookie);
  const code = new URL(((await consent.json()) as { url: string }).url).searchParams.get("code")!;
  const { access_token } = (await (await exchangeCode(client.client_id, code, verifier)).json()) as {
    access_token: string;
  };
  const claims = decodeJwt(access_token);
  return { accessToken: access_token, userId: String(claims.sub), orgId: String(claims.org_id), email };
}

const PROTOCOL_VERSION = "2026-07-28";

/** Sends one MCP request to /mcp as the holder of `accessToken`. */
export async function mcp(accessToken: string, method: string, params: Record<string, unknown>, name?: string) {
  const headers: Record<string, string> = {
    // A real client always sends Host; the MCP handler rejects requests without it.
    Host: new URL(BASE).host,
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": PROTOCOL_VERSION,
    "Mcp-Method": method,
    Authorization: `Bearer ${accessToken}`,
  };
  if (name) headers["Mcp-Name"] = name;
  const response = await exports.default.fetch(
    new Request(`${BASE}/mcp`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method,
        params: {
          ...params,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
            "io.modelcontextprotocol/clientCapabilities": {},
            "io.modelcontextprotocol/clientInfo": { name: "test", version: "1.0.0" },
          },
        },
      }),
    }),
  );
  // `any`: test responses are checked field by field, so a full type adds nothing.
  return { status: response.status, body: (await response.json()) as any };
}

/** Calls one tool and returns its result. */
export async function callTool(accessToken: string, tool: string, args: Record<string, unknown>) {
  const { body } = await mcp(accessToken, "tools/call", { name: tool, arguments: args }, tool);
  return body.result as {
    isError?: boolean;
    content: { type: string; text: string }[];
    // `any`: tests read fields by name.
    structuredContent?: Record<string, any>;
  };
}
