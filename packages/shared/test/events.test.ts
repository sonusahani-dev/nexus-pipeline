import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  EVENT_TYPES, EventEnvelopeSchema, LIMITS, findTenancyFields, normalizeEvent, normalizeException, storedEventType, uuidv7,
  type NormalizedEvent, type StoredAnyEvent, type StoredOf,
} from '../src/index.js';

type Raw = Record<string, any>;

const base = () => ({
  schema_version: 1, event_id: uuidv7(), occurred_at: '2026-11-18T10:00:00.000Z',
  service: { name: 'payment-api', version: '1.4.2', instance_id: 'i-1' }, release: 'v1.4.2',
  trace_id: 'a'.repeat(32), span_id: 'b'.repeat(16),
});
const exceptionRaw = (): Raw => ({
  ...base(), event_type: 'exception', severity: 'error',
  payload: { type: 'DatabaseConnectionTimeout', message: 'timeout after 5000ms', handled: false, stacktrace: { frames: [{ function: 'Pool.acquire', filename: 'src/db/pool.ts', lineno: 88, colno: 13, in_app: true }] }, fingerprint: ['db', 'timeout'] },
  attributes: { endpoint: '/api/payments', status_code: 500, ok: false }, sdk: { name: '@nexus-monitor/node', version: '0.1.0' },
});
const logRaw = (): Raw => ({ ...base(), event_type: 'log', severity: 'info', payload: { message: 'user signed in', body: { user: { id: 7 }, tags: ['a', 'b'] }, logger: 'auth.http' }, attributes: { region: 'eu' } });
const metricRaw = (): Raw => ({ ...base(), event_type: 'metric', payload: { name: 'queue.depth', kind: 'gauge', value: 12.5, unit: 'items' }, attributes: { queue: 'emails' } });
const deploymentRaw = (): Raw => ({
  ...base(), event_type: 'deployment',
  payload: { release: 'v2.0.0', status: 'succeeded', commit_sha: 'ABCDEF1234567', repository: 'github.com/acme/api', previous_release: 'v1.9.9', url: 'https://ci.example.com/run/1' },
  attributes: { actor: 'ci' },
});
const SAMPLES: Record<string, () => Raw> = { exception: exceptionRaw, log: logRaw, metric: metricRaw, deployment: deploymentRaw };
const NEW_TYPES = ['log', 'metric', 'deployment'] as const;

const code = (raw: unknown) => { const r = normalizeEvent(raw); return r.ok ? 'ok' : r.rejection.code; };
const okEvent = (raw: unknown): NormalizedEvent => { const r = normalizeEvent(raw); if (!r.ok) throw new Error(`expected ok, got ${r.rejection.code}: ${r.rejection.message}`); return r.event; };
const nest = (depth: number, leaf: unknown = 'leaf'): Record<string, unknown> => { let v: unknown = leaf; for (let i = 0; i < depth; i++) v = { a: v }; return v as Record<string, unknown>; };

