// Task 3.14: query DSL parser, SQL compiler (bind parameters only) and cursor, as pure units (the DB-backed behavior is in logs-api.test.ts).
import { describe, expect, it } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { canonicalQuery, DSL_LIMITS, parseQuery, QueryParseError } from '../src/modules/logs/query-dsl.js';
import { compileList, toDrizzle } from '../src/modules/logs/query-compiler.js';
import { decodeCursor, encodeCursor, filterHash } from '../src/modules/logs/cursor.js';

const err = (q: string): QueryParseError => { try { parseQuery(q); } catch (e) { if (e instanceof QueryParseError) return e; throw e; } throw new Error(`expected a parse error for: ${q}`); };

describe('DSL parser', () => {
  it('parses field terms, quoted values, negation, level lists and >=', () => {
    const p = parseQuery('service:api -level:debug release:"v 1.2" logger:auth.db level:warn,error trace_id:abc');
    expect(p.textTerms).toEqual([]);
    expect(p.terms.map((t) => [t.negated, t.field, t.values])).toEqual([
      [false, 'service', ['api']], [true, 'level', ['debug']], [false, 'release', ['v 1.2']], [false, 'logger', ['auth.db']],
      [false, 'level', ['warn', 'error']], [false, 'trace_id', ['abc']],
    ]);
    expect(parseQuery('level:>=warn').terms[0]!.values).toEqual(['warn', 'error', 'fatal']);
    expect(parseQuery('level:>=ERROR').terms[0]!.values).toEqual(['error', 'fatal']);
    expect(parseQuery('').terms).toEqual([]);
    expect(parseQuery('   \t ').terms).toEqual([]);
  });

  it('quoted values support escaped quotes and backslashes and may contain whitespace and colons', () => {
    expect(parseQuery('release:"a \\"b\\" c:d\\\\"').terms[0]!.values).toEqual(['a "b" c:d\\']);
  });

  it('attr.<key> terms: key regex, max 3, equality value kept verbatim (including % and _)', () => {
    const p = parseQuery('attr.user_id:42 attr.http.status-code:500 -attr.a_b:100%_done');
    expect(p.terms.map((t) => [t.field, t.key, t.negated, t.values[0]])).toEqual([['attr', 'user_id', false, '42'], ['attr', 'http.status-code', false, '500'], ['attr', 'a_b', true, '100%_done']]);
    expect(err('attr.a:1 attr.b:2 attr.c:3 attr.d:4').message).toMatch(/at most 3/);
    expect(err('attr.bad key:1').position).toBe(9); // "attr.bad" is a bare word (text term), then "key:1" is an unknown field
    expect(err('attr.:1').message).toMatch(/attribute key/);
    expect(err(`attr.${'k'.repeat(65)}:1`).message).toMatch(/attribute key/);
    expect(err('attr.sp ace:1').position).toBe(8);
    expect(err('attr.b@d:1').message).toMatch(/attribute key/);
  });

  it('unknown fields are invalid_query with the position of the term', () => {
    const e = err('service:api  password:hunter2');
    expect(e.position).toBe(13);
    expect(e.message).toMatch(/unknown field 'password'/);
    expect(err('organization_id:x').message).toMatch(/unknown field/);
    expect(err('-nope:1').position).toBe(0);
    expect(err('LEVEL:info').message).toMatch(/unknown field/); // field names are case-sensitive
  });

  it('syntax errors: empty value, unterminated quote, dangling minus, stray quote, bad level, control characters', () => {
    expect(err('service:').message).toMatch(/needs a value/);
    expect(err('release:"abc').message).toMatch(/unterminated/);
    expect(err('release:"abc"def').message).toMatch(/whitespace/);
    expect(err('- service:a').message).toMatch(/followed by a field/);
    expect(err('release:a"b').message).toMatch(/quote/);
    expect(err('level:loud').message).toMatch(/unknown level/);
    expect(err('level:>=loud').message).toMatch(/level/);
    expect(err('level:info,,warn').message).toMatch(/unknown level/);
    expect(err('service:a\u0000b').message).toMatch(/control/);
    expect(err('service:a\u0007').position).toBe(9);
    expect(err('-word').message).toMatch(/field terms only/);
    expect(err('-"a phrase"').message).toMatch(/field terms only/);
  });

  it('bounds: 512 chars, 8 terms, 256-char values', () => {
    expect(err('a'.repeat(513)).position).toBe(512);
    expect(() => parseQuery(`service:${'x'.repeat(DSL_LIMITS.maxChars - 8)}`)).toThrow(/256/);
    expect(parseQuery(Array.from({ length: 8 }, (_, i) => `release:r${i}`).join(' ')).terms).toHaveLength(8);
    expect(err(Array.from({ length: 9 }, (_, i) => `release:r${i}`).join(' ')).message).toMatch(/at most 8/);
    expect(() => parseQuery(`${'a '.repeat(256)}`)).toThrow(/at most 8/);
  });

  it('bare words and "phrases" are reported as text terms (rejected by the service: FD-4 gate), never as SQL', () => {
    const p = parseQuery('timeout "connection reset" service:api');
    expect(p.terms).toHaveLength(1);
    expect(p.textTerms).toEqual([{ position: 0, text: 'timeout' }, { position: 8, text: 'connection reset' }]);
  });

  it("injection strings are plain values: '; DROP TABLE, SQL comments, unicode, emoji", () => {
    const evil = "'; DROP TABLE log_records; --";
    const p = parseQuery(`release:"${evil}" logger:"日本語 ログ" attr.k:"😀 \\\\ ' \\" %_"`);
    expect(p.terms.map((t) => t.values[0])).toEqual([evil, '日本語 ログ', '😀 \\ \' " %_']);
    // unquoted: the quote is rejected instead of being passed on
    expect(() => parseQuery("release:';DROP")).not.toThrow(); // a single quote is an ordinary character; it will be a bind parameter
    expect(parseQuery("release:';DROP").terms[0]!.values).toEqual(["';DROP"]);
  });

  it('canonicalQuery is order independent and distinguishes negation and values', () => {
    expect(canonicalQuery(parseQuery('service:a level:error'))).toBe(canonicalQuery(parseQuery('level:error   service:a')));
    expect(canonicalQuery(parseQuery('service:a'))).not.toBe(canonicalQuery(parseQuery('-service:a')));
    expect(canonicalQuery(parseQuery('service:a'))).not.toBe(canonicalQuery(parseQuery('service:b')));
  });
});

