// Test-only bindings added in vitest.config.ts.
declare namespace Cloudflare {
  interface Env {
    TEST_MIGRATIONS: import("cloudflare:test").D1Migration[];
  }
}

// Vite's ?raw imports: a file's exact text, used by test/site-verification.test.ts.
declare module "*?raw" {
  const content: string;
  export default content;
}