describe('backward compatibility with exception envelopes', () => {
  const variants: Record<string, (r: Raw) => Raw> = {
    plain: (r) => r,
    'no optional fields': (r) => { const { release, trace_id, span_id, attributes, sdk, ...rest } = r; return { ...rest, service: { name: 's' }, payload: { type: 'E', message: 'm', handled: true } }; },
    'truncated message': (r) => ({ ...r, payload: { ...r.payload, message: 'm'.repeat(20_000) } }),
    'many frames': (r) => ({ ...r, payload: { ...r.payload, stacktrace: { frames: Array.from({ length: 80 }, (_, i) => ({ function: `f${i}`, in_app: i % 2 === 0 })) } } }),
    'many attributes': (r) => ({ ...r, attributes: Object.fromEntries(Array.from({ length: 80 }, (_, i) => [`k${i}`, i])) }),
    'uppercase uuid': (r) => ({ ...r, event_id: r.event_id.toUpperCase() }),
    'offset timestamp': (r) => ({ ...r, occurred_at: '2026-11-18T12:00:00+02:00' }),
    'extra and tenancy fields': (r) => ({ ...r, future: 1, organization_id: 'o', project_id: 'p', environment: 'e' }),
  };
  it.each(Object.keys(variants))('normalizes identically through normalizeEvent: %s', (name) => {
    const raw = variants[name]!(exceptionRaw());
    const direct = normalizeException(raw);
    const viaEvent = normalizeEvent(raw);
    expect(direct.ok).toBe(true);
    expect(viaEvent.ok).toBe(true);
    if (direct.ok && viaEvent.ok) expect(viaEvent.event).toEqual({ ...direct.event, eventType: 'exception' });
  });

  it('rejects invalid exceptions with the same code as normalizeException', () => {
    for (const raw of [{ ...exceptionRaw(), severity: 'nope' }, { ...exceptionRaw(), payload: { type: '', message: 'x', handled: true } }, { ...exceptionRaw(), attributes: { big: 'x'.repeat(70_000) } }]) {
      const d = normalizeException(raw);
      const e = normalizeEvent(raw);
      expect(d.ok).toBe(false);
      expect(e.ok).toBe(false);
      if (!d.ok && !e.ok) expect(e.rejection).toEqual(d.rejection);
    }
  });

  it('normalizeException still rejects event_type log as unsupported_event_type', () => {
    const r = normalizeException(logRaw());
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.rejection.code).toBe('unsupported_event_type');
  });

  it('findTenancyFields behavior is unchanged', () => {
    expect(findTenancyFields({ ...exceptionRaw(), organization_id: 'o', project_id: 'p', environment: 'e', environment_id: 'x' }).sort()).toEqual(['environment', 'environment_id', 'organization_id', 'project_id']);
    expect(findTenancyFields(exceptionRaw())).toEqual([]);
    expect(findTenancyFields(null)).toEqual([]);
    expect(findTenancyFields('x')).toEqual([]);
    expect(findTenancyFields(logRaw())).toEqual([]);
  });
});

