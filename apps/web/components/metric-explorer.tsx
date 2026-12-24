'use client';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { listSeriesAction, queryMetricsAction, type QueryResult, type SeriesItem } from '../app/actions/metrics';
import { aggsFor, attrText, defaultStep, MetricChart, normalizeAgg, normalizeStep, RANGES, stepsFor } from './metric-chart';

export interface ProjectOpt { id: string; name: string; environments: { id: string; name: string }[] }
export interface ExplorerInit { project: string; environment: string; range: string }

export function MetricExplorer({ orgId, projects, init }: { orgId: string; projects: ProjectOpt[]; init: ExplorerInit }) {
  const [project, setProject] = useState(init.project);
  const [environment, setEnvironment] = useState(init.environment);
  const [serviceFilter, setServiceFilter] = useState('');
  const [nameFilter, setNameFilter] = useState('');
  const [series, setSeries] = useState<SeriesItem[]>([]);
  const [seriesState, setSeriesState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [seriesError, setSeriesError] = useState('');
  const [selected, setSelected] = useState<SeriesItem | null>(null);
  const [range, setRange] = useState(init.range);
  const rangeMs = RANGES.find((r) => r.id === range)?.ms ?? 3_600_000;
  const [step, setStep] = useState(defaultStep(rangeMs));
  const [agg, setAgg] = useState('avg');
  const [result, setResult] = useState<{ data: QueryResult; fromMs: number; toMs: number } | null>(null);
  const [chartState, setChartState] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [chartError, setChartError] = useState('');

  const envs = projects.find((p) => p.id === project)?.environments ?? [];
  const services = useMemo(() => [...new Set(series.map((s) => s.service))].sort(), [series]);

  const loadSeries = useCallback(async () => {
    if (!project || !environment) return;
    setSeriesState('loading');
    try {
      const r = await listSeriesAction(orgId, { project, environment, ...(serviceFilter ? { service: serviceFilter } : {}), ...(nameFilter ? { name: nameFilter } : {}) });
      if (!r.ok) { setSeriesError(r.message); setSeriesState('error'); return; }
      setSeries(r.page.items);
      setSeriesState('ready');
    } catch { setSeriesError('Could not reach the server.'); setSeriesState('error'); }
  }, [orgId, project, environment, serviceFilter, nameFilter]);
  useEffect(() => { void loadSeries(); /* reloads when the project or environment changes; filters apply on submit */ // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project, environment]);

  const runQuery = useCallback(async (s: SeriesItem, rMs: number, stp: string, a: string) => {
    setChartState('loading');
    const toMs = Date.now();
    const fromMs = toMs - rMs;
    try {
      const r = await queryMetricsAction(orgId, {
        project, environment, name: s.name, service: s.service, attrs: Object.fromEntries(Object.entries(s.attributes).slice(0, 3)),
        from: new Date(fromMs).toISOString(), to: new Date(toMs).toISOString(), step: stp, agg: a,
      });
      if (!r.ok) { setChartError(r.message); setChartState('error'); return; }
      setResult({ data: r.result, fromMs, toMs });
      setChartState('ready');
    } catch { setChartError('Could not reach the server.'); setChartState('error'); }
  }, [orgId, project, environment]);

  const select = (s: SeriesItem) => {
    const a = normalizeAgg(s.kind, agg);
    setSelected(s); setAgg(a);
    void runQuery(s, rangeMs, step, a);
  };
  const changeRange = (id: string) => {
    const ms = RANGES.find((r) => r.id === id)?.ms ?? rangeMs;
    const st = normalizeStep(ms, step);
    setRange(id); setStep(st);
    if (selected) void runQuery(selected, ms, st, agg);
  };

  return (
    <>
      <div className="subnav">
        <label>Project
          <select value={project} onChange={(e) => { setProject(e.target.value); setEnvironment(projects.find((p) => p.id === e.target.value)?.environments[0]?.id ?? ''); setSelected(null); setResult(null); setChartState('idle'); }} aria-label="Project">
            {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </label>
        <label>Environment
          <select value={environment} onChange={(e) => { setEnvironment(e.target.value); setSelected(null); setResult(null); setChartState('idle'); }} aria-label="Environment">
            {envs.map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}
          </select>
        </label>
        <form className="form inline" onSubmit={(e) => { e.preventDefault(); void loadSeries(); }}>
          <label>Service
            <input list="metric-services" value={serviceFilter} maxLength={200} onChange={(e) => setServiceFilter(e.target.value)} aria-label="Service filter" placeholder="all services" />
            <datalist id="metric-services">{services.map((s) => <option key={s} value={s} />)}</datalist>
          </label>
          <label>Name starts with
            <input value={nameFilter} maxLength={200} onChange={(e) => setNameFilter(e.target.value)} aria-label="Name filter" placeholder="e.g. pool." />
          </label>
          <button type="submit" disabled={seriesState === 'loading'}>Filter</button>
        </form>
      </div>

      <SeriesList state={seriesState} error={seriesError} series={series} selectedId={selected?.id ?? null} onSelect={select} />

      {selected && (
        <div className="card">
          <div className="subnav">
            <strong className="title">{selected.name}</strong>
            <span className="muted">{selected.service}{Object.keys(selected.attributes).length > 0 ? ` · ${attrText(selected.attributes)}` : ''} · {selected.kind === 'sum_delta' ? 'delta counter' : 'gauge'}{selected.unit ? ` (${selected.unit})` : ''}</span>
          </div>
          <div className="subnav">
            <label>Time range
              <select value={range} onChange={(e) => changeRange(e.target.value)} aria-label="Time range">{RANGES.map((r) => <option key={r.id} value={r.id}>Last {r.label}</option>)}</select>
            </label>
            <label>Step
              <select value={step} onChange={(e) => { setStep(e.target.value); void runQuery(selected, rangeMs, e.target.value, agg); }} aria-label="Step">{stepsFor(rangeMs).map((s) => <option key={s} value={s}>{s}</option>)}</select>
            </label>
            <label>Aggregation
              <select value={agg} onChange={(e) => { setAgg(e.target.value); void runQuery(selected, rangeMs, step, e.target.value); }} aria-label="Aggregation">{aggsFor(selected.kind).map((a) => <option key={a} value={a}>{a === 'rate' ? 'rate (per second)' : a}</option>)}</select>
            </label>
            <button type="button" onClick={() => void runQuery(selected, rangeMs, step, agg)} disabled={chartState === 'loading'}>Refresh</button>
          </div>
          {chartState === 'loading' && <div className="muted" role="status">Loading...</div>}
          {chartState === 'error' && <div className="error" role="alert">{chartError}</div>}
          {chartState === 'ready' && result && <MetricChart series={result.data.series} fromMs={result.fromMs} toMs={result.toMs} unit={selected.unit} />}
        </div>
      )}
    </>
  );
}

export function SeriesList({ state, error, series, selectedId, onSelect }: { state: 'loading' | 'ready' | 'error'; error: string; series: SeriesItem[]; selectedId: string | null; onSelect: (s: SeriesItem) => void }) {
  if (state === 'loading') return <div className="muted" role="status">Loading series...</div>;
  if (state === 'error') return <div className="error" role="alert">{error || 'Could not load series.'}</div>;
  if (series.length === 0) return <div className="empty">No metric series for this environment yet. Send gauges and delta counters with the SDK or an OpenTelemetry exporter (delta temporality); series appear as soon as their first point is processed.</div>;
  return (
    <table>
      <thead><tr><th>Name</th><th className="hide">Service</th><th className="hide">Attributes</th><th>Kind</th><th className="hide">Last seen (UTC)</th></tr></thead>
      <tbody>
        {series.map((s) => (
          <tr key={s.id} aria-selected={s.id === selectedId} style={{ cursor: 'pointer', fontWeight: s.id === selectedId ? 600 : undefined }} onClick={() => onSelect(s)}>
            <td className="title"><button type="button" className="link" onClick={(e) => { e.stopPropagation(); onSelect(s); }}>{s.name}</button>{s.unit ? <span className="muted"> ({s.unit})</span> : null}</td>
            <td className="hide">{s.service}</td>
            <td className="hide muted">{attrText(s.attributes)}</td>
            <td><span className="pill">{s.kind === 'sum_delta' ? 'delta' : 'gauge'}</span></td>
            <td className="hide"><time dateTime={s.last_seen_at}>{s.last_seen_at}</time></td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
