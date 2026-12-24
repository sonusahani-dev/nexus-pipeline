// Task 3.13: incident-domain-event consumer (routing of incident timeline events to channels) against real PostgreSQL, as nexus_worker.
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withTenant } from '@nexus/database';
import { uuidv7 } from '@nexus/shared';
import { notificationKindOf } from '../src/modules/notifications/routing.js';
import { dbs, pools } from './helpers.js';
import { addFiring, addIncidentEvent, addRule, deliverJobs, deliveriesOf, handlers, linkRule, rig, seedChannel, seedIncident, startSender } from './notifications-util.js';

let sender: Awaited<ReturnType<typeof startSender>>;
beforeAll(async () => { sender = await startSender(); });
afterAll(async () => { await sender.stop(); await Promise.all(Object.values(pools).map((p) => p.end())); });
const ctx = () => ({ db: dbs.worker, sender: sender.sender });

describe('which timeline events notify', () => {
  it('created, reopened, severity raised to high or critical and resolved notify; everything else does not', () => {
    expect(notificationKindOf('created', {})?.eventType).toBe('incident.created');
    expect(notificationKindOf('reopened', {})?.eventType).toBe('incident.reopened');
    expect(notificationKindOf('severity_changed', { from: 'low', to: 'critical' })?.eventType).toBe('incident.severity_raised');
    expect(notificationKindOf('severity_changed', { from: 'medium', to: 'high' })?.channelKind).toBe('severity_raised');
    expect(notificationKindOf('severity_changed', { from: 'critical', to: 'high' })).toBeNull();
    expect(notificationKindOf('severity_changed', { from: 'low', to: 'medium' })).toBeNull();
    expect(notificationKindOf('status_changed', { to: 'resolved' })?.eventType).toBe('incident.resolved');
    expect(notificationKindOf('status_changed', { to: 'mitigating' })).toBeNull();
    for (const k of ['assigned', 'comment_added', 'signal_recorded', 'link_attached']) expect(notificationKindOf(k, {}), k).toBeNull();
  });
});

