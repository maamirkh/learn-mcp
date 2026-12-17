// Entry point: connects to the host (standard MCP Apps APIs only) and hands
// the tool result and a "run sales_summary again" function to SalesChart.
import { StrictMode, useCallback } from "react";
import { createRoot } from "react-dom/client";
import "../shared/base.css";
import "./sales-chart.css";
import { useWidgetApp } from "../shared/useWidgetApp";
import { SalesChart } from "./SalesChart";
import type { SummaryQuery } from "./summary";

function SalesChartApp() {
  const { app, isConnected, error, toolResult } = useWidgetApp("stockroom-sales-chart");

  const loadSummary = useCallback(
    async (query: SummaryQuery) => {
      if (!app) throw new Error("not connected");
      // Through the host, with the user's own connection: same company, same rights.
      return app.callServerTool({ name: "sales_summary", arguments: { ...query } });
    },
    [app],
  );

  const connection = error ? { error: error.message } : isConnected ? "connected" : "connecting";
  return <SalesChart connection={connection} result={toolResult} loadSummary={loadSummary} />;
}

const root = document.getElementById("root");
if (root) {
  createRoot(root).render(
    <StrictMode>
      <SalesChartApp />
    </StrictMode>,
  );
}
