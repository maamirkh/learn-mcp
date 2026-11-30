# Step 03 notes

Live `/mcp` URL: https://learn-mcp-step-03.step01.workers.dev/mcp

## Notes as resources

Each note is published as a resource through one resource template, `note://{id}`. `resources/list` shows every note (capped at 100 so the response stays small), and `resources/read` returns the note as markdown. A missing or malformed note URI returns error `-32602`, as the spec requires, never empty contents. Lists and reads are sent with `cacheScope: "private"` and `ttlMs: 0`, because notes change often and become per-user in step 4.

## Why the list-changed notification only reaches some clients

`create_note` and `delete_note` call `handler.notify.resourcesChanged()` after a successful write. Under the 2026-07-28 spec there are no protocol sessions, so a server can't push a message to "the client" in general. It can only send to a client that has opened a `subscriptions/listen` stream and asked for resource list changes. The handler's notifier publishes to an in-memory event bus inside one Worker copy, so the notice reaches only listen streams held open on that same copy, not a stream another Cloudflare copy is serving, and not a client that isn't listening at all.

That is fine for this step. The notification is a hint, not the data: any client that misses it still gets the current list the next time it calls `resources/list`, which reads KV fresh every time (nothing is cached). Delivering notices across every Worker copy needs shared, long-lived state, which steps 11 and 15 add with Durable Objects and Events.

## summarize_notes takes a category, not a tag

The bootcamp's prompt suggests an optional `tag` argument, but these notes have no tags. Each note has exactly one **category** from a fixed list (`call`, `meeting`, `follow_up`, `price_request`, `other`), which `create_note` already checks. So `summarize_notes` takes an optional `category` argument with the same values. The name matches the field the model sees in `list_notes` and `get_note`, a value outside the list is rejected instead of silently matching nothing, and we don't need a second, free-form labelling system that the tools would then have to support.

## The summarize_notes prompt

`summarize_notes` returns one user message and reads no notes itself. The message tells the model to page through `list_notes` until `nextCursor` is null, keep the notes in the chosen category (or all of them), read each note with `get_note` or its `note://<id>` resource (reusing any notes the user already attached), and then write a summary that ends with the follow-ups and customer promises. A category outside the list, or an unknown prompt name, is refused with error `-32602`.

## Why MCP prompts are rarely used today, and how skills differ

Prompts are still in the 2026-07-28 spec and not deprecated, but few servers ship them, for three reasons:

- **The user has to find and pick them.** A prompt only runs when a person opens the client's prompt menu (a slash or "+" menu), finds it and fills in its arguments. Most users never look there, and the model can't start a prompt on its own when it would help.
- **Clients show them differently, or not at all.** Each host decides whether and how to surface prompts, so the same prompt may be a slash command in one client, a menu item in another and invisible in a third. A feature you can't rely on across clients is hard to sell to a client.
- **They do little a user couldn't type.** A prompt is a canned message. Once it is sent it is just text in the chat, with nothing that loads more detail later or carries the procedure into the next request.

A **skill served over MCP** (step 10) is the modern way to ship reusable know-how such as "how to summarize Stockroom notes":

| | MCP prompt | Skill served over MCP |
|---|---|---|
| **Who picks it** | The user, from a menu | The model, when a request matches the skill's description (the user can also ask for it) |
| **When it loads** | All at once, the moment the user picks it | In stages: only the skill's name and description are listed up front, and the model reads the full instructions (a `skill://` resource, through `resources/read`) only when a task needs them |
| **Across clients** | Depends on each client having a prompt menu | Built on resources and read by the model when it needs them, so it needs no special menu and works the same wherever the client supports the extension |

So a skill is used when it is relevant, without the user knowing it exists, and it costs little context until then. That is why this step keeps prompts to one small example, and step 10 moves reusable procedures into skills. (Client support for the Skills over MCP extension is still rolling out; step 10 notes the current status.)

## What we saw in each client

We tested the deployed server (the URL above) with dummy notes only.

| Client | Tools | `note://` resources | `summarize_notes` prompt |
|---|---|---|---|
| **Claude (claude.ai)** | Used `get_note` to read the note | Did **not** attach the note as a resource; it read it with `get_note` instead | Ran |
| **MCP Inspector** | (not the focus of this test) | Listed the resources and read a note | Returned the prompt template |
| **ChatGPT** (custom MCP server) | Used `list_notes` and `get_note` | Not exposed | Not exposed |

