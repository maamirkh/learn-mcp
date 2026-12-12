// Step 09: the descriptions are how the model picks a widget. Each widget
// tool says which screen it shows and that a text summary comes with it (for
// clients without screens), stays short, and starts differently from the
// others; each widget resource names the tool it is the screen for.
import { type AuthInfo, createMcpHandler } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import type { McpTenantContext } from "../../src/auth/mcp-auth";
import type { CompanyService } from "../../src/company/service";
import type { SalesReader } from "../../src/data/sales";
import { createServer, type McpRequestServices } from "../../src/mcp/server";
import { ORDER_FORM_URI, ORDERS_TABLE_URI, SALES_CHART_URI } from "../../src/mcp/widgets/resources";

const handler = createMcpHandler(createServer);

// Listing needs no data, so every service refuses.
const refuse = <T extends object>() => new Proxy({} as T, { get: () => () => Promise.reject(new Error("not used")) });
const tenant: McpTenantContext = Object.freeze({ userId: "user-1", orgId: "org-1", role: "member", tier: "shared", clientId: "c", requestId: "r" });
const services: McpRequestServices = { tenant, sales: refuse<SalesReader>(), company: refuse<CompanyService>() };
const authInfo: AuthInfo = { token: "verified-elsewhere", clientId: "c", scopes: ["openid"], extra: { ...services } };

async function list<T>(method: string, key: string): Promise<T[]> {
  const res = await handler.fetch(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: {} }),
    }),
    { authInfo },
  );
  const raw = await res.text();
  const body = JSON.parse(res.headers.get("content-type")?.includes("text/event-stream") ? raw.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5)).join("") : raw);
  return body.result[key] as T[];
}

const WIDGET_TOOLS = { list_orders: "orders table", sales_summary: "sales chart", open_order_form: "order form" } as const;
const MAX_DESCRIPTION = 600;
const firstSentence = (d: string) => d.split(/(?<=\.)\s/)[0]!;

describe("widget tool descriptions", () => {
  it("name their screen, mention the text summary and stay short", async () => {
    const tools = await list<{ name: string; description?: string }>("tools/list", "tools");
    for (const [name, screen] of Object.entries(WIDGET_TOOLS)) {
      const d = tools.find((t) => t.name === name)?.description ?? "";
      expect(d.toLowerCase(), name).toContain(screen);
      expect(d, name).toMatch(/text summary/);
      expect(d.length, name).toBeLessThanOrEqual(MAX_DESCRIPTION);
      expect(d, name).not.toMatch(/claude|chatgpt|openai|anthropic/i);
    }
  });

  it("start with different first sentences", async () => {
    const tools = await list<{ name: string; description?: string }>("tools/list", "tools");
    const firsts = Object.keys(WIDGET_TOOLS).map((n) => firstSentence(tools.find((t) => t.name === n)!.description!));
    expect(new Set(firsts).size).toBe(firsts.length);
  });

  it("send the user to create_order directly when every detail is already given", async () => {
    const tools = await list<{ name: string; description?: string }>("tools/list", "tools");
    expect(tools.find((t) => t.name === "open_order_form")!.description).toMatch(/creates nothing by itself.*call create_order directly/s);
  });
});

describe("ping (review fix, Phase 6)", () => {
  it("names this step's server, not the step it was copied from", async () => {
    const tools = await list<{ name: string; description?: string }>("tools/list", "tools");
    expect(tools.find((t) => t.name === "ping")!.description).toMatch(/step 09 server/);
  });
});

describe("widget resource descriptions", () => {
  it("say which tool each screen belongs to", async () => {
    const resources = await list<{ uri: string; description?: string }>("resources/list", "resources");
    for (const [uri, tool] of [
      [ORDERS_TABLE_URI, "list_orders"],
      [SALES_CHART_URI, "sales_summary"],
      [ORDER_FORM_URI, "open_order_form"],
    ]) {
      const d = resources.find((r) => r.uri === uri)?.description ?? "";
      expect(d, uri).toMatch(new RegExp(`^The screen for ${tool}:`));
      expect(d.length, uri).toBeLessThanOrEqual(MAX_DESCRIPTION);
    }
  });
});
