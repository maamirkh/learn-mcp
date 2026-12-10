// Confirmation codes for consequential membership changes (invite_member,
// remove_member).
//
// The first call of such a tool changes nothing: it describes the change and
// returns a short-lived code. The change happens only when the tool is called
// again with that code and exactly the same request. The code is an HMAC over
// the action, the company, the acting person, the target and an expiry, so it
// cannot be reused for another company, another person, another target or
// another action, and it cannot be made without the Worker's secret.
//
// This is a speed bump for the model, not proof a human agreed: the tool
// descriptions tell the client to show the summary to the user first, and the
// tools are annotated (destructiveHint) so clients can ask for approval.
// Stateless MCP requests cannot use elicitation, which needs the same
// connection to carry the user's answer back.

export const CONFIRMATION_TTL_SECONDS = 300;
const CODE_SHAPE = /^(\d{10})\.([A-Za-z0-9_-]{43})$/;
const enc = new TextEncoder();

async function hmacKey(secret: string): Promise<CryptoKey> {
  // A key for this purpose only, derived from the Worker's auth secret.
  const base = await crypto.subtle.importKey("raw", enc.encode(secret), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: enc.encode("stockroom-step-08"), info: enc.encode("mcp-confirmation-v1") },
    base,
    { name: "HMAC", hash: "SHA-256", length: 256 },
    false,
    ["sign", "verify"],
  );
}

const b64url = (buf: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromB64url = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "="), (c) => c.charCodeAt(0));

/** What a code is bound to. Every field must match when the code is used. */
export type ConfirmationScope = readonly [action: string, orgId: string, actingUserId: string, ...target: string[]];

const message = (scope: ConfirmationScope, exp: number) => enc.encode(JSON.stringify([...scope, exp]));

export async function issueConfirmation(secret: string, scope: ConfirmationScope, nowMs = Date.now()): Promise<{ code: string; expiresAt: string }> {
  const exp = Math.floor(nowMs / 1000) + CONFIRMATION_TTL_SECONDS;
  const sig = await crypto.subtle.sign("HMAC", await hmacKey(secret), message(scope, exp));
  return { code: `${exp}.${b64url(sig)}`, expiresAt: new Date(exp * 1000).toISOString() };
}

/** True only for an unexpired code made for exactly this scope. */
export async function checkConfirmation(secret: string, scope: ConfirmationScope, code: string, nowMs = Date.now()): Promise<boolean> {
  const m = CODE_SHAPE.exec(code);
  if (!m) return false;
  const exp = Number(m[1]);
  if (exp < Math.floor(nowMs / 1000) || exp > Math.floor(nowMs / 1000) + CONFIRMATION_TTL_SECONDS) return false;
  try {
    // Only the one canonical spelling of the signature: the last base64url
    // character carries two unused bits, so three other spellings of the
    // same bytes would otherwise verify too. Not a forgery, but one code,
    // one value (as in src/auth/invite-link.ts).
    if (b64url(fromB64url(m[2]!).buffer as ArrayBuffer) !== m[2]) return false;
    return await crypto.subtle.verify("HMAC", await hmacKey(secret), fromB64url(m[2]!), message(scope, exp));
  } catch {
    return false;
  }
}
