// The sales chart's look, from props only: stat tiles, two bar charts (orders
// by status, top products by revenue), the same numbers as tables, and a date
// filter. All names from the tool are React text, never HTML.
import { useState, type FormEvent, type KeyboardEvent } from "react";
import { type Bar, BarChart } from "./BarChart";
import { isEmpty, money, rangeLabel, rangeProblem, type SalesSummary, STATUSES, type SummaryQuery } from "./summary";

export type SalesChartViewProps =
  | { state: "connecting" }
  | { state: "waiting" }
  | { state: "connection-error"; message: string }
  | { state: "tool-error"; message: string }
  | { state: "text"; text: string }
  | {
      state: "summary";
      summary: SalesSummary;
      /** Running sales_summary again with a new range. */
      reloading: boolean;
      reloadError: string | null;
      onRange: (query: SummaryQuery) => void;
    };

export function SalesChartView(props: SalesChartViewProps) {
  switch (props.state) {
    case "connecting":
      return <p className="muted">Connecting…</p>;
    case "waiting":
      return <p className="muted">Waiting for the sales summary…</p>;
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
      return <p className="summary-text">{props.text}</p>;
    case "summary":
      return <Summary {...props} />;
  }
}

const statusBars = (s: SalesSummary): Bar[] => STATUSES.map((k) => ({ key: k, label: k, value: s.byStatus[k], display: String(s.byStatus[k]), tone: `tone-${k}` }));

const productBars = (s: SalesSummary): Bar[] =>
  s.topProducts.map((p) => ({ key: p.sku, label: p.product, value: p.revenueCents, display: money(p.revenueCents), tone: "tone-revenue" }));

function Summary({ summary, reloading, reloadError, onRange }: Extract<SalesChartViewProps, { state: "summary" }>) {
  const [asTable, setAsTable] = useState(false);
  const range = rangeLabel(summary.from, summary.to);

  return (
    <div className="sales" aria-busy={reloading}>
      <RangeForm summary={summary} reloading={reloading} onRange={onRange} />
      {reloadError ? (
        <p className="error" role="alert">
          {reloadError}
        </p>
      ) : null}

      {isEmpty(summary) ? (
        <p className="muted">No sales data for this company, {range}.</p>
      ) : (
        <>
          <dl className="tiles" aria-label={`Sales, ${range}`}>
            <div className="tile">
              <dt>Orders</dt>
              <dd>{summary.orderCount}</dd>
            </div>
            <div className="tile">
              <dt>Revenue</dt>
              <dd>{money(summary.revenueCents)}</dd>
            </div>
            <div className="tile">
              <dt>Cancelled</dt>
              <dd>{summary.cancelledCount}</dd>
            </div>
          </dl>

          <button type="button" className="link" aria-pressed={asTable} onClick={() => setAsTable((v) => !v)}>
            {asTable ? "Show as chart" : "Show as table"}
          </button>

          {asTable ? <Tables summary={summary} range={range} /> : <Charts summary={summary} range={range} />}
          <p className="muted note">Revenue leaves out cancelled orders.</p>
        </>
      )}
    </div>
  );
}

function Charts({ summary, range }: { summary: SalesSummary; range: string }) {
  return (
    <div className="charts">
      <BarChart title={`Orders by status, ${range}`} bars={statusBars(summary)} />
      {summary.topProducts.length > 0 ? (
        <BarChart title={`Top products by revenue, ${range}`} bars={productBars(summary)} />
      ) : (
        <p className="muted">No products sold in this range.</p>
      )}
    </div>
  );
}

function Tables({ summary, range }: { summary: SalesSummary; range: string }) {
  return (
    <div className="tables">
      <table>
        <caption>Orders by status, {range}</caption>
        <thead>
          <tr>
            <th scope="col">Status</th>
            <th scope="col" className="num">
              Orders
            </th>
          </tr>
        </thead>
        <tbody>
          {STATUSES.map((k) => (
            <tr key={k}>
              <th scope="row">{k}</th>
              <td className="num">{summary.byStatus[k]}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <table>
        <caption>Top products by revenue, {range}</caption>
        <thead>
          <tr>
            <th scope="col">Product</th>
            <th scope="col">SKU</th>
            <th scope="col" className="num">
              Sold
            </th>
            <th scope="col" className="num">
              Revenue
            </th>
          </tr>
        </thead>
        <tbody>
          {summary.topProducts.length === 0 ? (
            <tr>
              <td colSpan={4} className="muted">
                No products sold in this range.
              </td>
            </tr>
          ) : (
            summary.topProducts.map((p) => (
              <tr key={p.sku}>
                <th scope="row">{p.product}</th>
                <td>{p.sku}</td>
                <td className="num">{p.quantity}</td>
                <td className="num">{money(p.revenueCents)}</td>
              </tr>
            ))
          )}
        </tbody>
      </table>
    </div>
  );
}

/** From and to dates: the only filter sales_summary accepts. */
function RangeForm({ summary, reloading, onRange }: { summary: SalesSummary; reloading: boolean; onRange: (q: SummaryQuery) => void }) {
  const [from, setFrom] = useState(summary.from ?? "");
  const [to, setTo] = useState(summary.to ?? "");
  const problem = rangeProblem(from, to);

  const apply = () => {
    if (problem || reloading) return;
    onRange({ ...(from ? { from } : {}), ...(to ? { to } : {}) });
  };
  // Hosts sandbox the widget, and a sandbox without allow-forms never fires a
  // form's submit event. So Apply works on its own click, and Enter in a date
  // field does the same; onSubmit only stops a host that allows forms from
  // navigating the frame.
  const submit = (e: FormEvent) => {
    e.preventDefault();
    apply();
  };
  const enterApplies = (e: KeyboardEvent<HTMLFormElement>) => {
    if (e.key === "Enter" && e.target instanceof HTMLInputElement) {
      e.preventDefault();
      apply();
    }
  };

  return (
    <form className="range" onSubmit={submit} onKeyDown={enterApplies} aria-label="Date range">
      <label>
        From <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
      </label>
      <label>
        To <input type="date" value={to} onChange={(e) => setTo(e.target.value)} />
      </label>
      <button type="button" onClick={apply} disabled={reloading || problem !== null}>
        {reloading ? "Loading…" : "Apply"}
      </button>
      {problem ? (
        <span className="error" role="status">
          {problem}
        </span>
      ) : null}
    </form>
  );
}
