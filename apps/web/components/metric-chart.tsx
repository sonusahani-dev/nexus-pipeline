import type { QuerySeries } from '../app/actions/metrics';

// ---------------------------------------------------------------------------------------------------------------------------------
// Series view logic (pure, unit-tested) and a dependency-free inline SVG chart. Every name, service and attribute below is rendered as a React
// text node (or an SVG <title>): metric content is never interpreted as markup.
// ---------------------------------------------------------------------------------------------------------------------------------

export const RANGES = [{ id: '15m', label: '15 minutes', ms: 900_000 }, { id: '1h', label: '1 hour', ms: 3_600_000 }, { id: '6h', label: '6 hours', ms: 21_600_000 }, { id: '24h', label: '24 hours', ms: 86_400_000 }] as const;
/** The server's fixed step set (10s 1m 5m 15m 1h). */
export const STEPS = [{ id: '10s', ms: 10_000 }, { id: '1m', ms: 60_000 }, { id: '5m', ms: 300_000 }, { id: '15m', ms: 900_000 }, { id: '1h', ms: 3_600_000 }] as const;
const MAX_BUCKETS = 500; // the API allows 1000 points per response; one series view stays well inside it

/** Steps that keep one series within the point budget for the range (the API refuses `step_too_small` otherwise). */
export const stepsFor = (rangeMs: number): string[] => STEPS.filter((s) => Math.ceil(rangeMs / s.ms) + 1 <= MAX_BUCKETS && s.ms <= rangeMs).map((s) => s.id);
/** Default step: the finest one that still gives at most about 120 points. */
export const defaultStep = (rangeMs: number): string => { const ok = stepsFor(rangeMs); return ok.find((id) => rangeMs / STEPS.find((s) => s.id === id)!.ms <= 120) ?? ok[ok.length - 1] ?? '1h'; };
/** `rate` only exists for delta sums (the API answers 400 agg_invalid for gauges). */
export const aggsFor = (kind: string): string[] => (kind === 'sum_delta' ? ['sum', 'rate'] : ['avg', 'min', 'max']);
export const defaultAgg = (kind: string): string => (kind === 'sum_delta' ? 'sum' : 'avg');
/** Keeps a previously chosen aggregation only while it is valid for the selected series kind. */
export const normalizeAgg = (kind: string, agg: string): string => (aggsFor(kind).includes(agg) ? agg : defaultAgg(kind));
export const normalizeStep = (rangeMs: number, step: string): string => (stepsFor(rangeMs).includes(step) ? step : defaultStep(rangeMs));

/** Compact attribute text, e.g. `region=eu, queue=emails`. */
export const attrText = (a: Record<string, string>): string => Object.entries(a).map(([k, v]) => `${k}=${v}`).join(', ');
export const seriesLabel = (s: { name: string; service: string; attributes: Record<string, string> }): string => `${s.name} · ${s.service}${Object.keys(s.attributes).length ? ` · ${attrText(s.attributes)}` : ''}`;

export function formatValue(v: number, unit?: string | null): string {
  const a = Math.abs(v);
  const n = a !== 0 && (a >= 1e6 || a < 1e-3) ? v.toExponential(2) : Number(v.toPrecision(4)).toString();
  return unit && unit !== '1' ? `${n} ${unit}` : n;
}

export interface ChartGeometry {
  width: number; height: number;
  lines: { id: string; label: string; d: string; dots: { x: number; y: number; t: string; v: number }[] }[];
  yTicks: { y: number; label: string }[];
  xTicks: { x: number; label: string }[];
  empty: boolean;
}

/** Computes the SVG geometry for one or more series over [from, to] (ms). Pure: same input, same output. */
export function buildChart(series: QuerySeries[], fromMs: number, toMs: number, size = { width: 640, height: 240 }): ChartGeometry {
  const pad = { l: 56, r: 12, t: 12, b: 26 };
  const w = size.width - pad.l - pad.r;
  const h = size.height - pad.t - pad.b;
  const all = series.flatMap((s) => s.points);
  if (all.length === 0 || toMs <= fromMs) return { width: size.width, height: size.height, lines: [], yTicks: [], xTicks: [], empty: true };
  let lo = Math.min(...all.map((p) => p.v));
  let hi = Math.max(...all.map((p) => p.v));
  if (lo > 0 && lo / (hi || 1) > 0.5) lo = 0; // keep a zero baseline for series that do not vary wildly
  if (hi === lo) { hi = lo + 1; }
  const x = (t: number) => pad.l + ((t - fromMs) / (toMs - fromMs)) * w;
  const y = (v: number) => pad.t + (1 - (v - lo) / (hi - lo)) * h;
  const lines = series.map((s) => {
    const pts = s.points.map((p) => ({ x: x(Date.parse(p.t)), y: y(p.v), t: p.t, v: p.v }));
    const d = pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
    return { id: s.series_id, label: seriesLabel(s), d, dots: pts };
  });
  const yTicks = [0, 0.5, 1].map((f) => ({ y: y(lo + f * (hi - lo)), label: formatValue(lo + f * (hi - lo)) }));
  const xTicks = [0, 0.5, 1].map((f) => ({ x: x(fromMs + f * (toMs - fromMs)), label: new Date(fromMs + f * (toMs - fromMs)).toISOString().slice(11, 16) + 'Z' }));
  return { width: size.width, height: size.height, lines, yTicks, xTicks, empty: false };
}

const COLORS = ['var(--chart-1)', 'var(--chart-2)', 'var(--chart-3)', 'var(--chart-4)', 'var(--chart-5)', 'var(--chart-6)'];

export function MetricChart({ series, fromMs, toMs, unit }: { series: QuerySeries[]; fromMs: number; toMs: number; unit?: string | null }) {
  const g = buildChart(series, fromMs, toMs);
  if (g.empty) return <div className="empty">No points in this window. Metrics are retained for 30 days; widen the time range, pick a larger step or check that the series is still reporting.</div>;
  return (
    <figure style={{ margin: 0 }}>
      <svg role="img" aria-label={`Time series chart${unit ? ` in ${unit}` : ''}`} viewBox={`0 0 ${g.width} ${g.height}`} style={{ width: '100%', maxWidth: 720, height: 'auto' }}>
        {g.yTicks.map((t) => (<g key={`y${t.y}`}><line x1={56} x2={g.width - 12} y1={t.y} y2={t.y} stroke="var(--line)" /><text x={52} y={t.y + 4} textAnchor="end" fontSize="11" fill="var(--muted)">{t.label}</text></g>))}
        {g.xTicks.map((t) => (<text key={`x${t.x}`} x={t.x} y={g.height - 8} textAnchor="middle" fontSize="11" fill="var(--muted)">{t.label}</text>))}
        {g.lines.map((l, i) => (
          <g key={l.id} stroke={COLORS[i % COLORS.length]} fill={COLORS[i % COLORS.length]}>
            <path d={l.d} fill="none" strokeWidth={1.75} />
            {l.dots.length <= 120 && l.dots.map((p) => (<circle key={p.t} cx={p.x} cy={p.y} r={2.5} stroke="none"><title>{`${p.t}: ${formatValue(p.v, unit)}`}</title></circle>))}
          </g>
        ))}
      </svg>
      <figcaption className="muted">
        {g.lines.map((l, i) => (<span key={l.id} style={{ marginRight: 14 }}><span style={{ color: COLORS[i % COLORS.length] }}>{'■'}</span> {l.label}</span>))}
      </figcaption>
    </figure>
  );
}
