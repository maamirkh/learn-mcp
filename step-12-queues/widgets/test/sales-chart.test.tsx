// The sales-chart widget with sample sales_summary results and a fake
// loadSummary in place of the host: every state, the chart and table showing
// the same numbers, edge values, the date filter, theme and untrusted names.
import { applyDocumentTheme } from "@modelcontextprotocol/ext-apps";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ToolResult } from "../src/shared/host";
import { SalesChart, type SalesChartProps } from "../src/sales-chart/SalesChart";
import { maxOf, money, queryFrom, rangeProblem, readSummaryResult, type SalesSummary, share, shorten } from "../src/sales-chart/summary";

afterEach(cleanup);

const summary = (extra: Partial<SalesSummary> = {}): SalesSummary => ({
  from: null,
  to: null,
  orderCount: 4,
  revenueCents: 50050,
  cancelledCount: 2,
  byStatus: { pending: 0, paid: 3, shipped: 1, cancelled: 2 },
  topProducts: [
    { sku: "BOLT-10", product: "Bolts 10mm", quantity: 40, revenueCents: 30000 },
    { sku: "NUT-10", product: "Nuts 10mm", quantity: 25, revenueCents: 20050 },
  ],
  ...extra,
});

/** A sales_summary result shaped exactly like the server's. */
const result = (s: SalesSummary): ToolResult => ({ content: [{ type: "text", text: "Sales: ..." }], structuredContent: { summary: s } });

const noLoad = () => Promise.reject(new Error("not expected"));

function show(props: Partial<SalesChartProps>) {
  return render(<SalesChart connection="connected" result={null} loadSummary={noLoad} {...props} />);
}

const charts = () => screen.getAllByRole("img");
const barValues = (svg: Element) => Array.from(svg.querySelectorAll("rect.chart-bar")).map((r) => Number(r.getAttribute("width")));
const showTable = () => fireEvent.click(screen.getByRole("button", { name: "Show as table" }));

describe("SalesChart states", () => {
  it("says it is connecting, then waiting for the result", () => {
    const { rerender } = show({ connection: "connecting" });
    expect(screen.getByText("Connecting…")).toBeTruthy();
    rerender(<SalesChart connection="connected" result={null} loadSummary={noLoad} />);
    expect(screen.getByText("Waiting for the sales summary…")).toBeTruthy();
  });

  it("shows a connection error as an alert", () => {
    show({ connection: { error: "no host" } });
    expect(screen.getByRole("alert").textContent).toContain("no host");
  });

  it("shows the tool's own error message when isError is set", () => {
    show({ result: { content: [{ type: "text", text: "from must be on or before to." }], isError: true } });
    expect(screen.getByRole("alert").textContent).toBe("from must be on or before to.");
    expect(screen.queryByRole("img")).toBeNull();
  });

  it("falls back to the text summary without structuredContent", () => {
    show({ result: { content: [{ type: "text", text: "Sales: 4 order(s), revenue 500.50, 2 cancelled." }] } });
    expect(screen.getByText(/revenue 500\.50/)).toBeTruthy();
    expect(screen.queryByRole("img")).toBeNull();
  });

  it("reads a summary sent as JSON text", () => {
    show({ result: { content: [{ type: "text", text: JSON.stringify({ summary: summary() }) }] } });
    expect(charts()).toHaveLength(2);
  });

  it("says there is no data when the company has no orders, naming the range", () => {
    show({ result: result(summary({ from: "2026-01-01", to: null, orderCount: 0, revenueCents: 0, cancelledCount: 0, byStatus: { pending: 0, paid: 0, shipped: 0, cancelled: 0 }, topProducts: [] })) });
    expect(screen.getByText("No sales data for this company, from 2026-01-01 to today.")).toBeTruthy();
    expect(screen.queryByRole("img")).toBeNull();
    // The date filter stays, so the user can try another range.
    expect(screen.getByRole("form", { name: "Date range" })).toBeTruthy();
  });

  it("shows stat tiles and two labelled charts", () => {
    show({ result: result(summary()) });
    const tiles = screen.getByLabelText("Sales, all time");
    expect(within(tiles).getByText("Orders").nextElementSibling?.textContent).toBe("4");
    expect(within(tiles).getByText("Revenue").nextElementSibling?.textContent).toBe("500.50");
    expect(within(tiles).getByText("Cancelled").nextElementSibling?.textContent).toBe("2");
    const [byStatus, top] = charts();
    expect(byStatus!.tagName.toLowerCase()).toBe("svg");
    expect(byStatus!.getAttribute("aria-label")).toBe("Orders by status, all time: pending 0, paid 3, shipped 1, cancelled 2.");
    expect(top!.getAttribute("aria-label")).toBe("Top products by revenue, all time: Bolts 10mm 300.00, Nuts 10mm 200.50.");
  });
});

