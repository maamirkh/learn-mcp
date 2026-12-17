// Entry point: connects to the host (standard MCP Apps APIs only) and hands
// the tool result, its arguments and a "call list_orders again" function to
// OrdersTable.
import { StrictMode, useCallback } from "react";
import { createRoot } from "react-dom/client";
import "../shared/base.css";
import "./orders-table.css";
import { useWidgetApp } from "../shared/useWidgetApp";
import { OrdersTable } from "./OrdersTable";
import type { OrdersQuery } from "./orders";

function OrdersTableApp() {
  const { app, isConnected, error, toolResult, toolArguments } = useWidgetApp("stockroom-orders-table");

  const loadPage = useCallback(
    async (query: OrdersQuery) => {
      if (!app) throw new Error("not connected");
      // The host forwards this to the server with the user's own connection,
      // so the company and permissions are exactly those of the first call.
      return app.callServerTool({ name: "list_orders", arguments: { ...query } });
    },
    [app],
  );

  const connection = error ? { error: error.message } : isConnected ? "connected" : "connecting";
  return <OrdersTable connection={connection} result={toolResult} args={toolArguments} loadPage={loadPage} />;
}

const root = document.getElementById("root");
if (root) {
  createRoot(root).render(
    <StrictMode>
      <OrdersTableApp />
    </StrictMode>,
  );
}
