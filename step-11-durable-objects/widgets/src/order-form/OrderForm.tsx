// The order form's behaviour. It turns open_order_form's result into a form,
// checks the draft, and creates the order through a createOrder function it is
// given (main.tsx calls create_order back through the host; tests pass a fake).
import { useEffect, useRef, useState } from "react";
import type { ToolResult } from "../shared/host";
import { CreatedView, OrderFormView } from "./OrderFormView";
import { type CreatedOrder, type CreateOrderArgs, type Draft, estimateCents, hasErrors, MAX_ORDER_LINES, newDraft, type NewStatus, readCreateResult, readOptionsResult, STATUSES, toArguments, validate } from "./form";

export interface OrderFormProps {
  connection: "connecting" | "connected" | { error: string };
  result: ToolResult | null;
  /** Calls create_order with these arguments and returns its result. */
  createOrder: (args: CreateOrderArgs) => Promise<ToolResult>;
  /** Tells the model the order now exists, when the host supports it. Optional. */
  notifyCreated?: (order: CreatedOrder) => void | Promise<void>;
  /** For tests: the clock behind the suggested order number. */
  now?: () => Date;
}

// The call may have failed after the server saved the order, so the message
// says to check before sending again rather than "try again".
const CALL_FAILED = "No answer came back, so the order may or may not have been created. Check the orders list (list_orders) before sending it again. Nothing you typed was lost.";

export function OrderForm({ connection, result, createOrder, notifyCreated, now = () => new Date() }: OrderFormProps) {
  const nextKey = useRef(2);
  const [draft, setDraft] = useState<Draft>(() => newDraft(now()));
  const [tried, setTried] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);
  const [created, setCreated] = useState<CreatedOrder | null>(null);
  // A ref, not only state: two clicks in the same frame must not send twice.
  const inFlight = useRef(false);

  const startOver = () => {
    nextKey.current += 1;
    setDraft(newDraft(now(), nextKey.current));
    nextKey.current += 1;
    setTried(false);
    setServerError(null);
    setCreated(null);
  };

  // A new tool result (the model opened the form again) starts over.
  useEffect(startOver, [result]);

  if (typeof connection === "object")
    return (
      <p className="error" role="alert">
        Could not connect to the host: {connection.error}
      </p>
    );
  if (connection === "connecting") return <p className="muted">Connecting…</p>;
  if (!result) return <p className="muted">Waiting for the order form…</p>;
  const read = readOptionsResult(result);
  if (read.kind === "error")
    return (
      <p className="error" role="alert">
        {read.message}
      </p>
    );
  if (read.kind === "text") return <p className="summary-text">{read.text}</p>;
  const options = read.options;

  if (created) return <CreatedView order={created} onAnother={startOver} />;

  const errors = validate(draft, options);
  const update = (change: (d: Draft) => Draft) => {
    setDraft(change);
    setServerError(null);
  };
  const updateLine = (key: number, change: Partial<Draft["lines"][number]>) => update((d) => ({ ...d, lines: d.lines.map((l) => (l.key === key ? { ...l, ...change } : l)) }));

  const onSubmit = async () => {
    setTried(true);
    if (inFlight.current || !options.canCreateOrders || hasErrors(errors)) return;
    inFlight.current = true;
    setSubmitting(true);
    setServerError(null);
    try {
      const outcome = readCreateResult(await createOrder(toArguments(draft)));
      if (outcome.kind === "error") {
        // The server's own words (for example "order number already used"); the draft stays.
        setServerError(outcome.message);
        return;
      }
      setCreated(outcome.order);
      try {
        await notifyCreated?.(outcome.order);
      } catch {
        // Telling the model is a nice-to-have: the order exists either way.
      }
    } catch {
      setServerError(CALL_FAILED);
    } finally {
      inFlight.current = false;
      setSubmitting(false);
    }
  };

  return (
    <OrderFormView
      options={options}
      draft={draft}
      errors={tried ? errors : null}
      estimateCents={estimateCents(draft, options.products)}
      submitting={submitting}
      serverError={serverError}
      onOrderNumber={(v) => update((d) => ({ ...d, orderNumber: v }))}
      onCustomer={(v) => update((d) => ({ ...d, customerId: v }))}
      onStatus={(v) => update((d) => ({ ...d, status: (STATUSES as readonly string[]).includes(v) ? (v as NewStatus) : d.status }))}
      onLineSku={(key, v) => updateLine(key, { sku: v })}
      onLineQuantity={(key, v) => updateLine(key, { quantity: v })}
      onAddLine={() =>
        update((d) => {
          if (d.lines.length >= MAX_ORDER_LINES) return d;
          const key = nextKey.current++;
          return { ...d, lines: [...d.lines, { key, sku: "", quantity: "1" }] };
        })
      }
      onRemoveLine={(key) => update((d) => (d.lines.length <= 1 ? d : { ...d, lines: d.lines.filter((l) => l.key !== key) }))}
      onSubmit={() => void onSubmit()}
    />
  );
}