describe("chart and table agree", () => {
  it("shows the same numbers in the chart and in the table view", () => {
    show({ result: result(summary()) });
    const [byStatus, top] = charts();
    const chartStatus = Array.from(byStatus!.querySelectorAll("rect.chart-bar")).map((r) => Number(r.getAttribute("data-value")));
    const chartRevenue = Array.from(top!.querySelectorAll("text.chart-value")).map((t) => t.textContent);
    // The longest bar is the biggest value; the others are in proportion.
    const widths = barValues(byStatus!);
    expect(widths[1]).toBeGreaterThan(widths[2]!);
    expect(widths[1]! / widths[2]!).toBeCloseTo(3, 5);

    showTable();
    expect(screen.queryByRole("img")).toBeNull();
    const [statusTable, productTable] = screen.getAllByRole("table");
    expect(statusTable!.querySelector("caption")?.textContent).toBe("Orders by status, all time");
    const tableStatus = within(statusTable!).getAllByRole("row").slice(1).map((r) => Number(r.querySelector("td")!.textContent));
    expect(tableStatus).toEqual(chartStatus);
    expect(tableStatus).toEqual([0, 3, 1, 2]);
    const tableRevenue = within(productTable!).getAllByRole("row").slice(1).map((r) => r.querySelectorAll("td")[2]!.textContent);
    expect(tableRevenue).toEqual(chartRevenue);
    expect(tableRevenue).toEqual(["300.00", "200.50"]);
    for (const h of within(productTable!).getAllByRole("columnheader")) expect(h.getAttribute("scope")).toBe("col");

    fireEvent.click(screen.getByRole("button", { name: "Show as chart" }));
    expect(charts()).toHaveLength(2);
  });

  it("marks the toggle as pressed for screen readers", () => {
    show({ result: result(summary()) });
    const toggle = screen.getByRole("button", { name: "Show as table" });
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    showTable();
    expect(screen.getByRole("button", { name: "Show as chart" }).getAttribute("aria-pressed")).toBe("true");
  });
});

describe("edge values", () => {
  const allNumbers = (container: HTMLElement) => Array.from(container.querySelectorAll("rect, text")).flatMap((el) => [el.getAttribute("width"), el.textContent]);

  it("renders a single value and a zero without NaN or Infinity", () => {
    const { container } = show({
      result: result(summary({ orderCount: 0, cancelledCount: 1, revenueCents: 0, byStatus: { pending: 0, paid: 0, shipped: 0, cancelled: 1 }, topProducts: [{ sku: "X", product: "Only one", quantity: 0, revenueCents: 0 }] })),
    });
    expect(allNumbers(container).join(" ")).not.toMatch(/NaN|Infinity/);
    const [byStatus, top] = charts();
    expect(barValues(byStatus!).filter((w) => w > 0)).toHaveLength(1);
    expect(barValues(top!)).toEqual([0]);
    expect(top!.getAttribute("aria-label")).toBe("Top products by revenue, all time: Only one 0.00.");
  });

  it("handles no products and very large values", () => {
    const huge = 9_007_199_254_740_000; // near Number.MAX_SAFE_INTEGER
    const { container } = show({ result: result(summary({ revenueCents: huge, orderCount: 2_000_000_000, byStatus: { pending: 2_000_000_000, paid: 1, shipped: 0, cancelled: 0 }, topProducts: [] })) });
    expect(screen.getByText("No products sold in this range.")).toBeTruthy();
    expect(within(screen.getByLabelText("Sales, all time")).getByText("Revenue").nextElementSibling?.textContent).toBe(money(huge));
    const widths = barValues(charts()[0]!);
    expect(Math.max(...widths)).toBeLessThanOrEqual(480);
    expect(widths.every((w) => Number.isFinite(w) && w >= 0)).toBe(true);
    expect(allNumbers(container).join(" ")).not.toMatch(/NaN|Infinity/);
  });

  it("keeps the bar arithmetic safe", () => {
    expect(share(5, 0)).toBe(0);
    expect(share(0, 0)).toBe(0);
    expect(share(Number.NaN, 10)).toBe(0);
    expect(share(10, 10)).toBe(1);
    expect(share(20, 10)).toBe(1);
    expect(maxOf([])).toBe(0);
    expect(maxOf([0, Number.NaN, 3])).toBe(3);
    expect(money(0)).toBe("0.00");
    expect(money(5)).toBe("0.05");
  });
});

