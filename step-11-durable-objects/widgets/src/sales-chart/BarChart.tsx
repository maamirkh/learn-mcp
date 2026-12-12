// A small horizontal bar chart in plain SVG, no chart library. Labels are
// React text inside <text>, so a product name with markup in it is shown, not run.
import { maxOf, share, shorten } from "./summary";

export interface Bar {
  key: string;
  label: string;
  value: number;
  /** How the value is written next to the bar. */
  display: string;
  /** CSS class for the bar's colour (see sales-chart.css). */
  tone?: string;
}

const WIDTH = 480;
const ROW = 26;
const LABEL_W = 150;
const VALUE_W = 80;
const BAR_W = WIDTH - LABEL_W - VALUE_W;

export function BarChart({ title, bars }: { title: string; bars: Bar[] }) {
  const max = maxOf(bars.map((b) => b.value));
  const height = Math.max(bars.length, 1) * ROW;
  const summary = `${title}: ${bars.map((b) => `${b.label} ${b.display}`).join(", ") || "no data"}.`;

  return (
    <figure className="chart">
      <figcaption>{title}</figcaption>
      <svg role="img" aria-label={summary} viewBox={`0 0 ${WIDTH} ${height}`} width="100%" preserveAspectRatio="xMinYMin meet">
        {bars.map((b, i) => {
          const y = i * ROW;
          // At least a hairline, so a zero still reads as "measured, zero".
          const w = Math.max(share(b.value, max) * BAR_W, b.value > 0 ? 2 : 0);
          return (
            <g key={b.key} transform={`translate(0 ${y})`}>
              <title>{`${b.label}: ${b.display}`}</title>
              <text x={LABEL_W - 8} y={ROW / 2} dominantBaseline="middle" textAnchor="end" className="chart-label">
                {shorten(b.label)}
              </text>
              <rect x={LABEL_W} y={4} width={BAR_W} height={ROW - 8} rx={3} className="chart-track" />
              <rect x={LABEL_W} y={4} width={w} height={ROW - 8} rx={3} className={`chart-bar ${b.tone ?? ""}`.trim()} data-value={b.value} />
              <text x={LABEL_W + BAR_W + 8} y={ROW / 2} dominantBaseline="middle" className="chart-value">
                {b.display}
              </text>
            </g>
          );
        })}
      </svg>
    </figure>
  );
}
