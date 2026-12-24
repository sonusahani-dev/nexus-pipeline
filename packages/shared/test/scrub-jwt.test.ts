import { describe, expect, it } from 'vitest';
import {
  LIMITS, REDACTED, normalizeEvent, scrubEvent, scrubString, uuidv7,
  type NormalizedEvent,
} from '../src/index.js';
import { redactJwts } from '../src/scrub.js';

type Raw = Record<string, any>;

// ---- helpers -------------------------------------------------------------------------------------------------------------------------
const b64u = (s: string | Buffer): string => Buffer.from(s).toString('base64url');
const out = (s: string) => scrubString(s).value;
const timeMs = (fn: () => void) => { const t = process.hrtime.bigint(); fn(); return Number(process.hrtime.bigint() - t) / 1e6; };
const deepFreeze = <T>(o: T): T => {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) { Object.freeze(o); for (const v of Object.values(o as object)) deepFreeze(v); }
  return o;
};

/** Builds header.payload.signature from a header JSON text (any whitespace) and opaque payload/signature texts. */
const mk = (headerJson: string, payload = '{"sub":"1234567890","name":"John Doe","iat":1516239022}', sig = 'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c') =>
  `${b64u(headerJson)}.${b64u(payload)}.${sig}`;
const HS = '{"alg":"HS256","typ":"JWT"}';
const jwt = () => mk(HS);

// jwt.io well-known sample (the only hard-coded opaque token).
const JWT_IO = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4gRG9lIiwiaWF0IjoxNTE2MjM5MDIyfQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';

const base = () => ({ schema_version: 1, event_id: uuidv7(), occurred_at: '2026-11-18T10:00:00.000Z', service: { name: 'svc' } });
const rawOf = (type: string, extra: { message?: string; body?: unknown; attributes?: Raw; url?: string } = {}): Raw => {
  const attributes = extra.attributes ?? {};
  switch (type) {
    case 'exception': return { ...base(), event_type: 'exception', severity: 'error', payload: { type: 'E', message: extra.message ?? 'm', handled: true }, attributes };
    case 'log': return { ...base(), event_type: 'log', severity: 'info', payload: { message: extra.message ?? 'm', ...(extra.body ? { body: extra.body } : {}) }, attributes };
    case 'metric': return { ...base(), event_type: 'metric', payload: { name: 'm', kind: 'gauge', value: 1 }, attributes };
    default: return { ...base(), event_type: 'deployment', payload: { release: 'r', status: 'started', ...(extra.url ? { url: extra.url } : {}) }, attributes };
  }
};
const norm = (raw: Raw): NormalizedEvent => { const r = normalizeEvent(raw); if (!r.ok) throw new Error(r.rejection.message); return r.event; };

