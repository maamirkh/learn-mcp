import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { BASE, signUpAndConnect } from "./helpers";

// These tests run in the Workers runtime against a local KV simulator and a
// local D1 database, so they never touch your Cloudflare account.

// /mcp needs an access token from step 4 on. One test user signs up through
// the real OAuth flow before the tests run, and every request carries their token.
let accessToken = "";
beforeAll(async () => {
  accessToken = (await signUpAndConnect("Notes")).accessToken;
});

// Under the 2026-07-28 spec there is no initialize handshake: every request
// carries the protocol version and client details in params._meta, and the
// HTTP headers name the method (and tool) so they can be checked against the body.
const PROTOCOL_VERSION = "2026-07-28";

function mcpRequest(id: number, method: string, params: Record<string, unknown>, name?: string) {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": PROTOCOL_VERSION,
    "Mcp-Method": method,
    Authorization: `Bearer ${accessToken}`,
    // A real client always sends Host; the MCP handler rejects requests without it.
    Host: new URL(BASE).host,
  };
  if (name) headers["Mcp-Name"] = name;
  return new Request(`${BASE}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": { name: "stateless-test", version: "1.0.0" },
        },
      },
    }),
  });
}

type ToolResult = {
  isError?: boolean;
  content: { type: string; text: string }[];
  structuredContent?: Record<string, unknown>;
};

// Calls one tool and returns its result.
async function callTool(id: number, tool: string, args: Record<string, unknown>): Promise<ToolResult> {
  const res = await exports.default.fetch(
    mcpRequest(id, "tools/call", { name: tool, arguments: args }, tool),
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as { id: number; result: ToolResult };
  expect(body.id).toBe(id);
  return body.result;
}

describe("notes MCP server", () => {
  it("lists the four notes tools, get_my_access and list_company_members", async () => {
    const res = await exports.default.fetch(mcpRequest(1, "tools/list", {}));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { result: { tools: { name: string }[] } };
    expect(body.result.tools.map((t) => t.name).sort()).toEqual([
      "create_note",
      "delete_note",
      "get_my_access",
      "get_note",
      "list_company_members",
      "list_notes",
    ]);
  });

  it("declares an output schema and the right annotations on every tool", async () => {
    const res = await exports.default.fetch(mcpRequest(1, "tools/list", {}));
    const body = (await res.json()) as {
      result: {
        tools: {
          name: string;
          outputSchema?: object;
          annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
        }[];
      };
    };
    const byName = Object.fromEntries(body.result.tools.map((t) => [t.name, t]));

    for (const tool of body.result.tools) {
      expect(tool.outputSchema, `${tool.name} outputSchema`).toBeDefined();
    }
    // Hosts may run read tools without asking, and must confirm destructive ones.
    expect(byName.list_notes.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(byName.get_note.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(byName.create_note.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(byName.delete_note.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
  });

  it("keeps 20 concurrent create_note calls apart", async () => {
    const titles = Array.from({ length: 20 }, (_, i) => `Call with customer ${i + 1}`);

    // Fire all 20 requests at once, so they overlap inside the same Worker.
    const created = await Promise.all(
      titles.map((title, i) =>
        callTool(i + 1, "create_note", { title, body: `Notes for ${title}.`, category: "call" }),
      ),
    );

    const ids = created.map((result, i) => {
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent?.title).toBe(titles[i]);
      return result.structuredContent?.id as string;
    });
    // Every note got its own id.
    expect(new Set(ids).size).toBe(20);

    // Reading each note back from KV returns that note, not another caller's.
    for (const [i, id] of ids.entries()) {
      const note = await callTool(100 + i, "get_note", { id });
      expect(note.structuredContent?.title).toBe(titles[i]);
    }
  });

  it("creates, lists, reads and deletes a note", async () => {
    const created = await callTool(1, "create_note", {
      title: "Ali at Karachi Foods",
      body: "Wants a price list on Friday.",
      category: "price_request",
    });
    const id = created.structuredContent?.id as string;

    const listed = await callTool(2, "list_notes", { limit: 50 });
    const notes = listed.structuredContent?.notes as { id: string; title: string }[];
    expect(notes.some((n) => n.id === id && n.title === "Ali at Karachi Foods")).toBe(true);

    const read = await callTool(3, "get_note", { id });
    expect(read.structuredContent?.body).toBe("Wants a price list on Friday.");

    const deleted = await callTool(4, "delete_note", { id });
    expect(deleted.structuredContent).toEqual({ id, deleted: true });

    // Once deleted, the note is gone and the error tells the model what to do next.
    const missing = await callTool(5, "get_note", { id });
    expect(missing.isError).toBe(true);
    expect(missing.content[0].text).toContain("list_notes");
  });

  // Every error is a tool result with isError: true and a next step, never a crash.
  it("returns recoverable errors the model can act on", async () => {
    const badCategory = await callTool(1, "create_note", {
      title: "Visit",
      body: "Met the buyer.",
      category: "visit",
    });
    expect(badCategory.isError).toBe(true);
    expect(badCategory.content[0].text).toContain("must be one of: call, meeting, follow_up, price_request, other");

    const longTitle = await callTool(2, "create_note", {
      title: "x".repeat(121),
      body: "Too long a title.",
      category: "other",
    });
    expect(longTitle.isError).toBe(true);
    expect(longTitle.content[0].text).toContain("longer than 120 characters");

    const badId = await callTool(3, "get_note", { id: "note-1" });
    expect(badId.isError).toBe(true);
    expect(badId.content[0].text).toContain("Call list_notes");

    const unknownId = await callTool(4, "delete_note", { id: crypto.randomUUID() });
    expect(unknownId.isError).toBe(true);
    expect(unknownId.content[0].text).toContain("No note has the id");
    // A bad list_notes cursor isn't tested here: the local KV simulator accepts
    // any cursor without throwing, so the storage-error path can't be triggered.
  });
});

// ----- Resources (step 03) -----

type JsonRpcResponse<T> = { id: number; result?: T; error?: { code: number; message: string; data?: unknown } };

// Like tools/call, resources/read and prompts/get also send the Mcp-Name header
// (the URI, or the prompt name), so the server can check it matches the body.
async function rpc<T>(id: number, method: string, params: Record<string, unknown>): Promise<JsonRpcResponse<T>> {
  const name =
    method === "resources/read"
      ? (params.uri as string)
      : method === "prompts/get"
        ? (params.name as string)
        : undefined;
  const res = await exports.default.fetch(mcpRequest(id, method, params, name));
  expect(res.status).toBe(200);
  return (await res.json()) as JsonRpcResponse<T>;
}

describe("notes as resources", () => {
  it("publishes the note://{id} template", async () => {
    const body = await rpc<{ resourceTemplates: { uriTemplate: string; mimeType?: string }[] }>(
      1,
      "resources/templates/list",
      {},
    );
    expect(body.result?.resourceTemplates).toEqual([
      expect.objectContaining({ uriTemplate: "note://{id}", mimeType: "text/markdown" }),
    ]);
  });

  it("lists a new note as a resource and reads its text", async () => {
    const created = await callTool(1, "create_note", {
      title: "Sana at Lahore Traders",
      body: "Asked for 200 cartons by next Monday.",
      category: "follow_up",
    });
    const id = created.structuredContent?.id as string;
    const uri = `note://${id}`;

    const listed = await rpc<{ resources: { uri: string; name: string; mimeType?: string }[]; cacheScope?: string }>(
      2,
      "resources/list",
      {},
    );
    expect(listed.result?.resources).toContainEqual(
      expect.objectContaining({ uri, name: "Sana at Lahore Traders", mimeType: "text/markdown" }),
    );
    expect(listed.result?.cacheScope).toBe("private");

    const read = await rpc<{ contents: { uri: string; mimeType?: string; text?: string }[]; cacheScope?: string }>(
      3,
      "resources/read",
      { uri },
    );
    expect(read.result?.contents).toHaveLength(1);
    expect(read.result?.contents[0]).toMatchObject({ uri, mimeType: "text/markdown" });
    expect(read.result?.contents[0].text).toContain("# Sana at Lahore Traders");
    expect(read.result?.contents[0].text).toContain("Category: follow_up");
    expect(read.result?.contents[0].text).toContain("Asked for 200 cartons by next Monday.");
    expect(read.result?.cacheScope).toBe("private");

    // Once deleted, the note leaves the resource list and reading it is an error.
    await callTool(4, "delete_note", { id });
    const after = await rpc<{ resources: { uri: string }[] }>(5, "resources/list", {});
    expect(after.result?.resources.some((r) => r.uri === uri)).toBe(false);
    const gone = await rpc(6, "resources/read", { uri });
    expect(gone.error?.code).toBe(-32602);
  });

  // The spec: a missing resource is an Invalid Params error, never empty contents.
  it("returns -32602 for an unknown or malformed note URI", async () => {
    const unknown = await rpc(1, "resources/read", { uri: `note://${crypto.randomUUID()}` });
    expect(unknown.result).toBeUndefined();
    expect(unknown.error?.code).toBe(-32602);

    const malformed = await rpc(2, "resources/read", { uri: "note://not-a-uuid" });
    expect(malformed.result).toBeUndefined();
    expect(malformed.error?.code).toBe(-32602);
  });
});

