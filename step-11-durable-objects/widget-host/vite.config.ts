// The local widget test host (npm run widgets:host). Dev only, localhost
// only: it serves this folder and reads the built bundles in ../dist/widgets.
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

const here = fileURLToPath(new URL(".", import.meta.url));

export default defineConfig({
  root: here,
  server: {
    host: "127.0.0.1",
    port: 5180,
    strictPort: true,
    // The host imports ../dist/widgets/*.html, one folder up.
    fs: { allow: [fileURLToPath(new URL("..", import.meta.url))] },
  },
});
