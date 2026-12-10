import { describe, expect, it } from "vitest";
import { CursorError, decodeCursor, encodeCursor, type OrderFilters } from "../src/sales";
import { ordersPageText } from "../src/tools";

// list_orders' cursor is checked before any query runs, so these tests need no
// database: they cover the round trip and every way a cursor is refused.

const filters: OrderFilters = { from: "2025-01-01", to: "2025-12-31", customer: "lakeside", product: null };

describe("list_orders cursor", () => {
  it("round-trips a position for the same filters", () => {
    const cursor = encodeCursor({ date: "2025-06-30", orderId: 42 }, filters);
    expect(decodeCursor(cursor, filters)).toEqual({ date: "2025-06-30", orderId: 42 });
  });

  it("is URL-safe and keeps non-English filter text intact", () => {
    const urdu: OrderFilters = { ...filters, customer: "لاہور" };
    const cursor = encodeCursor({ date: "2025-01-02", orderId: 7 }, urdu);
    expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeCursor(cursor, urdu)).toEqual({ date: "2025-01-02", orderId: 7 });
  });

  it("never carries the company", () => {
    const cursor = encodeCursor({ date: "2025-06-30", orderId: 42 }, filters);
    const base64 = cursor.replace(/-/g, "+").replace(/_/g, "/");
    const json = atob(base64 + "=".repeat((4 - (base64.length % 4)) % 4));
    expect(Object.keys(JSON.parse(json)).sort()).toEqual(["d", "id", "q", "v"]);
  });

  it("refuses a cursor made for different filters", () => {
    const cursor = encodeCursor({ date: "2025-06-30", orderId: 42 }, filters);
    expect(() => decodeCursor(cursor, { ...filters, product: "paper" })).toThrow(CursorError);
    expect(() => decodeCursor(cursor, { ...filters, product: "paper" })).toThrow(/different filters/);
  });

  it("refuses garbage and tampered cursors", () => {
    expect(() => decodeCursor("not-a-real-cursor", filters)).toThrow(CursorError);
    const tampered = btoa(JSON.stringify({ v: 1, d: "2025-02-30", id: 1, q: "[]" }));
    expect(() => decodeCursor(tampered, filters)).toThrow(CursorError);
    const negative = btoa(JSON.stringify({ v: 1, d: "2025-01-01", id: -5, q: JSON.stringify(Object.values(filters)) }));
    expect(() => decodeCursor(negative, filters)).toThrow(CursorError);
  });
});

// Claude and ChatGPT pass only the text content to the model, so a page that
// has more orders must carry next_cursor in its text, exactly as encoded.
describe("list_orders page text", () => {
  const order = { order_number: "SO-1042", order_date: "2025-12-30", customer: "Lakeside Grocers", city: "Islamabad", items: 2, total: "857.00" };

  it("puts the exact next_cursor in the text when more orders match", () => {
    const cursor = encodeCursor({ date: "2025-12-30", orderId: 122 }, filters);
    const { text, notes } = ordersPageText([order], 42, cursor, false);
    expect(text).toContain(`next_cursor: ${cursor}`);
    expect(text.split("\n").at(-1)).toBe(`next_cursor: ${cursor}`);
    expect(text).toContain("1 of 42 matching order(s), newest first.");
    expect(notes.some((n) => n.includes("More orders match (42 in all)"))).toBe(true);
  });

  it("says the last page has no cursor", () => {
    const { text, notes } = ordersPageText([order], 42, null, true);
    expect(text).toContain("Next 1 of 42 matching order(s).");
    expect(text).toContain("next_cursor: null (this is the last page)");
    expect(notes.some((n) => n.includes("More orders match"))).toBe(false);
  });
});
