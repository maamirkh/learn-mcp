// Rate limit on open client registration (src/auth/rate-limit.ts).
//
// Two layers:
// - Unit tests with a fake limiter: exact and clock-free, for the key choice
//   (CF-Connecting-IP only) and the 429 / Retry-After / 503 responses.
// - Worker tests with the real DCR_RATE_LIMITER binding from wrangler.jsonc
//   (10 per 60 seconds), as simulated locally by Miniflare. Its windows are
//   aligned to the wall clock, so the test first waits out the last seconds of
//   a window if needed; after that, every request lands in one window.
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { enforceRegistrationLimit, REGISTRATION_PERIOD_SECONDS, registrationKey } from "../src/auth/rate-limit";
import { BASE, newBrowser, REDIRECT_URI } from "./helpers/oauth-flow";

const LIMIT = 10; // wrangler.jsonc: ratelimits[DCR_RATE_LIMITER].simple.limit

/** A limiter that allows `limit` calls per key, then refuses. */
function fakeLimiter(limit: number) {
  const counts = new Map<string, number>();
  const keys: string[] = [];
  const limiter = {
    async limit({ key }: { key: string }) {
      keys.push(key);
      const n = (counts.get(key) ?? 0) + 1;
      counts.set(key, n);
      return { success: n <= limit };
    },
  } as unknown as RateLimit;
  return { limiter, keys };
}

async function thrown(p: Promise<unknown>) {
  try {
    await p;
  } catch (e) {
    return e as { statusCode?: number; status?: unknown; headers?: Headers | Record<string, string>; body?: { error?: string } };
  }
  return undefined;
}

describe("registration key", () => {
  it("uses only CF-Connecting-IP", () => {
    expect(registrationKey(new Headers({ "cf-connecting-ip": "203.0.113.7" }))).toBe("dcr:203.0.113.7");
    expect(registrationKey(new Headers({ "cf-connecting-ip": "2001:DB8::1" }))).toBe("dcr:2001:db8::1");
    // Headers a client can write itself never change the key.
    const spoofed = new Headers({
      "cf-connecting-ip": "203.0.113.7",
      "x-forwarded-for": "198.51.100.1",
      "x-real-ip": "198.51.100.2",
      "true-client-ip": "198.51.100.3",
      "x-client-ip": "198.51.100.4",
    });
    expect(registrationKey(spoofed)).toBe("dcr:203.0.113.7");
  });

  it("puts a missing or malformed client IP in one shared bucket", () => {
    expect(registrationKey(undefined)).toBe("dcr:unknown");
    expect(registrationKey(new Headers())).toBe("dcr:unknown");
    expect(registrationKey(new Headers({ "x-forwarded-for": "198.51.100.1" }))).toBe("dcr:unknown");
    expect(registrationKey(new Headers({ "cf-connecting-ip": "not an ip" }))).toBe("dcr:unknown");
    expect(registrationKey(new Headers({ "cf-connecting-ip": "1".repeat(100) }))).toBe("dcr:unknown");
  });
});

describe("enforceRegistrationLimit", () => {
  it("allows requests below the limit and refuses the rest with 429 and Retry-After", async () => {
    const { limiter, keys } = fakeLimiter(3);
    const headers = new Headers({ "cf-connecting-ip": "203.0.113.9" });
    for (let i = 0; i < 3; i++) await expect(enforceRegistrationLimit(limiter, headers)).resolves.toBeUndefined();
    const err = await thrown(enforceRegistrationLimit(limiter, headers));
    expect(err?.statusCode).toBe(429);
    expect(err?.body?.error).toBe("too_many_requests");
    expect(new Headers(err?.headers as HeadersInit).get("retry-after")).toBe(String(REGISTRATION_PERIOD_SECONDS));
    expect(keys.every((k) => k === "dcr:203.0.113.9")).toBe(true);
    // Another address has its own count.
    await expect(enforceRegistrationLimit(limiter, new Headers({ "cf-connecting-ip": "203.0.113.10" }))).resolves.toBeUndefined();
  });

  it("refuses registration when the limiter binding is missing", async () => {
    const err = await thrown(enforceRegistrationLimit(undefined, new Headers({ "cf-connecting-ip": "203.0.113.9" })));
    expect(err?.statusCode).toBe(503);
  });
});

describe("registration rate limit in the Worker", () => {
  const send = (path: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) =>
    exports.default.fetch(`${BASE}${path}`, { redirect: "manual", ...init, headers: { host: "localhost", ...init.headers } });

  const registerFrom = (ip: string, extra: Record<string, string> = {}, path = "/api/auth/oauth2/register") =>
    send(path, {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": ip, ...extra },
      body: JSON.stringify({ redirect_uris: [REDIRECT_URI], token_endpoint_auth_method: "none", response_types: ["code"], grant_types: ["authorization_code"] }),
    });

  it(
    "accepts registrations up to the limit, refuses the excess, and leaves other routes alone",
    async () => {
      // Stay inside one 60-second window (see the note at the top).
      const left = 60_000 - (Date.now() % 60_000);
      if (left < 15_000) await new Promise((r) => setTimeout(r, left + 500));

      const ip = "203.0.113.50";
      for (let i = 0; i < LIMIT; i++) {
        const ok = await registerFrom(ip);
        expect(ok.status, `registration ${i + 1}`).toBe(201);
      }

      const refused = await registerFrom(ip);
      expect(refused.status).toBe(429);
      expect(refused.headers.get("retry-after")).toBe("60");
      expect(((await refused.json()) as { error?: string }).error).toBe("too_many_requests");

      // Changing headers the client controls does not reset the count.
      const spoofed = await registerFrom(ip, { "x-forwarded-for": "198.51.100.77", "x-real-ip": "198.51.100.78" });
      expect(spoofed.status).toBe(429);
      // Another spelling of the path is never a way around it.
      const slash = await registerFrom(ip, {}, "/api/auth/oauth2/register/");
      expect([404, 429]).toContain(slash.status);

      // A different client IP still gets its own allowance.
      expect((await registerFrom("203.0.113.51")).status).toBe(201);

      // Everything else from the limited IP works as before.
      const h = { "cf-connecting-ip": ip };
      const user = newBrowser();
      const signUp = await user.fetch("/api/auth/sign-up/email", {
        json: { email: user.email, password: "local-test-password-123", name: "Test" },
        headers: h,
      });
      expect(signUp.status).toBe(200);
      expect((await user.fetch("/sign-in", { headers: h })).status).toBe(200);
      expect((await send("/.well-known/oauth-authorization-server/api/auth", { headers: h })).status).toBe(200);
      expect((await send("/.well-known/oauth-protected-resource/mcp", { headers: h })).status).toBe(200);
      const mcp = await send("/mcp", {
        method: "POST",
        headers: { ...h, "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      expect(mcp.status).toBe(401); // the usual token check, not the rate limit
      const tokenRes = await send("/api/auth/oauth2/token", {
        method: "POST",
        headers: { ...h, "content-type": "application/x-www-form-urlencoded" },
        body: "grant_type=authorization_code&code=nope&client_id=nope",
      });
      expect(tokenRes.status).not.toBe(429);
    },
    30_000,
  );
});
