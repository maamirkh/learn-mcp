import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { BASE, signUpAndConnect } from "./helpers";

// These tests run in the Workers runtime against a local D1 database, so they
// never touch your Cloudflare account. They never reach Neon either: every
// sales-tool call here is refused by its input checks before any query runs.

// /mcp needs an access token from step 4 on. One test user signs up through
// the real OAuth flow before the tests run, and every request carries their token.
let accessToken = "";
beforeAll(async () => {
  accessToken = (await signUpAndConnect("Sales")).accessToken;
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

const SALES_TOOLS = ["answer_business_question", "compare_designs", "describe_schema"];

type ListedTool = {
  name: string;
  inputSchema: { properties?: Record<string, unknown> };
  outputSchema?: object;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
};

async function listTools(): Promise<ListedTool[]> {
  const res = await exports.default.fetch(mcpRequest(1, "tools/list", {}));
  expect(res.status).toBe(200);
  return ((await res.json()) as { result: { tools: ListedTool[] } }).result.tools;
}

describe("sales MCP server", () => {
  it("lists the three sales tools, get_my_access and list_company_members, and no notes tools", async () => {
    const names = (await listTools()).map((t) => t.name).sort();
    expect(names).toEqual([...SALES_TOOLS, "get_my_access", "list_company_members"].sort());
  });

  it("marks every tool read-only, with an output schema", async () => {
    for (const tool of await listTools()) {
      expect(tool.outputSchema, `${tool.name} outputSchema`).toBeDefined();
      expect(tool.annotations, `${tool.name} annotations`).toEqual({
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      });
    }
  });

  // The company comes only from the verified token, and SQL is never accepted.
  it("offers no company, user or SQL input on the sales tools", async () => {
    const tools = Object.fromEntries((await listTools()).map((t) => [t.name, t]));
    expect(Object.keys(tools.describe_schema.inputSchema.properties ?? {})).toEqual(["table"]);
    expect(Object.keys(tools.answer_business_question.inputSchema.properties ?? {}).sort()).toEqual(
      ["from", "limit", "question", "to"],
    );
    expect(Object.keys(tools.compare_designs.inputSchema.properties ?? {})).toEqual(["comparison"]);
  });

  // Every error is a tool result with isError: true and a next step, never a crash.
  // All of these are refused before any database query runs.
  it("refuses bad input with errors the model can act on", async () => {
    const unknownQuestion = await callTool(1, "answer_business_question", { question: "drop_tables" });
    expect(unknownQuestion.isError).toBe(true);

    const bigLimit = await callTool(2, "answer_business_question", { question: "best_customers", limit: 21 });
    expect(bigLimit.isError).toBe(true);
    expect(bigLimit.content[0].text).toContain("at most 20");

    const badDate = await callTool(3, "answer_business_question", { question: "monthly_revenue", from: "July 2025" });
    expect(badDate.isError).toBe(true);
    expect(badDate.content[0].text).toContain("YYYY-MM-DD");

    const backwards = await callTool(4, "answer_business_question", {
      question: "monthly_revenue",
      from: "2025-12-31",
      to: "2025-01-01",
    });
    expect(backwards.isError).toBe(true);
    expect(backwards.content[0].text).toContain("is after the end date");

    const unknownComparison = await callTool(5, "compare_designs", { comparison: "everything" });
    expect(unknownComparison.isError).toBe(true);

    const unknownTable = await callTool(6, "describe_schema", { table: "staging.flat_sales" });
    expect(unknownTable.isError).toBe(true);
  });
});