**Client support varies.** Both chat clients reached the notes through the tools, because tools are the primitive every client supports. Resources and prompts depend on each host's UI: Claude showed and ran the prompt but read the note through a tool rather than attaching the resource, ChatGPT showed neither, and only the MCP Inspector exercised the full resource flow (`resources/list` and `resources/read`) and the prompt template (`prompts/get`). This is why the server keeps `list_notes` and `get_note` alongside the `note://` resources, and why the prompt tells the model it may use either the tools or the resources. The Inspector screenshots show the resource and prompt working where a chat client doesn't expose them.

## list_notes.nextCursor uses a portable schema

Zod turns `z.string().nullable()` into `type: ["string", "null"]`, which is valid JSON Schema but which some clients warn about. `list_notes` now advertises `nextCursor` as `anyOf: [{"type":"string"},{"type":"null"}]`, a form clients understand everywhere. It is still required, and the last page still returns `nextCursor: null`. The tests check both, and both were verified on the live endpoint after deploying: `tools/list` showed the `anyOf` schema with no `type` array anywhere, and following `list_notes` to its final page returned `nextCursor: null`.

## Tool, resource or prompt? A review of the whole server

The rule I used: the **model** controls tools, the **app or user** controls resources, and the **user** controls prompts. So anything that changes data, or that the model must be able to reach on its own mid-task, is a tool. Read-only data a person may want to attach on purpose is a resource. A task a person starts on purpose is a prompt.

| Feature | Primitive | Why |
|---|---|---|
| `list_notes` | Tool (read-only) | The model needs it on its own to find a note's id, check before creating a duplicate, and page with a cursor it chooses. Most clients don't let the model read resources by itself, so the read path must also exist as a tool. |
| `get_note` | Tool (read-only) | Same reason: the model fetches a note when a question needs it, with an id it picked. It overlaps the `note://` resource on purpose, so the same data works whether the model or the user is in control. |
| `create_note` | Tool | It writes data. Side effects are never a resource or a prompt (`resources/read` and `prompts/get` must not change anything). Marked not destructive and not idempotent. |
| `delete_note` | Tool | It removes data for good, so it is a tool marked `destructiveHint: true`, which lets hosts ask the user first. |
| `note://{id}` | Resource template (with a list) | A note is read-only reference data with a stable address that a rep wants to attach to a chat about an account. That is the user's choice, not the model's, which is exactly what a resource is for. Sent with `cacheScope: "private"`. |
| Resource list-changed notice | Notification (part of resources) | Not a primitive of its own. It tells listening clients to refresh the resource list after `create_note` or `delete_note`. |
| `summarize_notes` | Prompt | A manager starts "summarize the notes" on purpose and chooses the category. It only builds a message and tells the model which tools and resources to use. |

### What I suggest moving or changing

1. **Move `summarize_notes` into a skill in step 10.** It is a procedure (how to gather and summarize notes), and a skill lets the model use it whenever someone asks for a summary, in any client, instead of only when a user finds it in a prompt menu. Keep the prompt until then as this step's example.
2. **Delete `src/bad-tool.ts` from step 03 (done).** It came over in the copy from step 02, is never registered, and its comment points to a "Bad tool vs. good tools" section that lives in step 02's NOTES.md, not this one. Step 02 keeps it as the comparison.
3. **Give `list_notes` an optional `category` filter.** Today the prompt has to tell the model to page through every note and filter them itself. The category is already in each key's KV metadata, so the tool could filter while it lists, saving tool calls and context. This would stay a tool change, not a move.
4. **Link the two read paths.** `list_notes` and `get_note` could include each note's `note://<id>` URI (or a `resource_link`), so the model can point the user to the resource to attach, and the same note has one address everywhere.
5. **Nothing should move from tools to resources.** `list_notes` and `get_note` look like resources, but removing them would leave the model unable to read notes on its own in most clients.

For step 4: once notes belong to a user, the resource list and reads must be filtered by the signed-in user exactly like the tools, and the `private` cache scope set here already keeps one user's list out of shared caches.
