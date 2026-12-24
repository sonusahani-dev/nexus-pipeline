// Task 3.13: the rule-notify consumer against real PostgreSQL and a real pg-boss sender, as nexus_worker (routing of incident events: notifications-routing.test.ts;
// the deliver-notification state machine incl. PRD scenario 9: notifications-deliver.test.ts).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { withTenant } from '@nexus/database';
import { uuidv7 } from '@nexus/shared';
import { createDeliveries } from '../src/modules/notifications/routing.js';
import { dbs, pools } from './helpers.js';
import { addFiring, addRule, deliverJobs, deliveriesOf, handlers, linkRule, rig, seedChannel, seedIncident, startSender } from './notifications-util.js';

let sender: Awaited<ReturnType<typeof startSender>>;
beforeAll(async () => { sender = await startSender(); });
afterAll(async () => { await sender.stop(); await Promise.all(Object.values(pools).map((p) => p.end())); });

const ctx = () => ({ db: dbs.worker, sender: sender.sender });

describe('rule-notify consumer', () => {
  it('creates ONE delivery per attached channel (rule_channels and actions.notify) and enqueues one job each; three redeliveries change nothing', async () => {
    const r = await rig('rn');
    const a = await seedChannel(r.orgId); const b = await seedChannel(r.orgId); const c = await seedChannel(r.orgId);
    const ruleId = await addRule(r, { actions: { open_incident: false, notify: { channel_ids: [b.id, c.id] } } });
    await linkRule(r.orgId, ruleId, a.id);
    await linkRule(r.orgId, ruleId, b.id); // b is named twice (link and actions): still one delivery
    const firingId = await addFiring(r, ruleId);
    const h = handlers();
    const payload = { organizationId: r.orgId, firingId, ruleId, incidentId: null, suppressed: false };
    const first = await h.notify.run(payload, ctx());
    expect(first).toEqual({ created: 3, queued: 3, suppressed: 0, skipped: 0 });
    for (let i = 0; i < 3; i++) expect(await h.notify.run(payload, ctx())).toEqual({ created: 0, queued: 0, suppressed: 0, skipped: 3 });
    const rows = await deliveriesOf(r.orgId);
    expect(rows).toHaveLength(3);
    expect(rows.every((d) => d.state === 'queued' && d.kind === 'rule_firing' && d.eventType === 'rule.fired' && d.dedupKey === `rf:${firingId}` && d.subjectId === firingId)).toBe(true);
    expect(await deliverJobs(r.orgId)).toHaveLength(3);
    const body = rows[0]!.payload as Record<string, any>;
    expect(body).toMatchObject({ id: rows[0]!.id, type: 'rule.fired', organization: { id: r.orgId }, rule: { id: ruleId }, project: { id: r.projectId } });
  });

  it('suppressed: rows are recorded as suppressed and NO job exists; a disabled channel is recorded channel_disabled; a deleted channel is ignored', async () => {
    const r = await rig('rn-sup');
    const ok = await seedChannel(r.orgId); const off = await seedChannel(r.orgId, { enabled: false });
    const gone = await seedChannel(r.orgId);
    await withTenant(dbs.owner, r.orgId, (tx) => tx.execute(sql`UPDATE notification_channels SET deleted_at = now(), enabled = false, wiped_at = now(), config_encrypted = NULL, key_id = NULL, secret_encrypted = NULL, secret_key_id = NULL WHERE id = ${gone.id}`));
    const ruleId = await addRule(r, { actions: { open_incident: false, notify: { channel_ids: [] } } });
    for (const c of [ok, off]) await linkRule(r.orgId, ruleId, c.id);
    const f1 = await addFiring(r, ruleId); const f2 = await addFiring(r, ruleId);
    const h = handlers();
    await h.notify.run({ organizationId: r.orgId, firingId: f1, ruleId, incidentId: null, suppressed: true }, ctx());
    let rows = await deliveriesOf(r.orgId, ok.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ state: 'suppressed', skipReason: 'suppressed' });
    expect(await deliverJobs(r.orgId)).toHaveLength(0);
    await h.notify.run({ organizationId: r.orgId, firingId: f2, ruleId, incidentId: null, suppressed: false }, ctx());
    rows = await deliveriesOf(r.orgId, off.id);
    expect(rows.find((x) => x.dedupKey === `rf:${f2}`)).toMatchObject({ state: 'suppressed', skipReason: 'channel_disabled' });
    expect((await deliveriesOf(r.orgId, gone.id))).toHaveLength(0);
    expect(await deliverJobs(r.orgId)).toHaveLength(1); // only the live, enabled channel for the unsuppressed firing
  });

  it('an incident whose suppressed_until is in the future suppresses even when the job says suppressed:false', async () => {
    const r = await rig('rn-supinc');
    const ch = await seedChannel(r.orgId);
    const ruleId = await addRule(r); await linkRule(r.orgId, ruleId, ch.id);
    const inc = await seedIncident(r, { suppressedUntil: new Date(Date.now() + 3600_000) });
    const firingId = await addFiring(r, ruleId);
    await handlers().notify.run({ organizationId: r.orgId, firingId, ruleId, incidentId: inc, suppressed: false }, ctx());
    expect((await deliveriesOf(r.orgId, ch.id))[0]).toMatchObject({ state: 'suppressed', skipReason: 'suppressed' });
    expect(await deliverJobs(r.orgId)).toHaveLength(0);
  });

  it('poison: malformed payload, a firing that is not visible in the payload organization (cross-tenant), a rule mismatch and a missing incident dead-letter on the first failure', async () => {
    const a = await rig('rn-pa'); const b = await rig('rn-pb');
    const ruleA = await addRule(a); const firingA = await addFiring(a, ruleA);
    const h = handlers();
    const poison = expect.objectContaining({ name: 'PoisonError' });
    await expect(h.notify.run({ nope: 1 }, ctx())).rejects.toEqual(poison);
    await expect(h.notify.run({ organizationId: 'x', firingId: firingA, ruleId: ruleA, incidentId: null, suppressed: false }, ctx())).rejects.toEqual(poison);
    // payload names tenant B, the firing belongs to tenant A: invisible under B's RLS context
    await expect(h.notify.run({ organizationId: b.orgId, firingId: firingA, ruleId: ruleA, incidentId: null, suppressed: false }, ctx())).rejects.toEqual(poison);
    await expect(h.notify.run({ organizationId: a.orgId, firingId: firingA, ruleId: uuidv7(), incidentId: null, suppressed: false }, ctx())).rejects.toEqual(poison);
    await expect(h.notify.run({ organizationId: a.orgId, firingId: firingA, ruleId: ruleA, incidentId: uuidv7(), suppressed: false }, ctx())).rejects.toEqual(poison);
    expect(await deliveriesOf(a.orgId)).toHaveLength(0);
    expect(await deliveriesOf(b.orgId)).toHaveLength(0);
  });

  it('a rollback leaves neither delivery rows nor jobs (the job is enqueued in the SAME transaction)', async () => {
    const r = await rig('rn-rb');
    const ch = await seedChannel(r.orgId);
    const id = uuidv7();
    await expect(withTenant(dbs.worker, r.orgId, async (tx) => {
      const res = await createDeliveries(tx, sender.sender, {
        organizationId: r.orgId, kind: 'rule_firing', eventType: 'rule.fired', subjectType: 'rule_firing', subjectId: id, dedupKey: `rf:${id}`, suppressed: false,
        channels: [{ id: ch.id, projectId: null, enabled: true, wipedAt: null, deletedAt: null, minSeverity: 'high', eventKinds: [] }], body: (d) => ({ id: d, type: 'rule.fired', created_at: new Date().toISOString(), organization: { id: r.orgId } }),
      });
      expect(res.queued).toBe(1);
      throw new Error('boom');
    })).rejects.toThrow('boom');
    expect(await deliveriesOf(r.orgId)).toHaveLength(0);
    expect(await deliverJobs(r.orgId)).toHaveLength(0);
  });
});

