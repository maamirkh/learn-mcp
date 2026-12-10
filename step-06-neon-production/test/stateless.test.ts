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

const SALES_TOOLS = [
  "answer_business_question",
  "compare_designs",
  "create_order",
  "describe_schema",
  "get_sales_summary",
  "list_orders",
];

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
  it("lists the six sales tools, get_my_access and list_company_members, and no notes tools", async () => {
    const names = (await listTools()).map((t) => t.name).sort();
    expect(names).toEqual([...SALES_TOOLS, "get_my_access", "list_company_members"].sort());
  });

  it("marks every tool except create_order read-only, with an output schema", async () => {
    for (const tool of await listTools()) {
      expect(tool.outputSchema, `${tool.name} outputSchema`).toBeDefined();
      expect(tool.annotations, `${tool.name} annotations`).toEqual(
        tool.name === "create_order"
          ? // The one write: adds an order, changes nothing existing, not safe to repeat blindly.
            { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
          : { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      );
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
    expect(Object.keys(tools.list_orders.inputSchema.properties ?? {}).sort()).toEqual(
      ["cursor", "customer", "from", "limit", "product", "to"],
    );
    expect(Object.keys(tools.get_sales_summary.inputSchema.properties ?? {}).sort()).toEqual(
      ["from", "group_by", "limit", "to"],
    );
    // No price field either: the price always comes from the catalog.
    expect(Object.keys(tools.create_order.inputSchema.properties ?? {}).sort()).toEqual(
      ["city", "customer", "items", "order_date", "order_number"],
    );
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

    const bigPage = await callTool(7, "list_orders", { limit: 51 });
    expect(bigPage.isError).toBe(true);
    expect(bigPage.content[0].text).toContain("at most 50");

    const badCursor = await callTool(8, "list_orders", { cursor: "not-a-real-cursor" });
    expect(badCursor.isError).toBe(true);
    expect(badCursor.content[0].text).toContain("next_cursor");

    const emptyCustomer = await callTool(9, "list_orders", { customer: "   " });
    expect(emptyCustomer.isError).toBe(true);

    const backwardsOrders = await callTool(10, "list_orders", { from: "2025-12-31", to: "2025-01-01" });
    expect(backwardsOrders.isError).toBe(true);
    expect(backwardsOrders.content[0].text).toContain("is after the end date");

    const unknownGroup = await callTool(11, "get_sales_summary", { group_by: "region" });
    expect(unknownGroup.isError).toBe(true);

    const bigSummary = await callTool(12, "get_sales_summary", { group_by: "product", limit: 21 });
    expect(bigSummary.isError).toBe(true);
    expect(bigSummary.content[0].text).toContain("at most 20");
  });

  // create_order refuses bad input before any database work, saving nothing.
  it("refuses invalid orders with errors the model can act on", async () => {
    const order = { order_number: "SO-9001", customer: "orders@lakesidegrocers.example", items: [{ product: "Barcode Scanner", quantity: 1 }] };

    const badNumber = await callTool(20, "create_order", { ...order, order_number: "order 1; drop table orders" });
    expect(badNumber.isError).toBe(true);
    expect(badNumber.content[0].text).toContain("SO-1043");

    const noItems = await callTool(21, "create_order", { ...order, items: [] });
    expect(noItems.isError).toBe(true);
    expect(noItems.content[0].text).toContain("at least one item");

    const zero = await callTool(22, "create_order", { ...order, items: [{ product: "Barcode Scanner", quantity: 0 }] });
    expect(zero.isError).toBe(true);
    expect(zero.content[0].text).toContain("at least 1");

    const fraction = await callTool(23, "create_order", { ...order, items: [{ product: "Barcode Scanner", quantity: 1.5 }] });
    expect(fraction.isError).toBe(true);
    expect(fraction.content[0].text).toContain("whole number");

    const repeated = await callTool(24, "create_order", {
      ...order,
      items: [
        { product: "Barcode Scanner", quantity: 1 },
        { product: "barcode scanner", quantity: 2 },
      ],
    });
    expect(repeated.isError).toBe(true);
    expect(repeated.content[0].text).toContain("only once");

    const future = await callTool(25, "create_order", { ...order, order_date: "2999-01-01" });
    expect(future.isError).toBe(true);
    expect(future.content[0].text).toContain("in the future");

    const badDate = await callTool(26, "create_order", { ...order, order_date: "July 2025" });
    expect(badDate.isError).toBe(true);
    expect(badDate.content[0].text).toContain("YYYY-MM-DD");
  });
});
