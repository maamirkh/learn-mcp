// The orders table's look, from props only. Every value from the tool
// (customer names especially) is rendered as React text, so markup in the
// data is shown, never run. No dangerouslySetInnerHTML anywhere.
import { money, type OrderRow } from "./orders";

export type OrdersTableViewProps =
  | { state: "connecting" }
  | { state: "waiting" }
  | { state: "connection-error"; message: string }
  | { state: "tool-error"; message: string }
  /** The tool answered in text only (no structured rows). */
  | { state: "text"; text: string }
  | {
      state: "orders";
      orders: OrderRow[];
      status?: string;
      canLoadMore: boolean;
      loadingMore: boolean;
      loadMoreError: string | null;
      /** True once the table holds list_orders' 50-row maximum. */
      atCap: boolean;
      onLoadMore: () => void;
    };

export function OrdersTableView(props: OrdersTableViewProps) {
  switch (props.state) {
    case "connecting":
      return <p className="muted">Connecting…</p>;
    case "waiting":
      return <p className="muted">Waiting for the orders…</p>;
    case "connection-error":
      return (
        <p className="error" role="alert">
          Could not connect to the host: {props.message}
        </p>
      );
    case "tool-error":
      return (
        <p className="error" role="alert">
          {props.message}
        </p>
      );
    case "text":
      return <p className="summary">{props.text}</p>;
    case "orders":
      return <OrdersTable {...props} />;
  }
}

function OrdersTable({ orders, status, canLoadMore, loadingMore, loadMoreError, atCap, onLoadMore }: Extract<OrdersTableViewProps, { state: "orders" }>) {
  const what = status ? `${status} orders` : "orders";
  if (orders.length === 0) return <p className="muted">No {what} found for this company.</p>;

  return (
    <div className="orders">
      <table>
        <caption>
          {orders.length} most recent {what}
        </caption>
        <thead>
          <tr>
            <th scope="col">Order</th>
            <th scope="col">Date</th>
            <th scope="col">Customer</th>
            <th scope="col">Status</th>
            <th scope="col" className="num">
              Lines
            </th>
            <th scope="col" className="num">
              Total
            </th>
          </tr>
        </thead>
        <tbody>
          {orders.map((o) => (
            <tr key={o.orderNumber}>
              <th scope="row">{o.orderNumber}</th>
              <td>{o.orderedAt.slice(0, 10)}</td>
              <td>{o.customer}</td>
              <td>
                <span className={`status status-${o.status}`}>{o.status}</span>
              </td>
              <td className="num">{o.lineCount}</td>
              <td className="num">{money(o.totalCents)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {loadMoreError ? (
        <p className="error" role="alert">
          {loadMoreError}
        </p>
      ) : null}
      {canLoadMore ? (
        <button type="button" onClick={onLoadMore} disabled={loadingMore} aria-busy={loadingMore}>
          {loadingMore ? "Loading…" : loadMoreError ? "Try again" : "Load more"}
        </button>
      ) : atCap ? (
        <p className="muted">Showing the 50 most recent. Ask for one status to narrow the list.</p>
      ) : null}
    </div>
  );
}
