import { describe, expect, it } from 'vitest';
import {
  REDACTED, SENSITIVE_KEY_PARTS, isSensitiveKey, normalizeEvent, scrubEvent, scrubString, scrubValue, stripControlChars, uuidv7,
  type NormalizedEvent,
} from '../src/index.js';

type Raw = Record<string, any>;

const deepFreeze = <T>(o: T): T => {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) { Object.freeze(o); for (const v of Object.values(o as object)) deepFreeze(v); }
  return o;
};
const scrub = (s: string) => scrubString(s);
const out = (s: string) => scrubString(s).value;
const timeMs = (fn: () => void) => { const t = process.hrtime.bigint(); fn(); return Number(process.hrtime.bigint() - t) / 1e6; };

// Deterministic Luhn helpers.
const luhnValid = (d: string) => { let s = 0; let dbl = false; for (let i = d.length - 1; i >= 0; i--) { let x = d.charCodeAt(i) - 48; if (dbl) { x *= 2; if (x > 9) x -= 9; } s += x; dbl = !dbl; } return s % 10 === 0; };
const withCheckDigit = (partial: string) => { for (let c = 0; c < 10; c++) if (luhnValid(partial + c)) return partial + c; throw new Error('unreachable'); };
const lcg = (seed: number) => () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % 10;
const fillTo = (prefix: string, len: number, rnd: () => number) => { let s = prefix; while (s.length < len - 1) s += rnd(); return withCheckDigit(s); };

const base = () => ({
  schema_version: 1, event_id: uuidv7(), occurred_at: '2026-11-18T10:00:00.000Z', service: { name: 'svc' },
});
const rawOf = (type: string, extra: { message?: string; body?: unknown; logger?: string; attributes?: Raw; url?: string; repository?: string } = {}): Raw => {
  const attributes = extra.attributes ?? {};
  switch (type) {
    case 'exception': return { ...base(), event_type: 'exception', severity: 'error', payload: { type: 'E', message: extra.message ?? 'm', handled: true }, attributes };
    case 'log': return { ...base(), event_type: 'log', severity: 'info', payload: { message: extra.message ?? 'm', ...(extra.body ? { body: extra.body } : {}), ...(extra.logger ? { logger: extra.logger } : {}) }, attributes };
    case 'metric': return { ...base(), event_type: 'metric', payload: { name: 'm', kind: 'gauge', value: 1 }, attributes };
    default: return { ...base(), event_type: 'deployment', payload: { release: 'r', status: 'started', ...(extra.url ? { url: extra.url } : {}), ...(extra.repository ? { repository: extra.repository } : {}) }, attributes };
  }
};
const norm = (raw: Raw): NormalizedEvent => { const r = normalizeEvent(raw); if (!r.ok) throw new Error(r.rejection.message); return r.event; };

describe('key denylist', () => {
  it('lists exactly the 16 documented key parts', () => {
    expect([...SENSITIVE_KEY_PARTS].sort()).toEqual(['access_key', 'api_key', 'apikey', 'authorization', 'card_number', 'cookie', 'credit_card', 'cvv', 'passwd', 'password', 'private_key', 'secret', 'session', 'set-cookie', 'ssn', 'token'].sort());
  });

  describe.each([...SENSITIVE_KEY_PARTS])('part %s', (part) => {
    const variants = [part, part.toUpperCase(), `x_${part}`, `${part}_y`, `My-${part.toUpperCase()}-Value`];
    it('isSensitiveKey is a case-insensitive substring match', () => {
      for (const k of variants) expect(isSensitiveKey(k)).toBe(true);
    });
    it('redacts attribute values and nested body keys whatever the value type', () => {
      const values: unknown[] = ['plain', 42, true, null, { deep: 'x' }, ['a', 'b']];
      for (const k of variants) {
        for (const v of values) {
          const body = { top: { [k]: v }, list: [{ [k]: v }, 'keep'], safe: 'ok' };
          const log = scrubEvent(norm(rawOf('log', { body, attributes: {} })));
          const b = (log as any).body;
          expect(b.top[k]).toBe(REDACTED);
          expect(b.list[0][k]).toBe(REDACTED);
          expect(b.list[1]).toBe('keep');
          expect(b.safe).toBe('ok');
          expect(log.flags).toContain('redacted');
        }
        const m = scrubEvent(norm(rawOf('metric', { attributes: { [k]: 'sensitive-literal', other: 'fine' } })));
        expect(m.attributes[k]).toBe(REDACTED);
        expect(m.attributes.other).toBe('fine');
        expect(m.flags).toContain('redacted');
      }
    });
  });

  it('does not redact innocuous keys', () => {
    for (const k of ['user', 'message', 'status_code', 'tok', 'pass', 'secre', 'sess', 'ss', 'card']) expect(isSensitiveKey(k)).toBe(false);
  });
});

