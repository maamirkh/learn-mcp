import { describe, expect, it } from "vitest";
// The exact file Google gave for Search Console verification, as downloaded
// (the browser added " (1)" to its name). Google fetches it at /google9e254827f1db6f67.html.
import googleFile from "../google9e254827f1db6f67 (1).html?raw";
import { get } from "./helpers";

describe("Google Search Console verification file", () => {
  it("is served publicly at its exact path, byte for byte", async () => {
    // get() sends no cookie and no token, and does not follow redirects.
    const response = await get("/google9e254827f1db6f67.html");
    expect(response.status).toBe(200);
    expect(response.headers.get("Location")).toBeNull();
    expect(response.headers.get("Content-Type")).toMatch(/^text\/html/);
    const body = new Uint8Array(await response.arrayBuffer());
    expect(googleFile).toBe("google-site-verification: google9e254827f1db6f67.html");
    expect(body).toEqual(new TextEncoder().encode(googleFile));
  });

  it("is only that one path", async () => {
    for (const path of [
      "/google9e254827f1db6f67",
      "/google9e254827f1db6f67.html/",
      "/GOOGLE9e254827f1db6f67.html",
      "/google9e254827f1db6f67.htm",
      "/google9e254827f1db6f67%20(1).html",
      "/static/google9e254827f1db6f67.html",
    ]) {
      const response = await get(path);
      expect(response.status, path).toBe(404);
      expect(await response.text(), path).not.toContain("google-site-verification");
    }
  });
});
