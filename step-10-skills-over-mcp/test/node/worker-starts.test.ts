// Runs in Node. Makes the same bundle `cf deploy` uploads (with `cf build`,
// which runs Vite and vite.config.ts), starts that built Worker in a real
// local workerd, then checks it answers. The Workers Vitest project loads
// modules one by one, so a bundle that fails at startup (for example a
// module-order bug in a dependency) can pass every other test; this catches
// it. Nothing is deployed.
//
// The built Worker is started with Vite's preview and Cloudflare's plugin,
// which read the build output in .cloudflare/output.
import { cloudflare } from "@cloudflare/vite-plugin";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { preview, type PreviewServer } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const STEP_DIR = join(import.meta.dirname, "..", "..");
let server: PreviewServer | undefined;
let envDir: string | undefined;
let origin: string;

/** Runs `cf build` as a person would: without Vitest's own NODE_ENV=test, which Vite would build into the bundle. */
async function cfBuild(): Promise<void> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== "NODE_ENV" && !k.startsWith("VITE")));
  // Through Node, not npx: on Windows npx is a .cmd file, which needs a shell.
  await promisify(execFile)(process.execPath, [join(STEP_DIR, "node_modules", "cf", "bin", "cf"), "build"], { cwd: STEP_DIR, env }).catch(
    (e: { stdout?: string; stderr?: string }) => {
      throw new Error(`cf build failed:\n${e.stdout ?? ""}\n${e.stderr ?? ""}`);
    },
  );
}

describe("built worker", () => {
  // Building and starting workerd are slow on Windows, so both happen here,
  // under the hook's own limit, and setup waits until the Worker has answered
  // once. The test below then times only the MCP call it checks.
  beforeAll(async () => {
    await cfBuild();
    // Test-only placeholder values, in a folder of their own, so the preview
    // never reads this step's .dev.vars.
    envDir = await mkdtemp(join(tmpdir(), "learn-mcp-step-10-"));
    await writeFile(join(envDir, ".dev.vars"), "BETTER_AUTH_SECRET=test-only-secret-not-for-any-deployed-worker\nBETTER_AUTH_URL=http://localhost\n");
    server = await preview({
      root: STEP_DIR,
      configFile: false,
      envDir,
      logLevel: "error",
      // remoteBindings: false leaves out the Workers AI binding (always
      // remote): no network, no login. persistState: false keeps the local
      // D1 and KV in memory.
      plugins: [cloudflare({ remoteBindings: false, persistState: false, inspectorPort: false })],
      preview: { port: 0, host: "127.0.0.1" },
    });
    origin = `http://127.0.0.1:${(server.httpServer.address() as AddressInfo).port}`;
    // A public, read-only route that touches no database, so only startup is
    // being waited for. The time limit turns a Worker that never starts into
    // a failure here.
    const warm = await fetch(`${origin}/.well-known/oauth-protected-resource/mcp`, { signal: AbortSignal.timeout(60_000) });
    expect(warm.status, await warm.text()).toBe(200);
  }, 180_000);

  afterAll(async () => {
    // Closing can fail when the Worker never started; remove the folder anyway.
    try {
      await server?.close();
    } finally {
      if (envDir) await rm(envDir, { recursive: true, force: true });
    }
  });

  it("starts and challenges an unauthenticated MCP call", async () => {
    const res = await fetch(`${origin}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "ping", arguments: {} } }),
    });
    // A running Worker answers 401 with the OAuth challenge; a Worker that
    // failed to start would not answer at all.
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain("resource_metadata=");
  });
});
