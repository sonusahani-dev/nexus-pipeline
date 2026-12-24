// Task 3.18, PRD mandatory scenario 11: "Future and past timestamps are clamped or rejected per policy; late events are flagged." (ADR-004 3.7: late after 120 s, future
// beyond 5 min clamped to receipt time and flagged, older than 24 h rejected.)
// Existing proof: envelope-clock.test.ts (pure policy), ingest.test.ts (exceptions through HTTP, inbox flags), ingest-event-types.test.ts "applies the clock policy to every
// type" (with FAKE writers; accepted/rejected only). Missing until now: what is PERSISTED by the REAL writers for every type. This gate sends the four timestamp classes for
// each of the four event types through HTTP and the real worker composition and reads the stored rows (error_events, log_records, deployments, metric_points).
// Finding recorded in docs/phase3-evidence/3.18-gates.md: metric_points has no flags column, so a late or clamped metric point is clamped but not flagged in storage.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { uuidv7 } from '@nexus/shared';
import { event, post, tenant } from './helpers.js';
import { bootPipeline, ownerQuery, type Pipeline } from './gate-util.js';

let p: Pipeline;
beforeAll(async () => { p = await bootPipeline(); }, 120_000);
afterAll(async () => { await p?.stop(); });

const at = (deltaMs: number) => new Date(Date.now() + deltaMs).toISOString();
const base = (type: string, occurred: string) => ({ schema_version: 1, event_id: uuidv7(), event_type: type, occurred_at: occurred, service: { name: 'payment-api', version: '1.4.2' }, release: 'v1.4.2', attributes: {}, sdk: { name: 'test', version: '0' } });
const build: Record<string, (occurred: string) => Record<string, unknown>> = {
  exception: (o) => event({ event_id: uuidv7(), occurred_at: o }, { message: `boom ${uuidv7()}` }),
  log: (o) => ({ ...base('log', o), severity: 'info', payload: { message: 'hello', logger: 'a' } }),
  metric: (o) => ({ ...base('metric', o), payload: { name: 'queue.depth', kind: 'gauge', value: 1, unit: 'items' } }),
  deployment: (o) => ({ ...base('deployment', o), payload: { release: `v${uuidv7().slice(-6)}`, status: 'succeeded' } }),
};
const CLASSES = { inWindow: -30_000, late: -10 * 60_000, future: 30 * 60_000, tooOld: -25 * 3600_000 } as const;

async function stored(orgId: string, kind: string, eventId: string): Promise<{ occurred_at: Date; received_at: Date; flags?: string[] } | undefined> {
  const q: Record<string, string> = {
    exception: 'SELECT occurred_at, received_at, flags FROM error_events WHERE organization_id = $1 AND event_id = $2',
    log: 'SELECT occurred_at, received_at, flags FROM log_records WHERE organization_id = $1 AND event_id = $2',
    deployment: 'SELECT occurred_at, received_at, flags FROM deployments WHERE organization_id = $1 AND event_id = $2',
    metric: 'SELECT occurred_at, received_at FROM metric_points WHERE organization_id = $1 AND event_id = $2',
  };
  return (await ownerQuery(orgId, q[kind]!, [orgId, eventId])).rows[0];
}

describe('scenario 11: clock policy persisted by the real writers, for every event type', () => {
  for (const kind of Object.keys(build)) {
    it(`${kind}: in-window stored as sent; 10 min old stored and flagged late; +30 min clamped to receipt time and flagged; 25 h old rejected as timestamp_too_old and never stored`, async () => {
      const t = await tenant(`g11-${kind}`);
      const evs = { inWindow: build[kind]!(at(CLASSES.inWindow)), late: build[kind]!(at(CLASSES.late)), future: build[kind]!(at(CLASSES.future)), tooOld: build[kind]!(at(CLASSES.tooOld)) };
      const sentAt = Date.now();
      const r = await post(p.api.url, { key: t.apiKey, body: { schema_version: 1, events: [evs.inWindow, evs.late, evs.future, evs.tooOld] } });
      expect(r.status).toBe(202);
      expect(r.json.accepted).toBe(3);
      expect(r.json.rejected).toEqual([expect.objectContaining({ index: 3, code: 'timestamp_too_old' })]);
      await p.processInbox(t.organizationId);

      const ok = await stored(t.organizationId, kind, evs.inWindow.event_id as string);
      expect(ok, 'in-window event stored').toBeDefined();
      expect(Math.abs(ok!.occurred_at.getTime() - Date.parse(evs.inWindow.occurred_at as string))).toBeLessThan(1000);
      if (ok!.flags) expect(ok!.flags).not.toContain('late');

      const late = await stored(t.organizationId, kind, evs.late.event_id as string);
      expect(late, 'late event is stored, not dropped').toBeDefined();
      expect(Math.abs(late!.occurred_at.getTime() - Date.parse(evs.late.occurred_at as string))).toBeLessThan(1000); // keeps its real time
      if (kind !== 'metric') expect(late!.flags, 'late flag persisted').toContain('late');

      const future = await stored(t.organizationId, kind, evs.future.event_id as string);
      expect(future, 'future event is stored (clamped), not dropped').toBeDefined();
      expect(future!.occurred_at.getTime()).toBeLessThan(sentAt + 10_000); // clamped to receipt time, not +30 minutes
      expect(future!.occurred_at.getTime()).toBeGreaterThan(sentAt - 10_000);
      if (kind !== 'metric') expect(future!.flags, 'clamp flag persisted').toContain('clock_skew_clamped');

      expect(await stored(t.organizationId, kind, evs.tooOld.event_id as string), 'a 25 h old event is never stored').toBeUndefined();
    });
  }

  it('boundaries: 119 s old is not late, 121 s old is late; 4 min in the future is kept as sent, 6 min is clamped (exceptions through the real worker)', async () => {
    const t = await tenant('g11-bounds');
    const e = (d: number) => build.exception!(at(d));
    const evs = { s119: e(-119_000), s121: e(-121_000), f4: e(4 * 60_000), f6: e(6 * 60_000) };
    const r = await post(p.api.url, { key: t.apiKey, body: { schema_version: 1, events: Object.values(evs) } });
    expect(r.status).toBe(202);
    await p.processInbox(t.organizationId);
    const row = async (x: Record<string, unknown>) => (await stored(t.organizationId, 'exception', x.event_id as string))!;
    expect((await row(evs.s119)).flags).not.toContain('late');
    expect((await row(evs.s121)).flags).toContain('late');
    const f4 = await row(evs.f4);
    expect(f4.flags).not.toContain('clock_skew_clamped');
    expect(f4.occurred_at.getTime()).toBeGreaterThan(Date.now() + 3 * 60_000);
    const f6 = await row(evs.f6);
    expect(f6.flags).toContain('clock_skew_clamped');
    expect(f6.occurred_at.getTime()).toBeLessThan(Date.now() + 30_000);
  });
});
