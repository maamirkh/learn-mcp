// The order-form widget with sample open_order_form results and a fake
// createOrder in place of the host: every state, validation, lines, the
// estimate, submitting once, success, server errors, read-only and empty lists.
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ToolResult } from "../src/shared/host";
import { OrderForm, type OrderFormProps } from "../src/order-form/OrderForm";
import { estimateCents, type FormOptions, newDraft, suggestOrderNumber, toArguments, validate } from "../src/order-form/form";

afterEach(cleanup);

const CEDAR = "a1000000-0000-4000-8000-000000000002";
const options = (extra: Partial<FormOptions> = {}): FormOptions => ({
  canCreateOrders: true,
  customers: [
    { id: "a1000000-0000-4000-8000-000000000001", name: "Bayside Hardware" },
    { id: CEDAR, name: "Cedar Lane Builders" },
  ],
  products: [
    { sku: "HS-ROPE-10", name: "Marine rope, 10 m", priceCents: 2499 },
    { sku: "HS-CLEAT-S", name: "Steel cleat, small", priceCents: 899 },
  ],
  customersTruncated: false,
  productsTruncated: false,
  ...extra,
});
const result = (o: FormOptions): ToolResult => ({ content: [{ type: "text", text: "Order form: ..." }], structuredContent: { ...o } });

/** create_order's result, shaped like the server's. */
const created = (orderNumber = "SO-20261211-143200"): ToolResult => ({
  content: [{ type: "text", text: `Created order ${orderNumber} ...` }],
  structuredContent: {
    order: {
      orderNumber,
      status: "paid",
      customer: "Cedar Lane Builders",
      customerId: CEDAR,
      orderedAt: "2026-12-11T14:32:00.000Z",
      city: null,
      totalCents: 2 * 2500,
      items: [{ lineNo: 1, sku: "HS-ROPE-10", product: "Marine rope, 10 m", quantity: 2, unitPriceCents: 2500, lineTotalCents: 5000 }],
    },
  },
});

const NOW = () => new Date(2026, 11, 11, 14, 32);
const noCreate = () => Promise.reject(new Error("not expected"));

function show(props: Partial<OrderFormProps>) {
  return render(<OrderForm connection="connected" result={null} createOrder={noCreate} now={NOW} {...props} />);
}

const field = (label: string) => screen.getByLabelText(label) as HTMLInputElement | HTMLSelectElement;
const set = (label: string, value: string) => fireEvent.change(field(label), { target: { value } });
const submit = () => fireEvent.click(screen.getByRole("button", { name: "Create order" }));

/** Fills a valid order: Cedar, paid, 2 x rope. */
function fillValid() {
  set("Customer", CEDAR);
  set("Status", "paid");
  set("Product, line 1", "HS-ROPE-10");
  set("Quantity, line 1", "2");
}