describe('incident-domain-event consumer', () => {
  async function scenario() {
    const r = await rig('ide');
    const rule = await addRule(r, { actions: { open_incident: true, notify: { channel_ids: [] } } });
    const mk = (o: Parameters<typeof seedChannel>[1] = {}) => seedChannel(r.orgId, o);
    const incident = async (severity: string) => {
      const id = await seedIncident(r, { severity });
      await withTenant(dbs.owner, r.orgId, (tx) => tx.execute(sql`UPDATE incidents SET created_by_id = ${rule} WHERE id = ${id}`));
      return id;
    };
    return { r, rule, mk, incident };
  }
  const forIncident = async (orgId: string, channelId: string, incidentId: string) => (await deliveriesOf(orgId, channelId)).filter((d) => d.subjectId === incidentId);
  const fire = (h: ReturnType<typeof handlers>, orgId: string, incidentId: string, kind: string, data: Record<string, unknown> = {}, suppressed = false) =>
    addIncidentEvent(orgId, incidentId, kind, data).then((eventId) => h.domain.run({ organizationId: orgId, incidentId, incidentEventId: eventId, kind, suppressed }, ctx()).then((res) => ({ eventId, res })));

  it('min_severity high ignores a medium incident and receives a critical one', async () => {
    const { r, mk, incident } = await scenario();
    const high = await mk({ minSeverity: 'high' });
    const h = handlers();
    const medium = await incident('medium'); const critical = await incident('critical');
    await fire(h, r.orgId, medium, 'created');
    await fire(h, r.orgId, critical, 'created');
    expect(await forIncident(r.orgId, high.id, medium)).toHaveLength(0);
    const got = await forIncident(r.orgId, high.id, critical);
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ kind: 'incident', eventType: 'incident.created', subjectType: 'incident', state: 'queued' });
    expect(got[0]!.payload).toMatchObject({ type: 'incident.created', incident: { id: critical, severity: 'critical' }, organization: { id: r.orgId } });
  });

  it('a project-scoped channel ignores incidents of other projects; an org-wide channel receives them', async () => {
    const { r, mk, incident } = await scenario();
    const otherProject = uuidv7();
    await withTenant(dbs.owner, r.orgId, (tx) => tx.execute(sql`INSERT INTO projects (id, organization_id, name, slug) VALUES (${otherProject}, ${r.orgId}, 'p2', 'p2')`));
    const scopedOther = await mk({ minSeverity: 'low', projectId: otherProject });
    const scopedSame = await mk({ minSeverity: 'low', projectId: r.projectId });
    const wide = await mk({ minSeverity: 'low' });
    const inc = await incident('high');
    await fire(handlers(), r.orgId, inc, 'created');
    expect(await forIncident(r.orgId, scopedOther.id, inc)).toHaveLength(0);
    expect(await forIncident(r.orgId, scopedSame.id, inc)).toHaveLength(1);
    expect(await forIncident(r.orgId, wide.id, inc)).toHaveLength(1);
  });

  it('only listed event kinds notify a routing-matched channel; reopened and resolved events map to their kinds', async () => {
    const { r, mk, incident } = await scenario();
    const onlyReopened = await mk({ minSeverity: 'low', eventKinds: ['reopened'] });
    const onlyResolved = await mk({ minSeverity: 'low', eventKinds: ['resolved'] });
    const inc = await incident('high');
    const h = handlers();
    await fire(h, r.orgId, inc, 'created');
    expect(await forIncident(r.orgId, onlyReopened.id, inc)).toHaveLength(0);
    await fire(h, r.orgId, inc, 'reopened');
    expect(await forIncident(r.orgId, onlyReopened.id, inc)).toHaveLength(1);
    expect(await forIncident(r.orgId, onlyResolved.id, inc)).toHaveLength(0);
    await fire(h, r.orgId, inc, 'status_changed', { from: 'mitigating', to: 'resolved' });
    expect((await forIncident(r.orgId, onlyResolved.id, inc))[0]).toMatchObject({ eventType: 'incident.resolved' });
  });

  it('a rule-attached channel receives regardless of its own routing filters, and a channel selected by both gets ONE delivery', async () => {
    const { r, rule, mk, incident } = await scenario();
    const attached = await mk({ minSeverity: 'critical', eventKinds: ['resolved'] }); // routing would never select it
    const both = await mk({ minSeverity: 'low' });
    await linkRule(r.orgId, rule, attached.id);
    await linkRule(r.orgId, rule, both.id);
    const inc = await incident('low');
    const h = handlers();
    const { eventId } = await fire(h, r.orgId, inc, 'created');
    expect(await forIncident(r.orgId, attached.id, inc)).toHaveLength(1);
    const bothRows = await forIncident(r.orgId, both.id, inc);
    expect(bothRows).toHaveLength(1);
    // a redelivered job is a no-op
    await h.domain.run({ organizationId: r.orgId, incidentId: inc, incidentEventId: eventId, kind: 'created', suppressed: false }, ctx());
    await h.domain.run({ organizationId: r.orgId, incidentId: inc, incidentEventId: eventId, kind: 'created', suppressed: false }, ctx());
    expect(await forIncident(r.orgId, both.id, inc)).toHaveLength(1);
    expect(await deliverJobs(r.orgId)).toHaveLength(2);
  });

  it('the channels of a rule that FIRED into the incident (not only the creator) are included', async () => {
    const { r, mk } = await scenario();
    const otherRule = await addRule(r, { actions: { open_incident: true, notify: { channel_ids: [] } } });
    const ch = await mk({ minSeverity: 'critical', eventKinds: ['resolved'] });
    await linkRule(r.orgId, otherRule, ch.id);
    const inc = await seedIncident(r, { severity: 'low' });
    const firing = await addFiring(r, otherRule);
    await withTenant(dbs.owner, r.orgId, (tx) => tx.execute(sql`UPDATE rule_firings SET incident_id = ${inc} WHERE id = ${firing}`));
    await fire(handlers(), r.orgId, inc, 'created');
    expect(await forIncident(r.orgId, ch.id, inc)).toHaveLength(1);
  });

  it('suppressed incidents record suppressed rows and send nothing; disabled attached channels are recorded as channel_disabled', async () => {
    const { r, rule, mk, incident } = await scenario();
    const live = await mk({ minSeverity: 'low' });
    const off = await mk({ minSeverity: 'low', enabled: false });
    await linkRule(r.orgId, rule, off.id);
    const inc = await incident('high');
    await fire(handlers(), r.orgId, inc, 'created', {}, true);
    expect((await forIncident(r.orgId, live.id, inc))[0]).toMatchObject({ state: 'suppressed', skipReason: 'suppressed' });
    expect((await forIncident(r.orgId, off.id, inc))[0]).toMatchObject({ state: 'suppressed', skipReason: 'suppressed' });
    expect(await deliverJobs(r.orgId)).toHaveLength(0);
    const inc2 = await incident('high');
    await fire(handlers(), r.orgId, inc2, 'created');
    expect((await forIncident(r.orgId, off.id, inc2))[0]).toMatchObject({ state: 'suppressed', skipReason: 'channel_disabled' });
    expect((await forIncident(r.orgId, live.id, inc2))[0]).toMatchObject({ state: 'queued' });
  });

  it('events that never notify (assigned, a mere severity change) create nothing', async () => {
    const { r, mk, incident } = await scenario();
    const ch = await mk({ minSeverity: 'low' });
    const inc = await incident('high');
    const h = handlers();
    expect((await fire(h, r.orgId, inc, 'assigned', { to: uuidv7() })).res.created).toBe(0);
    expect((await fire(h, r.orgId, inc, 'severity_changed', { from: 'critical', to: 'medium' })).res.created).toBe(0);
    expect(await deliveriesOf(r.orgId, ch.id)).toHaveLength(0);
  });

  it('isolation: tenant A incident events never create a delivery on tenant B channels, and a payload naming the wrong tenant is poison', async () => {
    const a = await scenario(); const b = await scenario();
    const chB = await b.mk({ minSeverity: 'low' });
    const incA = await a.incident('critical');
    await fire(handlers(), a.r.orgId, incA, 'created');
    expect(await deliveriesOf(b.r.orgId, chB.id)).toHaveLength(0);
    const ev = await addIncidentEvent(a.r.orgId, incA, 'created');
    const poison = expect.objectContaining({ name: 'PoisonError' });
    await expect(handlers().domain.run({ organizationId: b.r.orgId, incidentId: incA, incidentEventId: ev, kind: 'created', suppressed: false }, ctx())).rejects.toEqual(poison);
    await expect(handlers().domain.run({ organizationId: a.r.orgId, incidentId: await a.incident('low'), incidentEventId: ev, kind: 'created', suppressed: false }, ctx())).rejects.toEqual(poison); // event belongs to another incident
    await expect(handlers().domain.run({ organizationId: a.r.orgId, incidentId: incA, incidentEventId: uuidv7(), kind: 'created', suppressed: false }, ctx())).rejects.toEqual(poison);
    await expect(handlers().domain.run({ bogus: true }, ctx())).rejects.toEqual(poison);
    expect(await deliveriesOf(b.r.orgId)).toHaveLength(0);
  });
});
