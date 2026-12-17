// Rate limit for open Dynamic Client Registration (POST /api/auth/oauth2/register).
//
// Uses Cloudflare's Workers Rate Limiting binding (DCR_RATE_LIMITER in
// cloudflare.config.ts), not a counter in memory: Workers run in many isolates and
// many locations, and an in-memory count would reset whenever a request
// landed somewhere new.
//
// Threshold (set in cloudflare.config.ts, simple: { limit: 10, period: 60 }):
// 10 registrations per client IP per 60 seconds, per Cloudflare location.
// A real MCP client registers once when it first connects, so 10 a minute
// leaves room for several people behind one office or home IP address.
//
// Platform limits (Cloudflare docs, Workers Rate Limiting binding):
// - Counts are per Cloudflare location and eventually consistent, so a burst
//   can slightly exceed the limit, and someone using many locations or many
//   IP addresses gets more. It is abuse protection, not exact accounting.
// - The period can only be 10 or 60 seconds.
// - The binding does not say when the window resets, so Retry-After is the
//   full period: a client that waits that long is past the current window.
import { APIError } from "better-auth/api";

/** Must equal "period" in cloudflare.config.ts. */
export const REGISTRATION_PERIOD_SECONDS = 60;

/** Requests are counted under this key prefix, so the namespace can be shared later. */
const KEY_PREFIX = "dcr:";

// An IPv4 or IPv6 address as Cloudflare writes it: hex digits, dots and colons.
const IP_SHAPE = /^[0-9a-fA-F:.]{2,45}$/;

/**
 * The rate-limit key for a request: the client IP from CF-Connecting-IP.
 *
 * On a request arriving at a Worker from the internet, Cloudflare's edge sets
 * CF-Connecting-IP to the address that connected to it, replacing anything
 * the client sent. X-Forwarded-For and X-Real-IP are never read: Cloudflare
 * appends to X-Forwarded-For, so the client controls what comes first.
 * A missing or odd-looking value falls into one shared bucket, so it can
 * never be used to get a fresh limit.
 */
export function registrationKey(headers: Headers | undefined): string {
  const ip = headers?.get("cf-connecting-ip")?.trim() ?? "";
  return KEY_PREFIX + (IP_SHAPE.test(ip) ? ip.toLowerCase() : "unknown");
}

/**
 * Counts one registration attempt and throws 429 (with Retry-After) once the
 * limit is reached. Without the binding, registration is refused (503) rather
 * than left unlimited.
 */
export async function enforceRegistrationLimit(limiter: RateLimit | null | undefined, headers: Headers | undefined): Promise<void> {
  if (!limiter) {
    throw new APIError("SERVICE_UNAVAILABLE", {
      error: "temporarily_unavailable",
      error_description: "Client registration is not available right now.",
    });
  }
  const { success } = await limiter.limit({ key: registrationKey(headers) });
  if (!success) {
    throw new APIError(
      "TOO_MANY_REQUESTS",
      {
        error: "too_many_requests",
        error_description: "Too many client registrations from this address. Try again later.",
      },
      {
        "retry-after": String(REGISTRATION_PERIOD_SECONDS),
        "cache-control": "no-store",
      },
    );
  }
}
