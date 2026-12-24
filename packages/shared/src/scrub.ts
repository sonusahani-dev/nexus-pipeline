// Server-side scrubbing, second layer (task 3.2; SDK-SPEC section 6, SECURITY.md section 7). Applied at ACCEPTANCE, before the inbox
// insert, so ingest_requests.payload and every typed table only ever hold scrubbed content. Best effort, never a guarantee: it uses
// the same rule families as the client layer (key denylist, value patterns). Pure functions, no dependencies.
import type { EventFlag } from './envelope.js';

export const REDACTED = '[REDACTED]';

/** Case-insensitive substring denylist for KEYS of attributes and body objects (SDK-SPEC section 6). */
export const SENSITIVE_KEY_PARTS = [
  'password', 'passwd', 'secret', 'token', 'authorization', 'cookie', 'set-cookie', 'api_key', 'apikey', 'access_key', 'private_key',
  'session', 'credit_card', 'card_number', 'cvv', 'ssn',
] as const;

export const isSensitiveKey = (key: string): boolean => {
  const k = key.toLowerCase();
  return SENSITIVE_KEY_PARTS.some((p) => k.includes(p));
};

// Value patterns. JWTs are detected structurally (see redactJwts), not by a regular expression: a prefix test (`eyJ`) misses valid tokens
// whose JSON header contains whitespace (`{ "alg"` encodes to `eyAi...`, `{\n"alg"` to `ewog...`).
const BEARER = /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi;

// ---- JWT / JWE detection (bounded, linear time) -----------------------------------------------------------------------------------
// A compact JWT is three base64url segments, a compact JWE five, joined by dots. A candidate is accepted ONLY when its first segment is a
// valid encoded header: it base64url-decodes to a JSON object whose `alg` is a string (RFC 7515 / 7516 require it). Ordinary dotted text
// (`com.example.service.handler`, `1.2.3`, file names, host names, a segment that merely starts with "ey") never decodes to such an object,
// so false positives are negligible. Cost: one pass over token characters (a single non-backtracking character class), segment offsets
// computed once per run, and at most ONE decode per segment that starts with "ey" or "ew" (the only two prefixes a JSON object can
// encode to) and is at most MAX_JWT_HEADER characters long. Payload and signature segments are never decoded, so there is no cap to evade.
const TOKEN_RUN = /[A-Za-z0-9_.-]+/g;
const MAX_JWT_HEADER = 2048;
const MIN_TOKEN_RUN = 20;

/** A throwing JSON.parse costs about 17 microseconds. Crafted input (thousands of short header-like segments) could turn that into hundreds of
 * milliseconds per event, so after this many failed parses in ONE scrub call the detector stops parsing and decides from the cheap structural check
 * alone (see jwtHeaderKind): it then FAILS CLOSED (redacts a candidate it can no longer verify) instead of skipping it, so the cap can never hide a real token. */
const MAX_JWT_PARSE_FAILURES = 32;

function jwtHeaderKind(run: string, a: number, b: number, budget: { failures: number }): 'jws' | 'jwe' | null {
  const len = b - a;
  if (len < 8 || len > MAX_JWT_HEADER) return null;
  if (run.charCodeAt(a) !== 101 /* e */) return null;
  const c = run.charCodeAt(a + 1);
  if (c !== 121 /* y: {" or { */ && c !== 119 /* w: {<newline|tab|CR> */) return null;
  const text = Buffer.from(run.slice(a, b), 'base64url').toString('utf8').trimEnd();
  // Cheap, non-throwing structural check: a JSON object that names its algorithm. Rejects almost all garbage without any exception.
  if (text.length < 7 || text.charCodeAt(0) !== 123 /* { */ || text.charCodeAt(text.length - 1) !== 125 /* } */ || !text.includes('"alg"')) return null;
  if (budget.failures >= MAX_JWT_PARSE_FAILURES) return text.includes('"enc"') ? 'jwe' : 'jws'; // fail closed once the parse budget is spent
  try {
    const o: unknown = JSON.parse(text);
    if (o && typeof o === 'object' && !Array.isArray(o) && typeof (o as { alg?: unknown }).alg === 'string') return typeof (o as { enc?: unknown }).enc === 'string' ? 'jwe' : 'jws';
  } catch { budget.failures++; }
  return null;
}

