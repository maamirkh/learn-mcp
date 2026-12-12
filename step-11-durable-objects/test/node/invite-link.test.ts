// The signed invitation link (src/auth/invite-link.ts): only a value made
// with the Worker's secret, for exactly this invitation ID, is accepted.
import { describe, expect, it } from "vitest";
import { invitationPath, signInvitation, verifyInvitation } from "../../src/auth/invite-link";

const SECRET = "local-test-secret-for-invitation-links-0123456789";

describe("signed invitation links", () => {
  it("round-trips an invitation ID", async () => {
    const token = await signInvitation(SECRET, "inv_ABC-123");
    expect(token.startsWith("inv_ABC-123.")).toBe(true);
    expect(await verifyInvitation(SECRET, token)).toBe("inv_ABC-123");
    expect(invitationPath(token)).toBe(`/accept-invitation?invite=${encodeURIComponent(token)}`);
  });

  it("refuses another secret, another ID, an altered signature and malformed values", async () => {
    const token = await signInvitation(SECRET, "inv1");
    const [, sig] = token.split(".");
    const other = await signInvitation(SECRET, "inv2");
    expect(await verifyInvitation("another-secret-another-secret-another", token)).toBeNull();
    expect(await verifyInvitation(SECRET, `inv2.${sig}`)).toBeNull();
    expect(await verifyInvitation(SECRET, `inv1.${other.split(".")[1]}`)).toBeNull();
    expect(await verifyInvitation(SECRET, `inv1.${sig!.slice(0, -1)}${sig!.endsWith("A") ? "B" : "A"}`)).toBeNull();
    // The same signature bytes spelled differently (the last character's unused bits) are refused too.
    const last = sig!.at(-1)!;
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const twin = alphabet[alphabet.indexOf(last) ^ 1]!;
    expect(await verifyInvitation(SECRET, `inv1.${sig!.slice(0, -1)}${twin}`)).toBeNull();
    for (const bad of ["", "inv1", "inv1.", ".abc", "inv 1.abc", `${token}.x`, null, undefined]) {
      expect(await verifyInvitation(SECRET, bad)).toBeNull();
    }
  });

  it("will not sign something that is not an invitation ID", async () => {
    await expect(signInvitation(SECRET, "a.b")).rejects.toThrow();
  });
});