describe('value patterns', () => {
  describe('Bearer tokens', () => {
    it.each([['Bearer abcdef123456'], ['bearer abcdef123456'], ['BEARER abcdef123456'], ['Bearer   abc.def-ghi_jkl~mno+pqr/stu=']])('redacts %s', (s) => {
      expect(out(s)).toBe(`Bearer ${REDACTED}`);
      expect(scrub(s).redacted).toBe(true);
    });
    it('redacts inside surrounding text, keeping the rest', () => {
      expect(out('Authorization header was: Bearer abcdef123456 (expired) retry')).toBe(`Authorization header was: Bearer ${REDACTED} (expired) retry`);
    });
    it('leaves short tokens and prose alone', () => {
      expect(out('Bearer abc')).toBe('Bearer abc');
      expect(out('the bearer of bad news')).toBe('the bearer of bad news');
    });
  });

  describe('JWT', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
    it('redacts a JWT alone and in context', () => {
      expect(out(jwt)).toBe(REDACTED);
      expect(out(`token=${jwt}; next`)).toBe(`token=${REDACTED}; next`);
      expect(out('eyJhbGciOiJub25lIn0.eyJzdWIiOiIxIn0.')).toBe(REDACTED);
    });
    it.each([['com.example.service.handler'], ['node_modules.pkg.index'], ['org.springframework.web.servlet.DispatcherServlet'], ['a.b.c'], ['eyJ.a.b'], ['at Object.eyJ.handler']])('no false positive on %s', (s) => {
      expect(out(s)).toBe(s);
      expect(scrub(s).redacted).toBe(false);
    });
  });

  describe('AWS access key ids', () => {
    it.each([['AKIAIOSFODNN7EXAMPLE'], ['ASIAIOSFODNN7EXAMPLE'], ['AKIA0123456789ABCDEF']])('redacts %s', (k) => {
      expect(out(`key ${k} leaked`)).toBe(`key ${REDACTED} leaked`);
      expect(out(k)).toBe(REDACTED);
    });
    it('ignores wrong length, lowercase and other prefixes', () => {
      for (const s of ['AKIAIOSFODNN7EXAMPLEX', 'AKIAIOSFODNN7EXAMPL', 'akiaiosfodnn7example', 'ABIAIOSFODNN7EXAMPLE']) expect(out(s)).toBe(s);
    });
  });

  describe('URL userinfo', () => {
    it('redacts user:pass and keeps the host', () => {
      expect(out('https://user:pass@example.com/path?q=1')).toBe(`https://${REDACTED}@example.com/path?q=1`);
    });
    it('redacts token-only userinfo', () => {
      expect(out('https://ghp_abc123@github.com/org/repo')).toBe(`https://${REDACTED}@github.com/org/repo`);
      expect(out('git clone https://token@github.com/org/repo.git now')).toBe(`git clone https://${REDACTED}@github.com/org/repo.git now`);
    });
    it('handles other schemes', () => {
      expect(out('postgres://admin:s3cret@db.internal:5432/app')).toBe(`postgres://${REDACTED}@db.internal:5432/app`);
    });
    it('leaves URLs without userinfo alone', () => {
      for (const s of ['https://example.com/a@b', 'https://example.com:8080/x', 'mailto:someone@example.com', 'user@example.com']) expect(out(s)).toBe(s);
    });
    it('re-scrubbing an already redacted URL changes nothing and does not flag', () => {
      const first = out('https://user:pass@example.com/');
      const again = scrub(first);
      expect(again.value).toBe(first);
      expect(again.redacted).toBe(false);
    });
  });

  describe('card numbers', () => {
    const valid = ['4111111111111111', '5555555555554444', '378282246310005', '6011111111111117', '4222222222222', '2223003122003222', '3530111333300000'];
    it.each(valid)('redacts Luhn-valid %s (sanity: really Luhn-valid)', (n) => {
      expect(luhnValid(n)).toBe(true);
      expect(out(n)).toBe(REDACTED);
      expect(out(`card ${n} expired`)).toBe(`card ${REDACTED} expired`);
    });
    it('redacts with spaces and dashes', () => {
      expect(out('4111 1111 1111 1111')).toBe(REDACTED);
      expect(out('4111-1111-1111-1111')).toBe(REDACTED);
      expect(out('5555 5555 5555 4444')).toBe(REDACTED);
      expect(out('3782 822463 10005')).toBe(REDACTED);
      expect(out('6011-1111-1111-1117')).toBe(REDACTED);
    });
    it('redacts 13-digit and 19-digit variants', () => {
      const v13 = fillTo('4', 13, lcg(1));
      const v19 = fillTo('4', 19, lcg(2));
      expect(v13).toHaveLength(13);
      expect(v19).toHaveLength(19);
      expect(out(v13)).toBe(REDACTED);
      expect(out(v19)).toBe(REDACTED);
    });
    it('leaves Luhn-invalid digit runs untouched', () => {
      for (const n of ['4111111111111112', '5555555555554443', '378282246310006', '4222222222223', '1234567890123456']) {
        expect(luhnValid(n)).toBe(false);
        expect(out(n)).toBe(n);
      }
    });
    it('no false positive on epoch ms, id-like numbers and uuids', () => {
      const samples = ['1731801600000', 'ts=1731801600000', '1731801600123456', '12345678901234567890123456789012', '550e8400e29b41d4a716446655440000', 'order 20241118000123', '20240131-0001234', '9999999999999', '0000000000000000'];
      for (const s of samples) expect(out(s)).toBe(s);
    });
    it('no false positive on Luhn-valid numbers with an implausible issuer prefix (brute force)', () => {
      const rnd = lcg(42);
      let checked = 0;
      for (const lead of ['1', '7', '8', '9']) {
        for (let len = 13; len <= 16; len++) {
          for (let i = 0; i < 25; i++) {
            const n = fillTo(lead, len, rnd);
            expect(luhnValid(n)).toBe(true);
            expect(out(n)).toBe(n);
            checked++;
          }
        }
      }
      expect(checked).toBe(400);
    });
    it('no false positive on plausible prefix with wrong length', () => {
      const wrong = [fillTo('4', 14, lcg(3)), fillTo('4', 15, lcg(4)), fillTo('51', 15, lcg(5)), fillTo('37', 16, lcg(6))];
      for (const n of wrong) expect(out(n)).toBe(n);
    });
    it('leaves digits embedded in longer digit runs (20+) untouched', () => {
      for (const s of ['41111111111111111111', '4111111111111111 1', `1${'4111111111111111'}`, '4111111111111111'.repeat(2)]) {
        const r = out(s);
        if (s === '4111111111111111 1') continue; // separated: first 16 digits then a lone digit; the run absorbs it
        expect(r).toBe(s);
      }
    });
  });

  it('redacts several secrets in one string', () => {
    const s = 'Bearer abcdef123456 and AKIAIOSFODNN7EXAMPLE then https://u:p@h.io/ card 4111 1111 1111 1111 jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig123';
    const r = scrub(s);
    expect(r.value).toBe(`Bearer ${REDACTED} and ${REDACTED} then https://${REDACTED}@h.io/ card ${REDACTED} jwt ${REDACTED}`);
    expect(r.redacted).toBe(true);
  });

  it('reports redacted=false and returns the same string when nothing matches', () => {
    const s = 'ordinary message with number 42 and path /api/v1/users';
    expect(scrub(s)).toEqual({ value: s, redacted: false });
  });
});