describe('normalizeEvent: log', () => {
  it('normalizes a valid log with body and logger', () => {
    const e = okEvent(logRaw());
    expect(e).toMatchObject({ eventType: 'log', severity: 'info', message: 'user signed in', logger: 'auth.http', service: 'payment-api', serviceVersion: '1.4.2', release: 'v1.4.2', traceId: 'a'.repeat(32), spanId: 'b'.repeat(16) });
    expect(e.eventType === 'log' && e.body).toEqual({ user: { id: 7 }, tags: ['a', 'b'] });
    expect(e.attributes).toEqual({ region: 'eu' });
    expect(e.flags).toEqual([]);
    expect(e.occurredAt).toEqual(new Date('2026-11-18T10:00:00.000Z'));
  });

  it.each(['debug', 'info', 'warn', 'error', 'fatal'])('accepts severity %s', (s) => {
    expect(okEvent({ ...logRaw(), severity: s })).toMatchObject({ severity: s });
  });

  it('requires a valid severity', () => {
    const { severity, ...noSev } = logRaw();
    expect(code(noSev)).toBe('schema_invalid');
    expect(code({ ...logRaw(), severity: 'catastrophic' })).toBe('schema_invalid');
  });

  it('requires a string message', () => {
    expect(code({ ...logRaw(), payload: {} })).toBe('schema_invalid');
    expect(code({ ...logRaw(), payload: { message: 5 } })).toBe('schema_invalid');
    expect(code({ ...logRaw(), payload: undefined })).toBe('schema_invalid');
  });

  it('truncates message at maxMessageBytes and flags it', () => {
    const e = okEvent({ ...logRaw(), payload: { message: 'm'.repeat(LIMITS.maxMessageBytes + 100) } });
    expect(e.eventType === 'log' && Buffer.byteLength(e.message)).toBe(LIMITS.maxMessageBytes);
    expect(e.flags).toEqual(['message_truncated']);
  });

  it('keeps a message of exactly maxMessageBytes unflagged and never splits multibyte characters', () => {
    const exact = okEvent({ ...logRaw(), payload: { message: 'm'.repeat(LIMITS.maxMessageBytes) } });
    expect(exact.flags).toEqual([]);
    const multi = okEvent({ ...logRaw(), payload: { message: 'é'.repeat(LIMITS.maxMessageBytes) } });
    expect(multi.flags).toContain('message_truncated');
    if (multi.eventType === 'log') {
      expect(Buffer.byteLength(multi.message)).toBeLessThanOrEqual(LIMITS.maxMessageBytes);
      expect(multi.message).not.toContain('�');
    }
  });

  it('keeps a small body and omits the body key when absent', () => {
    const { body, ...rest } = logRaw().payload;
    const e = okEvent({ ...logRaw(), payload: rest });
    expect('body' in e).toBe(false);
  });

  it('drops a body larger than maxLogBodyBytes and flags body_truncated', () => {
    const e = okEvent({ ...logRaw(), payload: { message: 'x', body: { blob: 'y'.repeat(LIMITS.maxLogBodyBytes + 10) } } });
    expect('body' in e).toBe(false);
    expect(e.flags).toEqual(['body_truncated']);
  });

  it('keeps a body just under the limit', () => {
    const e = okEvent({ ...logRaw(), payload: { message: 'x', body: { blob: 'y'.repeat(LIMITS.maxLogBodyBytes - 100) } } });
    expect('body' in e).toBe(true);
    expect(e.flags).toEqual([]);
  });

  it('replaces values beyond maxLogBodyDepth with "[depth limit]"', () => {
    const D = LIMITS.maxLogBodyDepth;
    const e = okEvent({ ...logRaw(), payload: { message: 'x', body: nest(D + 3) } });
    if (e.eventType !== 'log') throw new Error('type');
    let v: any = e.body;
    for (let i = 0; i < D; i++) v = v.a;
    expect(v).toBe('[depth limit]');
    // exactly at the boundary: D levels of nesting survive
    const within = okEvent({ ...logRaw(), payload: { message: 'x', body: nest(D - 1) } });
    expect(within.eventType === 'log' && JSON.stringify(within.body)).not.toContain('[depth limit]');
  });

  it('applies the depth limit through arrays too', () => {
    const D = LIMITS.maxLogBodyDepth;
    let deep: unknown = 'leaf';
    for (let i = 0; i < D + 2; i++) deep = [deep];
    const e = okEvent({ ...logRaw(), payload: { message: 'x', body: { list: deep } } });
    expect(JSON.stringify(e.eventType === 'log' && e.body)).toContain('[depth limit]');
  });

  it('accepts logger up to 200 chars and rejects 201', () => {
    expect(okEvent({ ...logRaw(), payload: { message: 'x', logger: 'l'.repeat(200) } })).toMatchObject({ logger: 'l'.repeat(200) });
    expect(code({ ...logRaw(), payload: { message: 'x', logger: 'l'.repeat(201) } })).toBe('schema_invalid');
  });

  it('rejects a non-object body', () => {
    expect(code({ ...logRaw(), payload: { message: 'x', body: 'str' } })).toBe('schema_invalid');
    expect(code({ ...logRaw(), payload: { message: 'x', body: [1] } })).toBe('schema_invalid');
  });
});

