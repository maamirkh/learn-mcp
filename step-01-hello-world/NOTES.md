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

## Practice questions

Practice: 1 B, 2 D, 3 A, 4 A, 5 A, 6 C, 7 B, 8 D, 9 B, 10 C, 11 D, 12 C, 13 A, 14 A, 15 B

Score: 13 out of 15.

| Question | My answer | Right answer | Domain | What to read |
| --- | --- | --- | --- | --- |
| 4 | A | C | Domain 8, Tools and MCP (8.2 MCP Server Development and Integration) | [17.4 What if a different copy answers the next call?](https://agentfactory.panaversity.org/building-ai-workers/connectors-and-mcp/stateless-servers/) |
| 15 | B | D | Domain 8, Tools and MCP (8.2 MCP Server Development and Integration) | [Field guide F8, The protocol in detail](https://agentfactory.panaversity.org/building-ai-workers/connectors-and-mcp/field-guide-connectors/#f8-the-protocol-in-detail) |

Both misses are about the same idea: the 2026-07-28 spec removed protocol sessions, the `initialize` handshake and the `Mcp-Session-Id` header. The server keeps no session, each request carries its own protocol version and client capabilities in `_meta`, and a client learns what the server supports with `server/discover`.

## Reflection

- **What I learned:** I learned how tools are built and how the model knows which tool to use, and whether to use one tool or more than one. That only works when the tool description and schema are right, because the model reads the description and schema and then decides.
- **What was hard and how I got past it:** Understanding the workflow of a tool was a bit hard, but with practice my understanding will get better.
- **What I will learn next:** There is still a lot more to learn. This is only the start of the journey.
