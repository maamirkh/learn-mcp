// The orders-table widget with sample list_orders results and a fake
// loadPage in place of the host: every state, Load more, and untrusted text.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ToolResult } from "../src/shared/host";
import { OrdersTable, type OrdersTableProps } from "../src/orders-table/OrdersTable";
import { MAX_ROWS, queryFrom, readOrdersResult, type OrderRow } from "../src/orders-table/orders";

afterEach(cleanup);

const row = (n: number, extra: Partial<OrderRow> = {}): OrderRow => ({
  orderNumber: `SO-${1000 + n}`,
  status: "paid",
  orderedAt: `2026-12-${String((n % 28) + 1).padStart(2, "0")}T10:00:00.000Z`,
  customer: `Customer ${n}`,
  lineCount: 1,
  totalCents: 1000 + n,
  ...extra,
});
const rows = (from: number, count: number) => Array.from({ length: count }, (_, i) => row(from + i));

/** A list_orders result shaped exactly like the server's. */
const ordersResult = (orders: OrderRow[]): ToolResult => ({
  content: [{ type: "text", text: orders.length ? `${orders.length} order(s):\n...` : "No orders found for this company yet." }],
  structuredContent: { orders },
});

const noLoad = () => Promise.reject(new Error("not expected"));

function show(props: Partial<OrdersTableProps>) {
  return render(<OrdersTable connection="connected" result={null} args={null} loadPage={noLoad} {...props} />);
}

const bodyRows = () => within(screen.getByRole("table")).getAllByRole("row").slice(1);