describe("OrderForm states", () => {
  it("says it is connecting, then waiting for the form", () => {
    const { rerender } = show({ connection: "connecting" });
    expect(screen.getByText("Connecting…")).toBeTruthy();
    rerender(<OrderForm connection="connected" result={null} createOrder={noCreate} now={NOW} />);
    expect(screen.getByText("Waiting for the order form…")).toBeTruthy();
  });

  it("shows a connection error and a tool error as alerts", () => {
    const { rerender } = show({ connection: { error: "no host" } });
    expect(screen.getByRole("alert").textContent).toContain("no host");
    rerender(<OrderForm connection="connected" result={{ content: [{ type: "text", text: "The sales data for this company could not be read right now." }], isError: true }} createOrder={noCreate} now={NOW} />);
    expect(screen.getByRole("alert").textContent).toBe("The sales data for this company could not be read right now.");
  });

  it("falls back to the tool's text without structuredContent", () => {
    show({ result: { content: [{ type: "text", text: "Order form: 2 customer(s) and 2 product(s)." }] } });
    expect(screen.getByText("Order form: 2 customer(s) and 2 product(s).")).toBeTruthy();
    expect(screen.queryByRole("form")).toBeNull();
  });

  it("shows a labelled form with a suggested order number", () => {
    show({ result: result(options()) });
    expect(screen.getByRole("form", { name: "New order" })).toBeTruthy();
    expect(field("Order number").value).toBe("SO-20261211-143200");
    expect(field("Status").value).toBe("pending");
    expect(within(field("Customer") as HTMLSelectElement).getAllByRole("option").map((o) => o.textContent)).toEqual(["Choose a customer…", "Bayside Hardware", "Cedar Lane Builders"]);
    expect(screen.getByRole("button", { name: "Create order" })).toBeTruthy();
  });

  it("explains what is missing when there are no customers or no products", () => {
    const { rerender } = show({ result: result(options({ customers: [] })) });
    expect(screen.getByText(/no customers yet\. Add one with create_customer/)).toBeTruthy();
    expect(screen.queryByRole("form")).toBeNull();
    rerender(<OrderForm connection="connected" result={result(options({ products: [] }))} createOrder={noCreate} now={NOW} />);
    expect(screen.getByText(/no products yet\. Add one with create_product/)).toBeTruthy();
    rerender(<OrderForm connection="connected" result={result(options({ customers: [], products: [] }))} createOrder={noCreate} now={NOW} />);
    expect(screen.getByText(/create_customer.*create_product/)).toBeTruthy();
  });

  it("says when a list was cut short", () => {
    show({ result: result(options({ customersTruncated: true, productsTruncated: true })) });
    expect(screen.getByText("Showing the first 100 customers by name.")).toBeTruthy();
    expect(screen.getByText("Showing the first 100 products by name.")).toBeTruthy();
  });

  it("shows a member the form read-only, with no submit button", () => {
    const createOrder = vi.fn(noCreate);
    show({ result: result(options({ canCreateOrders: false })), createOrder });
    expect(screen.getByText(/Only an owner or admin of this company can create orders/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Create order" })).toBeNull();
    expect((field("Customer") as HTMLSelectElement).disabled || field("Customer").closest("fieldset")!.disabled).toBe(true);
    fireEvent.submit(screen.getByRole("form"));
    expect(createOrder).not.toHaveBeenCalled();
  });
});

describe("validation", () => {
  it("shows nothing until the first submit, then links each error to its field", () => {
    const createOrder = vi.fn(noCreate);
    show({ result: result(options()), createOrder });
    set("Order number", "SO 1001!");
    expect(screen.queryByText(/letters, digits and dashes/)).toBeNull();
    submit();
    expect(createOrder).not.toHaveBeenCalled();
    const orderNumber = field("Order number");
    expect(orderNumber.getAttribute("aria-invalid")).toBe("true");
    expect(document.getElementById(orderNumber.getAttribute("aria-describedby")!)!.textContent).toBe("Order numbers use letters, digits and dashes, up to 32 characters.");
    expect(document.getElementById(field("Customer").getAttribute("aria-describedby")!)!.textContent).toBe("Choose a customer.");
    expect(document.getElementById(field("Product, line 1").getAttribute("aria-describedby")!)!.textContent).toBe("Choose a product.");
  });

  it("checks quantity bounds the way create_order does", () => {
    show({ result: result(options()) });
    fillValid();
    for (const bad of ["0", "-1", "10001", "1.5", ""]) {
      set("Quantity, line 1", bad);
      submit();
      expect(field("Quantity, line 1").getAttribute("aria-invalid"), bad).toBe("true");
    }
    set("Quantity, line 1", "10000");
    expect(field("Quantity, line 1").getAttribute("aria-invalid")).toBeNull();
  });

  it("refuses the same SKU on two lines", () => {
    show({ result: result(options()) });
    fillValid();
    fireEvent.click(screen.getByRole("button", { name: "Add line" }));
    // The picker disables a used product; a forced value is still caught.
    const second = field("Product, line 2") as HTMLSelectElement;
    expect(within(second).getByRole("option", { name: /Marine rope/ }).hasAttribute("disabled")).toBe(true);
    set("Product, line 2", "HS-ROPE-10");
    submit();
    expect(document.getElementById(second.getAttribute("aria-describedby")!)!.textContent).toBe("This product is already on another line.");
  });

  it("requires at least one line (the rule behind the disabled Remove button)", () => {
    const draft = { ...newDraft(NOW()), customerId: CEDAR, lines: [] };
    expect(validate(draft, options()).lines).toBe("An order needs at least one line.");
    show({ result: result(options()) });
    expect((screen.getByRole("button", { name: "Remove line 1" }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("lines and the estimate", () => {
  it("adds and removes lines, up to one per listed product", () => {
    show({ result: result(options()) });
    const add = screen.getByRole("button", { name: "Add line" }) as HTMLButtonElement;
    fireEvent.click(add);
    expect(screen.getByLabelText("Product, line 2")).toBeTruthy();
    // Two products listed, two lines: no third line to fill.
    expect(add.disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Remove line 1" }));
    expect(screen.queryByLabelText("Product, line 2")).toBeNull();
    expect(screen.getByLabelText("Product, line 1")).toBeTruthy();
  });

  it("estimates the total from listed prices and says the server sets the final price", () => {
    show({ result: result(options()) });
    const estimate = () => screen.getByText(/Estimated total:/).querySelector("strong")!.textContent;
    expect(estimate()).toBe("0.00");
    set("Product, line 1", "HS-ROPE-10");
    set("Quantity, line 1", "2");
    expect(estimate()).toBe("49.98");
    fireEvent.click(screen.getByRole("button", { name: "Add line" }));
    set("Product, line 2", "HS-CLEAT-S");
    set("Quantity, line 2", "5");
    expect(estimate()).toBe("94.93");
    set("Quantity, line 2", "abc");
    expect(estimate()).toBe("49.98");
    expect(screen.getByText(/The server sets each line's price/)).toBeTruthy();
    expect(estimateCents({ ...newDraft(NOW()), lines: [{ key: 1, sku: "NOPE", quantity: "3" }] }, options().products)).toBe(0);
  });
});

describe("submitting", () => {
  it("sends exactly create_order's arguments once, even on a double click, then shows the created order", async () => {
    let finish: (r: ToolResult) => void = () => {};
    const createOrder = vi.fn(() => new Promise<ToolResult>((resolve) => (finish = resolve)));
    const notifyCreated = vi.fn();
    show({ result: result(options()), createOrder, notifyCreated });
    fillValid();
    // Two clicks on the same button in a row, then an Enter-key style submit.
    const button = screen.getByRole("button", { name: "Create order" });
    fireEvent.click(button);
    fireEvent.click(button);
    fireEvent.submit(screen.getByRole("form"));
    expect(createOrder).toHaveBeenCalledTimes(1);
    expect(createOrder).toHaveBeenCalledWith({ order_number: "SO-20261211-143200", customer_id: CEDAR, status: "paid", items: [{ sku: "HS-ROPE-10", quantity: 2 }] });
    const busy = screen.getByRole("button", { name: "Creating…" }) as HTMLButtonElement;
    expect(busy.disabled).toBe(true);

    await act(async () => finish(created()));
    expect(screen.getByRole("status").textContent).toBe("Created order SO-20261211-143200");
    expect(screen.getByText(/Cedar Lane Builders/)).toBeTruthy();
    const table = screen.getByRole("table");
    expect(within(table).getByText("Marine rope, 10 m (HS-ROPE-10)")).toBeTruthy();
    // The total is the server's (25.00 each), not the estimate (24.99).
    expect(within(table).getAllByText("50.00")).toHaveLength(2);
    expect(notifyCreated).toHaveBeenCalledWith(expect.objectContaining({ orderNumber: "SO-20261211-143200", totalCents: 5000 }));

    fireEvent.click(screen.getByRole("button", { name: "Create another" }));
    expect(field("Customer").value).toBe("");
    expect(field("Order number").value).toBe("SO-20261211-143200");
  });

  it("keeps working when telling the model fails", async () => {
    show({ result: result(options()), createOrder: async () => created(), notifyCreated: () => Promise.reject(new Error("not supported")) });
    fillValid();
    await act(async () => submit());
    expect(screen.getByRole("status").textContent).toBe("Created order SO-20261211-143200");
  });

  it("shows the server's message on isError and keeps everything typed", async () => {
    const createOrder = vi.fn(async (): Promise<ToolResult> => ({ content: [{ type: "text", text: "Order number SO-20261211-143200 is already used in this company." }], isError: true }));
    show({ result: result(options()), createOrder });
    fillValid();
    await act(async () => submit());
    expect(screen.getByRole("alert").textContent).toBe("Order number SO-20261211-143200 is already used in this company.");
    expect(field("Customer").value).toBe(CEDAR);
    expect(field("Status").value).toBe("paid");
    expect(field("Quantity, line 1").value).toBe("2");
    // Fixing the number and sending again works.
    createOrder.mockResolvedValueOnce(created("SO-1001-B"));
    set("Order number", "SO-1001-B");
    expect(screen.queryByRole("alert")).toBeNull();
    await act(async () => submit());
    expect(createOrder).toHaveBeenLastCalledWith(expect.objectContaining({ order_number: "SO-1001-B" }));
    expect(screen.getByRole("status").textContent).toBe("Created order SO-1001-B");
  });

  it("shows a recoverable error when the call itself fails, keeping the input", async () => {
    show({ result: result(options()), createOrder: () => Promise.reject(new Error("network down")) });
    fillValid();
    await act(async () => submit());
    expect(screen.getByRole("alert").textContent).toBe("No answer came back, so the order may or may not have been created. Check the orders list (list_orders) before sending it again. Nothing you typed was lost.");
    expect(field("Customer").value).toBe(CEDAR);
    expect((screen.getByRole("button", { name: "Create order" }) as HTMLButtonElement).disabled).toBe(false);
  });
});

describe("sandboxed hosts (review fix, Phase 6)", () => {
  // A host sandbox without allow-forms never fires a form's submit event, so
  // the form must not depend on it: the button sends on its own click, and
  // Enter in a text field sends too.
  it("sends from the button's own click, with no form submit event", async () => {
    const createOrder = vi.fn(async () => created());
    show({ result: result(options()), createOrder });
    fillValid();
    const button = screen.getByRole("button", { name: "Create order" });
    expect(button.getAttribute("type")).toBe("button");
    const onSubmit = vi.fn();
    screen.getByRole("form").addEventListener("submit", onSubmit);
    await act(async () => fireEvent.click(button));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(createOrder).toHaveBeenCalledTimes(1);
  });

  it("sends on Enter in the order number field", async () => {
    const createOrder = vi.fn(async () => created());
    show({ result: result(options()), createOrder });
    fillValid();
    await act(async () => fireEvent.keyDown(field("Order number"), { key: "Enter" }));
    expect(createOrder).toHaveBeenCalledTimes(1);
  });
});

describe("helpers", () => {
  it("suggests an order number create_order accepts", () => {
    expect(suggestOrderNumber(new Date(2027, 0, 5, 9, 7, 5))).toBe("SO-20270105-090705");
    expect(suggestOrderNumber(NOW())).toMatch(/^[A-Za-z0-9-]{1,32}$/);
  });

  it("suggests a different number for an order created a second later (review fix, Phase 6)", () => {
    expect(suggestOrderNumber(new Date(2026, 11, 11, 14, 32, 1))).not.toBe(suggestOrderNumber(new Date(2026, 11, 11, 14, 32, 2)));
  });

  it("builds create_order's arguments with no price, company or user", () => {
    const args = toArguments({ orderNumber: " SO-1 ", customerId: CEDAR, status: "pending", lines: [{ key: 1, sku: "HS-ROPE-10", quantity: "3" }] });
    expect(args).toEqual({ order_number: "SO-1", customer_id: CEDAR, status: "pending", items: [{ sku: "HS-ROPE-10", quantity: 3 }] });
    expect(Object.keys(args).sort()).toEqual(["customer_id", "items", "order_number", "status"]);
  });
});

describe("untrusted names", () => {
  it("shows customer and product names containing an <img onerror> tag as text, creating no image", async () => {
    const hostile = `<img src=x onerror="alert('xss')">`;
    const o = options({ customers: [{ id: CEDAR, name: `Cedar ${hostile}` }], products: [{ sku: "HS-ROPE-10", name: `Rope ${hostile}`, priceCents: 2499 }] });
    const createOrder = vi.fn(async (): Promise<ToolResult> => {
      const r = created();
      const order = (r.structuredContent as { order: Record<string, any> }).order;
      order.customer = `Cedar ${hostile}`;
      order.items[0].product = `Rope ${hostile}`;
      return r;
    });
    const { container } = show({ result: result(o), createOrder });
    expect(container.querySelector("img")).toBeNull();
    expect(within(field("Customer") as HTMLSelectElement).getByRole("option", { name: `Cedar ${hostile}` })).toBeTruthy();
    expect(within(field("Product, line 1") as HTMLSelectElement).getByRole("option", { name: `Rope ${hostile} (HS-ROPE-10) – 24.99` })).toBeTruthy();
    fillValid();
    await act(async () => submit());
    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByText(`Rope ${hostile} (HS-ROPE-10)`)).toBeTruthy();
  });
});
