import { describe, expect, it } from 'vitest';
import { LIMITS, applyClockPolicy, findTenancyFields, normalizeException, uuidv7 } from '../src/index.js';

const valid = () => ({
  schema_version: 1, event_id: uuidv7(), event_type: 'exception', occurred_at: new Date().toISOString(),
  service: { name: 'payment-api', version: '1.4.2' }, release: 'v1.4.2', severity: 'error',
  payload: { type: 'DatabaseConnectionTimeout', message: 'Database connection timeout after 5000ms', handled: false, stacktrace: { frames: [{ function: 'Pool.acquire', filename: 'src/db/pool.ts', lineno: 88, colno: 13, in_app: true }] } },
  attributes: { endpoint: '/api/payments', status_code: 500 }, sdk: { name: '@nexus-monitor/node', version: '0.1.0' },
});

describe('exception envelope normalization', () => {
  it('accepts the documented example and normalizes it', () => {
    const r = normalizeException(valid());
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.event).toMatchObject({ service: 'payment-api', type: 'DatabaseConnectionTimeout', handled: false, severity: 'error', release: 'v1.4.2' });
      expect(r.event.frames).toHaveLength(1);
      expect(r.event.attributes).toEqual({ endpoint: '/api/payments', status_code: 500 });
      expect(r.event.flags).toEqual([]);
    }
  });

  it('ignores unknown fields (forward compatibility) and never lets tenancy fields through the schema', () => {
    const raw = { ...valid(), future_field: 1, project_id: 'p', organization_id: 'o', environment: 'production' };
    const r = normalizeException(raw);
    expect(r.ok).toBe(true);
    expect(JSON.stringify(r)).not.toMatch(/"p"|"o"/);
    expect(findTenancyFields(raw).sort()).toEqual(['environment', 'organization_id', 'project_id']);
    expect(findTenancyFields(valid())).toEqual([]);
  });

  it('rejects per event with a code: bad id, bad timestamp, bad severity, wrong schema version, unsupported type, oversized', () => {
    const code = (raw: unknown) => { const r = normalizeException(raw); return r.ok ? 'ok' : r.rejection.code; };
    expect(code({ ...valid(), event_id: 'nope' })).toBe('schema_invalid');
    expect(code({ ...valid(), occurred_at: 'yesterday' })).toBe('schema_invalid');
    expect(code({ ...valid(), severity: 'catastrophic' })).toBe('schema_invalid');
    expect(code({ ...valid(), schema_version: 2 })).toBe('schema_invalid');
    expect(code({ ...valid(), event_type: 'log' })).toBe('unsupported_event_type');
    expect(code({ ...valid(), payload: { ...valid().payload, type: '' } })).toBe('schema_invalid');
    expect(code(null)).toBe('schema_invalid');
    expect(code({ ...valid(), attributes: { big: 'x'.repeat(70_000) } })).toBe('payload_too_large');
  });

  it('truncates (and flags) message, frames, attribute count and attribute values instead of rejecting', () => {
    const attrs: Record<string, unknown> = {};
    for (let i = 0; i < 70; i++) attrs[`k${i}`] = 'v';
    attrs.long = 'y'.repeat(5000);
    const raw = valid();
    raw.payload.message = 'm'.repeat(20_000);
    raw.payload.stacktrace = { frames: Array.from({ length: 80 }, (_, i) => ({ function: `f${i}`, filename: 'a.js', lineno: i, in_app: true })) } as never;
    raw.attributes = attrs as typeof raw.attributes;
    const r = normalizeException(raw);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(Buffer.byteLength(r.event.message)).toBeLessThanOrEqual(LIMITS.maxMessageBytes);
      expect(r.event.frames).toHaveLength(LIMITS.maxFrames);
      expect(Object.keys(r.event.attributes).length).toBeLessThanOrEqual(LIMITS.maxAttributeKeys);
      expect(r.event.flags).toEqual(expect.arrayContaining(['message_truncated', 'frames_truncated', 'attributes_truncated']));
    }
  });

  it('keeps only scalar attributes and drops nested objects and non-finite numbers', () => {
    const raw = valid();
    raw.attributes = { ok: 1, nested: { a: 1 }, arr: [1], nan: Number.NaN, flag: true } as never;
    const r = normalizeException(raw);
    expect(r.ok && r.event.attributes).toEqual({ ok: 1, flag: true });
  });
});

describe('clock policy (ADR-004 3.7)', () => {
  const now = new Date('2026-11-17T12:00:00Z');
  const at = (iso: string) => applyClockPolicy(new Date(iso), now);
  it('accepts in-window events untouched; flags late after 120 s', () => {
    expect(at('2026-11-17T11:59:00Z')).toMatchObject({ ok: true, flags: [] });
    expect(at('2026-11-17T11:50:00Z')).toMatchObject({ ok: true, flags: ['late'] });
    expect(at('2026-11-17T12:04:00Z')).toMatchObject({ ok: true, flags: [] });
  });
  it('clamps events more than 5 minutes in the future to receipt time and flags them', () => {
    const r = at('2026-11-17T12:10:00Z');
    expect(r).toMatchObject({ ok: true, flags: ['clock_skew_clamped'] });
    if (r.ok) expect(r.occurredAt.toISOString()).toBe('2026-11-17T12:00:00.000Z');
  });
  it('rejects events older than 24 h', () => {
    expect(at('2026-11-16T11:59:59Z')).toEqual({ ok: false, code: 'timestamp_too_old' });
    expect(at('2026-11-16T12:00:00Z')).toMatchObject({ ok: true });
  });
});