// ---- (1) common compact JWTs ---------------------------------------------------------------------------------------------------------
describe('common compact JWTs', () => {
  it('redacts the jwt.io HS256 sample', () => {
    expect(scrubString(JWT_IO)).toEqual({ value: REDACTED, redacted: true });
    expect(redactJwts(JWT_IO)).toEqual({ value: REDACTED, redacted: true });
  });

  it('redacts RS256 with kid/typ, ES256, and alg none with an EMPTY signature (trailing dot consumed)', () => {
    expect(out(mk('{"alg":"RS256","typ":"JWT","kid":"key-2026-01"}', '{"iss":"x"}', 'A'.repeat(342)))).toBe(REDACTED);
    expect(out(mk('{"alg":"ES256","typ":"JWT"}', '{"iss":"x"}', 'B'.repeat(86)))).toBe(REDACTED);
    expect(out(`${b64u('{"alg":"none"}')}.${b64u('{"sub":"u"}')}.`)).toBe(REDACTED);
    expect(out(`tok ${b64u('{"alg":"none"}')}.${b64u('{"sub":"u"}')}. next`)).toBe(`tok ${REDACTED} next`);
  });

  it('redacts signatures containing - and _', () => {
    const t = mk(HS, '{"a":1}', 'ab-_cd-_ef-_gh-_ij-_kl-_mn-_op');
    expect(t).toMatch(/[-_]/);
    expect(out(t)).toBe(REDACTED);
    expect(out(`x ${t} y`)).toBe(`x ${REDACTED} y`);
  });

  it('redacts long payloads (4 KB and 64 KB payload segment)', () => {
    for (const n of [4 * 1024, 64 * 1024]) {
      const t = `${b64u(HS)}.${'P'.repeat(n)}.sig_sig_sig_sig`;
      expect(out(`a ${t} b`)).toBe(`a ${REDACTED} b`);
    }
  });

  it('works in every embedding', () => {
    const j = jwt();
    expect(out(`token is ${j} end`)).toBe(`token is ${REDACTED} end`);
    expect(out(`Authorization: Bearer ${j}`)).toBe(`Authorization: Bearer ${REDACTED}`); // Bearer rule runs first
    expect(out(`https://x.test/cb?token=${j}&x=1`)).toBe(`https://x.test/cb?token=${REDACTED}&x=1`);
    expect(out(`{"access":"${j}","n":1}`)).toBe(`{"access":"${REDACTED}","n":1}`);
    expect(out(`(${j}), [${j}], ${j},${j}`)).toBe(`(${REDACTED}), [${REDACTED}], ${REDACTED},${REDACTED}`);
    expect(out(j)).toBe(REDACTED);
    expect(out(`start ${j}`)).toBe(`start ${REDACTED}`);
    expect(out(`${j} end`)).toBe(`${REDACTED} end`);
    expect(out(`${j}\n${j}\t${j}`)).toBe(`${REDACTED}\n${REDACTED}\t${REDACTED}`);
    expect(out(`a\n${j}\nb\t${j}\tc`)).toBe(`a\n${REDACTED}\nb\t${REDACTED}\tc`);
  });

  it('two tokens in one string are both redacted', () => {
    expect(out(`${JWT_IO} and ${jwt()}`)).toBe(`${REDACTED} and ${REDACTED}`);
  });

  it('a dotted prefix stays visible: segments are replaced starting at the header segment', () => {
    // 'svc.v2.' is part of the same token-character run, but the redaction starts at the header segment, so the prefix is preserved.
    expect(out(`svc.v2.${jwt()}`)).toBe(`svc.v2.${REDACTED}`);
    expect(out(`id=svc.v2.${jwt()} done`)).toBe(`id=svc.v2.${REDACTED} done`);
  });

  it('a trailing sentence period after a 3-segment token stays', () => {
    expect(out(`value ${jwt()}.`)).toBe(`value ${REDACTED}.`);
  });
});

// ---- (2) permitted whitespace in the JSON header --------------------------------------------------------------------------------------
describe('JWT headers with permitted JSON whitespace', () => {
  const cases: Array<[string, string, string?]> = [
    ['spaces inside braces', '{ "alg": "HS256", "typ": "JWT" }', 'eyAi'],
    ['leading newline', '{\n  "alg": "HS256"\n}', 'ewog'],
    ['leading tab', '{\t"alg":"HS256"}', 'ewki'],
    ['leading CRLF', '{\r\n"alg":"HS256"}', 'ew0K'],
    ['spaces around colon and comma', '{"alg" : "HS256" , "typ" : "JWT"}'],
    ['pretty printed (JSON.stringify indent 2)', JSON.stringify({ alg: 'HS256', typ: 'JWT' }, null, 2)],
    ['unicode in a header claim', JSON.stringify({ alg: 'HS256', name: 'Zoe ë 日本 😀' })],
    ['kid with dots', '{"alg":"RS256","kid":"a.b.c.d"}'],
  ];
  it.each(cases)('fully redacts: %s', (_n, h, prefix) => {
    const t = mk(h);
    if (prefix) expect(t.startsWith(prefix)).toBe(true);
    expect(out(t)).toBe(REDACTED);
    expect(out(`pre ${t} post`)).toBe(`pre ${REDACTED} post`);
    expect(out(`?t=${t}&x=1`)).toBe(`?t=${REDACTED}&x=1`);
  });

  it('documented limitation: leading whitespace BEFORE the opening brace is not detected', () => {
    // JSON permits leading whitespace, but real issuers never emit it. ' {"alg":"HS256"}' encodes to a prefix that is neither "ey" nor "ew".
    const t = mk(' {"alg":"HS256"}');
    expect(t.startsWith('ey') || t.startsWith('ew')).toBe(false);
    expect(out(t)).toBe(t);
    expect(scrubString(t).redacted).toBe(false);
  });
});