/** Replaces every compact JWT (3 segments) and JWE (5 segments) whose header is valid by [REDACTED]; also a header+payload prefix when the signature was cut off. */
export function redactJwts(input: string): { value: string; redacted: boolean } {
  if (input.length < MIN_TOKEN_RUN || !input.includes('.') || (!input.includes('ey') && !input.includes('ew'))) return { value: input, redacted: false };
  let out = '';
  let last = 0;
  let changed = false;
  const budget = { failures: 0 };
  for (const m of input.matchAll(TOKEN_RUN)) {
    const run = m[0];
    if (run.length < MIN_TOKEN_RUN || !run.includes('.')) continue;
    const segs: Array<[number, number]> = [];
    let st = 0;
    for (let i = 0; i <= run.length; i++) if (i === run.length || run.charCodeAt(i) === 46) { segs.push([st, i]); st = i + 1; }
    for (let k = 0; k + 1 < segs.length; k++) {
      const kind = jwtHeaderKind(run, segs[k]![0], segs[k]![1], budget);
      if (!kind) continue;
      if (segs[k + 1]![1] === segs[k + 1]![0]) continue; // a token needs a non-empty second segment
      const endIdx = Math.min(k + (kind === 'jwe' ? 5 : 3), segs.length) - 1;
      const start = (m.index ?? 0) + segs[k]![0];
      const end = (m.index ?? 0) + segs[endIdx]![1];
      out += input.slice(last, start) + REDACTED;
      last = end;
      changed = true;
      k = endIdx;
    }
  }
  return changed ? { value: out + input.slice(last), redacted: true } : { value: input, redacted: false };
}
const AWS_KEY_ID = /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g;
const CARD_RUN = /(?<!\d)\d(?:[ -]?\d){12,18}(?!\d)/g;
// Every quantifier is bounded: unbounded classes made the scan O(n^2) on inputs such as 'a.a.a.' (found by the task 3.2 tests).
const URL_USERINFO = /\b([a-z][a-z0-9+.-]{0,31}:\/\/)[^\s/@:]{1,256}(?::[^\s/@]{0,256})?@/gi;

function luhn(digits: string): boolean {
  let sum = 0;
  let dbl = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (dbl) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
    dbl = !dbl;
  }
  return sum % 10 === 0;
}

/** Plausible card issuer prefixes (Visa, Mastercard, Amex, Discover, JCB, Diners, UnionPay). Keeps epoch milliseconds and ids out of the Luhn check. */
function plausibleIssuer(d: string): boolean {
  const p2 = Number(d.slice(0, 2));
  const p3 = Number(d.slice(0, 3));
  const p4 = Number(d.slice(0, 4));
  if (d[0] === '4') return d.length === 13 || d.length === 16 || d.length === 19;
  if ((p2 >= 51 && p2 <= 55) || (p4 >= 2221 && p4 <= 2720)) return d.length === 16;
  if (p2 === 34 || p2 === 37) return d.length === 15;
  if (p4 === 6011 || p2 === 65 || (p3 >= 644 && p3 <= 649)) return d.length >= 16 && d.length <= 19;
  if (p2 === 35) return d.length >= 16 && d.length <= 19;
  if (p2 === 30 || p2 === 36 || p2 === 38 || p2 === 39) return d.length >= 14 && d.length <= 19;
  if (p2 === 62) return d.length >= 16 && d.length <= 19;
  return false;
}

/** Strips control characters except newline and tab (carriage return included: it enables log-line spoofing). */
export const stripControlChars = (s: string): string => s.replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, '');

/** Redacts value patterns inside one string. */
export function scrubString(input: string): { value: string; redacted: boolean } {
  let redacted = false;
  const sub = (re: RegExp, fn: (m: string, ...g: string[]) => string, s: string): string => s.replace(re, (m, ...g: string[]) => { const r = fn(m, ...g); if (r !== m) redacted = true; return r; });
  let s = input;
  s = sub(BEARER, () => `Bearer ${REDACTED}`, s);
  { const j = redactJwts(s); if (j.redacted) { redacted = true; s = j.value; } }
  s = sub(AWS_KEY_ID, () => REDACTED, s);
  s = sub(URL_USERINFO, (_m, scheme) => `${scheme}${REDACTED}@`, s);
  s = sub(CARD_RUN, (m) => { const digits = m.replace(/[ -]/g, ''); return digits.length >= 13 && digits.length <= 19 && luhn(digits) && plausibleIssuer(digits) ? REDACTED : m; }, s);
  return { value: s, redacted };
}

const MAX_DEPTH = 8;

/** Scrubs any JSON-like value: sensitive keys lose their value, strings lose secret patterns. Returns a new value, never mutates. */
export function scrubValue(v: unknown, state: { redacted: boolean }, depth = 0): unknown {
  if (typeof v === 'string') { const r = scrubString(v); if (r.redacted) state.redacted = true; return r.value; }
  if (v === null || typeof v !== 'object') return v;
  if (depth >= MAX_DEPTH) { state.redacted = true; return REDACTED; }
  if (Array.isArray(v)) return v.map((x) => scrubValue(x, state, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    if (isSensitiveKey(k)) { out[k] = REDACTED; state.redacted = true; } else out[k] = scrubValue(x, state, depth + 1);
  }
  return out;
}

export const scrubAttributes = (attrs: Record<string, string | number | boolean>, state: { redacted: boolean }): Record<string, string | number | boolean> =>
  scrubValue(attrs, state) as Record<string, string | number | boolean>;

/** Adds the `redacted` flag once when anything was changed. */
export const withRedactedFlag = (flags: EventFlag[], state: { redacted: boolean }): EventFlag[] => (state.redacted && !flags.includes('redacted') ? [...flags, 'redacted'] : flags);
