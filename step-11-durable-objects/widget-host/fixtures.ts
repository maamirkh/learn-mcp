// Sample tool results for the local widget test host (dev only, never in the
// Worker). Each widget has one entry per state to look at; each entry says
// what the host sends first (the tool input and result) and how it answers
// the widget's own tool calls (Load more, Apply, Create order).
// widgets/test/host-fixtures.test.ts parses every result here with the same
// readers the widgets use, so these samples cannot drift from the real shapes.
import type { McpUiToolResultNotification } from "@modelcontextprotocol/ext-apps";

export type ToolResult = McpUiToolResultNotification["params"];

/** How the host answers a tool call from the widget. */
export type CallMode = "success" | "isError" | "reject";

export interface Fixture {
  id: string;
  label: string;
  toolName: string;
  toolInput: Record<string, unknown>;
  result: ToolResult;
  /** The default answer to the widget's own tool calls; the page can change it. */
  calls: CallMode;
}

export interface WidgetFixtures {
  widget: "orders-table" | "sales-chart" | "order-form";
  title: string;
  /** The tool the widget calls back (list_orders, sales_summary, create_order). */
  callbackTool: string;
  fixtures: Fixture[];
  /** What the widget's own tool call returns, by mode (for "reject" the call fails). */
  callResults: { success: (args: Record<string, unknown>) => ToolResult; isError: ToolResult };
}

const text = (t: string) => [{ type: "text" as const, text: t }];

// ---- Orders table ----------------------------------------------------------

const CUSTOMERS = ["Bayside Hardware (demo)", "Cedar Lane Builders (demo)", "Dockside Paints (demo)", "Harbor <b>Supply</b> & Sons"];
const STATUS_CYCLE = ["pending", "paid", "shipped", "cancelled"];

export function orderRows(count: number, start = 0) {
  return Array.from({ length: count }, (_, i) => {
    const n = start + i;
    return {
      orderNumber: `SO-${String(1001 + n)}`,
      status: STATUS_CYCLE[n % STATUS_CYCLE.length]!,
      orderedAt: new Date(Date.UTC(2026, 10, 30) - n * 86_400_000).toISOString(),
      customer: CUSTOMERS[n % CUSTOMERS.length]!,
      lineCount: (n % 3) + 1,
      totalCents: 2499 * ((n % 5) + 1),
    };
  });
}

const ordersResult = (count: number): ToolResult => {
  const orders = orderRows(count);
  return {
    content: text(count === 0 ? "No orders found for this company yet." : `${count} order(s):\n${orders.map((o) => `${o.orderNumber}  ${o.status}  ${o.customer}`).join("\n")}`),
    structuredContent: { orders },
  };
};

export const ORDERS_TABLE: WidgetFixtures = {
  widget: "orders-table",
  title: "Orders table (list_orders)",
  callbackTool: "list_orders",
  fixtures: [
    { id: "data", label: "Data: 20 orders, Load more available", toolName: "list_orders", toolInput: {}, result: ordersResult(20), calls: "success" },
    { id: "empty", label: "Empty: no orders", toolName: "list_orders", toolInput: {}, result: ordersResult(0), calls: "success" },
    {
      id: "error",
      label: "Error: the tool failed",
      toolName: "list_orders",
      toolInput: {},
      result: { content: text("The sales data for this company could not be read right now. Try again in a moment."), isError: true },
      calls: "success",
    },
    { id: "cap", label: "Cap: 50 rows, the most list_orders returns", toolName: "list_orders", toolInput: { limit: 50 }, result: ordersResult(50), calls: "success" },
    { id: "load-error", label: "Load more fails with isError", toolName: "list_orders", toolInput: {}, result: ordersResult(20), calls: "isError" },
    { id: "load-reject", label: "Load more call is rejected", toolName: "list_orders", toolInput: {}, result: ordersResult(20), calls: "reject" },
  ],
  callResults: {
    success: (args) => {
      const limit = typeof args.limit === "number" ? args.limit : 20;
      // The demo company has 32 orders in all.
      return ordersResult(Math.min(limit, 32));
    },
    isError: { content: text("The sales data for this company could not be read right now. Try again in a moment."), isError: true },
  },
};

// ---- Sales chart ------------------------------------------------------------

const summary = (over: Partial<Record<string, unknown>> = {}) => ({
  from: null,
  to: null,
  orderCount: 31,
  revenueCents: 1_284_350,
  cancelledCount: 3,
  byStatus: { pending: 6, paid: 14, shipped: 11, cancelled: 3 },
  topProducts: [
    { sku: "HS-TARP-L", product: "Canvas tarp, large", quantity: 84, revenueCents: 457_800 },
    { sku: "HS-ROPE-10", product: "Marine rope, 10 m, braided, salt-water resistant", quantity: 120, revenueCents: 299_880 },
    { sku: "HS-CLEAT-S", product: "Steel <i>cleat</i>, small", quantity: 210, revenueCents: 188_790 },
  ],
  ...over,
});

const summaryResult = (s: ReturnType<typeof summary>): ToolResult => ({
  content: text(`Sales: ${s.orderCount} order(s), revenue ${(Number(s.revenueCents) / 100).toFixed(2)}, ${s.cancelledCount} cancelled.`),
  structuredContent: { summary: s },
});

