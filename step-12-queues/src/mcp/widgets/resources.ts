// The MCP Apps widgets this server offers, as ui:// resources. Each one is a
// self-contained HTML document built by `npm run build:widgets` from widgets/src/
// (scripts/build-widgets.mjs writes bundles.generated.ts). Standard ext-apps
// helpers only, so the same resources work in Claude, ChatGPT and other hosts.
import type { McpServer } from "@modelcontextprotocol/server";
import { RESOURCE_MIME_TYPE, registerAppResource } from "@modelcontextprotocol/ext-apps/server";
import { ORDER_FORM_WIDGET_HTML, ORDERS_TABLE_WIDGET_HTML, SALES_CHART_WIDGET_HTML } from "./bundles.generated";

/** The orders table, shown with list_orders results. */
export const ORDERS_TABLE_URI = "ui://stockroom/orders-table.html";

/** The sales chart, shown with sales_summary results. */
export const SALES_CHART_URI = "ui://stockroom/sales-chart.html";

/** The order form, shown with open_order_form results; it calls create_order. */
export const ORDER_FORM_URI = "ui://stockroom/order-form.html";

/** Tool _meta that tells an MCP Apps host which widget to render the result in. */
export const ordersTableToolMeta = { ui: { resourceUri: ORDERS_TABLE_URI } } as const;
export const salesChartToolMeta = { ui: { resourceUri: SALES_CHART_URI } } as const;
export const orderFormToolMeta = { ui: { resourceUri: ORDER_FORM_URI } } as const;

/**
 * Registers every widget resource. The HTML is the same for every company and
 * user: it holds no data. The data arrives later in the tool result, which is
 * read with the caller's own tenant context.
 */
export function registerWidgetResources(server: McpServer): void {
  registerAppResource(
    server,
    "Orders table",
    ORDERS_TABLE_URI,
    {
      title: "Orders table",
      description: "The screen for list_orders: a table of individual sales orders (number, date, customer, status, total) with a Load more button.",
      // No csp domains: the host's default blocks every outside origin, and
      // the widget needs none (it calls tools back through the host).
    },
    async () => ({
      contents: [{ uri: ORDERS_TABLE_URI, mimeType: RESOURCE_MIME_TYPE, text: ORDERS_TABLE_WIDGET_HTML }],
    }),
  );
  registerAppResource(
    server,
    "Sales chart",
    SALES_CHART_URI,
    {
      title: "Sales chart",
      description: "The screen for sales_summary: sales totals, orders by status and top products as charts, with dates the user can change and a table view.",
    },
    async () => ({
      contents: [{ uri: SALES_CHART_URI, mimeType: RESOURCE_MIME_TYPE, text: SALES_CHART_WIDGET_HTML }],
    }),
  );
  registerAppResource(
    server,
    "Order form",
    ORDER_FORM_URI,
    {
      title: "Order form",
      description: "The screen for open_order_form: a form to enter a new sales order (customer, products, quantities). Submitting it calls create_order.",
    },
    async () => ({
      contents: [{ uri: ORDER_FORM_URI, mimeType: RESOURCE_MIME_TYPE, text: ORDER_FORM_WIDGET_HTML }],
    }),
  );
}
