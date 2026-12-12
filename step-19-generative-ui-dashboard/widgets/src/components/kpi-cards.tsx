// KPI cards: a few headline numbers, each with the change since the period
// before when there is one. The change is worked out here from two real
// figures, and said in words as well as with an arrow.
import { Panel, show, type Format, type PanelProps } from "./panel";

export interface Kpi {
  label: string;
  value: number;
  format: Format;
  previous: number | null;
}

function change({ value, previous, format }: Kpi): string | null {
  if (previous === null) return null;
  if (previous === value) return `same as before`;
  if (previous === 0) return "nothing the period before";
  const percent = Math.abs(((value - previous) / previous) * 100);
  const size = percent < 0.1 ? "under 0.1%" : `${percent.toFixed(1)}%`;
  return `${value > previous ? "▲ up" : "▼ down"} ${size} from ${show(previous, format)}`;
}

export function KpiCards({ title, note, cards }: PanelProps & { cards: Kpi[] }) {
  return (
    <Panel title={title} note={note}>
      <div className="cards">
        {cards.map((c) => (
          <div className="card" key={c.label}>
            <span className="card-label">{c.label}</span>
            <strong className="card-value">{show(c.value, c.format)}</strong>
            {change(c) && <span className="card-change">{change(c)}</span>}
          </div>
        ))}
      </div>
    </Panel>
  );
}
