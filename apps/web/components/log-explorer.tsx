'use client';
import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import { logDetailAction, searchLogsAction, type LogItem, type LogsResult } from '../app/actions/logs';
import { composeQuery, LogQueryBar, RANGES } from './log-query-bar';
import { LogTable } from './log-table';

export interface ProjectOpt { id: string; name: string; environments: { id: string; name: string }[] }
export interface ExplorerInit { project: string; environment: string; q: string; range: string }

const local = (iso: string) => new Date(iso).toLocaleString();
const toLocalInput = (d: Date) => new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);

export function LogExplorer({ orgId, projects, init }: { orgId: string; projects: ProjectOpt[]; init: ExplorerInit }) {
  const [project, setProject] = useState(init.project);
  const [environment, setEnvironment] = useState(init.environment);
  const [range, setRange] = useState(init.range);
  const [absFrom, setAbsFrom] = useState(toLocalInput(new Date(Date.now() - 3_600_000)));
  const [absTo, setAbsTo] = useState(toLocalInput(new Date()));
  const [q, setQ] = useState(init.q);
  const [levels, setLevels] = useState<string[]>([]);
  const [service, setService] = useState('');
  const [items, setItems] = useState<LogItem[]>([]);
  const [services, setServices] = useState<string[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [polling, setPolling] = useState(false);
  const [expanded, setExpanded] = useState<Record<string, LogItem | 'loading' | 'error'>>({});
  const win = useRef<{ from: string; to: string } | null>(null);

  const envs = projects.find((p) => p.id === project)?.environments ?? [];

  const window_ = useCallback((): { from: string; to: string } => {
    if (range === 'abs') return { from: new Date(absFrom).toISOString(), to: new Date(absTo).toISOString() };
    const ms = RANGES.find((r) => r.id === range)?.ms ?? 3_600_000;
    const now = Date.now();
    return { from: new Date(now - ms).toISOString(), to: new Date(now).toISOString() };
  }, [range, absFrom, absTo]);

  const run = useCallback(async (more: boolean) => {
    if (!project || !environment) return;
    setLoading(true);
    let res: LogsResult;
    try {
      const w = more && win.current ? win.current : window_();
      if (!more) win.current = w;
      res = await searchLogsAction(orgId, { project, environment, ...w, q: composeQuery({ q, levels, service }), ...(more && cursor ? { cursor } : {}) });
    } catch { setError('Could not reach the server.'); setLoading(false); return; }
    setLoading(false);
    if (!res.ok) { setError(res.message); if (!more) { setItems([]); setCursor(null); } return; }
    setError(null);
    setItems((cur) => (more ? [...cur, ...res.page.items] : res.page.items));
    setCursor(res.page.next_cursor);
    setTruncated(res.page.truncated);
    setServices((cur) => [...new Set([...cur, ...res.page.items.map((i) => i.service)])].sort());
    if (!more) setExpanded({});
  }, [orgId, project, environment, q, levels, service, cursor, window_]);

  useEffect(() => { void run(false); /* initial load only */ // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const runRef = useRef(run);
  runRef.current = run;
  useEffect(() => {
    if (!polling) return;
    const t = setInterval(() => { void runRef.current(false); }, 10_000);
    return () => clearInterval(t);
  }, [polling]);

  const toggle = async (it: LogItem) => {
    if (expanded[it.id] !== undefined) { setExpanded(({ [it.id]: _x, ...rest }) => rest); return; }
    setExpanded((e) => ({ ...e, [it.id]: 'loading' }));
    const r = await logDetailAction(orgId, it.id, it.occurred_at);
    setExpanded((e) => ({ ...e, [it.id]: r.ok ? r.item : 'error' }));
  };

  return (
    <>
      <div className="subnav">
        <label>Project
          <select value={project} onChange={(e) => { setProject(e.target.value); setEnvironment(projects.find((p) => p.id === e.target.value)?.environments[0]?.id ?? ''); }} aria-label="Project">
            {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </label>
        <label>Environment
          <select value={environment} onChange={(e) => setEnvironment(e.target.value)} aria-label="Environment">
            {envs.map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}
          </select>
        </label>
        <label>Time range
          <select value={range} onChange={(e) => setRange(e.target.value)} aria-label="Time range">
            {RANGES.map((r) => <option key={r.id} value={r.id}>Last {r.label}</option>)}
            <option value="abs">Absolute</option>
          </select>
        </label>
        {range === 'abs' && (<>
          <label>From<input type="datetime-local" value={absFrom} onChange={(e) => setAbsFrom(e.target.value)} /></label>
          <label>To<input type="datetime-local" value={absTo} onChange={(e) => setAbsTo(e.target.value)} /></label>
        </>)}
        <button type="button" onClick={() => void run(false)} disabled={loading}>Refresh</button>
        <label style={{ flexDirection: 'row', alignItems: 'center' }}><input type="checkbox" checked={polling} onChange={(e) => setPolling(e.target.checked)} /> Auto-refresh (10 s)</label>
      </div>
      <LogQueryBar q={q} onQ={setQ} levels={levels} onLevels={setLevels} service={service} onService={setService} services={services} error={error} onSubmit={() => void run(false)} disabled={loading} />
      <Fragment>
        <LogTable orgId={orgId} project={project} environment={environment} items={items} expanded={expanded} onToggle={(it) => void toggle(it)} onTrace={(t) => { setQ(`trace_id:${t}`); setLevels([]); setService(''); setTimeout(() => void runRef.current(false), 0); }} local={local} />
        {cursor && <p><button type="button" onClick={() => void run(true)} disabled={loading}>Load more</button></p>}
        {truncated && <p className="muted">Showing the first 1,000 matching records. Narrow the time range or add filters to see more.</p>}
      </Fragment>
    </>
  );
}
