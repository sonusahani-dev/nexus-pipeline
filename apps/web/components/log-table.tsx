import { Fragment } from 'react';
import type { LogItem } from '../app/actions/logs';

const oneLine = (m: string) => m.replace(/\s+/g, ' ').slice(0, 300);
const text = (v: unknown): string => (typeof v === 'string' ? v : JSON.stringify(v));

export interface LogTableProps {
  orgId: string; project: string; environment: string;
  items: LogItem[];
  expanded?: Record<string, LogItem | 'loading' | 'error'>;
  onToggle?: (item: LogItem) => void;
  onTrace?: (traceId: string) => void;
  /** Local-time formatter (client only; tests pass a deterministic one). */
  local?: (iso: string) => string;
}

/** Every log field below is rendered as a React text node: log content is never interpreted as HTML. */
export function LogTable({ orgId, project, environment, items, expanded = {}, onToggle, onTrace, local }: LogTableProps) {
  if (items.length === 0) return <div className="empty">No logs in this window. Logs are retained for 7 days; widen the time range or relax the filters.</div>;
  return (
    <table>
      <thead><tr><th>Time (UTC / local)</th><th>Level</th><th className="hide">Service</th><th>Message</th><th className="hide">Trace</th></tr></thead>
      <tbody>
        {items.map((it) => {
          const ex = expanded[it.id];
          const traceHref = it.trace_id ? `/orgs/${encodeURIComponent(orgId)}/logs?project=${encodeURIComponent(project)}&environment=${encodeURIComponent(environment)}&q=${encodeURIComponent(`trace_id:${it.trace_id}`)}` : null;
          return (
            <Fragment key={it.id}>
              <tr onClick={() => onToggle?.(it)} style={{ cursor: onToggle ? 'pointer' : undefined }}>
                <td><time dateTime={it.occurred_at}>{it.occurred_at}</time>{local && <div className="muted">{local(it.occurred_at)}</div>}</td>
                <td><span className={`pill level-${it.severity}`}>{it.severity}</span></td>
                <td className="hide">{it.service}</td>
                <td className="title">{oneLine(it.message)}</td>
                <td className="hide">{traceHref && it.trace_id && <a href={traceHref} onClick={(e) => { if (onTrace) { e.preventDefault(); e.stopPropagation(); onTrace(it.trace_id!); } }}>{it.trace_id.slice(0, 8)}</a>}</td>
              </tr>
              {ex !== undefined && (
                <tr key={`${it.id}-x`}>
                  <td colSpan={5}>
                    {ex === 'loading' && <span className="muted">Loading...</span>}
                    {ex === 'error' && <span className="error">Could not load this record (it may have expired).</span>}
                    {typeof ex === 'object' && (
                      <div className="card">
                        <pre>{ex.message}</pre>
                        {ex.body != null && <><h2>Body</h2><pre>{JSON.stringify(ex.body, null, 2)}</pre></>}
                        <h2>Attributes</h2>
                        <pre>{Object.entries(ex.attributes ?? {}).map(([k, v]) => `${k}: ${text(v)}`).join('\n') || '(none)'}</pre>
                        <div className="muted">{[ex.logger && `logger ${ex.logger}`, ex.release && `release ${ex.release}`, ex.span_id && `span ${ex.span_id}`, ex.trace_id && `trace ${ex.trace_id}`, ex.flags.length > 0 && `flags ${ex.flags.join(',')}`].filter(Boolean).join(' · ')}</div>
                      </div>
                    )}
                  </td>
                </tr>
              )}
            </Fragment>
          );
        })}
      </tbody>
    </table>
  );
}
