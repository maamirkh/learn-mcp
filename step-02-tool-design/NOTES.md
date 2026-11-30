# Step 02 notes

**Live MCP URL:** https://learn-mcp-step-02.step01.workers.dev/mcp

The server has no auth yet (that comes in step 04), so anyone with the URL can read, create and delete notes. Use dummy notes only.

Stockroom's account notes, as four well-designed MCP tools on Cloudflare Workers. The notes are stored in Workers KV (binding `NOTES`), never in the Worker's memory, because Cloudflare runs many copies of the Worker and can stop any of them at any time.

- `list_notes` returns one page of note summaries (`limit` 1 to 50, default 20, plus a `nextCursor`). The order isn't meaningful.
- `get_note` returns one note in full by its UUID.
- `create_note` saves a note with a title, a body and a category (`call`, `meeting`, `follow_up`, `price_request` or `other`) and returns its new id.
- `delete_note` permanently deletes one note by its UUID.

## Files

- `src/index.ts` creates the handler once at module level and builds a new `McpServer` (`stockroom-notes`) for every request.
- `src/notes.ts` holds the Zod schemas (with error messages that say how to fix a bad call) and the KV helpers. Each note is stored under `note:<uuid>`, with its summary as KV metadata so listing takes one KV call.
- `src/tools.ts` registers the four tools with descriptions, input and output schemas, annotations and recoverable errors.
- `src/bad-tool.ts` is a deliberately badly designed tool, kept only for the comparison below. It is never registered.
- `test/stateless.test.ts` checks the tool list, the output schemas and annotations, 20 concurrent creates, a create-list-get-delete round trip, and the error messages.

## Run locally

```powershell
npm install
npm run dev
```

The server listens on `http://localhost:8787/mcp`, with a local KV simulator standing in for the real namespace. To inspect it, run `npx @modelcontextprotocol/inspector`, choose **Streamable HTTP**, enter that URL and click **Connect**.

## Test

```powershell
npm run typecheck
npm test
```

The tests run inside the Workers runtime against the local KV simulator, so they don't touch my Cloudflare account.

`compatibility_date` is `2026-11-28`, not the day this step was created (2026-11-30), because the pinned workerd runtime doesn't support that date yet.

## Bad tool vs. good tools

This compares one deliberately bad tool, `notes` in [`src/bad-tool.ts`](src/bad-tool.ts), with the four tools the server actually exposes in [`src/tools.ts`](src/tools.ts). Both use the same KV helpers in `src/notes.ts`, so the only difference is the design the model sees.

The model never reads the code. Before every call it sees only each tool's **name, title, description, input schema and annotations**, and after the call it sees only the **result**. Everything below follows from that.

### Side by side

| What the model sees | Bad: `notes` | Good: four notes tools |
| --- | --- | --- |
| Name | `notes`, which could mean anything | `list_notes`, `get_note`, `create_note`, `delete_note`: a verb and a noun, one action each |
| Description | None | When to use the tool, what it returns, and which sibling tool to use instead |
| Reads vs. writes | One tool, picked by a free-text `action` | Separate tools, so reading can never accidentally delete |
| `action` / choices | Any string: `"list"`, `"show all"`, `"remove"`… only four work | No `action` field. `category` is an enum of five values |
| `id` | Any string, optional even when needed | Required UUID, with a message pointing to `list_notes` if it's wrong |
| Title and body | Optional, no limits | Required, trimmed, 1 to 120 and 1 to 4,000 characters |
| Page size | Always up to 1,000 notes in one response | `limit` 1 to 50 (default 20) plus a `nextCursor` |
| Annotations | None, so hosts must treat every call as possibly destructive | Read tools `readOnlyHint: true`; `delete_note` `destructiveHint: true` |
| Result | A raw JSON string, or just `"ok"` | Short text plus `structuredContent` matching an `outputSchema`; `create_note` returns the new id |
| Errors | Throws `bad action` or a raw KV/JSON error | `isError: true` with a message saying what to do next |

### Why the good version gets called correctly more often

1. **The model can choose without guessing.** With no description, the model must infer from the word `notes` and five unexplained fields what the tool does and what `action` should be. It will try plausible values like `"show"` or `"remove"` that don't exist. Each good tool's name and description answer "is this the right tool?" before the call is made.
2. **The schema rules out wrong calls.** A tight schema means a wrong call fails before it does anything, with a message saying how to fix it. The bad schema accepts `{ "action": "create" }` with no title or body, or a category like `"visit"` that the rest of the app doesn't know, and stores bad data.
3. **One action per tool keeps writes safe.** Because `notes` mixes reads and deletes, no host can auto-approve it. A user is asked to confirm even a harmless list, or, worse, learns to click "allow" without reading. With separate tools, Claude and ChatGPT can run `list_notes` and `get_note` freely and ask before `delete_note`.
4. **Results support the next step.** `"ok"` after a create leaves the model unable to refer to the note it just made. The good tools return ids and typed data, so a follow-up like "now delete that note" works.
5. **Small, paged results fit in context.** Returning up to 1,000 notes at once wastes the model's context window and money. A page of 20 with a cursor keeps each call small.
6. **Errors become the next attempt.** A thrown `bad action` tells the model nothing. "The category must be one of: call, meeting, follow_up, price_request, other. Use 'other' if none fits." tells it exactly how to retry.

### Try it yourself

To see the difference, temporarily register the bad tool on the local server instead of the good ones (call `registerBadTool(server)` in `src/index.ts`), run `npm run dev`, connect the MCP Inspector to `http://localhost:8787/mcp`, and compare the tool list and what each call returns. Put it back before committing: the deployed server should only expose the good tools.
