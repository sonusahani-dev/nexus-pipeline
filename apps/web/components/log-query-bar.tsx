'use client';
import type { ReactNode } from 'react';
import { Button, Input, Select } from './ui';

export const LEVELS = ['debug', 'info', 'warn', 'error', 'fatal'] as const;
export const RANGES = [{ id: '15m', label: '15 min', ms: 15 * 60_000 }, { id: '1h', label: '1 hour', ms: 3_600_000 }, { id: '6h', label: '6 hours', ms: 6 * 3_600_000 }, { id: '24h', label: '24 hours', ms: 86_400_000 }] as const;

const quote = (v: string) => `"${v.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;

/** Combines the free query box with the level chips and the service dropdown into one DSL string (the API parses and validates it). */
export function composeQuery(o: { q: string; levels: readonly string[]; service: string }): string {
  const parts: string[] = [];
  if (o.q.trim()) parts.push(o.q.trim());
  if (o.levels.length > 0) parts.push(`level:${o.levels.join(',')}`);
  if (o.service) parts.push(`service:${quote(o.service)}`);
  return parts.join(' ');
}

export interface QueryBarProps {
  q: string; onQ: (v: string) => void;
  levels: string[]; onLevels: (v: string[]) => void;
  service: string; onService: (v: string) => void; services: string[];
  error?: string | null; onSubmit: () => void; disabled?: boolean; children?: ReactNode;
}

/** Query box with inline parse error, level chips, service dropdown, and the text-search input that stays DISABLED while the FD-4 gate is open. */
export function LogQueryBar(p: QueryBarProps) {
  return (
    <form className="form" onSubmit={(e) => { e.preventDefault(); p.onSubmit(); }}>
      <label>Filter query
        <input name="q" value={p.q} onChange={(e) => p.onQ(e.target.value)} placeholder='service:api level:>=warn attr.user_id:42' aria-invalid={p.error ? true : undefined} maxLength={512} />
      </label>
      {p.error && <div className="error" role="alert">{p.error}</div>}
      <label>Text search
        <input name="text" disabled placeholder="Free-text search is not available yet" aria-describedby="text-note" />
      </label>
      <div id="text-note" className="muted">Free-text search is disabled until the search design is decided. Use field filters: service, level, release, trace_id, span_id, logger, attr.&lt;key&gt;.</div>
      <div>
        {LEVELS.map((l) => {
          const on = p.levels.includes(l);
          return <button key={l} type="button" className={on ? '' : 'link'} aria-pressed={on} onClick={() => p.onLevels(on ? p.levels.filter((x) => x !== l) : [...p.levels, l])}>{l}</button>;
        })}
      </div>
      <label>Service
        <Select value={p.service} onChange={(e) => p.onService(e.target.value)} aria-label="Service">
          <option value="">All services</option>
          {p.services.map((s) => <option key={s} value={s}>{s}</option>)}
        </Select>
      </label>
      <div><Button type="submit" disabled={p.disabled}>Search</Button></div>
      {p.children}
    </form>
  );
}
