import type { ErrorFrame } from './api';

/** Relative time with a fixed reference so server render and tests are deterministic. */
export function timeAgo(iso: string, now: number = Date.now()): string {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86_400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86_400)}d ago`;
}

export const frameLine = (f: ErrorFrame): string =>
  `${f.function ?? '<anonymous>'}  ${f.filename ?? '?'}${f.lineno != null ? `:${f.lineno}${f.colno != null ? `:${f.colno}` : ''}` : ''}`;

/** Attributes are rendered as text: stringified, never interpreted as markup. */
export const attrValue = (v: unknown): string => (typeof v === 'string' ? v : JSON.stringify(v));
