import { describe, expect, it } from 'vitest';
import { REDACTED, Redactor, isInApp, luhnValid, normalizePath, parseV8Stack, uuidv7 } from '../src/index.js';

describe('V8 stack parser', () => {
  const stack = [
    'Error: x',
    '    at new Foo (C:\\srv\\app\\src\\foo.js:1:2)',
    '    at async Bar.run [as go] (/srv/app/src/bar.js:3:4)',
    '    at file:///C:/srv/app/src/baz.mjs:5:6',
    '    at Object.<anonymous> (/srv/app/node_modules/lib/i.js:7:8)',
    '    at node:internal/main/run_main_module:36:49',
    '    at Array.map (<anonymous>)',
    '    at async Promise.any (index 0)',
  ].join('\n');

  it('parses new/async/[as alias]/bare/file-URL/Windows/POSIX/node:/pseudo frames', () => {
    const f = parseV8Stack(stack, { rootDir: 'C:\\srv\\app' });
    expect(f).toHaveLength(7);
    expect(f.map((x) => x.in_app)).toEqual([true, true, true, false, false, false, false]);
    expect(f[0]).toMatchObject({ function: 'new Foo', filename: 'src/foo.js', lineno: 1, colno: 2 });
    expect(f[1]?.function).toBe('async Bar.run [as go]');
    expect(f[2]).toMatchObject({ filename: 'src/baz.mjs', lineno: 5 });
  });

  it('in_app REQUIRES a line number: pseudo-frames "(index 0)" and "(<anonymous>)" are never in-app (S-7 finding F-S7-1)', () => {
    expect(isInApp('index 0', undefined)).toBe(false);
    expect(isInApp('<anonymous>', undefined)).toBe(false);
    expect(isInApp('src/a.js', 10)).toBe(true);
    expect(isInApp('node_modules/x/i.js', 10)).toBe(false);
    expect(isInApp('node:fs', 441)).toBe(false);
  });

  it('normalizes Windows, POSIX and file-URL forms to the same relative path and strips query strings', () => {
    expect(normalizePath('C:\\srv\\app\\src\\a.js', 'C:\\srv\\app')).toBe('src/a.js');
    expect(normalizePath('/srv/app/src/a.js', '/srv/app')).toBe('src/a.js');
    expect(normalizePath('file:///C:/srv/app/src/a.js?v=2', 'C:/srv/app')).toBe('src/a.js');
  });

  it('parses a REAL error stack from this process (frames innermost first, test file is in-app, vitest/node internals are not)', () => {
    let err: Error | undefined;
    try { (null as unknown as { x: { y: number } }).x.y = 1; } catch (e) { err = e as Error; }
    const frames = parseV8Stack(err?.stack, { rootDir: process.cwd() });
    expect(frames.length).toBeGreaterThan(2);
    expect(frames[0]?.in_app).toBe(true);
    expect(frames[0]?.filename).toMatch(/stack-redact\.test\.ts$/);
    expect(frames.every((x) => x.filename !== undefined)).toBe(true);
    expect(frames.length).toBeLessThanOrEqual(50);
  });

  it('missing/garbage stacks give no frames (never throws)', () => {
    for (const v of [undefined, null, '', 42, {}, 'no frames here\nat nothing']) expect(parseV8Stack(v)).toEqual([]);
  });

  it('caps at 50 frames', () => {
    const big = `Error: x\n${Array.from({ length: 80 }, (_, i) => `    at f${i} (/a/b.js:${i + 1}:1)`).join('\n')}`;
    expect(parseV8Stack(big)).toHaveLength(50);
  });
});

describe('redaction (best effort, additive)', () => {
  const r = new Redactor();
  it('redacts denylisted keys at any depth (case-insensitive substring), cycle-safe and depth-limited', () => {
    const a: Record<string, unknown> = { user: 'u', Password: 'p', nested: { api_key: 'k', ok: 1, deeper: { Authorization: 'Bearer abc' } } };
    a.self = a;
    const out = r.value(a) as Record<string, unknown>;
    expect(out.Password).toBe(REDACTED);
    expect((out.nested as Record<string, unknown>).api_key).toBe(REDACTED);
    expect(((out.nested as Record<string, unknown>).deeper as Record<string, unknown>).Authorization).toBe(REDACTED);
    expect(out.self).toBe('[Circular]');
    expect(out.user).toBe('u');
  });

  it('redacts Bearer tokens, JWTs, AWS key ids and Luhn-valid card numbers inside strings; leaves ordinary numbers alone', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r';
    expect(r.string(`auth Bearer abc.def-ghi=`)).toBe(`auth ${REDACTED}`);
    expect(r.string(`token ${jwt} end`)).toBe(`token ${REDACTED} end`);
    expect(r.string('key AKIAIOSFODNN7EXAMPLE here')).toBe(`key ${REDACTED} here`);
    expect(r.string('card 4111 1111 1111 1111 paid')).toBe(`card ${REDACTED} paid`);
    expect(r.string('order 1234567890123 failed')).toBe('order 1234567890123 failed'); // 13 digits, fails Luhn
    expect(luhnValid('4111111111111111')).toBe(true);
  });

  it('is additive: user keys/patterns extend the defaults; defaults can only be removed explicitly', () => {
    const custom = new Redactor({ keys: ['ssnlike'], patterns: [/INTERNAL-\d+/] });
    expect((custom.value({ MySsnLike: 'x', password: 'y' }) as Record<string, unknown>)).toEqual({ MySsnLike: REDACTED, password: REDACTED });
    expect(custom.string('id INTERNAL-42')).toBe(`id ${REDACTED}`);
    expect(new Redactor({ disableDefaults: true }).value({ password: 'visible' })).toEqual({ password: 'visible' });
  });

  it('never throws on hostile values (throwing getters, proxies, bigint, symbols)', () => {
    const hostile = { get boom(): never { throw new Error('getter'); }, ok: 1 };
    const proxy = new Proxy({}, { ownKeys() { throw new Error('proxy'); } });
    expect(() => r.value(hostile)).not.toThrow();
    expect(() => r.value(proxy)).not.toThrow();
    expect(r.value(10n)).toBe('10');
    expect(() => r.value(Symbol('s'))).not.toThrow();
  });
});

describe('uuidv7', () => {
  it('is a valid, time-ordered v7 UUID', () => {
    const a = uuidv7(1_700_000_000_000);
    const b = uuidv7(1_700_000_000_001);
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(a < b).toBe(true);
  });
});