// ---- (3) JWE, enc handling, truncation -----------------------------------------------------------------------------------------------
describe('JWE and truncated tokens', () => {
  const jweHeader = '{"alg":"RSA-OAEP","enc":"A256GCM"}';
  const seg = (n: number) => 'K'.repeat(n);

  it('redacts a 5-segment compact JWE fully', () => {
    const t = `${b64u(jweHeader)}.${seg(40)}.${seg(16)}.${seg(32)}.${seg(16)}`;
    expect(out(t)).toBe(REDACTED);
    expect(out(`a ${t} b`)).toBe(`a ${REDACTED} b`);
  });

  it('a header with a string `enc` is treated as JWE even with 3 segments: only the available segments are consumed', () => {
    const t = `${b64u(jweHeader)}.${seg(20)}.${seg(20)}`;
    expect(out(t)).toBe(REDACTED);
  });

  it('JWE-kind header takes up to 5 following segments when present (extra segments beyond 5 stay)', () => {
    const t = `${b64u(jweHeader)}.${seg(20)}.${seg(20)}.${seg(20)}.${seg(20)}.tail.more`;
    expect(out(t)).toBe(`${REDACTED}.tail.more`);
  });

  it('a JWS (no enc) followed by extra segments takes exactly 3', () => {
    expect(out(`${jwt()}.extra.more`)).toBe(`${REDACTED}.extra.more`);
  });

  it('a non-string enc keeps the JWS kind (3 segments)', () => {
    const t = mk('{"alg":"HS256","enc":5}');
    expect(out(`${t}.tail`)).toBe(`${REDACTED}.tail`);
  });

  it('header.payload (signature cut off) is redacted', () => {
    const [h, p] = jwt().split('.');
    expect(out(`${h}.${p}`)).toBe(REDACTED);
    expect(out(`log: ${h}.${p} <cut>`)).toBe(`log: ${REDACTED} <cut>`);
  });

  it('header alone is NOT redacted; header + empty payload is NOT redacted', () => {
    const h = b64u(HS);
    expect(out(h)).toBe(h);
    expect(out(`x ${h} y`)).toBe(`x ${h} y`);
    expect(out(`${h}.`)).toBe(`${h}.`);
    const withEmpty = `${h}..SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c`;
    expect(out(withEmpty)).toBe(withEmpty);
  });
});