describe('normalizeEvent: metric', () => {
  it('normalizes gauge and sum_delta', () => {
    expect(okEvent(metricRaw())).toMatchObject({ eventType: 'metric', name: 'queue.depth', kind: 'gauge', value: 12.5, unit: 'items' });
    expect(okEvent({ ...metricRaw(), payload: { name: 'requests', kind: 'sum_delta', value: -3 } })).toMatchObject({ kind: 'sum_delta', value: -3 });
  });

  it('accepts zero and negative values and omits unit when absent', () => {
    const e = okEvent({ ...metricRaw(), payload: { name: 'n', kind: 'gauge', value: 0 } });
    expect(e).toMatchObject({ value: 0 });
    expect('unit' in e).toBe(false);
  });

  it('rejects an unknown kind', () => {
    expect(code({ ...metricRaw(), payload: { name: 'n', kind: 'histogram', value: 1 } })).toBe('schema_invalid');
    expect(code({ ...metricRaw(), payload: { name: 'n', value: 1 } })).toBe('schema_invalid');
  });

  it('name must be 1..200 chars', () => {
    expect(code({ ...metricRaw(), payload: { name: '', kind: 'gauge', value: 1 } })).toBe('schema_invalid');
    expect(code({ ...metricRaw(), payload: { name: 'n'.repeat(200), kind: 'gauge', value: 1 } })).toBe('ok');
    expect(code({ ...metricRaw(), payload: { name: 'n'.repeat(201), kind: 'gauge', value: 1 } })).toBe('schema_invalid');
  });

  it.each([['NaN', NaN], ['Infinity', Infinity], ['-Infinity', -Infinity], ['numeric string', '5'], ['null', null], ['boolean', true], ['missing', undefined]])('rejects non-finite or non-number value: %s', (_n, value) => {
    expect(code({ ...metricRaw(), payload: { name: 'n', kind: 'gauge', value } })).toBe('schema_invalid');
  });

  it('unit max 50 chars', () => {
    expect(code({ ...metricRaw(), payload: { name: 'n', kind: 'gauge', value: 1, unit: 'u'.repeat(50) } })).toBe('ok');
    expect(code({ ...metricRaw(), payload: { name: 'n', kind: 'gauge', value: 1, unit: 'u'.repeat(51) } })).toBe('schema_invalid');
  });

  it('severity is optional but validated when present', () => {
    expect('severity' in okEvent(metricRaw())).toBe(false);
    expect(okEvent({ ...metricRaw(), severity: 'warn' })).toMatchObject({ severity: 'warn' });
    expect(code({ ...metricRaw(), severity: 'loud' })).toBe('schema_invalid');
  });
});

describe('normalizeEvent: deployment', () => {
  it('normalizes a full deployment and lowercases commit_sha', () => {
    const e = okEvent(deploymentRaw());
    expect(e).toMatchObject({ eventType: 'deployment', deployment: { release: 'v2.0.0', status: 'succeeded', commitSha: 'abcdef1234567', repository: 'github.com/acme/api', previousRelease: 'v1.9.9', url: 'https://ci.example.com/run/1' } });
  });

  it.each(['started', 'succeeded', 'failed', 'rolled_back'])('accepts status %s', (status) => {
    expect(okEvent({ ...deploymentRaw(), payload: { release: 'r', status } })).toMatchObject({ deployment: { status } });
  });

  it('rejects unknown or missing status', () => {
    expect(code({ ...deploymentRaw(), payload: { release: 'r', status: 'paused' } })).toBe('schema_invalid');
    expect(code({ ...deploymentRaw(), payload: { release: 'r' } })).toBe('schema_invalid');
  });

  it('release is required, non-empty, max 128 (the column)', () => {
    expect(code({ ...deploymentRaw(), payload: { status: 'started' } })).toBe('schema_invalid');
    expect(code({ ...deploymentRaw(), payload: { release: '', status: 'started' } })).toBe('schema_invalid');
    expect(code({ ...deploymentRaw(), payload: { release: 'r'.repeat(128), status: 'started' } })).toBe('ok');
    expect(code({ ...deploymentRaw(), payload: { release: 'r'.repeat(129), status: 'started' } })).toBe('schema_invalid');
  });

  it('commit_sha must be hex 7..64', () => {
    const c = (commit_sha: string) => code({ ...deploymentRaw(), payload: { release: 'r', status: 'started', commit_sha } });
    expect(c('abcdef1')).toBe('ok');
    expect(c('a'.repeat(64))).toBe('ok');
    expect(c('abcdef')).toBe('schema_invalid');
    expect(c('a'.repeat(65))).toBe('schema_invalid');
    expect(c('ghijklmn')).toBe('schema_invalid');
    expect(c('')).toBe('schema_invalid');
  });

  it('url must be http(s) and at most 2048 chars', () => {
    const c = (url: string) => code({ ...deploymentRaw(), payload: { release: 'r', status: 'started', url } });
    expect(c('http://ci.example.com')).toBe('ok');
    expect(c('HTTPS://ci.example.com')).toBe('ok');
    expect(c('ftp://ci.example.com')).toBe('schema_invalid');
    expect(c('javascript:alert(1)')).toBe('schema_invalid');
    expect(c('ci.example.com')).toBe('schema_invalid');
    expect(c(`https://x.io/${'a'.repeat(2048)}`)).toBe('schema_invalid');
    expect(c(`https://x.io/${'a'.repeat(2048 - 'https://x.io/'.length)}`)).toBe('ok');
  });

  it('enforces repository (256) and previous_release (128) maximums (the column bounds)', () => {
    const c = (extra: Raw) => code({ ...deploymentRaw(), payload: { release: 'r', status: 'started', ...extra } });
    expect(c({ repository: 'r'.repeat(256) })).toBe('ok');
    expect(c({ repository: 'r'.repeat(257) })).toBe('schema_invalid');
    expect(c({ previous_release: 'p'.repeat(128) })).toBe('ok');
    expect(c({ previous_release: 'p'.repeat(129) })).toBe('schema_invalid');
  });

  it('omits absent optional deployment fields', () => {
    const e = okEvent({ ...deploymentRaw(), payload: { release: 'r', status: 'failed' } });
    expect(e.eventType === 'deployment' && e.deployment).toEqual({ release: 'r', status: 'failed' });
  });
});

