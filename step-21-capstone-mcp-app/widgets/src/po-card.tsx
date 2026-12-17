// The purchase-order card (create_purchase_order, get_purchase_order): the
// order, its lines and its history, with the buttons this person may use.
// The server decides which buttons show (can_approve, can_receive), and every
// button calls a fixed tool back through the host, where the server checks
// the token, the company and the role again. A hidden button is a
// convenience, never the security.
import { createRoot } from "react-dom/client";
import { useEffect, useState } from "react";
import { Badge, DataTable, type Row } from "./components/data-table";
import { Panel } from "./components/panel";
import { money, Status, textOf, useWidget, type ToolResult } from "./widget";

interface Po {
  po_ref: string;
  supplier: string;
  status: string;
  total: number;
  expected_by: string | null;
  late: boolean;
  note: string | null;
  end_reason: string | null;
  approved_by: string | null;
  items: { line: number; sku: string; name: string; quantity: number; unit_cost: number | null; amount: number | null }[];
  history: { at: string; event: string; detail: string | null }[];
}
interface Card {
  po: Po;
  can_approve: boolean;
  can_receive: boolean;
  can_cancel: boolean;
}

const EVENT_WORDS: Record<string, string> = {
  created: "Created",
  approved: "Approved by a manager",
  auto_approved: "Approved automatically",
  rejected: "Rejected",
  refused: "Refused",
  expired: "Expired",
  sent: "Placed with the supplier",
  reminder: "Reminder",
  received: "Delivered",
  cancelled: "Cancelled",
};

function PoCard() {
  const state = useWidget<Card>("Stockroom purchase order");
  const [card, setCard] = useState<Card | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (state.data) setCard(state.data);
  }, [state.data]);

  if (!card) return <Status state={state} />;
  const { po } = card;

  async function call(name: string, args: Record<string, unknown>): Promise<boolean> {
    if (!state.app) return false;
    try {
      const result = (await state.app.callServerTool({ name, arguments: args })) as ToolResult;
      if (result.isError) {
        setError(textOf(result));
        return false;
      }
      setMessage(textOf(result));
      return true;
    } catch (err) {
      setError(`Couldn't reach the server: ${(err as Error).message}`);
      return false;
    }
  }

  async function refresh() {
    if (!state.app) return;
    const result = (await state.app.callServerTool({ name: "get_purchase_order", arguments: { po_ref: po.po_ref } })) as ToolResult;
    if (!result.isError && result.structuredContent) setCard(result.structuredContent as unknown as Card);
  }

  async function act(name: string, args: Record<string, unknown>) {
    setBusy(true);
    setError(null);
    setMessage(null);
    if (await call(name, { po_ref: po.po_ref, ...args })) {
      // An approval is recorded by the order's run a moment later.
      await new Promise((r) => setTimeout(r, name === "approve_purchase_order" ? 3000 : 0));
      await refresh();
    }
    setBusy(false);
  }

  return (
    <main>
      <h1>
        {po.po_ref} to {po.supplier} <Badge value={po.late ? "late" : po.status} />
      </h1>
      <p className="note">
        {po.total === null ? "Prices are shown to managers only" : `Total ${money(po.total)}`}
        {po.expected_by ? `, due by ${po.expected_by}` : ""}
        {po.approved_by ? `, approved: ${po.approved_by}` : ""}
      </p>
      {po.end_reason && <p className="note error">{po.end_reason}</p>}
      {po.note && <p className="note">Note: {po.note}</p>}
      <DataTable
        title="Lines"
        columns={[
          { key: "sku", label: "SKU", format: "text" },
          { key: "name", label: "Product", format: "text" },
          { key: "quantity", label: "Qty", format: "count" },
          ...(po.total === null
            ? []
            : ([
                { key: "unit_cost", label: "Unit cost", format: "money" },
                { key: "amount", label: "Amount", format: "money" },
              ] as const)),
        ]}
        rows={po.items as unknown as Row[]}
      />
      <div className="row">
        {card.can_approve && (
          <>
            <button className="primary" disabled={busy} onClick={() => act("approve_purchase_order", { decision: "approve" })}>
              Approve
            </button>
            <button disabled={busy} onClick={() => act("approve_purchase_order", { decision: "reject" })}>
              Reject
            </button>
          </>
        )}
        {card.can_receive && (
          <button className="primary" disabled={busy} onClick={() => act("confirm_delivery", {})}>
            Confirm delivery
          </button>
        )}
        <button disabled={busy} onClick={() => void refresh()}>
          Refresh
        </button>
      </div>
      {card.can_cancel && <p className="note">To cancel this order, ask in the chat: a manager confirms it there first.</p>}
      {message && <p className="note ok">{message.split("\n")[0]}</p>}
      {error && <p className="note error">{error}</p>}
      <Panel title="History">
        <ul className="history">
          {po.history.map((h, i) => (
            <li key={i}>
              <time dateTime={h.at}>{h.at.replace("T", " ").slice(0, 16)}</time>
              {EVENT_WORDS[h.event] ?? h.event}
              {h.detail ? `: ${h.detail}` : ""}
            </li>
          ))}
        </ul>
      </Panel>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<PoCard />);
