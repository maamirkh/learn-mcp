// The signed invitation link that invite_member hands the inviting admin.
//
// The link carries one value, `invite=<invitationId>.<signature>`. The
// signature is an HMAC of the invitation ID with a key derived from the
// Worker's auth secret, so a link cannot be made or changed without that
// secret. The same signed value is carried through sign-in and sign-up, so
// that after either one the browser comes back to this invitation and
// nowhere else, instead of the "create your company" step.
//
// The link names no company and no email. Which company the person joins,
// with which role, and which email may accept are read from the invitation
// row in D1, and Better Auth checks again when the invitation is accepted:
// still pending, not expired, and for the signed-in user's own email.
const INVITATION_ID = /^[A-Za-z0-9_-]{1,128}$/;
const TOKEN_SHAPE = /^([A-Za-z0-9_-]{1,128})\.([A-Za-z0-9_-]{43})$/;
const enc = new TextEncoder();

async function linkKey(secret: string): Promise<CryptoKey> {
  // A key for this purpose only, so it can't stand in for any other signature.
  const base = await crypto.subtle.importKey("raw", enc.encode(secret), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: enc.encode("stockroom-step-07"), info: enc.encode("invitation-link-v1") },
    base,
    { name: "HMAC", hash: "SHA-256", length: 256 },
    false,
    ["sign", "verify"],
  );
}

const b64url = (buf: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromB64url = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "="), (c) => c.charCodeAt(0));

/** The signed `invite` value for an invitation ID. */
export async function signInvitation(secret: string, invitationId: string): Promise<string> {
  if (!INVITATION_ID.test(invitationId)) throw new Error("Not an invitation ID.");
  const sig = await crypto.subtle.sign("HMAC", await linkKey(secret), enc.encode(`invitation:${invitationId}`));
  return `${invitationId}.${b64url(sig)}`;
}

/** The invitation ID in a signed `invite` value, or null if it is malformed or the signature is wrong. */
export async function verifyInvitation(secret: string, token: string | null | undefined): Promise<string | null> {
  const m = TOKEN_SHAPE.exec(token ?? "");
  if (!m) return null;
  try {
    // Only the one canonical spelling of the signature: the last base64url
    // character has two unused bits, so other spellings of the same bytes
    // would otherwise verify too. Not a forgery, but one link, one value.
    if (b64url(fromB64url(m[2]!).buffer as ArrayBuffer) !== m[2]) return null;
    const ok = await crypto.subtle.verify("HMAC", await linkKey(secret), fromB64url(m[2]!), enc.encode(`invitation:${m[1]}`));
    return ok ? m[1]! : null;
  } catch {
    return null;
  }
}

/** The page path for a signed `invite` value. */
export const invitationPath = (token: string) => `/accept-invitation?invite=${encodeURIComponent(token)}`;
