import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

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

describe("stateless MCP server", () => {
  it("lists exactly greet and get_time", async () => {
    const res = await exports.default.fetch(mcpRequest(1, "tools/list", {}));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { result: { tools: { name: string }[] } };
    expect(body.result.tools.map((t) => t.name).sort()).toEqual(["get_time", "greet"]);
  });

  it("keeps 20 concurrent greet calls apart", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `Customer-${i + 1}`);

    // Fire all 20 requests at once, so they overlap inside the same Worker.
    const responses = await Promise.all(
      names.map((name, i) =>
        exports.default.fetch(
          mcpRequest(i + 1, "tools/call", { name: "greet", arguments: { name } }, "greet"),
        ),
      ),
    );

    for (const [i, res] of responses.entries()) {
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        id: number;
        result: { structuredContent: { name: string; greeting: string } };
      };
      const expected = names[i];
      expect(body.id).toBe(i + 1);
      expect(body.result.structuredContent.name).toBe(expected);
      expect(body.result.structuredContent.greeting).toBe(`Hello, ${expected}! Welcome to Stockroom.`);
      // No other caller's name may leak into this response.
      for (const other of names) {
        if (other !== expected) {
          expect(body.result.structuredContent.greeting).not.toContain(`${other}!`);
        }
      }
    }
  });
});
