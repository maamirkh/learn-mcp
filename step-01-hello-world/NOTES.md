# Step 01 notes

**Live MCP URL:** https://learn-mcp-step-01.step01.workers.dev/mcp

A minimal remote MCP server for Stockroom on Cloudflare Workers, served over Streamable HTTP at `/mcp` with Cloudflare's stateless `createMcpHandler` and MCP SDK v2. It has two read-only tools:

- `greet` takes a required `name` and replies "Hello, {name}! Welcome to Stockroom."
- `get_time` takes an optional IANA `timezone` (UTC if left out) and returns the current time. An unknown zone returns a clear error the model can correct.

## Files

- `src/index.ts` creates the handler once at module level. Its factory builds a new `McpServer` for every request, so no request data is kept between calls. Any path other than `/mcp` returns 404.
- `src/tools.ts` registers the two tools with Zod input and output schemas.
- `test/stateless.test.ts` lists the tools and sends 20 concurrent `greet` calls, checking that each reply carries its own name.

## Run locally

Run these from this folder:

```powershell
npm install
npm run dev
```

The server listens on `http://localhost:8787/mcp`. To inspect it, run `npx @modelcontextprotocol/inspector`, choose **Streamable HTTP**, enter that URL and click **Connect**.

## Test

```powershell
npm test
npm run typecheck
```

`npm test` runs the tests inside the Workers runtime through `@cloudflare/vitest-plugin`. `npm run typecheck` regenerates `worker-configuration.d.ts` with `wrangler types` and then runs `tsc` (type-check only).

## Deploy

```powershell
npx wrangler login
npm run deploy
```

This publishes the Worker `learn-mcp-step-01` to my workers.dev subdomain. The MCP URL is the printed address plus `/mcp`. The server has no auth yet, so anyone with the URL can call these two read-only tools. `npx wrangler delete` takes it down.

## Things I learned

- Under the 2026-07-28 spec there is no `initialize` handshake. Each request carries the protocol version and client info in `params._meta`, and the `Mcp-Method` and `Mcp-Name` headers must match the body, or the server answers 400.
- A single `McpServer` at module level would be shared by overlapping requests in the same isolate, so replies could mix. Building one per request keeps them apart, and anything that must last belongs in a store (KV, D1, Neon or a Durable Object), not in memory.