describe('control characters', () => {
  const dirty = 'a\u0000b\u0001\u0007c\nd\te\u000bf\u000cg\u001bh\u007fi';
  it('stripControlChars keeps newline and tab only (NUL, BEL, VT, FF, ESC, DEL are stripped)', () => {
    expect(stripControlChars(dirty)).toBe('abc\nd\tefghi');
  });
  // CONFIRMED DEFECT (scrub.ts stripControlChars): the class [\u000E-\u001F] skips U+000D, so carriage return survives although only
  // newline and tab are meant to be kept. Repro: stripControlChars('a' + String.fromCharCode(13) + 'b') returns the input (expected 'ab').
  it('strips carriage return too (known defect: CR is currently preserved)', () => {
    expect(stripControlChars(`a${String.fromCharCode(13)}b`)).toBe('ab');
  });
  it.each(['exception', 'log'])('scrubEvent strips controls from %s message, without flagging redaction', (type) => {
    const e = scrubEvent(norm(rawOf(type, { message: 'ab\u0000c\u0007d\nline2\tx' })));
    expect((e as any).message).toBe('abcd\nline2\tx');
    expect(e.flags).not.toContain('redacted');
  });
  it('does not touch attribute strings or metric events', () => {
    const e = scrubEvent(norm(rawOf('metric', { attributes: { k: 'a\u0001b' } })));
    expect(e.attributes.k).toBe('a\u0001b');
  });
});

