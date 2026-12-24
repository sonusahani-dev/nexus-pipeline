// Task 3.2 JWT follow-up: JWTs whose JSON header contains permitted whitespace are scrubbed on the real ingestion path
// (HTTP -> acceptance -> inbox -> worker -> error_events), and lookalike dotted text survives. Own tenant per test.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { schema, withTenant } from '@nexus/database';
import { ErrorGroupingService } from '../src/modules/errors/error-grouping.service.js';
import { TelemetryService, processIngestRequest } from '../src/modules/telemetry/index.js';
import { bootApp, dbs, event, inboxRows, pools, post, tenant, type Booted } from './helpers.js';

let app: Booted;
beforeAll(async () => { app = await bootApp(); });
afterAll(async () => { await app.close(); await Promise.all(Object.values(pools).map((p) => p.end())); });

const b64u = (s: string) => Buffer.from(s).toString('base64url');
const jwt = (header: string, payload = '{"sub":"alice","role":"admin"}', sig = 'c2lnbmF0dXJlLWJ5dGVzLTEyMw') => `${b64u(header)}.${b64u(payload)}.${sig}`;

const VARIANTS: Array<[string, string]> = [
  ['compact header', jwt('{"alg":"HS256","typ":"JWT"}')],
  ['space after brace and colon (prefix eyAi)', jwt('{ "alg": "HS256", "typ": "JWT" }')],
  ['leading newline in header (prefix ewog)', jwt('{\n  "alg": "RS256",\n  "kid": "k1"\n}')],
  ['tab after brace', jwt('{\t"alg":"ES256"}')],
  ['CRLF after brace', jwt('{\r\n"alg":"HS384"}')],
  ['alg none with empty signature', `${b64u('{ "alg": "none" }')}.${b64u('{"sub":"x"}')}.`],
];

describe('whitespace-header JWTs are scrubbed end to end', () => {
  it.each(VARIANTS)('%s: never stored in the inbox payload, error_events or the idempotency table', async (_name, token) => {
    const t = await tenant('jwt-e2e');
    const ev = event({ attributes: { endpoint: '/api/payments', note: `retry with ${token} later`, auth_header: token } }, { message: `upstream rejected ${token} (status 401)` });
    const res = await post(app.url, { key: t.apiKey, body: { schema_version: 1, events: [ev] } });
    expect(res.status).toBe(202);
    expect(res.json.accepted).toBe(1);
    const rows = await inboxRows(t.organizationId);
    const row = rows.find((r) => r.id === res.json.request_id)!;
    const payload = JSON.stringify(row.payload);
    const segments = token.split('.').filter((s) => s.length > 8);
    for (const seg of segments) expect(payload, `segment ${seg.slice(0, 10)} leaked into the inbox payload`).not.toContain(seg);
    const stored = (row.payload as { events: any[] }).events[0];
    expect(stored.message).toContain('upstream rejected [REDACTED] (status 401)');
    expect(stored.attributes.note).toBe('retry with [REDACTED] later');
    expect(stored.attributes.auth_header).toBe('[REDACTED]'); // key denylist ("auth"... via authorization? no: token key part) or value pattern: either way never the token
    expect(stored.flags).toContain('redacted');
    expect(stored.attributes.endpoint).toBe('/api/payments'); // untouched

    await processIngestRequest(dbs.worker, new TelemetryService(new ErrorGroupingService()), { requestId: row.id, organizationId: t.organizationId, receivedAt: row.receivedAt.toISOString() });
    const events = await withTenant(dbs.worker, t.organizationId, (tx) => tx.select().from(schema.errorEvents));
    expect(events).toHaveLength(1);
    const dump = JSON.stringify(events);
    for (const seg of segments) expect(dump, 'segment leaked into error_events').not.toContain(seg);
    expect(events[0]!.flags).toContain('redacted');
    const idem = await pools.owner.query('SELECT idempotency_key FROM ingest_idempotency WHERE request_id = $1', [res.json.request_id]).catch(() => ({ rows: [] as any[] }));
    for (const r of idem.rows) for (const seg of segments) expect(String(r.idempotency_key)).not.toContain(seg);
  });

  it('lookalike dotted text in the same event is preserved byte for byte and does not set the redacted flag', async () => {
    const t = await tenant('jwt-clean');
    const msg = 'com.example.service.handler failed on eyes.of.tiger v1.2.3 app.min.js 10.0.0.1 eyJhbGci.eyJzdWIi.signature';
    const res = await post(app.url, { key: t.apiKey, body: { schema_version: 1, events: [event({ attributes: { endpoint: '/x' } }, { message: msg })] } });
    expect(res.status).toBe(202);
    const row = (await inboxRows(t.organizationId)).find((r) => r.id === res.json.request_id)!;
    const stored = (row.payload as { events: any[] }).events[0];
    expect(stored.message).toBe(msg);
    expect(stored.flags).not.toContain('redacted');
  });

  it('log events are enabled since task 3.14: a whitespace-header JWT inside a log message is scrubbed before it is stored', async () => {
    const t = await tenant('jwt-log');
    const token = jwt('{ "alg": "HS256" }');
    const logEv = { schema_version: 1, event_id: event().event_id, event_type: 'log', occurred_at: new Date().toISOString(), service: { name: 'svc' }, severity: 'info', payload: { message: `tok ${token}`, body: { note: `also ${token}` } } };
    const res = await post(app.url, { key: t.apiKey, body: { schema_version: 1, events: [logEv] } });
    expect(res.status).toBe(202);
    expect(res.json.accepted).toBe(1);
    const row = (await inboxRows(t.organizationId)).find((r) => r.id === res.json.request_id)!;
    const dump = JSON.stringify(row.payload);
    for (const seg of token.split('.').filter((x) => x.length > 8)) expect(dump).not.toContain(seg);
    const stored = (row.payload as { events: any[] }).events[0];
    expect(stored.eventType).toBe('log');
    expect(stored.message).toBe('tok [REDACTED]');
    expect(stored.flags).toContain('redacted');
  });
});
