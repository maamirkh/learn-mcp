// Runs in Node. Builds the Worker the way `wrangler dev` and deploys do (one
// esbuild bundle) and starts it in a real local workerd, then checks it
// answers. The Workers Vitest project loads modules one by one, so a bundle
// that fails at startup (for example a module-order bug in a dependency) can
// pass every other test; this catches it. Nothing is deployed.
import { resolve } from "node:path";
import { unstable_startWorker } from "wrangler";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

type Worker = Awaited<ReturnType<typeof unstable_startWorker>>;
let worker: Worker | undefined;

describe("bundled worker", () => {
  // `worker.ready` resolves before the Worker can answer: Wrangler bundles
  // with esbuild and then starts workerd in the background, and the first
  // fetch waits for both. Measured in the Linux test container (3 runs):
  //   ready              0.17 to 0.23 s
  //   bundle done        0.43 to 0.71 s
  //   workerd started    1.06 to 1.47 s   (first request is answered ~0.04 s later)
  //   the /mcp request   0.04 to 0.06 s
  // On Windows, starting workerd (and the virus scan of a new bundle and
  // binary) is much slower, and that whole startup used to land inside the
  // test's 5-second limit. So setup waits here, under the hook's own limit,
  // until the bundled Worker has answered once; the test below then times
  // only the MCP call it checks.
  beforeAll(async () => {
    worker = await unstable_startWorker({
      config: resolve(import.meta.dirname, "../../wrangler.jsonc"),
      // Test-only placeholder values; no .dev.vars is read.
      envFiles: [],
      bindings: {
        BETTER_AUTH_SECRET: { type: "plain_text", value: "test-only-secret-not-for-any-deployed-worker" },
        BETTER_AUTH_URL: { type: "plain_text", value: "http://localhost" },
      },
      // remote: false starts no remote proxy session, so the Workers AI
      // binding (always remote) is simply absent: no network, no login.
      dev: { remote: false, server: { port: 0 }, inspector: false, watch: false, logLevel: "error" },
    });
    await worker.ready;
    // If bundling or startup fails, Wrangler reports it as an event and the
    // first fetch would wait forever; fail at once with the reason instead.
    const started = worker;
    const failed = new Promise<never>((_, reject) => {
      for (const event of ["error", "buildFailed", "runtimeError"]) {
        started.raw.once(event, (e: unknown) => reject(new Error(`The bundled Worker did not start (${event}): ${e instanceof Error ? e.message : JSON.stringify(e)}`)));
      }
    });
    failed.catch(() => {});
    // Waits for bundling and workerd startup. A public, read-only route that
    // touches no database, so only startup is being waited for.
    const warm = await Promise.race([started.fetch("http://localhost/.well-known/oauth-protected-resource/mcp"), failed]);
    expect(warm.status).toBe(200);
    await warm.body?.cancel();
  }, 120_000);

  afterAll(async () => {
    await worker?.dispose();
  });

  it("starts and challenges an unauthenticated MCP call", async () => {
    const res = await worker!.fetch("http://localhost/mcp", {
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
