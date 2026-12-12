// The built widgets (npm run build:widgets, which npm test runs first): every
// widget folder has a bundle, each fits the size budget, and none loads code
// or styles from the internet, which a widget's sandboxed iframe would block.
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { WIDGET_BUNDLES } from "../../src/mcp/widgets/bundles.generated";

// react-dom, the MCP SDK v2 client and zod come to about 450 KB raw (128 KB
// gzipped) and every widget carries them, so these budgets leave room for a
// widget's own code but catch one that pulls in a heavy library.
const BUDGET_BYTES = 512 * 1024;
const GZIP_BUDGET_BYTES = 160 * 1024;

const widgetFolders = readdirSync(join(import.meta.dirname, "../../widgets/src"), { withFileTypes: true })
  .filter((e) => e.isDirectory() && e.name !== "shared")
  .map((e) => e.name)
  .sort();

describe("widget bundles", () => {
  it("has one bundle for every widget folder", () => {
    expect(widgetFolders.length).toBeGreaterThan(0);
    expect(Object.keys(WIDGET_BUNDLES).sort()).toEqual(widgetFolders);
  });

  for (const name of widgetFolders) {
    describe(name, () => {
      const bundle = WIDGET_BUNDLES[name];

      it("is a complete HTML document whose recorded size is right", () => {
        expect(bundle).toBeDefined();
        expect(bundle!.html.startsWith("<!doctype html>")).toBe(true);
        expect(bundle!.bytes).toBe(Buffer.byteLength(bundle!.html, "utf8"));
      });

      it(`is under the ${BUDGET_BYTES / 1024} KB budget`, () => {
        expect(bundle!.bytes).toBeLessThan(BUDGET_BYTES);
      });

      it(`is under ${GZIP_BUDGET_BYTES / 1024} KB gzipped`, () => {
        expect(gzipSync(bundle!.html).byteLength).toBeLessThan(GZIP_BUDGET_BYTES);
      });

      it("loads no script or stylesheet from an http or https URL", () => {
        const html = bundle!.html;
        expect(html).not.toMatch(/<script\b[^>]*\bsrc\s*=\s*["']?\s*(?:https?:)?\/\//i);
        expect(html).not.toMatch(/<link\b[^>]*\bhref\s*=\s*["']?\s*(?:https?:)?\/\//i);
        // Everything is inline: no script or link points at a separate file at all.
        expect(html).not.toMatch(/<script\b[^>]*\bsrc\s*=/i);
        expect(html).not.toMatch(/<link\b[^>]*\brel\s*=\s*["']?(?:stylesheet|modulepreload)/i);
      });
    });
  }
});