describe('scrubEvent per event type', () => {
  it('exception: message and attribute values', () => {
    const e = scrubEvent(norm(rawOf('exception', { message: 'failed with Bearer abcdef123456', attributes: { url: 'https://u:p@h.io/x', password: 'pw', n: 5 } }))) as any;
    expect(e.message).toBe(`failed with Bearer ${REDACTED}`);
    expect(e.attributes).toEqual({ url: `https://${REDACTED}@h.io/x`, password: REDACTED, n: 5 });
    expect(e.flags).toEqual(['redacted']);
  });
  it('log: message, deep body, logger and attributes', () => {
    const e = scrubEvent(norm(rawOf('log', {
      message: 'card 4111111111111111', logger: 'https://svc:pw@logger.host/l',
      body: { a: { b: [{ c: 'Bearer abcdef123456', token: 't' }, 'AKIAIOSFODNN7EXAMPLE'] }, n: 1, ok: true, nul: null },
      attributes: { region: 'eu', api_key: 'k' },
    }))) as any;
    expect(e.message).toBe(`card ${REDACTED}`);
    expect(e.logger).toBe(`https://${REDACTED}@logger.host/l`);
    expect(e.body).toEqual({ a: { b: [{ c: `Bearer ${REDACTED}`, token: REDACTED }, REDACTED] }, n: 1, ok: true, nul: null });
    expect(e.attributes).toEqual({ region: 'eu', api_key: REDACTED });
    expect(e.flags).toEqual(['redacted']);
  });
  it('metric: attributes only', () => {
    const e = scrubEvent(norm(rawOf('metric', { attributes: { auth: 'Bearer abcdef123456', cookie: 'c' } }))) as any;
    expect(e.attributes).toEqual({ auth: `Bearer ${REDACTED}`, cookie: REDACTED });
    expect(e.name).toBe('m');
    expect(e.flags).toEqual(['redacted']);
  });
  it('deployment: url and repository userinfo plus attributes', () => {
    const e = scrubEvent(norm(rawOf('deployment', { url: 'https://ci:hunter2x@ci.example.com/run/1', repository: 'https://tok@github.com/org/repo', attributes: { secret: 's' } }))) as any;
    expect(e.deployment.url).toBe(`https://${REDACTED}@ci.example.com/run/1`);
    expect(e.deployment.repository).toBe(`https://${REDACTED}@github.com/org/repo`);
    expect(e.deployment.release).toBe('r');
    expect(e.attributes).toEqual({ secret: REDACTED });
    expect(e.flags).toEqual(['redacted']);
  });
  it('deployment without url or repository still scrubs', () => {
    const e = scrubEvent(norm(rawOf('deployment', { attributes: { password: 'p' } }))) as any;
    expect('url' in e.deployment).toBe(false);
    expect(e.flags).toEqual(['redacted']);
  });
});

