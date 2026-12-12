// The orders table's behaviour: turns the tool result into a view, and loads
// more rows through a loadPage function it is given. main.tsx passes one that
// calls list_orders back through the host; tests pass a fake. No host APIs here.
import { useEffect, useRef, useState } from "react";
import type { ToolResult } from "../shared/host";
import { OrdersTableView } from "./OrdersTableView";
import { mayHaveMore, MAX_ROWS, nextQuery, type OrderRow, type OrdersQuery, queryFrom, readOrdersResult } from "./orders";

export interface OrdersTableProps {
  connection: "connecting" | "connected" | { error: string };
  result: ToolResult | null;
  /** The arguments the model used; list_orders' defaults when unknown. */
  args: Record<string, unknown> | null;
  /** Calls list_orders with these arguments and returns its result. */
  loadPage: (query: OrdersQuery) => Promise<ToolResult>;
}

interface TableState {
  rows: OrderRow[];
  query: OrdersQuery;
  more: boolean;
  loading: boolean;
  loadError: string | null;
}

const LOAD_FAILED = "Could not load more orders. Check the connection and try again.";

function startFrom(result: ToolResult | null, args: Record<string, unknown> | null): TableState {
  const read = result ? readOrdersResult(result) : null;
  const query = queryFrom(args);
  const rows = read?.kind === "orders" ? read.orders : [];
  // Load more repeats the model's call with a bigger limit, so it needs that
  // call's arguments (the status filter). A host that sent no tool input gets
  // no Load more, rather than a table that mixes in other statuses.
  return { rows, query, more: args !== null && read?.kind === "orders" && mayHaveMore(rows.length, query.limit), loading: false, loadError: null };
}

export function OrdersTable({ connection, result, args, loadPage }: OrdersTableProps) {
  const [table, setTable] = useState<TableState>(() => startFrom(result, args));
  // Counts new tool results and Load more calls. A page that comes back after
  // either has started something newer is dropped, so rows for an old query
  // never land in a new table.
  const generation = useRef(0);

  // A new tool result (the model called list_orders again) starts over.
  useEffect(() => {
    generation.current += 1;
    setTable(startFrom(result, args));
  }, [result, args]);

  if (typeof connection === "object") return <OrdersTableView state="connection-error" message={connection.error} />;
  if (connection === "connecting") return <OrdersTableView state="connecting" />;
  if (!result) return <OrdersTableView state="waiting" />;
  const first = readOrdersResult(result);
  if (first.kind === "error") return <OrdersTableView state="tool-error" message={first.message} />;
  if (first.kind === "text") return <OrdersTableView state="text" text={first.text} />;

  const onLoadMore = async () => {
    if (table.loading) return;
    const mine = ++generation.current;
    // Each extra page is as big as the first one the model asked for.
    const next = nextQuery(table.query, queryFrom(args).limit);
    setTable((t) => ({ ...t, loading: true, loadError: null }));
    let page: ReturnType<typeof readOrdersResult>;
    try {
      page = readOrdersResult(await loadPage(next));
    } catch {
      page = { kind: "error", message: LOAD_FAILED };
    }
    if (mine !== generation.current) return;
    if (page.kind === "orders") {
      const rows = page.orders;
      // list_orders has no cursor: the bigger page is the newest N again, in
      // order, already holding the rows shown. Replacing (not appending) keeps
      // an order created meanwhile at the top, where it belongs.
      setTable((t) => ({ rows, query: next, more: mayHaveMore(rows.length, next.limit), loading: false, loadError: null }));
    } else {
      // The rows already shown stay; the button turns into "Try again". A tool
      // error shows the server's own words.
      const message = page.kind === "error" ? page.message : LOAD_FAILED;
      setTable((t) => ({ ...t, loading: false, loadError: message }));
    }
  };

  return (
    <OrdersTableView
      state="orders"
      orders={table.rows}
      status={table.query.status}
      canLoadMore={table.more}
      loadingMore={table.loading}
      loadMoreError={table.loadError}
      atCap={table.rows.length >= MAX_ROWS}
      onLoadMore={() => void onLoadMore()}
    />
  );
}
