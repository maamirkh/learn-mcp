// Entry point: connects to the host (standard MCP Apps APIs only) and hands
// the tool result, a "call create_order" function and a "tell the model"
// function to OrderForm.
import { StrictMode, useCallback } from "react";
import { createRoot } from "react-dom/client";
import "../shared/base.css";
import "./order-form.css";
import { useWidgetApp } from "../shared/useWidgetApp";
import { OrderForm } from "./OrderForm";
import { type CreatedOrder, type CreateOrderArgs, money } from "./form";

function OrderFormApp() {
  const { app, isConnected, error, toolResult } = useWidgetApp("stockroom-order-form");

  const createOrder = useCallback(
    async (args: CreateOrderArgs) => {
      if (!app) throw new Error("not connected");
      // Through the host, with the user's own connection: create_order checks
      // the company and the owner/admin role again on the server.
      return app.callServerTool({ name: "create_order", arguments: { ...args } });
    },
    [app],
  );

  const notifyCreated = useCallback(
    async (order: CreatedOrder) => {
      // Only hosts that say they accept model-context updates get one.
      if (!app?.getHostCapabilities()?.updateModelContext) return;
      await app.updateModelContext({
        content: [{ type: "text", text: `The user created order ${order.orderNumber} for ${order.customer} in the order form, total ${money(order.totalCents)}.` }],
        structuredContent: { createdOrder: { orderNumber: order.orderNumber, totalCents: order.totalCents } },
      });
    },
    [app],
  );

  const connection = error ? { error: error.message } : isConnected ? "connected" : "connecting";
  return <OrderForm connection={connection} result={toolResult} createOrder={createOrder} notifyCreated={notifyCreated} />;
}

const root = document.getElementById("root");
if (root) {
  createRoot(root).render(
    <StrictMode>
      <OrderFormApp />
    </StrictMode>,
  );
}
