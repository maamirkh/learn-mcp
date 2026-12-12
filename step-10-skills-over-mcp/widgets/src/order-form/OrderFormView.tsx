// The order form's look, from props only. Every name from the server is React
// text, never HTML. Each field has a label, and its error is linked with
// aria-describedby, so a screen reader reads the problem with the field.
import type { FormEvent, KeyboardEvent, ReactNode } from "react";
import { type CreatedOrder, type Draft, type DraftErrors, type FormOptions, MAX_LINE_QUANTITY, MAX_ORDER_LINES, money, STATUSES } from "./form";

export interface FormHandlers {
  onOrderNumber: (v: string) => void;
  onCustomer: (v: string) => void;
  onStatus: (v: string) => void;
  onLineSku: (key: number, v: string) => void;
  onLineQuantity: (key: number, v: string) => void;
  onAddLine: () => void;
  onRemoveLine: (key: number) => void;
  onSubmit: () => void;
}

export interface FormViewProps extends FormHandlers {
  options: FormOptions;
  draft: Draft;
  /** Shown once the user has tried to submit. */
  errors: DraftErrors | null;
  estimateCents: number;
  submitting: boolean;
  serverError: string | null;
}

/** Why the form cannot be used yet, or null when it can. */
function missing(options: FormOptions): string | null {
  const noCustomers = options.customers.length === 0;
  const noProducts = options.products.length === 0;
  if (noCustomers && noProducts) return "This company has no customers and no products yet. Add a customer with create_customer and a product with create_product, then open the form again.";
  if (noCustomers) return "This company has no customers yet. Add one with create_customer, then open the form again.";
  if (noProducts) return "This company has no products yet. Add one with create_product, then open the form again.";
  return null;
}