describe('attributes are bounded identically for every type', () => {
  it.each(['exception', ...NEW_TYPES])('%s: 64 keys, key length, string size, nested values', (type) => {
    const attrs: Record<string, unknown> = {};
    for (let i = 0; i < 70; i++) attrs[`k${i}`] = i;
    const e = okEvent({ ...SAMPLES[type]!(), attributes: attrs });
    expect(Object.keys(e.attributes)).toHaveLength(LIMITS.maxAttributeKeys);
    expect(e.flags).toContain('attributes_truncated');

    const odd = okEvent({
      ...SAMPLES[type]!(),
      attributes: {
        [`${'k'.repeat(128)}`]: 'keep', [`${'k'.repeat(129)}`]: 'drop', '': 'drop', nested: { a: 1 }, list: [1], nul: null, nan: NaN,
        big: 'x'.repeat(5000), n: 1.5, b: false, s: 'ok',
      },
    });
    expect(Object.keys(odd.attributes).sort()).toEqual(['k'.repeat(128), 'big', 'n', 'b', 's'].sort());
    expect(Buffer.byteLength(odd.attributes.big as string)).toBe(LIMITS.maxAttributeValueBytes);
    expect(odd.flags).toContain('attribute_value_truncated');
    expect(odd.flags).not.toContain('attributes_truncated');
  });

  it('flags are not duplicated', () => {
    const attrs: Record<string, unknown> = {};
    for (let i = 0; i < 70; i++) attrs[`k${i}`] = i < 5 ? 'x'.repeat(5000) : 'v';
    const e = okEvent({ ...logRaw(), attributes: attrs });
    expect(e.flags.filter((f) => f === 'attribute_value_truncated')).toHaveLength(1);
    expect(e.flags.filter((f) => f === 'attributes_truncated')).toHaveLength(1);
  });
});