export const SALES_CHART: WidgetFixtures = {
  widget: "sales-chart",
  title: "Sales chart (sales_summary)",
  callbackTool: "sales_summary",
  fixtures: [
    { id: "data", label: "Data: totals, statuses, top products", toolName: "sales_summary", toolInput: {}, result: summaryResult(summary()), calls: "success" },
    {
      id: "empty",
      label: "Empty: no sales in the range",
      toolName: "sales_summary",
      toolInput: { from: "2026-01-01", to: "2026-01-31" },
      result: {
        content: text("No sales data for this company from 2026-01-01 to 2026-01-31."),
        structuredContent: { summary: summary({ from: "2026-01-01", to: "2026-01-31", orderCount: 0, revenueCents: 0, cancelledCount: 0, byStatus: { pending: 0, paid: 0, shipped: 0, cancelled: 0 }, topProducts: [] }) },
      },
      calls: "success",
    },
    {
      id: "zeros",
      label: "Zeros: only cancelled orders",
      toolName: "sales_summary",
      toolInput: {},
      result: summaryResult(summary({ orderCount: 0, revenueCents: 0, cancelledCount: 2, byStatus: { pending: 0, paid: 0, shipped: 0, cancelled: 2 }, topProducts: [] })),
      calls: "success",
    },
    {
      id: "error",
      label: "Error: the tool failed",
      toolName: "sales_summary",
      toolInput: {},
      result: { content: text("The sales data for this company could not be read right now. Try again in a moment."), isError: true },
      calls: "success",
    },
    { id: "apply-error", label: "Apply fails with isError", toolName: "sales_summary", toolInput: {}, result: summaryResult(summary()), calls: "isError" },
    { id: "apply-reject", label: "Apply call is rejected", toolName: "sales_summary", toolInput: {}, result: summaryResult(summary()), calls: "reject" },
  ],
  callResults: {
    success: (args) => summaryResult(summary({ from: args.from ?? null, to: args.to ?? null, orderCount: 9, revenueCents: 301_250, cancelledCount: 1, byStatus: { pending: 2, paid: 4, shipped: 3, cancelled: 1 } })),
    isError: { content: text("from must be on or before to."), isError: true },
  },
};

// ---- Order form -------------------------------------------------------------

const formOptions = (over: Partial<Record<string, unknown>> = {}) => ({
  canCreateOrders: true,
  customers: [
    { id: "a1000000-0000-4000-8000-000000000001", name: "Bayside Hardware (demo)" },
    { id: "a1000000-0000-4000-8000-000000000002", name: "Cedar Lane Builders (demo)" },
    { id: "a1000000-0000-4000-8000-000000000004", name: `Harbor <img src=x onerror="alert(1)"> Supply` },
  ],
  products: [
    { sku: "HS-TARP-L", name: "Canvas tarp, large", priceCents: 5450 },
    { sku: "HS-ROPE-10", name: "Marine rope, 10 m", priceCents: 2499 },
    { sku: "HS-CLEAT-S", name: "Steel cleat, small", priceCents: 899 },
  ],
  customersTruncated: false,
  productsTruncated: false,
  ...over,
});

const formResult = (o: ReturnType<typeof formOptions>): ToolResult => ({
  content: text(`Order form: ${(o.customers as unknown[]).length} customer(s) and ${(o.products as unknown[]).length} product(s).`),
  structuredContent: o,
});

const PRICES: Record<string, [string, number]> = { "HS-TARP-L": ["Canvas tarp, large", 5450], "HS-ROPE-10": ["Marine rope, 10 m", 2499], "HS-CLEAT-S": ["Steel cleat, small", 899] };

export const ORDER_FORM: WidgetFixtures = {
  widget: "order-form",
  title: "Order form (open_order_form)",
  callbackTool: "create_order",
  fixtures: [
    { id: "owner", label: "Owner: can create, create succeeds", toolName: "open_order_form", toolInput: {}, result: formResult(formOptions()), calls: "success" },
    { id: "create-error", label: "Owner: create fails with the server's message", toolName: "open_order_form", toolInput: {}, result: formResult(formOptions()), calls: "isError" },
    { id: "create-reject", label: "Owner: create call is rejected", toolName: "open_order_form", toolInput: {}, result: formResult(formOptions()), calls: "reject" },
    { id: "member", label: "Member: read-only", toolName: "open_order_form", toolInput: {}, result: formResult(formOptions({ canCreateOrders: false })), calls: "success" },
    { id: "empty", label: "Empty: no customers and no products", toolName: "open_order_form", toolInput: {}, result: formResult(formOptions({ customers: [], products: [] })), calls: "success" },
    { id: "truncated", label: "Truncated lists", toolName: "open_order_form", toolInput: {}, result: formResult(formOptions({ customersTruncated: true, productsTruncated: true })), calls: "success" },
  ],
  callResults: {
    success: (args) => {
      const items = (args.items as { sku: string; quantity: number }[]) ?? [];
      const lines = items.map((it, i) => {
        const [product, price] = PRICES[it.sku] ?? ["Unknown product", 0];
        return { lineNo: i + 1, sku: it.sku, product, quantity: it.quantity, unitPriceCents: price, lineTotalCents: price * it.quantity };
      });
      const totalCents = lines.reduce((s, l) => s + l.lineTotalCents, 0);
      const order = {
        orderNumber: String(args.order_number),
        status: String(args.status ?? "pending"),
        customer: "Cedar Lane Builders (demo)",
        customerId: String(args.customer_id),
        orderedAt: new Date().toISOString(),
        city: null,
        items: lines,
        totalCents,
      };
      return { content: text(`Created order ${order.orderNumber} (${order.status})\nTotal: ${(totalCents / 100).toFixed(2)}`), structuredContent: { order } };
    },
    isError: { content: text("Order number SO-1001 is already used in this company. Choose a new order number."), isError: true },
  },
};

export const ALL_WIDGETS = [ORDERS_TABLE, SALES_CHART, ORDER_FORM];
