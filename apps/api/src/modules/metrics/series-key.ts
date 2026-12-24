import { createHash } from 'node:crypto';

/** Hard per-project series cap (plan M.3). The database trigger metric_series_cap_guard (migration 0014) enforces the same number. */
export const SERIES_CAP_PER_PROJECT = 500;
export const MAX_SERIES_ATTRIBUTES = 8;
export const MAX_ATTRIBUTE_VALUE_CHARS = 128;
/** Attribute keys that can become series dimensions (and query filters): a conservative identifier-like allowlist pattern. */
export const ATTRIBUTE_KEY = /^[A-Za-z0-9_][A-Za-z0-9_.\-]{0,63}$/;

export const stripNul = (s: string): string => (s.includes('\u0000') ? s.replaceAll('\u0000', '') : s);

/**
 * Reduces an event's (already bounded and scrubbed) attributes to the bounded set that identifies a series: only scalar values under keys that
 * match ATTRIBUTE_KEY, values as strings of at most 128 characters, at most 8 keys (the lexicographically first ones, so the choice never
 * depends on payload order). The result has deterministic key order. Everything else is dropped: it is not a dimension of the series.
 */
export function boundSeriesAttributes(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const entries: [string, string][] = [];
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!ATTRIBUTE_KEY.test(k)) continue;
    if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') continue;
    const s = stripNul(String(v));
    entries.push([k, s.length > MAX_ATTRIBUTE_VALUE_CHARS ? Array.from(s).slice(0, MAX_ATTRIBUTE_VALUE_CHARS).join('') : s]);
  }
  entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return Object.fromEntries(entries.slice(0, MAX_SERIES_ATTRIBUTES)); // fromEntries defines own properties (a key named __proto__ stays data)
}

/** Identity of the attribute set of one series: sha256 (hex) over the kind and the canonical (sorted-key) JSON of the bounded attributes. */
export function attributeHash(kind: string, attributes: Record<string, string>): string {
  return createHash('sha256').update(kind).update('\u0000').update(JSON.stringify(Object.entries(attributes))).digest('hex');
}
