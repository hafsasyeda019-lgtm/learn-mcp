// Form: enter a new order.
//
// The server sends the company's own customers and products (and anything the
// model already knows, as a prefill). "Create order" calls create_order BACK
// through the host (app.callServerTool). The server runs it exactly as if the
// model had called it: the token, the company and row-level security apply.
import type { App } from "@modelcontextprotocol/ext-apps/react";
import { useEffect, useState } from "react";
import { money, textOf, type ToolResult } from "../widget";
import { Panel, type PanelProps } from "./panel";

export interface FormOptions {
  customers: { name: string; email: string; city: string }[];
  products: { name: string; list_price: number }[];
}
export interface Prefill {
  customer: string | null;
  items: Line[];
}
interface Line {
  product: string;
  quantity: number;
}
interface Created {
  order_ref: string;
  customer: string;
  total: number;
}

const today = () => new Date().toISOString().slice(0, 10);

export function OrderForm({ title, note, options, prefill, app }: PanelProps & { options: FormOptions; prefill: Prefill; app: App | null }) {
  const [customer, setCustomer] = useState("");
  const [orderDate, setOrderDate] = useState(today());
  const [lines, setLines] = useState<Line[]>([{ product: "", quantity: 1 }]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<Created | null>(null);

  // Fill in what the model already knew (e.g. "an order for Al-Noor").
  useEffect(() => {
    if (prefill.customer) setCustomer(prefill.customer);
    if (prefill.items.length) setLines(prefill.items);
  }, [prefill]);

  if (options.customers.length === 0 || options.products.length === 0) {
    return <Panel title={title} note="Your company has no customers or products yet, so there is nothing to order.">{null}</Panel>;
  }

  const price = (name: string) => options.products.find((p) => p.name === name)?.list_price ?? 0;
  const chosen = lines.filter((l) => l.product);
  const total = chosen.reduce((sum, l) => sum + l.quantity * price(l.product), 0);
  const duplicate = new Set(chosen.map((l) => l.product)).size !== chosen.length;
  const canSave = !!customer && chosen.length > 0 && !duplicate && chosen.every((l) => l.quantity >= 1 && l.quantity <= 1000);

  const setLine = (i: number, change: Partial<Line>) => setLines((old) => old.map((l, j) => (j === i ? { ...l, ...change } : l)));

  async function save() {
    if (!app || !canSave) return;
    setSaving(true);
    setError(null);
    try {
      const result = (await app.callServerTool({
        name: "create_order",
        arguments: { customer, order_date: orderDate, items: chosen },
      })) as ToolResult;
      if (result.isError) {
        // The server's own message, e.g. "No customer called … was found."
        setError(textOf(result));
        return;
      }
      const order = (result.structuredContent as { order: Created }).order;
      setCreated(order);
      // Tell the model quietly, so it knows the order exists if the user asks next.
      await app
        .updateModelContext({ content: [{ type: "text", text: `The user created order ${order.order_ref} for ${order.customer} (total ${order.total}) with the order form.` }] })
        .catch(() => undefined); // optional: some hosts don't support it
    } catch (err) {
      setError(`The order couldn't be sent: ${(err as Error).message}. No order was created.`);
    } finally {
      setSaving(false);
    }
  }

  if (created) {
    return (
      <Panel title="Order created">
        <p className="ok">
          {created.order_ref} for {created.customer}, total {money(created.total)}.
        </p>
        <button
          onClick={() => {
            setCreated(null);
            setLines([{ product: "", quantity: 1 }]);
          }}
        >
          New order
        </button>
      </Panel>
    );
  }

  return (
    <Panel title={title} note={note}>
      <div className="row">
        <label>
          Customer{" "}
          <select value={customer} onChange={(e) => setCustomer(e.target.value)}>
            <option value="">Choose a customer…</option>
            {options.customers.map((c) => (
              <option key={c.email} value={c.name}>
                {c.name} ({c.city})
              </option>
            ))}
          </select>
        </label>
        <label>
          Date <input type="date" value={orderDate} onChange={(e) => setOrderDate(e.target.value)} />
        </label>
      </div>
      {lines.map((line, i) => (
        <div className="row" key={i}>
          <select aria-label={`Product ${i + 1}`} value={line.product} onChange={(e) => setLine(i, { product: e.target.value })}>
            <option value="">Choose a product…</option>
            {options.products.map((p) => (
              <option key={p.name} value={p.name}>
                {p.name} ({money(p.list_price)})
              </option>
            ))}
          </select>
          <input
            aria-label={`Quantity ${i + 1}`}
            type="number"
            min={1}
            max={1000}
            value={line.quantity}
            onChange={(e) => setLine(i, { quantity: Math.trunc(Number(e.target.value)) })}
            style={{ width: 80 }}
          />
          {lines.length > 1 && <button onClick={() => setLines((old) => old.filter((_, j) => j !== i))}>Remove</button>}
        </div>
      ))}
      <div className="row">
        {lines.length < 20 && <button onClick={() => setLines((old) => [...old, { product: "", quantity: 1 }])}>Add a product</button>}
        <span className="note">Estimated total {money(total)}</span>
      </div>
      {duplicate && <p className="note error">List each product once, with its total quantity.</p>}
      {error && <p className="note error">{error}</p>}
      <div className="row">
        <button className="primary" onClick={save} disabled={!canSave || saving}>
          {saving ? "Creating…" : "Create order"}
        </button>
      </div>
    </Panel>
  );
}
