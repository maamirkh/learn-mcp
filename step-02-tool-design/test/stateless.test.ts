import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

// These tests run in the Workers runtime against a local KV simulator,
// so they never touch your Cloudflare account.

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
  };
  if (name) headers["Mcp-Name"] = name;
  return new Request("http://example.com/mcp", {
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
  it("lists exactly the four notes tools", async () => {
    const res = await exports.default.fetch(mcpRequest(1, "tools/list", {}));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { result: { tools: { name: string }[] } };
    expect(body.result.tools.map((t) => t.name).sort()).toEqual([
      "create_note",
      "delete_note",
      "get_note",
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