// ----- Prompt (step 03) -----

type PromptResult = { description?: string; messages: { role: string; content: { type: string; text: string } }[] };

describe("summarize_notes prompt", () => {
  it("lists summarize_notes with one optional category argument", async () => {
    const body = await rpc<{ prompts: { name: string; arguments?: { name: string; required?: boolean }[] }[] }>(
      1,
      "prompts/list",
      {},
    );
    expect(body.result?.prompts.map((p) => p.name)).toEqual(["summarize_notes"]);
    const args = body.result?.prompts[0].arguments ?? [];
    expect(args).toHaveLength(1);
    expect(args[0].name).toBe("category");
    expect(args[0].required ?? false).toBe(false);
  });

  it("tells the model to use the notes tools and resources for every note", async () => {
    const body = await rpc<PromptResult>(1, "prompts/get", { name: "summarize_notes", arguments: {} });
    const messages = body.result?.messages ?? [];
    expect(messages).toHaveLength(1);
    expect(messages[0].role).toBe("user");
    const text = messages[0].content.text;
    expect(text).toContain("all of my account notes");
    expect(text).toContain("list_notes");
    expect(text).toContain("nextCursor");
    expect(text).toContain("get_note");
    expect(text).toContain("note://");
  });

  it("narrows the summary to one category", async () => {
    const body = await rpc<PromptResult>(1, "prompts/get", {
      name: "summarize_notes",
      arguments: { category: "price_request" },
    });
    expect(body.result?.messages[0].content.text).toContain("'price_request' category");
  });

  // Prompt errors are protocol errors (-32602), not tool results.
  it("rejects an unknown category or prompt name", async () => {
    const badCategory = await rpc(1, "prompts/get", { name: "summarize_notes", arguments: { category: "visit" } });
    expect(badCategory.result).toBeUndefined();
    expect(badCategory.error?.code).toBe(-32602);

    const unknown = await rpc(2, "prompts/get", { name: "weekly_report", arguments: {} });
    expect(unknown.result).toBeUndefined();
    expect(unknown.error?.code).toBe(-32602);
  });
});

