// The sales chart's behaviour: turns the tool result into a view, and runs
// sales_summary again for a new date range through a loadSummary function it
// is given (main.tsx calls the tool back through the host; tests pass a fake).
import { useEffect, useRef, useState } from "react";
import type { ToolResult } from "../shared/host";
import { SalesChartView } from "./SalesChartView";
import { readSummaryResult, type ReadResult, type SummaryQuery } from "./summary";

export interface SalesChartProps {
  connection: "connecting" | "connected" | { error: string };
  result: ToolResult | null;
  /** Calls sales_summary with this range and returns its result. */
  loadSummary: (query: SummaryQuery) => Promise<ToolResult>;
}

const RELOAD_FAILED = "Could not load the sales for that range. Check the connection and try again.";

export function SalesChart({ connection, result, loadSummary }: SalesChartProps) {
  // The summary on screen: the model's result, or a range the user applied since.
  const [shown, setShown] = useState<ReadResult | null>(() => (result ? readSummaryResult(result) : null));
  const [reloading, setReloading] = useState(false);
  const [reloadError, setReloadError] = useState<string | null>(null);
  // Bumped on every new tool result, so the view (date inputs, table toggle)
  // starts fresh for it. A range the user applies keeps the view as it is.
  const [version, setVersion] = useState(0);
  // Counts new tool results and applied ranges. An answer that comes back
  // after either has started something newer is dropped, so an old range can
  // never replace a newer one on screen.
  const generation = useRef(0);

  // A new tool result (the model called sales_summary again) starts over.
  useEffect(() => {
    generation.current += 1;
    setShown(result ? readSummaryResult(result) : null);
    setReloading(false);
    setReloadError(null);
    setVersion((v) => v + 1);
  }, [result]);

  if (typeof connection === "object") return <SalesChartView state="connection-error" message={connection.error} />;
  if (connection === "connecting") return <SalesChartView state="connecting" />;
  if (!shown) return <SalesChartView state="waiting" />;
  if (shown.kind === "error") return <SalesChartView state="tool-error" message={shown.message} />;
  if (shown.kind === "text") return <SalesChartView state="text" text={shown.text} />;

  const onRange = async (query: SummaryQuery) => {
    const mine = ++generation.current;
    setReloading(true);
    setReloadError(null);
    let next: ReadResult;
    try {
      next = readSummaryResult(await loadSummary(query));
    } catch {
      next = { kind: "error", message: RELOAD_FAILED };
    }
    if (mine !== generation.current) return;
    setReloading(false);
    if (next.kind === "summary") setShown(next);
    // The summary already shown stays; a tool error shows the server's own words.
    else setReloadError(next.kind === "error" ? next.message : RELOAD_FAILED);
  };

  return <SalesChartView key={version} state="summary" summary={shown.summary} reloading={reloading} reloadError={reloadError} onRange={(q) => void onRange(q)} />;
}