// ---- (4) malformed / benign input must stay byte-for-byte --------------------------------------------------------------------------
describe('not redacted (unchanged byte for byte)', () => {
  const unchanged = (s: string) => { const r = scrubString(s); expect(r.value).toBe(s); expect(r.redacted).toBe(false); };
  const pad = '.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';

  it('eyJ-prefixed segments that do not decode to JSON', () => {
    unchanged('eyJhbGci.eyJzdWIi.signature');
    unchanged('eyJ.a.b');
    unchanged('eyJhbGciOiJIUzI1NiJ9xxxxxxxx.eyJzdWIiOiIxIn0.signaturesignature');
  });

  it('valid JSON headers that are not JOSE headers', () => {
    unchanged(mk('{"typ":"JWT"}'));
    unchanged(mk('{"alg":1}'));
    unchanged(mk('{"alg":null}'));
    unchanged(mk('{"alg":{"x":1}}'));
    unchanged(mk('{"alg":["HS256"]}'));
  });

  it('headers that decode to an array, a string or a number are not even candidates', () => {
    unchanged(mk('[{"alg":"HS256"}]'));
    unchanged(mk('"alg"'));
    unchanged(mk('12345678'));
    unchanged(mk('true'));
  });

  it('header JSON with trailing garbage', () => {
    unchanged(mk('{"alg":"HS256"}xx'));
    unchanged(mk('{"alg":"HS256"}{"a":1}'));
  });

  it('base64url that decodes to binary', () => {
    unchanged(`eyAbCdEfGhIjKlMnOpQrStUvWxYz0123456789${pad}`);
    unchanged(`ey${b64u(Buffer.from([0xff, 0xfe, 0x00, 0x80, 0x81, 0xc3, 0x28, 0xa0, 0xa1]))}.abcdefgh.ijklmnop`);
  });

  it('standard-base64 padded segments: "=" is not a token character, so the run is split and nothing matches', () => {
    const h = Buffer.from('{"alg":"HS256","typ":"JWT","x":12}').toString('base64'); // contains padding
    expect(h.endsWith('=')).toBe(true);
    const t = `${h}.${b64u('{"a":1}')}.sigsigsigsigsig`;
    unchanged(t);
  });

  it('over-long header segment (> 2048 chars) starting with ey', () => {
    const t = mk(JSON.stringify({ alg: 'HS256', kid: 'k'.repeat(2000) }));
    expect(t.split('.')[0]!.length).toBeGreaterThan(2048);
    unchanged(t);
    unchanged(`ey${'A'.repeat(3000)}.abcdefgh.ijklmnop`);
  });

  it('a header exactly at the cap is still accepted, one chars over is not', () => {
    const fits = (len: number) => {
      // find a kid length so that the encoded header has exactly `len` chars
      for (let k = 0; k < len; k++) { const h = b64u(JSON.stringify({ alg: 'HS256', kid: 'k'.repeat(k) })); if (h.length === len) return h; }
      throw new Error('no fit');
    };
    const ok = fits(2048);
    expect(out(`${ok}.${b64u('{"a":1}')}.sigsigsigsig`)).toBe(REDACTED);
    const over = fits(2049 + 0 === 2049 ? 2050 : 2049);
    unchanged(`${over}.${b64u('{"a":1}')}.sigsigsigsig`);
  });

  it('plain three-segment strings and versions', () => {
    for (const s of ['abc.def.ghi', '1.2.3', '10.0.0.1', 'v1.2.3-rc.1', 'app.min.js', 'a.b.c', 'release v10.20.30-beta.4+build.5', '192.168.100.200:8080']) unchanged(s);
  });

  it('dotted identifiers and stack lines', () => {
    for (const s of [
      'com.example.service.handler', 'org.springframework.web.servlet.DispatcherServlet', 'node_modules.pkg.index', 'java.lang.NullPointerException',
      'at Object.<anonymous> (/srv/app/index.js:10:5)', 'at async Promise.all (index 0) com.example.service.handler.Handler.handle',
    ]) unchanged(s);
  });

  it('words beginning with ey/ew', () => {
    for (const s of ['eyes.of.tiger', 'ewok.is.here', 'eyJ', 'eyeball.jwt.token', 'eyesoftheworld.eyewitness.ewokville', 'eyJhbGci']) unchanged(s);
  });

  it('a JWT glued to a preceding token character has no boundary: current behavior is NOT redacted', () => {
    // 'x' + header makes the first segment start with "x", and the payload/signature segments are never decoded as headers.
    const t = `x${jwt()}`;
    unchanged(t);
    unchanged(`prefix-${jwt()}`); // '-' is a token character too: same
  });

  it('sentences with several dots and long base64-ish words', () => {
    unchanged('This is a sentence. It has several dots... and ends here. See section 3.2.1 of the doc. Mr. Smith e.g. i.e. etc.');
    unchanged(`word ${'QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo'.repeat(10)} end`);
    unchanged(`${'a'.repeat(500)}.${'b'.repeat(500)}.${'c'.repeat(500)}`);
  });
});

