// Client-side redaction: best effort, additive, applied BEFORE queueing (SDK-SPEC 6). Server-side scrubbing is a second layer.
export const REDACTED = '[REDACTED]';
const MAX_DEPTH = 6;

export const DEFAULT_KEY_DENYLIST = [
  'password', 'passwd', 'secret', 'token', 'authorization', 'cookie', 'set-cookie', 'api_key', 'apikey', 'access_key',
  'private_key', 'session', 'credit_card', 'card_number', 'cvv', 'ssn',
];

const BEARER = /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi;
const JWT = /\beyJ[\w-]{5,}\.[\w-]{5,}\.[\w-]{5,}\b/g;
const AWS_KEY = /\bAKIA[0-9A-Z]{16}\b/g;
const CARD_CANDIDATE = /\b\d(?:[ -]?\d){12,18}\b/g; // no trailing separator is swallowed

export function luhnValid(digits: string): boolean {
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = digits.charCodeAt(i) - 48;
    if (alt) { n *= 2; if (n > 9) n -= 9; }
    sum += n;
    alt = !alt;
  }
  return sum % 10 === 0;
}

export interface RedactOptions {
  keys?: string[];
  patterns?: RegExp[];
  disableDefaults?: boolean;
}

export class Redactor {
  private readonly keys: string[];
  private readonly patterns: RegExp[];
  private readonly defaults: boolean;

  constructor(opts: RedactOptions = {}) {
    this.defaults = !opts.disableDefaults;
    this.keys = [...(this.defaults ? DEFAULT_KEY_DENYLIST : []), ...(opts.keys ?? [])].map((k) => k.toLowerCase());
    this.patterns = [...(this.defaults ? [BEARER, JWT, AWS_KEY] : []), ...(opts.patterns ?? [])];
  }

  private keyDenied(key: string): boolean {
    const k = key.toLowerCase();
    return this.keys.some((d) => k.includes(d));
  }

  string(value: string): string {
    let out = value;
    for (const p of this.patterns) out = out.replace(new RegExp(p.source, p.flags.includes('g') ? p.flags : `${p.flags}g`), REDACTED);
    if (this.defaults) out = out.replace(CARD_CANDIDATE, (m) => { const d = m.replace(/[ -]/g, ''); return d.length >= 13 && d.length <= 19 && luhnValid(d) ? REDACTED : m; });
    return out;
  }

  /** Deep, cycle-safe, depth-limited; never throws (hostile getters are skipped). */
  value(v: unknown, depth = 0, seen: WeakSet<object> = new WeakSet()): unknown {
    if (typeof v === 'string') return this.string(v);
    if (v === null || typeof v !== 'object') return typeof v === 'bigint' ? v.toString() : v;
    if (depth >= MAX_DEPTH) return '[Truncated]';
    if (seen.has(v)) return '[Circular]';
    seen.add(v);
    try {
      if (Array.isArray(v)) return v.slice(0, 100).map((x) => this.value(x, depth + 1, seen));
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(v).slice(0, 100)) {
        if (this.keyDenied(key)) { out[key] = REDACTED; continue; }
        try { out[key] = this.value((v as Record<string, unknown>)[key], depth + 1, seen); } catch { out[key] = '[Unreadable]'; }
      }
      return out;
    } catch {
      return '[Unreadable]';
    }
  }
}