describe("OrdersTable states", () => {
  it("says it is connecting, then waiting for the result", () => {
    const { rerender } = show({ connection: "connecting" });
    expect(screen.getByText("Connecting…")).toBeTruthy();
    rerender(<OrdersTable connection="connected" result={null} args={null} loadPage={noLoad} />);
    expect(screen.getByText("Waiting for the orders…")).toBeTruthy();
  });

  it("shows a connection error as an alert", () => {
    show({ connection: { error: "no host" } });
    expect(screen.getByRole("alert").textContent).toContain("no host");
  });

  it("says there are no orders when the list is empty, with the status asked for", () => {
    const { rerender } = show({ result: ordersResult([]) });
    expect(screen.getByText("No orders found for this company.")).toBeTruthy();
    rerender(<OrdersTable connection="connected" result={ordersResult([])} args={{ status: "shipped" }} loadPage={noLoad} />);
    expect(screen.getByText("No shipped orders found for this company.")).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("shows the tool's own error message when isError is set", () => {
    show({ result: { content: [{ type: "text", text: "The sales data for this company could not be read right now. Try again shortly." }], isError: true } });
    expect(screen.getByRole("alert").textContent).toBe("The sales data for this company could not be read right now. Try again shortly.");
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("renders the orders as an accessible table, money from cents as the tool does", () => {
    show({ result: ordersResult([row(2, { customer: "Cedar & Sons", totalCents: 12345, lineCount: 3, status: "shipped" }), row(1, { totalCents: 900 })]) });
    const table = screen.getByRole("table");
    expect(table.querySelector("caption")?.textContent).toBe("2 most recent orders");
    const headers = within(table).getAllByRole("columnheader");
    expect(headers.map((h) => h.textContent)).toEqual(["Order", "Date", "Customer", "Status", "Lines", "Total"]);
    for (const h of headers) expect(h.getAttribute("scope")).toBe("col");
    const [first, second] = bodyRows();
    expect(within(first!).getByRole("rowheader").textContent).toBe("SO-1002");
    expect(first!.textContent).toContain("Cedar & Sons");
    expect(first!.textContent).toContain("123.45");
    expect(first!.textContent).toContain("shipped");
    expect(second!.textContent).toContain("9.00");
  });

  it("falls back to JSON in the text, then to the plain text summary, without structuredContent", () => {
    const { rerender } = show({ result: { content: [{ type: "text", text: JSON.stringify({ orders: [row(1)] }) }] } });
    expect(bodyRows()).toHaveLength(1);
    rerender(<OrdersTable connection="connected" result={{ content: [{ type: "text", text: "1 order(s):\nSO-1001 ..." }] }} args={null} loadPage={noLoad} />);
    expect(screen.queryByRole("table")).toBeNull();
    expect(screen.getByText(/1 order\(s\):/)).toBeTruthy();
  });
});

describe("Load more", () => {
  it("is offered only when a full page came back below the 50-row cap", () => {
    const { rerender } = show({ result: ordersResult(rows(1, 5)), args: { limit: 10 } });
    expect(screen.queryByRole("button")).toBeNull();
    rerender(<OrdersTable connection="connected" result={ordersResult(rows(1, 20))} args={{}} loadPage={noLoad} />);
    expect(screen.getByRole("button", { name: "Load more" })).toBeTruthy();
    rerender(<OrdersTable connection="connected" result={ordersResult(rows(1, 50))} args={{ limit: 50 }} loadPage={noLoad} />);
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByText(/Showing the 50 most recent/)).toBeTruthy();
  });

  it("calls list_orders again with a bigger limit and the same status, and appends only the new rows", async () => {
    const loadPage = vi.fn(async () => ordersResult(rows(1, 30)));
    show({ result: ordersResult(rows(1, 15)), args: { status: "paid", limit: 15 }, loadPage });
    const button = screen.getByRole("button", { name: "Load more" });
    // A real <button>, so the keyboard reaches it.
    expect(button.tagName).toBe("BUTTON");
    expect(button.getAttribute("type")).toBe("button");
    await act(async () => fireEvent.click(button));
    expect(loadPage).toHaveBeenCalledWith({ status: "paid", limit: 30 });
    expect(bodyRows().map((r) => within(r).getByRole("rowheader").textContent)).toEqual(rows(1, 30).map((o) => o.orderNumber));
    // A full page again (30 of 30): one more step, capped at 50.
    loadPage.mockResolvedValueOnce(ordersResult(rows(1, 42)));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Load more" })));
    expect(loadPage).toHaveBeenLastCalledWith({ status: "paid", limit: 45 });
    expect(bodyRows()).toHaveLength(42);
    // Fewer than asked for: that was everything.
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("keeps the rows and offers a retry when the call fails or returns an error", async () => {
    const loadPage = vi.fn<OrdersTableProps["loadPage"]>().mockRejectedValueOnce(new Error("network down"));
    show({ result: ordersResult(rows(1, 20)), args: {}, loadPage });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Load more" })));
    expect(screen.getByRole("alert").textContent).toBe("Could not load more orders. Check the connection and try again.");
    expect(bodyRows()).toHaveLength(20);

    loadPage.mockResolvedValueOnce({ content: [{ type: "text", text: "The sales data for this company could not be read right now." }], isError: true });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Try again" })));
    // A tool error shows the server's own words (review fix, Phase 6).
    expect(screen.getByRole("alert").textContent).toBe("The sales data for this company could not be read right now.");
    expect(bodyRows()).toHaveLength(20);

    loadPage.mockResolvedValueOnce(ordersResult(rows(1, 25)));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Try again" })));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(bodyRows()).toHaveLength(25);
    expect(loadPage).toHaveBeenLastCalledWith({ limit: 40 });
  });

  it("starts over when the model calls list_orders again", async () => {
    const loadPage = vi.fn(async () => ordersResult(rows(1, 40)));
    const { rerender } = show({ result: ordersResult(rows(1, 20)), args: {}, loadPage });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Load more" })));
    expect(bodyRows()).toHaveLength(40);
    rerender(<OrdersTable connection="connected" result={ordersResult([row(90)])} args={{ status: "cancelled" }} loadPage={loadPage} />);
    expect(bodyRows()).toHaveLength(1);
    expect(screen.getByRole("table").querySelector("caption")?.textContent).toBe("1 most recent cancelled orders");
  });
});

describe("review fixes (Phase 6)", () => {
  it("offers no Load more when the host sent no tool input, so the status filter cannot be lost", () => {
    show({ result: ordersResult(rows(1, 20).map((o) => ({ ...o, status: "shipped" }))), args: null });
    expect(bodyRows()).toHaveLength(20);
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
  });

  it("shows the bigger page in the server's order, so an order created meanwhile is at the top", async () => {
    const fresh = [row(99, { orderNumber: "SO-2000" }), ...rows(1, 39)];
    show({ result: ordersResult(rows(1, 20)), args: {}, loadPage: async () => ordersResult(fresh) });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Load more" })));
    const numbers = bodyRows().map((r) => within(r).getByRole("rowheader").textContent);
    expect(numbers[0]).toBe("SO-2000");
    expect(numbers).toHaveLength(40);
  });
});

describe("races (review fixes, Phase 6)", () => {
  it("drops a Load more page that comes back after the model sent a new result", async () => {
    let finish: (r: ToolResult) => void = () => {};
    const loadPage = vi.fn(() => new Promise<ToolResult>((resolve) => (finish = resolve)));
    const { rerender } = show({ result: ordersResult(rows(1, 20)), args: {}, loadPage });
    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    rerender(<OrdersTable connection="connected" result={ordersResult([row(90)])} args={{ status: "cancelled" }} loadPage={loadPage} />);
    await act(async () => finish(ordersResult(rows(1, 40))));
    expect(bodyRows()).toHaveLength(1);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("sends one Load more at a time, even on a double click", async () => {
    let finish: (r: ToolResult) => void = () => {};
    const loadPage = vi.fn(() => new Promise<ToolResult>((resolve) => (finish = resolve)));
    show({ result: ordersResult(rows(1, 20)), args: {}, loadPage });
    const button = screen.getByRole("button", { name: "Load more" });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(loadPage).toHaveBeenCalledTimes(1);
    await act(async () => finish(ordersResult(rows(1, 40))));
    expect(bodyRows()).toHaveLength(40);
  });
});

describe("untrusted text", () => {
  it("renders a customer name containing an <img onerror> tag as plain text, creating no image", () => {
    const hostile = `Bolts <img src=x onerror="alert('xss')"> & Nuts`;
    const { container } = show({ result: ordersResult([row(1, { customer: hostile })]) });
    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByText(hostile)).toBeTruthy();
  });

  it("shows hostile text in a tool error and the text fallback as text too", () => {
    const hostile = `<img src=x onerror="alert(1)">`;
    const { container, rerender } = show({ result: { content: [{ type: "text", text: hostile }], isError: true } });
    expect(container.querySelector("img")).toBeNull();
    rerender(<OrdersTable connection="connected" result={{ content: [{ type: "text", text: hostile }] }} args={null} loadPage={noLoad} />);
    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByText(hostile)).toBeTruthy();
  });
});

describe("reading results and arguments", () => {
  it("ignores structuredContent that is not a list of orders", () => {
    expect(readOrdersResult({ content: [{ type: "text", text: "hi" }], structuredContent: { orders: [{ orderNumber: 1 }] } })).toEqual({ kind: "text", text: "hi" });
    expect(readOrdersResult({ content: [] })).toMatchObject({ kind: "error" });
  });

  it("keeps the limit within list_orders' 1 to 50, defaulting to 20", () => {
    expect(queryFrom(null)).toEqual({ limit: 20 });
    expect(queryFrom({ limit: 500, status: "paid" })).toEqual({ limit: MAX_ROWS, status: "paid" });
    expect(queryFrom({ limit: 0 })).toEqual({ limit: 1 });
    expect(queryFrom({ limit: "7" })).toEqual({ limit: 20 });
  });
});