// ----- list_notes output schema (step 03) -----

describe("list_notes nextCursor", () => {
  // Some clients warn about `type: ["string", "null"]`, so the schema uses anyOf.
  it("advertises nextCursor as a required anyOf of string and null", async () => {
    const res = await exports.default.fetch(mcpRequest(1, "tools/list", {}));
    const body = (await res.json()) as {
      result: { tools: { name: string; outputSchema?: { required?: string[]; properties?: Record<string, unknown> } }[] };
    };
    const schema = body.result.tools.find((t) => t.name === "list_notes")?.outputSchema;
    expect(schema?.required).toEqual(expect.arrayContaining(["notes", "nextCursor"]));
    expect(schema?.properties?.nextCursor).toEqual({ anyOf: [{ type: "string" }, { type: "null" }] });
    // No `type` array anywhere in the advertised schema.
    expect(JSON.stringify(schema)).not.toMatch(/"type":\[/);
  });

  it("returns nextCursor: null on the last page and a string cursor before it", async () => {
    // Make sure there are at least two notes, so a page of one has a next page.
    for (const n of [1, 2]) {
      await callTool(n, "create_note", { title: `Paging note ${n}`, body: "Dummy note for paging.", category: "other" });
    }

    const first = await callTool(3, "list_notes", { limit: 1 });
    expect(first.isError).toBeFalsy();
    expect(typeof first.structuredContent?.nextCursor).toBe("string");

    // Follow the cursor to the end: the final page must say null, not leave it out.
    let page = first;
    for (let i = 0; i < 1000 && page.structuredContent?.nextCursor !== null; i++) {
      page = await callTool(10 + i, "list_notes", { limit: 50, cursor: page.structuredContent?.nextCursor });
      expect(page.isError).toBeFalsy();
    }
    expect(page.structuredContent).toHaveProperty("nextCursor", null);
  });
});