describe('compiler emits only bind parameters', () => {
  const base = { organizationId: '11111111-1111-4111-8111-111111111111', projectId: '22222222-2222-4222-8222-222222222222', environmentId: '33333333-3333-4333-8333-333333333333', from: new Date('2026-11-01T00:00:00Z'), to: new Date('2026-11-02T00:00:00Z'), limit: 101 };
  const svcId = '44444444-4444-4444-8444-444444444444';

  it('SQL snapshot: structure is fixed and contains no user value', () => {
    const evil = "'; DROP TABLE log_records; --";
    const q = `service:checkout-api level:>=warn release:"${evil}" -trace_id:T123 span_id:S456 logger:"%_\\\\" attr.user_id:"O'Brien" -attr.k:100%_x`;
    const c = compileList({ ...base, terms: parseQuery(q).terms, serviceIds: new Map([['checkout-api', svcId]]), after: { t: '2026-11-01T10:00:00.123456Z', id: '55555555-5555-4555-8555-555555555555' } });
    expect(c.text.replace(/\$\d+/g, '$n')).toBe(`SELECT id, occurred_at, to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS occurred_at_us, received_at, severity, service_id, left(message, 2048) AS message, length(message) > 2048 AS message_truncated, CASE WHEN body IS NOT NULL AND octet_length(body::text) > 2048 THEN NULL ELSE body END AS body, body IS NOT NULL AND octet_length(body::text) > 2048 AS body_truncated, logger, trace_id, span_id, release, attributes, flags FROM log_records WHERE organization_id = $n::uuid AND project_id = $n::uuid AND environment_id = $n::uuid AND occurred_at >= $n::timestamptz AND occurred_at < $n::timestamptz AND service_id = $n::uuid AND severity IN ($n::text, $n::text, $n::text) AND release = $n::text AND trace_id IS DISTINCT FROM $n::text AND span_id = $n::text AND logger = $n::text AND (attributes ->> $n::text) = $n::text AND (attributes ->> $n::text) IS DISTINCT FROM $n::text AND (occurred_at, id) < ($n::timestamptz, $n::uuid) ORDER BY occurred_at DESC, id DESC LIMIT $n::int`);
    for (const secret of ['checkout-api', 'DROP', 'T123', 'S456', "O'Brien", 'user_id', '100%', 'warn', '2026-11', '1111']) expect(c.text, secret).not.toContain(secret);
    expect(c.params).toContain(evil);
    expect(c.params).toContain("O'Brien");
    expect(c.params).toContain('user_id');
    expect(c.params).toContain('100%_x');
    expect(c.params).toContain('%_\\');
    expect(c.params.filter((x) => x === 'warn' || x === 'error' || x === 'fatal')).toHaveLength(3);
    expect(c.text.match(/\$\d+/g)).toHaveLength(c.params.length);
    // every placeholder is used exactly once and in order
    expect(c.text.match(/\$\d+/g)!.map((s) => Number(s.slice(1)))).toEqual(c.params.map((_, i) => i + 1));
  });

  it('toDrizzle keeps every parameter as a separate bind value (no value inlined into the statement text)', () => {
    const c = compileList({ ...base, terms: parseQuery(`release:"a'b" attr.k:v`).terms, serviceIds: new Map() });
    const q = new PgDialect().sqlToQuery(toDrizzle(c));
    expect(q.sql).not.toContain("a'b");
    expect(q.params).toEqual(c.params);
    expect(q.sql.match(/\$\d+/g)).toHaveLength(c.params.length);
  });

  it('service handling: an unknown negated name excludes nothing; an unknown positive name compiles to false; negated known uses <>', () => {
    const t = (q: string, ids: [string, string][] = []) => compileList({ ...base, terms: parseQuery(q).terms, serviceIds: new Map(ids) }).text;
    expect(t('-service:ghost')).not.toContain('AND service_id');
    expect(t('service:ghost')).toContain('AND false');
    expect(t('-service:a', [['a', svcId]])).toContain('service_id <> $');
  });
});