describe("date range", () => {
  it("runs sales_summary again with only the dates the tool accepts, and shows the new numbers", async () => {
    const loadSummary = vi.fn(async () => result(summary({ from: "2026-11-01", to: "2026-11-30", orderCount: 1, revenueCents: 900, cancelledCount: 0, byStatus: { pending: 1, paid: 0, shipped: 0, cancelled: 0 }, topProducts: [] })));
    show({ result: result(summary()), loadSummary });
    fireEvent.change(screen.getByLabelText("From"), { target: { value: "2026-11-01" } });
    fireEvent.change(screen.getByLabelText("To"), { target: { value: "2026-11-30" } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Apply" })));
    expect(loadSummary).toHaveBeenCalledWith({ from: "2026-11-01", to: "2026-11-30" });
    expect(charts()[0]!.getAttribute("aria-label")).toMatch(/^Orders by status, from 2026-11-01 to 2026-11-30: pending 1/);
  });

  it("refuses a backwards range before calling the tool", () => {
    const loadSummary = vi.fn(noLoad);
    show({ result: result(summary()), loadSummary });
    fireEvent.change(screen.getByLabelText("From"), { target: { value: "2026-12-31" } });
    fireEvent.change(screen.getByLabelText("To"), { target: { value: "2026-12-01" } });
    expect(screen.getByRole("status").textContent).toBe("The start date must be on or before the end date.");
    expect((screen.getByRole("button", { name: "Apply" }) as HTMLButtonElement).disabled).toBe(true);
    expect(loadSummary).not.toHaveBeenCalled();
  });

  it("keeps the summary and shows a recoverable error when the call fails or the tool errors", async () => {
    const loadSummary = vi.fn<SalesChartProps["loadSummary"]>().mockRejectedValueOnce(new Error("network down"));
    show({ result: result(summary()), loadSummary });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Apply" })));
    expect(screen.getByRole("alert").textContent).toBe("Could not load the sales for that range. Check the connection and try again.");
    expect(charts()).toHaveLength(2);

    loadSummary.mockResolvedValueOnce({ content: [{ type: "text", text: "The sales data for this company could not be read right now." }], isError: true });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Apply" })));
    // A tool error shows the server's own words (review fix, Phase 6).
    expect(screen.getByRole("alert").textContent).toBe("The sales data for this company could not be read right now.");
    expect(charts()[0]!.getAttribute("aria-label")).toMatch(/paid 3/);

    loadSummary.mockResolvedValueOnce(result(summary({ byStatus: { pending: 0, paid: 7, shipped: 1, cancelled: 2 } })));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Apply" })));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(charts()[0]!.getAttribute("aria-label")).toMatch(/paid 7/);
  });

  it("applies one range at a time, and drops an answer that comes back after a new result (review fix, Phase 6)", async () => {
    const pending: ((r: ToolResult) => void)[] = [];
    const loadSummary = vi.fn(() => new Promise<ToolResult>((resolve) => pending.push(resolve)));
    const { rerender } = show({ result: result(summary()), loadSummary });
    const apply = screen.getByRole("button", { name: "Apply" });
    fireEvent.click(apply);
    fireEvent.click(apply);
    fireEvent.keyDown(screen.getByLabelText("From"), { key: "Enter" });
    expect(loadSummary).toHaveBeenCalledTimes(1);
    // The model sends a new result while that range is still loading.
    rerender(<SalesChart connection="connected" result={result(summary({ byStatus: { pending: 4, paid: 0, shipped: 0, cancelled: 0 } }))} loadSummary={loadSummary} />);
    await act(async () => pending[0]!(result(summary({ byStatus: { pending: 0, paid: 9, shipped: 0, cancelled: 0 } }))));
    expect(charts()[0]!.getAttribute("aria-label")).toMatch(/pending 4/);
    expect((screen.getByRole("button", { name: "Apply" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("applies from the button's own click, with no form submit event, and on Enter in a date field (review fix, Phase 6)", async () => {
    const loadSummary = vi.fn(async () => result(summary()));
    show({ result: result(summary()), loadSummary });
    const apply = screen.getByRole("button", { name: "Apply" });
    expect(apply.getAttribute("type")).toBe("button");
    const onSubmit = vi.fn();
    screen.getByRole("form", { name: "Date range" }).addEventListener("submit", onSubmit);
    await act(async () => fireEvent.click(apply));
    expect(onSubmit).not.toHaveBeenCalled();
    await act(async () => fireEvent.keyDown(screen.getByLabelText("To"), { key: "Enter" }));
    expect(loadSummary).toHaveBeenCalledTimes(2);
  });

  it("reads and checks dates", () => {
    expect(queryFrom({ from: "2026-01-01", to: "nope", org: "x" })).toEqual({ from: "2026-01-01" });
    expect(rangeProblem("", "")).toBeNull();
    expect(rangeProblem("2026-01-02", "2026-01-01")).toMatch(/on or before/);
    expect(rangeProblem("01/02/2026", "")).toMatch(/YYYY-MM-DD/);
  });
});

describe("theme", () => {
  it("follows the light or dark theme the host sets on the document", () => {
    for (const theme of ["light", "dark"] as const) {
      applyDocumentTheme(theme);
      expect(document.documentElement.getAttribute("data-theme")).toBe(theme);
      expect(document.documentElement.style.colorScheme).toBe(theme);
      const { container } = show({ result: result(summary()) });
      // Colours come from CSS classes (sales-chart.css), never fixed inline fills.
      const bars = container.querySelectorAll("rect.chart-bar");
      expect(bars.length).toBeGreaterThan(0);
      for (const bar of bars) expect(bar.getAttribute("fill")).toBeNull();
      cleanup();
    }
  });
});

describe("untrusted names", () => {
  it("renders a product name containing an <img onerror> tag as plain text in the chart and the table, creating no image", () => {
    const hostile = `Bolts <img src=x onerror="alert('xss')"> & Nuts`;
    const { container } = show({ result: result(summary({ topProducts: [{ sku: `<img src=x onerror=alert(2)>`, product: hostile, quantity: 1, revenueCents: 100 }] })) });
    expect(container.querySelector("img")).toBeNull();
    expect(charts()[1]!.getAttribute("aria-label")).toContain(hostile);
    showTable();
    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByText(hostile)).toBeTruthy();
    expect(screen.getByText(`<img src=x onerror=alert(2)>`)).toBeTruthy();
  });

  it("shortens long names in the chart only, by whole characters", () => {
    expect(shorten("Short")).toBe("Short");
    expect(shorten("A very long product name that goes on")).toBe("A very long product n…");
    expect(Array.from(shorten("🔩".repeat(30)))).toHaveLength(22);
  });

  it("ignores structuredContent that is not a summary", () => {
    expect(readSummaryResult({ content: [{ type: "text", text: "hi" }], structuredContent: { summary: { orderCount: "4" } } })).toEqual({ kind: "text", text: "hi" });
    expect(readSummaryResult({ content: [] })).toMatchObject({ kind: "error" });
  });
});
