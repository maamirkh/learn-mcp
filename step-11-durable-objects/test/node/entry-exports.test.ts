// Runs in Node, not in the Workers runtime. workerd treats every named export
// of the entry module as a handler and refuses to start if one is a plain
// value, and the in-runtime tests do not notice that. Importing the module
// inside the Workers test isolate to list its exports was slow and unreliable
// (it reloads the whole MCP SDK through Vite), so this reads the exports
// statically instead: esbuild bundles only src/ (packages stay external) and
// reports the entry point's export names without running any code.
import { build } from "esbuild";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const entry = resolve(import.meta.dirname, "../../src/index.ts");

// Named exports the Worker is allowed to have. Later steps add Durable Object
// and Workflow classes here, by name, when they export them.
const ALLOWED_EXPORTS = ["default", "UserState"];

describe("worker entry module", () => {
  it("exports only allowed handlers", async () => {
    const result = await build({
      entryPoints: [entry],
      bundle: true,
      write: false,
      format: "esm",
      platform: "neutral",
      packages: "external",
      external: ["cloudflare:*"],
      metafile: true,
      outdir: "unused", // required with metafile; nothing is written
      logLevel: "silent",
    });
    const output = Object.values(result.metafile.outputs).find((o) => o.entryPoint !== undefined);
    expect(output?.exports.sort()).toEqual([...ALLOWED_EXPORTS].sort());
  });
});