describe('rejection codes', () => {
  it('missing event_type is schema_invalid', () => {
    const { event_type, ...rest } = logRaw();
    expect(code(rest)).toBe('schema_invalid');
    expect(code({})).toBe('schema_invalid');
  });

  it.each([['span'], ['trace'], [42], [null], [{}], [''], ['LOG'], [true], [['log']]])('unknown event_type %j is unsupported_event_type', (t) => {
    expect(code({ ...logRaw(), event_type: t })).toBe('unsupported_event_type');
  });

  it.each([[null], [[]], [['x']], ['string'], [42], [true], [undefined]])('non-object input %j is schema_invalid', (v) => {
    expect(code(v)).toBe('schema_invalid');
  });

  it.each(['exception', ...NEW_TYPES])('%s: common field validation', (type) => {
    const s = SAMPLES[type]!;
    expect(code(s())).toBe('ok');
    expect(code({ ...s(), schema_version: 2 })).toBe('schema_invalid');
    expect(code({ ...s(), schema_version: '1' })).toBe('schema_invalid');
    expect(code({ ...s(), event_id: 'nope' })).toBe('schema_invalid');
    expect(code({ ...s(), event_id: undefined })).toBe('schema_invalid');
    expect(code({ ...s(), occurred_at: 'yesterday' })).toBe('schema_invalid');
    expect(code({ ...s(), occurred_at: '2026-11-18' })).toBe('schema_invalid');
    expect(code({ ...s(), occurred_at: 1731801600000 })).toBe('schema_invalid');
    expect(code({ ...s(), trace_id: 'xyz' })).toBe('schema_invalid');
    expect(code({ ...s(), trace_id: 'A'.repeat(32) })).toBe('schema_invalid');
    expect(code({ ...s(), trace_id: 'a'.repeat(31) })).toBe('schema_invalid');
    expect(code({ ...s(), span_id: 'zz' })).toBe('schema_invalid');
    expect(code({ ...s(), span_id: 'b'.repeat(17) })).toBe('schema_invalid');
    expect(code({ ...s(), service: { name: '' } })).toBe('schema_invalid');
    expect(code({ ...s(), service: undefined })).toBe('schema_invalid');
    expect(code({ ...s(), release: 'r'.repeat(201) })).toBe('schema_invalid');
  });

  it.each(['exception', ...NEW_TYPES])('%s: oversized event is payload_too_large', (type) => {
    const raw = { ...SAMPLES[type]!(), attributes: { big: 'x'.repeat(LIMITS.maxEventBytes + 1) } };
    expect(code(raw)).toBe('payload_too_large');
  });

  it('oversized beats schema errors (size is checked first) for new types', () => {
    expect(code({ ...logRaw(), severity: 'bad', attributes: { big: 'x'.repeat(LIMITS.maxEventBytes) } })).toBe('payload_too_large');
  });

  it('an event just under the size limit is accepted', () => {
    const raw = { ...logRaw(), attributes: { big: 'x'.repeat(LIMITS.maxEventBytes - 1500) } };
    expect(Buffer.byteLength(JSON.stringify(raw))).toBeLessThan(LIMITS.maxEventBytes);
    expect(code(raw)).toBe('ok');
  });

  it('non-serializable input is schema_invalid, not a throw', () => {
    const cyc: Raw = { ...logRaw() };
    cyc.self = cyc;
    expect(code(cyc)).toBe('schema_invalid');
    expect(code({ ...logRaw(), payload: { message: 'x', body: { n: 1n } } })).toBe('schema_invalid');
  });
});

describe('forward compatibility and tenancy', () => {
  it.each(['exception', ...NEW_TYPES])('%s: ignores unknown fields and never emits tenancy fields', (type) => {
    const raw = { ...SAMPLES[type]!(), future_field: { x: 1 }, organization_id: 'ORG-SECRET-1', project_id: 'PROJ-SECRET-2', environment: 'ENV-SECRET-3', environment_id: 'ENVID-SECRET-4' };
    const e = okEvent(raw);
    const json = JSON.stringify(e);
    for (const leak of ['ORG-SECRET-1', 'PROJ-SECRET-2', 'ENV-SECRET-3', 'ENVID-SECRET-4', 'future_field', 'organization_id', 'project_id', 'environment']) expect(json).not.toContain(leak);
    expect(findTenancyFields(raw).sort()).toEqual(['environment', 'environment_id', 'organization_id', 'project_id']);
  });

  it('lowercases event_id for every type', () => {
    for (const type of EVENT_TYPES) expect(okEvent({ ...SAMPLES[type]!(), event_id: '0193A1B2-C3D4-7E5F-8A6B-0123456789AB' }).eventId).toBe('0193a1b2-c3d4-7e5f-8a6b-0123456789ab');
  });

  it('eventType matches the wire event_type', () => {
    for (const type of EVENT_TYPES) expect(okEvent(SAMPLES[type]!()).eventType).toBe(type);
  });
});

