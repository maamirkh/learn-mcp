// Confirmation codes for invite_member and remove_member (src/company/confirm.ts).
import { describe, expect, it } from "vitest";
import { checkConfirmation, CONFIRMATION_TTL_SECONDS, issueConfirmation } from "../../src/company/confirm";

const SECRET = "test-only-secret-not-for-any-deployed-worker";
const scope = ["remove_member", "org-a", "user-1", "member-9", "x@example.test"] as const;

describe("confirmation codes", () => {
  it("accepts the code only for exactly the same scope, before it expires", async () => {
    const now = Date.UTC(2026, 11, 5, 8, 0, 0);
    const { code, expiresAt } = await issueConfirmation(SECRET, scope, now);
    expect(new Date(expiresAt).getTime()).toBe(now + CONFIRMATION_TTL_SECONDS * 1000);
    expect(await checkConfirmation(SECRET, scope, code, now)).toBe(true);
    expect(await checkConfirmation(SECRET, scope, code, now + CONFIRMATION_TTL_SECONDS * 1000)).toBe(true);
    expect(await checkConfirmation(SECRET, scope, code, now + (CONFIRMATION_TTL_SECONDS + 1) * 1000)).toBe(false);
    for (let i = 0; i < scope.length; i++) {
      const changed = [...scope] as string[];
      changed[i] = `${changed[i]}x`;
      expect(await checkConfirmation(SECRET, changed as never, code, now), `field ${i}`).toBe(false);
    }
    expect(await checkConfirmation(`${SECRET}-other`, scope, code, now)).toBe(false);
  });

  it("refuses tampered or malformed codes, including a pushed-out expiry", async () => {
    const now = Date.now();
    const { code } = await issueConfirmation(SECRET, scope, now);
    const [exp, sig] = code.split(".");
    // A tamper that always changes the signature's bytes. (Replacing the last
    // character with a fixed "A" was a no-op whenever it already was "A",
    // which a canonical signature's last character is one time in 16.)
    const tampered = `${sig!.slice(0, -1)}${sig!.at(-1) === "A" ? "Q" : "A"}`;
    const flippedFirst = `${sig![0] === "A" ? "B" : "A"}${sig!.slice(1)}`;
    for (const bad of [`${Number(exp) + 60}.${sig}`, `${exp}.${tampered}`, `${exp}.${flippedFirst}`, "", "x", `${exp}`, `${exp}.${sig}.x`, `${code} `]) {
      expect(bad).not.toBe(code);
      expect(await checkConfirmation(SECRET, scope, bad, now), bad).toBe(false);
    }
  });

  it("accepts only the canonical spelling of the signature", async () => {
    // The last character of a 32-byte signature carries 4 data bits and 2
    // unused bits, so three other characters decode to the same bytes.
    const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    for (const now of [Date.now(), Date.UTC(2026, 11, 6), Date.UTC(2026, 11, 6, 0, 0, 7)]) {
      const { code } = await issueConfirmation(SECRET, scope, now);
      const [exp, sig] = code.split(".");
      const last = ALPHABET.indexOf(sig!.at(-1)!);
      expect(last % 4).toBe(0);
      expect(await checkConfirmation(SECRET, scope, code, now)).toBe(true);
      for (const d of [1, 2, 3]) {
        const twin = `${exp}.${sig!.slice(0, -1)}${ALPHABET[last + d]}`;
        expect(await checkConfirmation(SECRET, scope, twin, now), twin).toBe(false);
      }
    }
  });
});
