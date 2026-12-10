import { describe, expect, it } from "vitest";
import { safeErrorFields } from "../src/tools";

// Database errors are logged with three fields only. Everything else on a
// Postgres error can carry row values, so it must never reach the logs.
describe("safeErrorFields", () => {
  it("keeps only code, routine and constraint_name", () => {
    const error = Object.assign(new Error('duplicate key value violates unique constraint "orders_org_id_order_number_key"'), {
      code: "23505",
      routine: "_bt_check_unique",
      constraint_name: "orders_org_id_order_number_key",
      severity: "ERROR",
      detail: "Key (org_id, order_number)=(org-1, SO-1043) already exists.",
      hint: "accounts@example.com",
      query: "insert into public.orders values ($1, $2)",
      parameters: ["org-1", "SO-1043"],
      table_name: "orders",
    });
    const fields = safeErrorFields(error);
    expect(fields).toEqual({
      code: "23505",
      routine: "_bt_check_unique",
      constraint_name: "orders_org_id_order_number_key",
    });
    const logged = JSON.stringify(fields);
    for (const value of ["SO-1043", "org-1", "accounts@example.com", "insert into", "duplicate key"]) {
      expect(logged).not.toContain(value);
    }
  });

  it("logs nothing from errors without those fields", () => {
    expect(safeErrorFields(new Error("customer jane@example.com not found"))).toEqual({});
    expect(JSON.stringify(safeErrorFields("raw text with a value"))).toBe("{}");
    expect(JSON.stringify(safeErrorFields(null))).toBe("{}");
    expect(safeErrorFields({ code: 42, routine: { x: 1 } })).toEqual({});
  });
});