// ---- (5) other categories still work next to JWTs -----------------------------------------------------------------------------------
describe('other categories alongside JWTs', () => {
  it('Bearer, AWS key id, URL userinfo, card, JWT all redacted in one string', () => {
    const s = `Bearer abcdef123456 AKIAABCDEFGHIJKLMNOP postgres://user:pw@db.internal/x card 4111 1111 1111 1111 jwt ${jwt()} done`;
    const r = scrubString(s);
    expect(r.redacted).toBe(true);
    expect(r.value).toBe(`Bearer ${REDACTED} ${REDACTED} postgres://${REDACTED}@db.internal/x card ${REDACTED} jwt ${REDACTED} done`);
  });

  it('key denylist still applies alongside a JWT in a body', () => {
    const ev = scrubEvent(norm(rawOf('log', { message: `t ${jwt()}`, body: { password: 'hunter2', note: jwt(), n: 1 } })));
    expect((ev as any).message).toBe(`t ${REDACTED}`);
    expect((ev as any).body).toEqual({ password: REDACTED, note: REDACTED, n: 1 });
    expect(ev.flags).toContain('redacted');
  });

  it('sets the redacted flag for exception, log message, nested body string, metric attribute, deployment url', () => {
    const e1 = scrubEvent(norm(rawOf('exception', { message: `boom ${jwt()}` })));
    expect((e1 as any).message).toBe(`boom ${REDACTED}`);
    expect(e1.flags).toContain('redacted');

    const e2 = scrubEvent(norm(rawOf('log', { message: `hi ${jwt()}` })));
    expect((e2 as any).message).toBe(`hi ${REDACTED}`);
    expect(e2.flags).toContain('redacted');

    const e3 = scrubEvent(norm(rawOf('log', { message: 'clean', body: { a: { b: [`x ${jwt()}`] } } })));
    expect((e3 as any).body).toEqual({ a: { b: [`x ${REDACTED}`] } });
    expect(e3.flags).toContain('redacted');

    const e4 = scrubEvent(norm(rawOf('metric', { attributes: { note: `v ${jwt()}`, other: 'fine' } })));
    expect(e4.attributes).toEqual({ note: `v ${REDACTED}`, other: 'fine' });
    expect(e4.flags).toContain('redacted');

    const e5 = scrubEvent(norm(rawOf('deployment', { url: `https://ci.test/run?x=${jwt()}` })));
    expect((e5 as any).deployment.url).toBe(`https://ci.test/run?x=${REDACTED}`);
    expect(e5.flags).toContain('redacted');
  });

  it('unchanged events get no redacted flag', () => {
    for (const t of ['exception', 'log', 'metric', 'deployment']) {
      const ev = scrubEvent(norm(rawOf(t, { message: 'com.example.service.handler 1.2.3', attributes: { k: 'v1.2.3' } })));
      expect(ev.flags).not.toContain('redacted');
    }
  });

  it('scrubEvent is idempotent and does not mutate a deeply frozen input', () => {
    for (const t of ['exception', 'log', 'metric', 'deployment']) {
      const ev = deepFreeze(norm(rawOf(t, { message: `m ${jwt()}`, body: { a: jwt() }, url: `https://u.test/?t=${jwt()}`, attributes: { k: jwt() } })));
      const snapshot = JSON.stringify(ev);
      const once = scrubEvent(ev);
      expect(JSON.stringify(ev)).toBe(snapshot);
      expect(once).not.toBe(ev);
      const twice = scrubEvent(once);
      expect(twice).toEqual(once);
      expect(twice.flags.filter((f) => f === 'redacted')).toHaveLength(1);
    }
  });
});