export function OrderFormView(props: FormViewProps) {
  const { options, draft, errors, estimateCents, submitting, serverError } = props;
  const readOnly = !options.canCreateOrders;
  const gap = missing(options);
  if (gap) return <p className="notice">{gap}</p>;

  // Hosts sandbox the widget, and a sandbox without allow-forms never fires a
  // form's submit event. So the button sends on its own click, and Enter in a
  // text field does the same through onKeyDown; the submit handler only stops
  // a host that does allow forms from navigating the frame.
  const send = () => {
    if (!readOnly && !submitting) props.onSubmit();
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    send();
  };
  const enterSends = (e: KeyboardEvent<HTMLFormElement>) => {
    if (e.key === "Enter" && e.target instanceof HTMLInputElement) {
      e.preventDefault();
      send();
    }
  };
  const used = new Set(draft.lines.map((l) => l.sku));

  return (
    <form className="order-form" onSubmit={submit} onKeyDown={enterSends} aria-label="New order" noValidate>
      {readOnly ? (
        <p className="notice" id="read-only-note">
          Only an owner or admin of this company can create orders. You can look at the form, but not submit it.
        </p>
      ) : null}

      <fieldset disabled={readOnly || submitting} aria-describedby={readOnly ? "read-only-note" : undefined}>
        <div className="row">
          <Field id="order-number" label="Order number" error={errors?.orderNumber}>
            <input id="order-number" value={draft.orderNumber} onChange={(e) => props.onOrderNumber(e.target.value)} maxLength={32} autoComplete="off" {...invalid("order-number", errors?.orderNumber)} />
          </Field>
          <Field id="status" label="Status">
            <select id="status" value={draft.status} onChange={(e) => props.onStatus(e.target.value)}>
              {STATUSES.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
          </Field>
        </div>

        <Field id="customer" label="Customer" error={errors?.customer}>
          <select id="customer" value={draft.customerId} onChange={(e) => props.onCustomer(e.target.value)} {...invalid("customer", errors?.customer)}>
            <option value="">Choose a customer…</option>
            {options.customers.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </Field>
        {options.customersTruncated ? <p className="muted small">Showing the first 100 customers by name.</p> : null}

        <fieldset className="lines" aria-describedby={errors?.lines ? "lines-error" : undefined}>
          <legend>Lines</legend>
          {draft.lines.map((l, i) => {
            const e = errors?.line[l.key];
            const n = i + 1;
            return (
              <div className="line" key={l.key}>
                <Field id={`sku-${l.key}`} label={`Product, line ${n}`} error={e?.sku}>
                  <select id={`sku-${l.key}`} value={l.sku} onChange={(ev) => props.onLineSku(l.key, ev.target.value)} {...invalid(`sku-${l.key}`, e?.sku)}>
                    <option value="">Choose a product…</option>
                    {options.products.map((p) => (
                      // A product already on another line can't be picked twice.
                      <option key={p.sku} value={p.sku} disabled={p.sku !== l.sku && used.has(p.sku)}>
                        {`${p.name} (${p.sku}) – ${money(p.priceCents)}`}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field id={`qty-${l.key}`} label={`Quantity, line ${n}`} error={e?.quantity}>
                  <input
                    id={`qty-${l.key}`}
                    type="number"
                    inputMode="numeric"
                    min={1}
                    max={MAX_LINE_QUANTITY}
                    step={1}
                    value={l.quantity}
                    onChange={(ev) => props.onLineQuantity(l.key, ev.target.value)}
                    {...invalid(`qty-${l.key}`, e?.quantity)}
                  />
                </Field>
                <button type="button" className="remove" onClick={() => props.onRemoveLine(l.key)} disabled={draft.lines.length <= 1} aria-label={`Remove line ${n}`}>
                  Remove
                </button>
              </div>
            );
          })}
          {errors?.lines ? (
            <p className="error" id="lines-error">
              {errors.lines}
            </p>
          ) : null}
          <button type="button" onClick={props.onAddLine} disabled={draft.lines.length >= MAX_ORDER_LINES || draft.lines.length >= options.products.length}>
            Add line
          </button>
          {options.productsTruncated ? <p className="muted small">Showing the first 100 products by name.</p> : null}
        </fieldset>

        <p className="estimate" aria-live="polite">
          Estimated total: <strong>{money(estimateCents)}</strong>
          <span className="muted small"> The server sets each line's price when the order is created, so the final total may differ.</span>
        </p>
      </fieldset>

      {serverError ? (
        <p className="error" role="alert">
          {serverError}
        </p>
      ) : null}

      {readOnly ? null : (
        <button type="button" className="primary" onClick={send} disabled={submitting} aria-busy={submitting}>
          {submitting ? "Creating…" : "Create order"}
        </button>
      )}
    </form>
  );
}

const errorId = (id: string) => `${id}-error`;
const invalid = (id: string, error: string | undefined) => (error ? { "aria-invalid": true as const, "aria-describedby": errorId(id) } : {});

function Field({ id, label, error, children }: { id: string; label: string; error?: string; children: ReactNode }) {
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      {children}
      {error ? (
        <span className="error" id={errorId(id)}>
          {error}
        </span>
      ) : null}
    </div>
  );
}

export function CreatedView({ order, onAnother }: { order: CreatedOrder; onAnother: () => void }) {
  return (
    <section className="created" aria-labelledby="created-title">
      <h2 id="created-title" role="status">
        Created order {order.orderNumber}
      </h2>
      <p>
        {order.customer} · {order.status}
      </p>
      <table>
        <caption>Lines of order {order.orderNumber}</caption>
        <thead>
          <tr>
            <th scope="col">Product</th>
            <th scope="col" className="num">
              Qty
            </th>
            <th scope="col" className="num">
              Price
            </th>
            <th scope="col" className="num">
              Line total
            </th>
          </tr>
        </thead>
        <tbody>
          {order.items.map((i) => (
            <tr key={i.lineNo}>
              <th scope="row">{`${i.product} (${i.sku})`}</th>
              <td className="num">{i.quantity}</td>
              <td className="num">{money(i.unitPriceCents)}</td>
              <td className="num">{money(i.lineTotalCents)}</td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr>
            <th scope="row" colSpan={3}>
              Total
            </th>
            <td className="num">{money(order.totalCents)}</td>
          </tr>
        </tfoot>
      </table>
      <button type="button" className="primary" onClick={onAnother}>
        Create another
      </button>
    </section>
  );
}
