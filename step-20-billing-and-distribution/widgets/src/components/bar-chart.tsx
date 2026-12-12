// Bar chart: one bar per group, drawn with plain HTML and CSS (no chart
// library, so the page stays small). Every bar has its label and its value
// beside it, so nothing depends on colour or on hovering. Estimated bars are
// striped and say "estimate"; a target is a line across every bar.
import { Panel, show, type PanelProps } from "./panel";

export interface Bar {
  label: string;
  value: number;
  estimate: boolean;
}

export function BarChart({ title, note, bars, target = null }: PanelProps & { bars: Bar[]; target?: number | null }) {
  const max = Math.max(1, target ?? 0, ...bars.map((b) => b.value));
  const percent = (n: number) => `${Math.max(0, (n / max) * 100)}%`;
  return (
    <Panel title={title} note={note}>
      <ul className="bars">
        {bars.map((b) => (
          <li key={`${b.label}${b.estimate}`} title={`${b.label}: ${show(b.value, "money")}${b.estimate ? " (estimate)" : ""}`}>
            <span className="bar-label">{b.label}</span>
            <span className="bar-track">
              <span className={b.estimate ? "bar estimate" : "bar"} style={{ width: percent(b.value) }} />
              {target !== null && <span className="target" style={{ left: percent(target) }} />}
            </span>
            <span className="bar-value">
              {show(b.value, "money")}
              {b.estimate && <small> estimate</small>}
            </span>
          </li>
        ))}
      </ul>
      {target !== null && (
        <p className="note">
          Monthly target {show(target, "money")}, reached in {bars.filter((b) => b.value >= target).length} of {bars.length} month(s).
        </p>
      )}
    </Panel>
  );
}