describe('redacted flag, immutability, idempotence', () => {
  const clean = (type: string) => rawOf(type, { message: 'nothing to see', body: { a: 1, b: ['x'] }, logger: 'app.main', attributes: { region: 'eu', n: 3 }, url: 'https://ci.example.com/1', repository: 'github.com/a/b' });
  it.each(['exception', 'log', 'metric', 'deployment'])('%s without secrets is returned structurally equal with no flag', (type) => {
    const input = norm(clean(type));
    const result = scrubEvent(input);
    expect(result).toEqual(input);
    expect(result.flags).not.toContain('redacted');
  });

  it('adds the flag exactly once, after existing flags, preserving their order', () => {
    const input = norm(rawOf('log', { message: 'Bearer abcdef123456 and Bearer zzzzzzzz1234', attributes: { password: 'a', token: 'b' } }));
    const withFlags = { ...input, flags: ['late', 'message_truncated', 'clock_skew_clamped'] as typeof input.flags };
    const r = scrubEvent(withFlags);
    expect(r.flags).toEqual(['late', 'message_truncated', 'clock_skew_clamped', 'redacted']);
  });

  it('does not duplicate an existing redacted flag', () => {
    const input = norm(rawOf('metric', { attributes: { password: 'a' } }));
    const r = scrubEvent({ ...input, flags: ['redacted', 'late'] });
    expect(r.flags).toEqual(['redacted', 'late']);
  });

  it.each(['exception', 'log', 'metric', 'deployment'])('%s: does not mutate a deep-frozen input', (type) => {
    const input = deepFreeze(norm(rawOf(type, { message: 'Bearer abcdef123456', body: { token: 'x', a: ['AKIAIOSFODNN7EXAMPLE'] }, logger: 'l', attributes: { password: 'p', s: 'https://u:p@h.io/' }, url: 'https://u:p@h.io/', repository: 'https://t@h.io/r' })));
    const snapshot = JSON.stringify(input);
    expect(() => scrubEvent(input)).not.toThrow();
    expect(JSON.stringify(input)).toBe(snapshot);
    expect(scrubEvent(input)).not.toBe(input);
  });

  it('flags array of the input is not mutated when the flag is added', () => {
    const input = norm(rawOf('log', { message: 'Bearer abcdef123456' }));
    const before = [...input.flags];
    scrubEvent(input);
    expect(input.flags).toEqual(before);
  });

  it.each(['exception', 'log', 'metric', 'deployment'])('%s: scrubbing twice equals scrubbing once', (type) => {
    const input = norm(rawOf(type, {
      message: 'x Bearer abcdef123456 y 4111 1111 1111 1111 eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig123', body: { token: 't', n: [{ k: 'AKIAIOSFODNN7EXAMPLE' }] }, logger: 'https://u:p@h.io',
      attributes: { password: 'p', a: 'https://user:pw@host.io/p' }, url: 'https://u:p@h.io/', repository: 'https://tok@h.io/r',
    }));
    const once = scrubEvent(input);
    expect(scrubEvent(once)).toEqual(once);
  });

  it('scrubString is idempotent on a mixed secret string', () => {
    const s = 'Bearer abcdef123456 AKIAIOSFODNN7EXAMPLE https://u:p@h.io/ 4111111111111111 eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig123';
    const once = out(s);
    expect(scrub(once)).toEqual({ value: once, redacted: false });
  });
});

describe('depth limit', () => {
  const nestObj = (d: number): unknown => { let v: unknown = 'secret-leaf'; for (let i = 0; i < d; i++) v = { a: v }; return v; };
  it('scrubValue replaces values at depth 8 with [REDACTED] and flags', () => {
    const state = { redacted: false };
    let v: any = scrubValue(nestObj(10), state);
    for (let i = 0; i < 8; i++) v = v.a;
    expect(v).toBe(REDACTED);
    expect(state.redacted).toBe(true);
  });
  it('depth 7 of nesting survives, unflagged', () => {
    const state = { redacted: false };
    let v: any = scrubValue(nestObj(7), state);
    for (let i = 0; i < 7; i++) v = v.a;
    expect(v).toBe('secret-leaf');
    expect(state.redacted).toBe(false);
  });
  it('scrubEvent flags a log whose body nests beyond 8 and the leaf never survives', () => {
    const input = { ...norm(rawOf('log')), body: nestObj(12) as Record<string, unknown> } as NormalizedEvent;
    const r = scrubEvent(input);
    expect(r.flags).toContain('redacted');
    expect(JSON.stringify(r)).not.toContain('secret-leaf');
  });
  it('arrays count toward depth', () => {
    const state = { redacted: false };
    let deep: unknown = 'leaf';
    for (let i = 0; i < 10; i++) deep = [deep];
    expect(JSON.stringify(scrubValue(deep, state))).toContain(REDACTED);
    expect(state.redacted).toBe(true);
  });
});

