// Step 20: the screen for get_my_plan. It shows what the company's plan
// includes and how much of it this month's usage has used. The upgrade button
// only asks the host to open the server's signed checkout link; it never
// collects payment details and never decides whether a tool may run.
import { useState } from "react";
import type { App } from "@modelcontextprotocol/ext-apps/react";
import { createRoot } from "react-dom/client";
import { Status, useWidget } from "./widget";

interface PlanData {
  plan: "free" | "pro" | "team";
  plan_name: string;
  price: string;
  period: string;
  usage: { period: string; calls: number; reports: number; imports: number };
  limits: { calls: number; reports: number; imports: number; year_end_reports: boolean };
  remaining: { calls: number; reports: number; imports: number };
  is_admin: boolean;
  upgrade_plan: "free" | "pro" | "team" | null;
  upgrade_url: string | null;
}

const count = (n: number) => n.toLocaleString();

function Meter({ label, used, limit }: { label: string; used: number; limit: number }) {
  if (limit <= 0) {
    return (
      <div className="card">
        <span className="card-label">{label}</span>
        <span className="card-value">Not included</span>
        <span className="card-change">Upgrade to use it</span>
      </div>
    );
  }
  const percent = Math.min((used / limit) * 100, 100);
  return (
    <div className="card">
      <span className="card-label">{label}</span>
      <span className="card-value">
        {count(used)} <small>of {count(limit)}</small>
      </span>
      <span className="track" aria-hidden="true">
        <span className="fill" style={{ width: `${percent}%` }} />
      </span>
      <span className="card-change">{count(Math.max(limit - used, 0))} left</span>
    </div>
  );
}

async function openCheckout(app: App | null, url: string | null, setError: (message: string | null) => void, setOpening: (value: boolean) => void) {
  if (!url) return;
  if (!app) {
    setError("The chat connection is not ready yet. Try again in a moment.");
    return;
  }
  setOpening(true);
  setError(null);
  try {
    const result = await app.openLink({ url });
    if (result.isError) setError("The host did not open the checkout. You can ask an admin to copy the link from the tool's text.");
  } catch {
    setError("The checkout could not be opened. You can ask an admin to copy the link from the tool's text.");
  } finally {
    setOpening(false);
  }
}

function Plan() {
  const state = useWidget<PlanData>("Stockroom plan");
  const { data } = state;
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!data) return <Status state={state} />;

  return (
    <main>
      <h1>{data.plan_name} plan</h1>
      <p className="note">
        {data.price}. Usage for {data.period} (UTC).
      </p>

      <div className="cards">
        <Meter label="Tool calls" used={data.usage.calls} limit={data.limits.calls} />
        <Meter label="Report starts" used={data.usage.reports} limit={data.limits.reports} />
        <Meter label="Bulk imports" used={data.usage.imports} limit={data.limits.imports} />
      </div>

      <p className="note">
        {data.limits.year_end_reports
          ? "Year-end reports are included."
          : "Year-end reports are not included on this plan."}
      </p>

      {data.upgrade_plan && data.upgrade_url ? (
        <div className="row">
          <button className="primary" onClick={() => void openCheckout(state.app, data.upgrade_url, setError, setOpening)} disabled={opening}>
            {opening ? "Opening checkout…" : `Upgrade to ${data.upgrade_plan}`}
          </button>
        </div>
      ) : data.upgrade_plan ? (
        <p className="note">Ask a company admin to upgrade to {data.upgrade_plan}.</p>
      ) : (
        <p className="note">This is the highest plan.</p>
      )}

      {error ? <p className="note error">{error}</p> : null}
      {data.upgrade_url ? <p className="note" style={{ wordBreak: "break-all" }}>{data.upgrade_url}</p> : null}
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<Plan />);
