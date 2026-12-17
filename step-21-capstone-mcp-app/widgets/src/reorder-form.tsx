// The reorder form screen (open_reorder_form). The server sends what is at or
// below its reorder level, grouped by supplier, with suggested quantities.
// The user picks a supplier, changes quantities, unticks lines, and presses
// "Create purchase order", which calls create_purchase_order BACK through the
// host: the server runs it exactly as if the model had called it.
import { createRoot } from "react-dom/client";
import { useEffect, useState } from "react";
import { Panel } from "./components/panel";
import { money, Status, textOf, useWidget, type ToolResult } from "./widget";

interface Item {
  sku: string;
  name: string;
  on_hand: number;
  reorder_level: number;
  suggested_qty: number;
  unit_cost: number | null; // null for staff: prices are for managers only
}
interface FormData {
  suggestions: { supplier: string; lead_time_days: number; items: Item[] }[];
  suppliers: string[];
  selected: string | null;
  currency: string;
  show_prices: boolean;
}
interface Line {
  sku: string;
  name: string;
  quantity: number;
  unit_cost: number | null;
  on: boolean;
}
interface Created {
  po: { po_ref: string; status: string; total: number | null };
}

function ReorderForm() {
  const state = useWidget<FormData>("Stockroom reorder form");
  const [supplier, setSupplier] = useState("");
  const [lines, setLines] = useState<Line[]>([]);
  const [note, setNote] = useState("");
  const [extraSku, setExtraSku] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<Created["po"] | null>(null);

  const data = state.data;
  // The lines for a supplier: its suggestions, ticked, at the suggested quantity.
  const linesFor = (name: string): Line[] =>
    (data?.suggestions.find((s) => s.supplier === name)?.items ?? []).map((i) => ({ sku: i.sku, name: i.name, quantity: i.suggested_qty, unit_cost: i.unit_cost, on: true }));

  useEffect(() => {
    if (!data) return;
    const first = data.selected ?? data.suppliers[0] ?? "";
    setSupplier(first);
    setLines(linesFor(first));
  }, [data]);

  if (!data) return <Status state={state} />;
  if (data.suppliers.length === 0) return <p className="note">Your company has no suppliers yet. A manager can add one with add_supplier.</p>;

  const chosen = lines.filter((l) => l.on && l.quantity > 0);
  const total = chosen.reduce((sum, l) => sum + l.quantity * (l.unit_cost ?? 0), 0);
  const valid = chosen.length > 0 && chosen.every((l) => Number.isInteger(l.quantity) && l.quantity >= 1 && l.quantity <= 100000);
  const setLine = (i: number, change: Partial<Line>) => setLines((old) => old.map((l, j) => (j === i ? { ...l, ...change } : l)));

  function addSku() {
    const sku = extraSku.trim().toUpperCase();
    if (!sku || lines.some((l) => l.sku === sku)) return;
    // Its cost and name are filled in by the server when the order is made.
    setLines((old) => [...old, { sku, name: "(added by hand)", quantity: 1, unit_cost: 0, on: true }]);
    setExtraSku("");
  }

  async function save() {
    if (!state.app || !valid) return;
    setSaving(true);
    setError(null);
    try {
      const result = (await state.app.callServerTool({
        name: "create_purchase_order",
        arguments: { supplier, items: chosen.map((l) => ({ sku: l.sku, quantity: l.quantity })), ...(note.trim() ? { note: note.trim() } : {}) },
      })) as ToolResult;
      if (result.isError) {
        setError(textOf(result)); // the server's own message, e.g. "No product with the SKU ..."
        return;
      }
      const po = (result.structuredContent as unknown as Created).po;
      setCreated(po);
      // Tell the model quietly, so it knows the order exists if the user asks next.
      await state.app
        .updateModelContext({ content: [{ type: "text", text: `The user created purchase order ${po.po_ref} to ${supplier} ${po.total === null ? "" : `(total ${po.total}) `}with the reorder form.` }] })
        .catch(() => undefined); // optional: some hosts don't support it
    } catch (err) {
      setError(`The order couldn't be sent: ${(err as Error).message}. No order was created.`);
    } finally {
      setSaving(false);
    }
  }

  if (created) {
    return (
      <main>
        <Panel title="Purchase order created">
          <p className="ok">
            {created.po_ref} to {supplier}{created.total === null ? "" : `, total ${data.currency} ${money(created.total)}`}.
          </p>
          <p className="note">Orders above the company's approval limit wait for a manager. Ask "show {created.po_ref}" to follow it.</p>
          <button onClick={() => setCreated(null)}>Make another order</button>
        </Panel>
      </main>
    );
  }

  return (
    <main>
      <Panel title="Reorder" note={data.suggestions.length ? "Suggested: products at or below their reorder level that are not already on order." : "Nothing needs reordering right now; add products by SKU."}>
        <div className="row">
          <label>
            Supplier{" "}
            <select
              value={supplier}
              onChange={(e) => {
                setSupplier(e.target.value);
                setLines(linesFor(e.target.value));
              }}
            >
              {data.suppliers.map((s) => (
                <option key={s} value={s}>
                  {s}
                  {data.suggestions.some((g) => g.supplier === s) ? " (has suggestions)" : ""}
                </option>
              ))}
            </select>
          </label>
        </div>
        {lines.length > 0 && (
          <table>
            <thead>
              <tr>
                <th>Order</th>
                <th>SKU</th>
                <th>Product</th>
                <th className="num">Quantity</th>
                {data.show_prices && <th className="num">Unit cost</th>}
              </tr>
            </thead>
            <tbody>
              {lines.map((l, i) => (
                <tr key={l.sku}>
                  <td>
                    <input type="checkbox" aria-label={`Order ${l.sku}`} checked={l.on} onChange={(e) => setLine(i, { on: e.target.checked })} />
                  </td>
                  <td>{l.sku}</td>
                  <td>{l.name}</td>
                  <td className="num">
                    <input
                      aria-label={`Quantity of ${l.sku}`}
                      type="number"
                      min={1}
                      max={100000}
                      value={l.quantity}
                      onChange={(e) => setLine(i, { quantity: Math.trunc(Number(e.target.value)) })}
                      style={{ width: 90 }}
                    />
                  </td>
                  {data.show_prices && <td className="num">{l.unit_cost ? money(l.unit_cost) : "from catalog"}</td>}
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <div className="row">
          <input aria-label="Add a product by SKU" placeholder="Add SKU, e.g. A4-500" value={extraSku} maxLength={32} onChange={(e) => setExtraSku(e.target.value)} />
          <button onClick={addSku}>Add</button>
        </div>
        <div className="row">
          <input aria-label="Note" placeholder="Note (optional)" value={note} maxLength={300} onChange={(e) => setNote(e.target.value)} style={{ flex: 1 }} />
        </div>
        <div className="row">
          {data.show_prices && (
            <span className="note">
              Estimated total {data.currency} {money(total)}
            </span>
          )}
          <button className="primary" onClick={save} disabled={!valid || saving}>
            {saving ? "Creating…" : "Create purchase order"}
          </button>
        </div>
        {error && <p className="note error">{error}</p>}
      </Panel>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<ReorderForm />);