describe('storedEventType', () => {
  it('undefined means exception', () => {
    expect(storedEventType({})).toBe('exception');
    expect(storedEventType({ eventType: undefined })).toBe('exception');
  });
  it.each(EVENT_TYPES)('returns %s', (t) => { expect(storedEventType({ eventType: t })).toBe(t); });
  it.each([['span'], ['LOG'], [''], [null], [42], [{}]])('throws TypeError for %j', (v) => {
    expect(() => storedEventType({ eventType: v })).toThrow(TypeError);
  });
  it('a legacy stored exception without eventType survives a JSON round trip and is classified exception', () => {
    const r = normalizeException(exceptionRaw());
    if (!r.ok) throw new Error('setup');
    const legacy = { ...r.event, occurredAt: r.event.occurredAt.toISOString() };
    expect('eventType' in legacy).toBe(false);
    const back = JSON.parse(JSON.stringify(legacy)) as { eventType?: unknown; occurredAt: string };
    expect(storedEventType(back)).toBe('exception');
    expect(back).toEqual(legacy);
    // a new-style stored event keeps its tag through JSON
    const fresh = okEvent(logRaw());
    const stored = JSON.parse(JSON.stringify({ ...fresh, occurredAt: fresh.occurredAt.toISOString() })) as { eventType?: unknown };
    expect(storedEventType(stored)).toBe('log');
  });
});

describe('EventEnvelopeSchema discriminated union', () => {
  it.each(EVENT_TYPES)('accepts a valid %s sample', (t) => {
    expect(EventEnvelopeSchema.safeParse(SAMPLES[t]!()).success).toBe(true);
  });
  it('rejects a payload that does not belong to its event_type', () => {
    expect(EventEnvelopeSchema.safeParse({ ...logRaw(), payload: metricRaw().payload }).success).toBe(false);
    expect(EventEnvelopeSchema.safeParse({ ...metricRaw(), event_type: 'log' }).success).toBe(false);
    expect(EventEnvelopeSchema.safeParse({ ...deploymentRaw(), payload: logRaw().payload }).success).toBe(false);
    expect(EventEnvelopeSchema.safeParse({ ...exceptionRaw(), event_type: 'metric' }).success).toBe(false);
  });
  it('rejects unknown and missing discriminators', () => {
    expect(EventEnvelopeSchema.safeParse({ ...logRaw(), event_type: 'span' }).success).toBe(false);
    const { event_type, ...rest } = logRaw();
    expect(EventEnvelopeSchema.safeParse(rest).success).toBe(false);
  });
});

describe('stored event types compile for every event type', () => {
  it('StoredAnyEvent and StoredOf accept normalized events with an ISO occurredAt', () => {
    const toStored = (e: NormalizedEvent): StoredAnyEvent => {
      switch (e.eventType) {
        case 'exception': { const s: StoredOf<'exception'> = { ...e, occurredAt: e.occurredAt.toISOString() }; return s; }
        case 'log': { const s: StoredOf<'log'> = { ...e, occurredAt: e.occurredAt.toISOString() }; return s; }
        case 'metric': { const s: StoredOf<'metric'> = { ...e, occurredAt: e.occurredAt.toISOString() }; return s; }
        case 'deployment': { const s: StoredOf<'deployment'> = { ...e, occurredAt: e.occurredAt.toISOString() }; return s; }
      }
    };
    for (const t of EVENT_TYPES) {
      const stored = toStored(okEvent(SAMPLES[t]!()));
      expect(stored.eventType).toBe(t);
      expect(typeof stored.occurredAt).toBe('string');
      expect(storedEventType(stored)).toBe(t);
    }
    expectTypeOf<StoredOf<'log'>['occurredAt']>().toEqualTypeOf<string>();
    expectTypeOf<StoredOf<'metric'>['eventType']>().toEqualTypeOf<'metric'>();
  });
});