// ---- (6) limits untouched ------------------------------------------------------------------------------------------------------------
describe('limits unaffected', () => {
  it('limit constants are unchanged', () => {
    expect(LIMITS.maxMessageBytes).toBe(8 * 1024);
    expect(LIMITS.maxEventBytes).toBe(64 * 1024);
  });

  it('an 8+ KiB log message truncates first, then scrubbing is consistent (JWT inside the kept part)', () => {
    const message = `${'x '.repeat(3000)}${jwt()}${' y'.repeat(3000)}`;
    expect(Buffer.byteLength(message)).toBeGreaterThan(LIMITS.maxMessageBytes);
    const n = norm(rawOf('log', { message }));
    expect(n.flags).toContain('message_truncated');
    expect(Buffer.byteLength((n as any).message)).toBeLessThanOrEqual(LIMITS.maxMessageBytes);
    const s = scrubEvent(n) as any;
    expect(s.message).toContain(REDACTED);
    expect(s.message).not.toContain('eyJ');
    expect(s.flags).toEqual(expect.arrayContaining(['message_truncated', 'redacted']));
  });

  it('a token cut by the truncation boundary (header.payload.partial-signature) is still redacted', () => {
    const head = 'x '.repeat(4000);
    const long = mk(HS, JSON.stringify({ d: 'p'.repeat(100) }), 'S'.repeat(300));
    const n = norm(rawOf('log', { message: head + long }));
    expect(n.flags).toContain('message_truncated');
    const s = scrubEvent(n) as any;
    expect(s.message.endsWith(REDACTED)).toBe(true);
    expect(s.message).not.toContain(b64u(HS));
  });

  it('an event over maxEventBytes is still rejected (scrubbing is not involved)', () => {
    const r = normalizeEvent(rawOf('log', { message: 'a', body: { big: 'z'.repeat(LIMITS.maxEventBytes + 10) } }));
    expect(r.ok).toBe(false);
  });
});

// ---- (7) adversarial performance -----------------------------------------------------------------------------------------------------
describe('adversarial performance', () => {
  const H = 'eyJhbGciOiJIUzI1NiJ9';
  const adversarial: Array<[string, () => string]> = [
    ["'eyJ'+'a.'x30000", () => 'eyJ' + 'a.'.repeat(30000)],
    ["'ey'x30000", () => 'ey'.repeat(30000)],
    ['valid headers x3000', () => `${H}.`.repeat(3000)],
    ["'eyJabc.'x10000", () => 'eyJabc.'.repeat(10000)],
    ["'ew'+'.'x50000", () => 'ew' + '.'.repeat(50000)],
    ["'.'x60000", () => '.'.repeat(60000)],
    ["'a.'x60000", () => 'a.'.repeat(60000)],
    ['7000 short ey garbage segments', () => ('ey' + 'a'.repeat(6) + '.').repeat(7000)],
    ['2048-char ey garbage segment x30', () => Array.from({ length: 30 }, () => 'ey' + 'A'.repeat(2046)).join('.')],
    ['64 KiB run, no dots', () => 'a'.repeat(64 * 1024)],
    ['64 KiB base64url starting with ey', () => 'ey' + 'Ab9_-'.repeat(13107)],
    ['huge payload segment never decoded', () => `${H}.` + 'x'.repeat(60000)],
    ["'a.b.c.'x20000", () => 'a.b.c.'.repeat(20000)],
    ['mixed Bearer/AKIA/userinfo/card', () => `Bearer ${'a'.repeat(5000)} ${'AKIA'.repeat(3000)} http://${'a'.repeat(3000)}:${'b'.repeat(3000)} ${'4111 '.repeat(3000)} ${'a.'.repeat(5000)}${H}.${'b'.repeat(1000)}`],
    ['userinfo-ish a.a.a', () => 'http://' + 'a.a.a.'.repeat(8000)],
    ['digits with separators', () => '1 '.repeat(30000)],
  ];

  it.each(adversarial)('finishes under 500 ms: %s', (_n, make) => {
    const s = make();
    scrubString('warm.up'); // JIT warm-up on a trivial input
    const t = timeMs(() => { scrubString(s); });
    expect(t).toBeLessThan(500);
  });

  it('many valid headers are all redacted quickly', () => {
    const s = `${H}.`.repeat(3000);
    let res!: { value: string; redacted: boolean };
    const t = timeMs(() => { res = scrubString(s); });
    expect(t).toBeLessThan(500);
    expect(res.redacted).toBe(true);
    expect(res.value).not.toContain('eyJ');
  });

  const best = (s: string, reps: number) => { let m = Infinity; for (let i = 0; i < reps; i++) m = Math.min(m, timeMs(() => { scrubString(s); })); return m; };
  const linearCases: Array<[string, (n: number) => string]> = [
    ['eyJ + a.', (n) => 'eyJ' + 'a.'.repeat(n)],
    ['valid headers', (n) => `${H}.`.repeat(n / 10)],
    ['short ey garbage', (n) => ('ey' + 'a'.repeat(6) + '.').repeat(n / 4)],
    ['a.b.c.', (n) => 'a.b.c.'.repeat(n / 2)],
    ['dots only', (n) => '.'.repeat(n * 2)],
    ['huge payload', (n) => `${H}.` + 'x'.repeat(n * 2)],
  ];
  it.each(linearCases)('scales linearly (4x input < 12x time + 20 ms): %s', (_n, make) => {
    const n = 5000;
    best(make(n), 3); // warm
    const t1 = best(make(n), 7);
    const t4 = best(make(4 * n), 7);
    expect(t4).toBeLessThan(12 * t1 + 20);
  });

  // DEFECT (reported): ~7000+ short "ey" garbage segments force one throwing JSON.parse each (about 17 us per throw), so one 64 KiB
  // scrub costs ~145 ms and 100 of them ~14.5 s. Marked it.fails so the suite documents the current behavior; flip to `it` once fixed.
  it('100 consecutive scrubs of a 64 KiB adversarial string take under 3 s total', () => {
    const s = ('ey' + 'a'.repeat(6) + '.').repeat(8192).slice(0, 64 * 1024);
    const t = timeMs(() => { for (let i = 0; i < 100; i++) scrubString(s); });
    expect(t).toBeLessThan(3000);
  });
});

