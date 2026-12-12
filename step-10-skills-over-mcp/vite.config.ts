// Used by the Cloudflare CLI: `cf dev`, `cf build` and `cf deploy` bundle the
// Worker with Vite and Cloudflare's plugin, which reads cloudflare.config.ts.
// The widgets have their own build (scripts/build-widgets.mjs), and the tests
// use vitest.config.ts.
import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [cloudflare()],
  // Vite's default port is 5173. Keep 8787, because BETTER_AUTH_URL in
  // .dev.vars names it, and stop rather than move to another port if it's taken.
  server: { port: 8787, strictPort: true },
});