describe('cursor', () => {
  const secret = 'unit-test-secret-0123456789abcdef0123456789';
  const filter = ['org', 'p', 'e', 'f', 't', 'q'];
  const c = { t: '2026-11-01T10:00:00.123456Z', id: '55555555-5555-4555-8555-555555555555', n: 200 };

  it('round-trips and is bound to the filter set and the secret', () => {
    const raw = encodeCursor(secret, c, filter);
    expect(decodeCursor(secret, raw, filter)).toEqual(c);
    expect(() => decodeCursor(secret, raw, ['org', 'p', 'e', 'f', 't', 'q2'])).toThrow(/cursor/);
    expect(() => decodeCursor(secret + 'x', raw, filter)).toThrow(/cursor/);
    expect(filterHash(secret, filter)).toHaveLength(22);
    expect(filterHash(secret, filter)).not.toBe(filterHash(secret, ['other']));
  });

  it('tampering with any field, malformed input, oversize and out-of-range counters are rejected', () => {
    const raw = encodeCursor(secret, c, filter);
    const v = JSON.parse(Buffer.from(raw, 'base64url').toString());
    const re = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
    for (const bad of [{ ...v, n: 0 }, { ...v, id: '66666666-6666-4666-8666-666666666666' }, { ...v, t: '2026-11-01T10:00:00.000001Z' }, { ...v, h: 'AAAAAAAAAAAAAAAAAAAAAA' }, { ...v, h: 5 }, { ...v, n: 1000 }, { ...v, n: -1 }, { ...v, n: 1.5 }, { ...v, t: 'now' }, { ...v, id: 'x' }, [], null, 'str']) {
      expect(() => decodeCursor(secret, re(bad as object), filter)).toThrow(/cursor/);
    }
    for (const bad of ['', 'not base64!!', 'a'.repeat(513), '%%%', 'e30', Buffer.from('{').toString('base64url')]) expect(() => decodeCursor(secret, bad, filter)).toThrow(/cursor/);
  });
});
