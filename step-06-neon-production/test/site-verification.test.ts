import { describe, expect, it } from "vitest";
// The exact file Google gave for Search Console verification, byte for byte.
import googleFile from "../google9e254827f1db6f67.html?raw";
import { get } from "./helpers";

describe("Google Search Console verification file", () => {
  it("is served publicly at its exact path, unchanged", async () => {
    // get() sends no cookie and no token, and does not follow redirects.
    const response = await get("/google9e254827f1db6f67.html");
    expect(response.status).toBe(200);
    expect(response.headers.get("Location")).toBeNull();
    expect(response.headers.get("Content-Type")).toMatch(/^text\/html/);
    const body = await response.text();
    expect(googleFile).toBe("google-site-verification: google9e254827f1db6f67.html");
    expect(body).toBe(googleFile);
  });

  it("is only that one path", async () => {
    for (const path of ["/google9e254827f1db6f67", "/google9e254827f1db6f67.html/", "/GOOGLE9e254827f1db6f67.html"]) {
      expect((await get(path)).status, path).toBe(404);
    }
  });
});
