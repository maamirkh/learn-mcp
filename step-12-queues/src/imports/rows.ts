// Checks one imported CSV row's values (Step 12), in the queue consumer.
//
// A row that fails gets a reason in sales.import_rows, which
// get_import_status shows. Reasons are fixed sentences: they may name the
// column, and an order number or SKU only once it has passed its shape check,
// but never repeat free text from the file (a customer name could hold
// instructions meant for the model, so it stays data and is never echoed).
import { CITY_MAX, MAX_LINE_QUANTITY, NAME_MAX, NEW_ORDER_STATUSES, type NewOrderStatus, ORDER_NUMBER_SHAPE, SKU_SHAPE } from "../data/sales-writer";
import { CSV_COLUMNS } from "./csv";

export type ImportRowValues = {
  orderNumber: string;
  customerName: string;
  city: string | null;
  sku: string;
  quantity: number;
  status: NewOrderStatus;
};

export type RowCheck = { ok: true; values: ImportRowValues } | { ok: false; reason: string };

const bad = (reason: string): RowCheck => ({ ok: false, reason });

/** No control characters (tabs, line breaks, NUL...) in names and cities. */
const CONTROL = /[\u0000-\u001f\u007f]/;

export function checkImportRow(fields: readonly string[]): RowCheck {
  if (fields.length !== CSV_COLUMNS.length) return bad(`This row has ${fields.length} values; every row needs ${CSV_COLUMNS.length} (${CSV_COLUMNS.join(", ")}).`);
  const [orderNumber, customerName, city, sku, quantity, status] = fields.map((f) => f.trim()) as [string, string, string, string, string, string];

  if (!ORDER_NUMBER_SHAPE.test(orderNumber)) return bad("order_number must be 1 to 32 letters, digits or dashes.");
  if (customerName.length < 1 || customerName.length > NAME_MAX || CONTROL.test(customerName)) {
    return bad(`customer_name must be 1 to ${NAME_MAX} characters on one line.`);
  }
  if (city.length > CITY_MAX || CONTROL.test(city)) return bad(`city must be at most ${CITY_MAX} characters on one line (or empty).`);
  if (!SKU_SHAPE.test(sku)) return bad("sku must start with a letter or digit and use letters, digits, '.', '_' and '-', up to 64 characters.");
  if (!/^\d{1,5}$/.test(quantity) || Number(quantity) < 1 || Number(quantity) > MAX_LINE_QUANTITY) {
    return bad(`quantity must be a whole number from 1 to ${MAX_LINE_QUANTITY}.`);
  }
  const s = (status === "" ? "pending" : status.toLowerCase()) as NewOrderStatus;
  if (!NEW_ORDER_STATUSES.includes(s)) return bad(`status must be ${NEW_ORDER_STATUSES.join(" or ")} (or empty for pending).`);

  return { ok: true, values: { orderNumber, customerName, city: city === "" ? null : city, sku, quantity: Number(quantity), status: s } };
}