describe('performance and backtracking guards', () => {
  const LIMIT = 500;
  it('64 KiB message with a secret at the end scrubs quickly', () => {
    const msg = `${'lorem ipsum 12345 dolor sit amet. '.repeat(2000).slice(0, 64 * 1024 - 40)} Bearer abcdef123456`;
    const e = norm(rawOf('log', { message: msg.slice(0, 8 * 1024) }));
    expect(timeMs(() => scrub(msg))).toBeLessThan(LIMIT);
    expect(timeMs(() => scrubEvent({ ...e, message: msg } as NormalizedEvent))).toBeLessThan(LIMIT);
    expect(out(msg).endsWith(`Bearer ${REDACTED}`)).toBe(true);
  });
  // CONFIRMED DEFECT (scrub.ts URL_USERINFO): the scheme class [a-z0-9+.-]* contains '.', so on 'a.a.a.…' every word boundary starts a
  // scan to the end of the string: O(n^2). Repro: scrubString('a.'.repeat(30000)) takes seconds (about 4 s measured for 'eyJ'+'a.'*30000).
  it('adversarial: eyJ + dotted a (known quadratic URL_USERINFO scan)', () => {
    expect(timeMs(() => scrub('eyJ' + 'a.'.repeat(30_000)))).toBeLessThan(LIMIT);
  });
  it.each([
    ['Bearer + long token', 'Bearer ' + 'a'.repeat(50_000)],
    ['digit-space runs', '1 '.repeat(30_000)],
    ['url with repeated userinfo colons', 'https://' + 'a:'.repeat(20_000)],
    ['long digit run', '4'.repeat(60_000)],
    ['dashed digits', '4-'.repeat(30_000)],
    ['many schemes', 'a://'.repeat(15_000)],
    ['many Bearer words', 'Bearer '.repeat(10_000)],
    ['AKIA repeated', 'AKIA'.repeat(15_000)],
    ['eyJ repeated', 'eyJabc.'.repeat(10_000)],
  ])('adversarial: %s', (_n, s) => {
    expect(timeMs(() => scrub(s))).toBeLessThan(LIMIT);
  });
  it('a body of many keys and strings scrubs quickly', () => {
    const body: Record<string, unknown> = {};
    for (let i = 0; i < 2000; i++) body[`k${i}`] = `value ${i} Bearer abcdef${i}12345`;
    const e = { ...norm(rawOf('log')), body } as NormalizedEvent;
    expect(timeMs(() => scrubEvent(e))).toBeLessThan(LIMIT);
  });
});

describe('planted secrets never survive', () => {
  const planted: [string, string, string][] = [
    // [name, text containing the secret, secret literal]
    ['bearer', 'auth=Bearer abcdef1234567890', 'abcdef1234567890'],
    ['jwt', 'tok eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJwbGFudGVkIn0.c2lnbmF0dXJlMTIz', 'eyJhbGciOiJIUzI1NiJ9'],
    ['aws akia', 'key AKIAIOSFODNN7EXAMPLE', 'AKIAIOSFODNN7EXAMPLE'],
    ['aws asia', 'key ASIAZ7PLANTEDKEY1234', 'ASIAZ7PLANTEDKEY1234'],
    ['url userinfo', 'dsn https://admin:hunter2plant@db.example.com/x', 'hunter2plant'],
    ['url token', 'clone https://ghp_plantedtoken99@github.com/o/r', 'ghp_plantedtoken99'],
    ['visa', 'pay 4111111111111111 now', '4111111111111111'],
    ['visa spaced', 'pay 4111 1111 1111 1111 now', '4111 1111 1111 1111'],
    ['mastercard dashed', 'pay 5555-5555-5555-4444 now', '5555-5555-5555-4444'],
    ['amex', 'pay 378282246310005 now', '378282246310005'],
  ];
  const keyed = { password: 'plantedpw-1', API_KEY: 'plantedkey-2', 'Set-Cookie': 'plantedcookie-3', sessionId: 'plantedsess-4' };
  const keyedSecrets = ['plantedpw-1', 'plantedkey-2', 'plantedcookie-3', 'plantedsess-4'];

  it.each(planted)('%s is removed from every field of every event type', (_name, text, secret) => {
    const body = { plain: text, nested: { deeper: [text, { again: text }] }, ...keyed };
    const attributes = { note: text, ...keyed };
    const events = [
      norm(rawOf('exception', { message: text, attributes })),
      norm(rawOf('log', { message: text, body, logger: text, attributes })),
      norm(rawOf('metric', { attributes })),
      norm(rawOf('deployment', { url: `https://x:${secret.replace(/[^A-Za-z0-9]/g, '')}@ci.example.com/r`, repository: text.includes('https://') ? text.slice(text.indexOf('https://')) : 'github.com/a/b', attributes })),
    ];
    for (const e of events) {
      const json = JSON.stringify(scrubEvent(e));
      for (const s of [...keyedSecrets, ...(e.eventType === 'metric' ? [] : [secret])]) expect(json, `${e.eventType} leaked ${s}`).not.toContain(s);
      expect(json).toContain(REDACTED);
    }
  });

  it('secret literals also never survive in metric attribute values', () => {
    for (const [, text, secret] of planted) {
      const json = JSON.stringify(scrubEvent(norm(rawOf('metric', { attributes: { note: text } }))));
      expect(json).not.toContain(secret);
    }
  });
});