// ---- (8) seeded fuzz -----------------------------------------------------------------------------------------------------------------
describe('fuzz (seeded LCG)', () => {
  const mkRng = (seed: number) => { let s = seed >>> 0; return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; }; };
  const ALPHA = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-';
  const count = (s: string, sub: string) => s.split(sub).length - 1;

  it('2000 random strings never throw, stay within length bounds, and are idempotent', () => {
    const rnd = mkRng(12345);
    const pick = (a: string) => a[Math.floor(rnd() * a.length)]!;
    for (let i = 0; i < 2000; i++) {
      const len = Math.floor(rnd() * 300);
      let s = '';
      for (let j = 0; j < len; j++) {
        const r = rnd();
        s += r < 0.15 ? '.' : r < 0.2 ? ' ' : r < 0.25 ? (rnd() < 0.5 ? 'ey' : 'ew') : pick(ALPHA);
      }
      let r1!: { value: string; redacted: boolean };
      expect(() => { r1 = scrubString(s); }).not.toThrow();
      const n = count(r1.value, REDACTED);
      expect(r1.value.length).toBeLessThanOrEqual(s.length + 12 * n);
      const r2 = scrubString(r1.value);
      expect(r2.value).toBe(r1.value);
    }
  });

  it('random VALID tokens embedded in random text are always fully removed', () => {
    const rnd = mkRng(987654321);
    const algs = ['HS256', 'RS256', 'ES384', 'PS512', 'none', 'EdDSA'];
    const seps = [' ', '\n', '\t', '(', ')', '[', ']', ',', ';', ':', '"', "'", '=', '?', '&', '/', '<', '>', '{', '}'];
    const rbytes = (n: number) => Buffer.from(Array.from({ length: n }, () => Math.floor(rnd() * 256)));
    const sepRun = () => { let s = ''; const n = 1 + Math.floor(rnd() * 5); for (let i = 0; i < n; i++) s += seps[Math.floor(rnd() * seps.length)]!; return s; };
    for (let i = 0; i < 500; i++) {
      const header: Record<string, unknown> = { alg: algs[Math.floor(rnd() * algs.length)] };
      if (rnd() < 0.5) header.typ = 'JWT';
      if (rnd() < 0.5) header.kid = `k${Math.floor(rnd() * 1e9)}.${Math.floor(rnd() * 1e9)}`;
      if (rnd() < 0.2) header.note = 'é日本';
      const hjson = JSON.stringify(header, null, rnd() < 0.5 ? undefined : Math.floor(rnd() * 3) + 1);
      const h = b64u(hjson);
      const p = b64u(rbytes(16 + Math.floor(rnd() * 200)));
      const sig = b64u(rbytes(16 + Math.floor(rnd() * 100)));
      const token = `${h}.${p}.${sig}`;
      const text = `${sepRun()}${token}${sepRun()}`;
      const full = `${sepRun()}${text}${sepRun()}${rnd() < 0.3 ? token + sepRun() : ''}`;
      const r = scrubString(full);
      expect(r.redacted).toBe(true);
      expect(r.value).not.toContain(h);
      expect(r.value).not.toContain(p);
      expect(r.value).not.toContain(sig);
      expect(r.value).toContain(REDACTED);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
// Parse-budget hardening (found by the adversarial 64 KiB test): a failed JSON.parse costs ~17 us, so crafted input could cost hundreds
// of ms per event. Cheap non-throwing pre-check + per-call failure budget; once spent, candidates are redacted (fail CLOSED), never skipped.
// ---------------------------------------------------------------------------------------------------------------------------------
describe('parse budget (CPU bound) never hides a real token', () => {
  const b64u = (x: string) => Buffer.from(x).toString('base64url');
  const real = `${b64u('{ "alg": "HS256", "typ": "JWT" }')}.${b64u('{"sub":"alice"}')}.c2lnbmF0dXJl`;
  const ms = (fn: () => void): number => { const t = process.hrtime.bigint(); fn(); return Number(process.hrtime.bigint() - t) / 1e6; };

  it('thousands of header-like segments that pass the cheap check but are invalid JSON cannot delay or hide a real token placed AFTER them', () => {
    // '{"alg"}' encodes to a 10-char segment: starts with {, ends with }, contains "alg", but is not valid JSON (would throw in JSON.parse)
    const decoy = b64u('{"alg"}');
    const input = `${(decoy + '.').repeat(5000)} then Bearer-less token ${real} end`;
    let out = '';
    const t = ms(() => { out = scrubString(input).value; });
    expect(t).toBeLessThan(200);
    expect(out).not.toContain(real.split('.')[0]!);
    expect(out).not.toContain('c2lnbmF0dXJl');
  });

  it('the same crafted input scrubbed repeatedly stays cheap (100 x 64 KiB of invalid-but-plausible header segments)', () => {
    const decoy = b64u('{"alg"}');
    const input = (decoy + '.').repeat(Math.floor(65536 / (decoy.length + 1)));
    const t = ms(() => { for (let i = 0; i < 100; i++) scrubString(input); });
    expect(t).toBeLessThan(3000);
  });

  it('plain garbage ey-segments (not even structurally plausible) are rejected without any parse and stay linear', () => {
    const input = ('ey' + 'a'.repeat(6) + '.').repeat(8192).slice(0, 65536);
    const t = ms(() => { for (let i = 0; i < 100; i++) scrubString(input); });
    expect(t).toBeLessThan(3000);
  });

  it('valid tokens are still detected after the parse budget is spent by decoys (fail closed), and before it', () => {
    const decoy = b64u('{"alg"}');
    const before = scrubString(`${real} ${(decoy + '.').repeat(100)}`).value;
    expect(before).not.toContain('c2lnbmF0dXJl');
    const after = scrubString(`${(decoy + '.').repeat(100)} ${real}`).value;
    expect(after).not.toContain('c2lnbmF0dXJl');
  });
});
