// The local test host's sample results (widget-host/fixtures.ts) are parsed
// with the same readers the widgets use, so the samples cannot drift from what
// the widgets expect (and so from what the tools return).
import { describe, expect, it } from "vitest";
import { ORDER_FORM, ORDERS_TABLE, SALES_CHART } from "../../widget-host/fixtures";
import { readCreateResult, readOptionsResult } from "../src/order-form/form";
import { MAX_ROWS, readOrdersResult } from "../src/orders-table/orders";
import { readSummaryResult } from "../src/sales-chart/summary";

const kindOf = (id: string, isError: boolean | undefined, okKind: string) => (isError ? "error" : okKind);

describe("widget host fixtures", () => {
  it("orders table: every sample reads as orders or an error, and the cap sample is 50 rows", () => {
    for (const f of ORDERS_TABLE.fixtures) {
      const read = readOrdersResult(f.result);
      expect(read.kind, f.id).toBe(kindOf(f.id, f.result.isError, "orders"));
    }
    const cap = readOrdersResult(ORDERS_TABLE.fixtures.find((f) => f.id === "cap")!.result);
    expect(cap.kind === "orders" && cap.orders.length).toBe(MAX_ROWS);
    expect(readOrdersResult(ORDERS_TABLE.callResults.success({ limit: 40 })).kind).toBe("orders");
    expect(readOrdersResult(ORDERS_TABLE.callResults.isError).kind).toBe("error");
  });

  it("sales chart: every sample reads as a summary or an error", () => {
    for (const f of SALES_CHART.fixtures) expect(readSummaryResult(f.result).kind, f.id).toBe(kindOf(f.id, f.result.isError, "summary"));
    expect(readSummaryResult(SALES_CHART.callResults.success({ from: "2026-11-01", to: "2026-11-30" })).kind).toBe("summary");
    expect(readSummaryResult(SALES_CHART.callResults.isError).kind).toBe("error");
  });

  it("order form: every sample reads as options, and create answers read as created or an error", () => {
    for (const f of ORDER_FORM.fixtures) expect(readOptionsResult(f.result).kind, f.id).toBe("options");
    const member = readOptionsResult(ORDER_FORM.fixtures.find((f) => f.id === "member")!.result);
    expect(member.kind === "options" && member.options.canCreateOrders).toBe(false);
    const created = readCreateResult(ORDER_FORM.callResults.success({ order_number: "SO-1", customer_id: "x", status: "paid", items: [{ sku: "HS-ROPE-10", quantity: 2 }] }));
    expect(created.kind === "created" && created.order.totalCents).toBe(4998);
    expect(readCreateResult(ORDER_FORM.callResults.isError).kind).toBe("error");
  });
});
