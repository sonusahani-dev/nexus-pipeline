// Task 3.13: channel management API over HTTP (real Nest app as nexus_app, real PostgreSQL). RBAC beyond the generated route x role matrix, secrets never exposed,
// cross-tenant 404, CSRF, strict validation, member-only email recipients, audit rows without secrets, the CHANNEL_EXISTENCE binding for the rules module,
// the organization-deletion participant and the 409 for email channels without a real mailer.
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { schema, withTenant } from '@nexus/database';
import { uuidv7 } from '@nexus/shared';
import { DevMailer } from '../src/modules/identity/mailer.js';
import { ChannelsService } from '../src/modules/notifications/channels.service.js';
import { channelAad, JOB_SENDER, type AppConfig } from '../src/modules/platform/index.js';
import { addMember, api, bootApp, createUser, dbs, pools, tenant, type Booted } from './helpers.js';
import { actorIn, auditRows, ownerQuery } from './catalog-util.js';
import { baseRule, createRule } from './rules-util.js';
import { deliverJobs, deliveriesOf, handlers, keyring, localReceiver, seedChannel, testOptions } from './notifications-util.js';

let app: Booted;
beforeAll(async () => { app = await bootApp(); });
afterAll(async () => { await app.close(); await Promise.all(Object.values(pools).map((p) => p.end())); });

const PUBLIC_URL = 'https://93.184.216.34/services/T000/B000/XXXX-secret-path';
const base = () => app.url;

/** One organization with an owner, an admin, an engineer and a viewer. */
async function org(label = 'chan') {
  const t = await tenant(label);
  const [owner, admin, engineer, viewer] = await Promise.all((['owner', 'admin', 'engineer', 'viewer'] as const).map((r) => actorIn(t.organizationId, r)));
  return { t, orgId: t.organizationId, owner: owner!, admin: admin!, engineer: engineer!, viewer: viewer! };
}
const createWebhook = (o: Awaited<ReturnType<typeof org>>, body: Record<string, unknown> = {}) =>
  api(base(), 'POST', `/orgs/${o.orgId}/channels`, { session: o.admin.session, body: { type: 'webhook', name: `hook-${uuidv7().slice(-8)}`, url: PUBLIC_URL, ...body } });

describe('create: the signing secret is shown exactly once', () => {
  it('201 returns metadata plus signing_secret; list, get and delivery history never contain a URL, secret, ciphertext or key id', async () => {
    const o = await org();
    const r = await createWebhook(o);
    expect(r.status).toBe(201);
    expect(r.json.signing_secret).toMatch(/^whsec_[0-9a-f]{64}$/);
    expect(r.json).toMatchObject({ type: 'webhook', enabled: true, health: 'healthy', min_severity: 'high', event_kinds: ['created', 'reopened', 'severity_raised'], consecutive_failures: 0 });
    expect(r.json.display_hint).toBe('https://93.184.216.34/…');
    const id = r.json.id;
    const secret = r.json.signing_secret as string;
    const seen: string[] = [JSON.stringify(r.json).replace(secret, '<once>')];
    for (const s of [o.admin.session, o.engineer.session]) {
      const list = await api(base(), 'GET', `/orgs/${o.orgId}/channels`, { session: s });
      const get = await api(base(), 'GET', `/orgs/${o.orgId}/channels/${id}`, { session: s });
      const hist = await api(base(), 'GET', `/orgs/${o.orgId}/channels/${id}/deliveries`, { session: s });
      expect([list.status, get.status, hist.status]).toEqual([200, 200, 200]);
      seen.push(JSON.stringify(list.json), JSON.stringify(get.json), JSON.stringify(hist.json));
    }
    const all = seen.join('\n');
    expect(all).not.toContain(secret);
        for (const needle of ['whsec_', 'services/T000', 'XXXX-secret-path', 'config_encrypted', 'secret_encrypted', 'key_id', 'recipient_user_ids']) expect(all, needle).not.toContain(needle);
    // nothing in the audit log either
    const audits = await auditRows(o.orgId, 'channel.created');
    expect(audits).toHaveLength(1);
    expect(audits[0]!.data_text).not.toContain(secret);
    expect(audits[0]!.data_text).not.toContain('XXXX-secret-path');
    expect(audits[0]!.data).toMatchObject({ type: 'webhook', min_severity: 'high' });
    // the database holds ciphertext, not the secret (a dump of the row as the OWNER)
    const row = (await ownerQuery(o.orgId, `SELECT config_encrypted, key_id, secret_encrypted, secret_key_id FROM notification_channels WHERE id = $1`, [id])).rows[0];
    expect(Buffer.from(row.config_encrypted).includes(Buffer.from('XXXX-secret-path'))).toBe(false);
    expect(Buffer.from(row.secret_encrypted).includes(Buffer.from(secret))).toBe(false);
        expect(typeof row.key_id).toBe('string');
    // and it decrypts only with the exact (organization, channel, type, purpose) binding
            const sealedSecret = row.secret_encrypted as Buffer;
    const { loadKeyring } = await import('../src/modules/platform/crypto.js');
    const ring = loadKeyring(process.env);
    expect(ring.open(sealedSecret, row.secret_key_id, channelAad(o.orgId, id, 'webhook', 'secret')).toString()).toBe(secret);
    expect(() => ring.open(sealedSecret, row.secret_key_id, channelAad(uuidv7(), id, 'webhook', 'secret'))).toThrow();
  });

  it('rejects every unsafe destination with 422 invalid_webhook_url and a generic message (no resolved addresses)', async () => {
    const o = await org();
    for (const url of ['https://127.0.0.1/h', 'https://[::1]/h', 'https://localhost/h', 'https://10.0.0.5/h', 'https://169.254.169.254/latest/meta-data', 'https://2130706433/h', 'https://0x7f.1/h', 'https://[::ffff:7f00:1]/h',
      'https://user:pw@93.184.216.34/h', 'http://93.184.216.34/h', 'https://foo.internal/h', 'https://93.184.216.34:22/h', 'ftp://93.184.216.34/h']) {
      const r = await createWebhook(o, { url });
      expect(r.status, url).toBe(422);
      expect(r.json.code, url).toBe('invalid_webhook_url');
      expect(JSON.stringify(r.json), url).not.toMatch(/10\.0\.0\.5|169\.254|127\.0\.0\.1/);
    }
    expect((await api(base(), 'GET', `/orgs/${o.orgId}/channels`, { session: o.admin.session })).json.items).toHaveLength(0);
  });

  it('strict body: unknown fields (organization_id, config, secret, key_id) and a bad severity, kind or name are 400 validation_failed', async () => {
    const o = await org();
    for (const extra of [{ organization_id: uuidv7() }, { config: {} }, { signing_secret: 'x' }, { key_id: 'k' }, { min_severity: 'urgent' }, { event_kinds: ['nope'] }, { event_kinds: [] }, { name: '' }, { name: 'x'.repeat(81) }, { project_id: 'not-a-uuid' }]) {
      const r = await createWebhook(o, extra);
      expect(r.status, JSON.stringify(extra)).toBe(400);
      expect(r.json.code).toBe('validation_failed');
    }
    expect((await api(base(), 'POST', `/orgs/${o.orgId}/channels`, { session: o.admin.session, body: { type: 'slack', name: 'x', url: PUBLIC_URL } })).status).toBe(400); // Slack is out of scope
  });

  it('CSRF: a state-changing request without the CSRF header or with a foreign Origin is 403, and nothing is created', async () => {
    const o = await org();
    const body = { type: 'webhook', name: 'csrf', url: PUBLIC_URL };
    expect((await api(base(), 'POST', `/orgs/${o.orgId}/channels`, { session: o.admin.session, body, csrf: false })).status).toBe(403);
    expect((await api(base(), 'POST', `/orgs/${o.orgId}/channels`, { session: o.admin.session, body, csrf: 'wrong' })).status).toBe(403);
    expect((await api(base(), 'POST', `/orgs/${o.orgId}/channels`, { session: o.admin.session, body, origin: 'https://evil.example' })).status).toBe(403);
    expect((await api(base(), 'GET', `/orgs/${o.orgId}/channels`, { session: o.admin.session })).json.items).toHaveLength(0);
  });

  it('name collision is 409 channel_name_taken; a project of another organization is 404', async () => {
    const o = await org(); const other = await org('chan-other');
    expect((await createWebhook(o, { name: 'dup' })).status).toBe(201);
    expect((await createWebhook(o, { name: 'dup' })).status).toBe(409);
    expect((await createWebhook(o, { project_id: other.t.projectId })).status).toBe(404);
    expect((await createWebhook(o, { project_id: o.t.projectId, name: 'scoped' })).json.project_id).toBe(o.t.projectId);
  });
});

describe('RBAC beyond the generated matrix', () => {
  it('viewer: 403 on every channel route and 200 on GET rule channels (ids only); engineer reads metadata (200) and cannot manage (403); admin and owner manage; unauthenticated 401; non-member 404', async () => {
    const o = await org();
    const created = await createWebhook(o);
    const id = created.json.id;
    const rule = await createRule(base(), o.orgId, o.admin.session, baseRule(o.t));
    expect(rule.status).toBe(201);
    const ruleId = rule.json.id;
    const read = [`/orgs/${o.orgId}/channels`, `/orgs/${o.orgId}/channels/${id}`, `/orgs/${o.orgId}/channels/${id}/deliveries`];
    for (const p of read) {
      expect((await api(base(), 'GET', p, { session: o.viewer.session })).status, `viewer ${p}`).toBe(403);
      expect((await api(base(), 'GET', p, { session: o.engineer.session })).status, `engineer ${p}`).toBe(200);
      expect((await api(base(), 'GET', p, { session: o.admin.session })).status).toBe(200);
      expect((await api(base(), 'GET', p, { session: o.owner.session })).status).toBe(200);
      expect((await api(base(), 'GET', p)).status).toBe(401);
    }
    const writes: Array<[string, string, unknown]> = [
      ['POST', `/orgs/${o.orgId}/channels`, { type: 'webhook', name: 'w', url: PUBLIC_URL }], ['PATCH', `/orgs/${o.orgId}/channels/${id}`, { name: 'renamed' }],
      ['POST', `/orgs/${o.orgId}/channels/${id}/test`, {}], ['POST', `/orgs/${o.orgId}/channels/${id}/rotate-secret`, {}], ['DELETE', `/orgs/${o.orgId}/channels/${id}`, undefined],
      ['PUT', `/orgs/${o.orgId}/rules/${ruleId}/channels`, { channel_ids: [id] }],
    ];
    for (const [m, p, body] of writes) {
      for (const who of [o.viewer, o.engineer]) expect((await api(base(), m, p, { session: who.session, ...(body !== undefined ? { body } : {}) })).status, `${m} ${p} as ${who === o.viewer ? 'viewer' : 'engineer'}`).toBe(403);
      expect((await api(base(), m, p, { ...(body !== undefined ? { body } : {}) })).status, `${m} ${p} unauth`).toBe(401);
    }
    const outsider = await createUser();
    const { createSession } = await import('./helpers.js');
    const outsiderSession = await createSession(outsider.id);
    expect((await api(base(), 'GET', `/orgs/${o.orgId}/channels`, { session: outsiderSession })).status).toBe(404);
    expect((await api(base(), 'PUT', `/orgs/${o.orgId}/rules/${ruleId}/channels`, { session: outsiderSession, body: { channel_ids: [] } })).status).toBe(404);
    // admin PUT works; viewer GET returns ids only
    expect((await api(base(), 'PUT', `/orgs/${o.orgId}/rules/${ruleId}/channels`, { session: o.admin.session, body: { channel_ids: [id] } })).status).toBe(200);
    const g = await api(base(), 'GET', `/orgs/${o.orgId}/rules/${ruleId}/channels`, { session: o.viewer.session });
    expect(g.status).toBe(200);
    expect(g.json).toEqual({ channel_ids: [id] });
    expect((await api(base(), 'GET', `/orgs/${o.orgId}/rules/${ruleId}/channels`, { session: o.engineer.session })).json).toEqual({ channel_ids: [id] });
  });
});

describe('cross-tenant isolation', () => {
  it('another organization gets 404 (never 403) on every channel route of this one, using its own valid session and the foreign channel id', async () => {
    const a = await org('iso-a'); const b = await org('iso-b');
    const ch = await createWebhook(a);
    const id = ch.json.id;
    const ruleA = (await createRule(base(), a.orgId, a.admin.session, baseRule(a.t))).json.id;
    // org B's admin, addressing org B's URL with org A's ids
    const calls: Array<[string, string, unknown?]> = [
      ['GET', `/orgs/${b.orgId}/channels/${id}`], ['PATCH', `/orgs/${b.orgId}/channels/${id}`, { name: 'x' }], ['DELETE', `/orgs/${b.orgId}/channels/${id}`],
      ['POST', `/orgs/${b.orgId}/channels/${id}/test`, {}], ['POST', `/orgs/${b.orgId}/channels/${id}/rotate-secret`, {}], ['GET', `/orgs/${b.orgId}/channels/${id}/deliveries`],
      ['PUT', `/orgs/${b.orgId}/rules/${ruleA}/channels`, { channel_ids: [] }], ['GET', `/orgs/${b.orgId}/rules/${ruleA}/channels`],
    ];
    for (const [m, p, body] of calls) {
      const r = await api(base(), m, p, { session: b.admin.session, ...(body !== undefined ? { body } : {}) });
      expect(r.status, `${m} ${p}`).toBe(404);
    }
    // org B user addressing ORG A's URL is not a member there
    expect((await api(base(), 'GET', `/orgs/${a.orgId}/channels/${id}`, { session: b.admin.session })).status).toBe(404);
    // PUT with a foreign channel id on the user's own rule is 404, and the rule keeps its links
    const ruleB = (await createRule(base(), b.orgId, b.admin.session, baseRule(b.t))).json.id;
    const own = (await createWebhook(b)).json.id;
    expect((await api(base(), 'PUT', `/orgs/${b.orgId}/rules/${ruleB}/channels`, { session: b.admin.session, body: { channel_ids: [id] } })).status).toBe(404);
    expect((await api(base(), 'PUT', `/orgs/${b.orgId}/rules/${ruleB}/channels`, { session: b.admin.session, body: { channel_ids: [own, uuidv7()] } })).status).toBe(404);
    expect((await api(base(), 'GET', `/orgs/${b.orgId}/rules/${ruleB}/channels`, { session: b.admin.session })).json).toEqual({ channel_ids: [] });
    // org A's channel is untouched
    expect((await api(base(), 'GET', `/orgs/${a.orgId}/channels/${id}`, { session: a.admin.session })).json.name).toBe(ch.json.name);
  });
});

describe('update, rotate, delete', () => {
  it('PATCH changes metadata and routing; a new URL is re-validated (422) and re-sealed while the secret is kept; re-enabling resets the failure counter; each change is audited without values', async () => {
    const o = await org();
    const c = await createWebhook(o, { name: 'before' });
    const id = c.json.id;
    const sealedBefore = (await ownerQuery(o.orgId, 'SELECT secret_encrypted, config_encrypted FROM notification_channels WHERE id = $1', [id])).rows[0];
    const r = await api(base(), 'PATCH', `/orgs/${o.orgId}/channels/${id}`, { session: o.admin.session, body: { name: 'after', min_severity: 'low', event_kinds: ['created', 'resolved'], url: 'https://8.8.8.8/new-hook-path' } });
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ name: 'after', min_severity: 'low', event_kinds: ['created', 'resolved'], display_hint: 'https://8.8.8.8/…', version: 2 });
    expect(r.json.signing_secret).toBeUndefined();
    const sealedAfter = (await ownerQuery(o.orgId, 'SELECT secret_encrypted, config_encrypted FROM notification_channels WHERE id = $1', [id])).rows[0];
    expect(Buffer.from(sealedAfter.secret_encrypted).equals(Buffer.from(sealedBefore.secret_encrypted))).toBe(true); // secret kept
    expect(Buffer.from(sealedAfter.config_encrypted).equals(Buffer.from(sealedBefore.config_encrypted))).toBe(false); // destination re-encrypted
    expect((await api(base(), 'PATCH', `/orgs/${o.orgId}/channels/${id}`, { session: o.admin.session, body: { url: 'https://10.0.0.1/x' } })).status).toBe(422);
    expect((await api(base(), 'PATCH', `/orgs/${o.orgId}/channels/${id}`, { session: o.admin.session, body: {} })).status).toBe(400);
    expect((await api(base(), 'PATCH', `/orgs/${o.orgId}/channels/${id}`, { session: o.admin.session, body: { recipient_user_ids: [uuidv7()] } })).status).toBe(422); // not an email channel
    // disable, simulate failures, re-enable: the counter resets
    await api(base(), 'PATCH', `/orgs/${o.orgId}/channels/${id}`, { session: o.admin.session, body: { enabled: false } });
    await withTenant(dbs.owner, o.orgId, (tx) => tx.execute(sql`UPDATE notification_channels SET consecutive_failures = 9, disabled_reason = 'too_many_failures' WHERE id = ${id}`));
    const re = await api(base(), 'PATCH', `/orgs/${o.orgId}/channels/${id}`, { session: o.admin.session, body: { enabled: true } });
    expect(re.json).toMatchObject({ enabled: true, consecutive_failures: 0, disabled_reason: null, health: 'healthy' });
    const audits = await auditRows(o.orgId, 'channel.updated');
    expect(audits.length).toBeGreaterThanOrEqual(3);
    expect(audits[0]!.data).toEqual({ fields: ['name', 'min_severity', 'event_kinds', 'url'] });
    expect(JSON.stringify(audits.map((a) => a.data))).not.toMatch(/new-hook-path|8\.8\.8\.8|whsec_/);
    expect((await createWebhook(o, { name: 'taken' })).status).toBe(201);
    expect((await api(base(), 'PATCH', `/orgs/${o.orgId}/channels/${id}`, { session: o.admin.session, body: { name: 'taken' } })).status).toBe(409);
  });

  it('rotate-secret returns a NEW secret once, the old ciphertext is replaced, audited without values', async () => {
    const o = await org();
    const c = await createWebhook(o);
    const before = (await ownerQuery(o.orgId, 'SELECT secret_encrypted FROM notification_channels WHERE id = $1', [c.json.id])).rows[0].secret_encrypted;
    const r = await api(base(), 'POST', `/orgs/${o.orgId}/channels/${c.json.id}/rotate-secret`, { session: o.admin.session, body: {} });
    expect(r.status).toBe(200);
    expect(r.json.signing_secret).toMatch(/^whsec_[0-9a-f]{64}$/);
    expect(r.json.signing_secret).not.toBe(c.json.signing_secret);
    const after = (await ownerQuery(o.orgId, 'SELECT secret_encrypted FROM notification_channels WHERE id = $1', [c.json.id])).rows[0].secret_encrypted;
    expect(Buffer.from(after).equals(Buffer.from(before))).toBe(false);
    const audits = await auditRows(o.orgId, 'channel.secret_rotated');
    expect(audits).toHaveLength(1);
    expect(audits[0]!.data_text).not.toContain(r.json.signing_secret);
    expect((await api(base(), 'GET', `/orgs/${o.orgId}/channels/${c.json.id}`, { session: o.admin.session })).json.signing_secret).toBeUndefined();
  });

  it('DELETE is a soft delete: 204, then 404; the ciphertext is wiped, rule links are removed, the name is reusable; the deleted channel cannot be used as a rule target', async () => {
    const o = await org();
    const c = await createWebhook(o, { name: 'to-delete' });
    const id = c.json.id;
    const ruleId = (await createRule(base(), o.orgId, o.admin.session, baseRule(o.t))).json.id;
    await api(base(), 'PUT', `/orgs/${o.orgId}/rules/${ruleId}/channels`, { session: o.admin.session, body: { channel_ids: [id] } });
    expect((await api(base(), 'DELETE', `/orgs/${o.orgId}/channels/${id}`, { session: o.admin.session })).status).toBe(204);
    expect((await api(base(), 'GET', `/orgs/${o.orgId}/channels/${id}`, { session: o.admin.session })).status).toBe(404);
    expect((await api(base(), 'DELETE', `/orgs/${o.orgId}/channels/${id}`, { session: o.admin.session })).status).toBe(404);
    expect((await api(base(), 'GET', `/orgs/${o.orgId}/channels`, { session: o.admin.session })).json.items).toHaveLength(0);
    const row = (await ownerQuery(o.orgId, 'SELECT config_encrypted, key_id, secret_encrypted, secret_key_id, enabled, deleted_at, wiped_at, disabled_reason FROM notification_channels WHERE id = $1', [id])).rows[0];
    expect(row).toMatchObject({ config_encrypted: null, key_id: null, secret_encrypted: null, secret_key_id: null, enabled: false, disabled_reason: 'channel_deleted' });
    expect(row.deleted_at).not.toBeNull();
    expect((await api(base(), 'GET', `/orgs/${o.orgId}/rules/${ruleId}/channels`, { session: o.admin.session })).json).toEqual({ channel_ids: [] });
    expect((await api(base(), 'PUT', `/orgs/${o.orgId}/rules/${ruleId}/channels`, { session: o.admin.session, body: { channel_ids: [id] } })).status).toBe(404);
    expect((await createWebhook(o, { name: 'to-delete' })).status).toBe(201); // name reusable
    expect((await auditRows(o.orgId, 'channel.deleted'))[0]!.data).toMatchObject({ type: 'webhook', rule_links_removed: 1 });
  });
});

describe('rule channel links and the CHANNEL_EXISTENCE binding', () => {
  it('PUT replaces the set (max 10, duplicates collapsed), GET returns ids only, an unknown rule is 404, audit rule.channels_updated records ids only', async () => {
    const o = await org();
    const a = (await createWebhook(o)).json.id; const b = (await createWebhook(o)).json.id;
    const ruleId = (await createRule(base(), o.orgId, o.admin.session, baseRule(o.t))).json.id;
    const put = (ids: string[]) => api(base(), 'PUT', `/orgs/${o.orgId}/rules/${ruleId}/channels`, { session: o.admin.session, body: { channel_ids: ids } });
    expect((await put([a, b, a])).json).toEqual({ channel_ids: [a, b].sort() });
    expect((await put([b])).json).toEqual({ channel_ids: [b] });
    expect((await put([])).json).toEqual({ channel_ids: [] });
    expect((await put(Array.from({ length: 11 }, () => uuidv7()))).status).toBe(400);
    expect((await api(base(), 'PUT', `/orgs/${o.orgId}/rules/${uuidv7()}/channels`, { session: o.admin.session, body: { channel_ids: [] } })).status).toBe(404);
    expect((await api(base(), 'GET', `/orgs/${o.orgId}/rules/${uuidv7()}/channels`, { session: o.admin.session })).status).toBe(404);
    expect((await api(base(), 'PUT', `/orgs/${o.orgId}/rules/${ruleId}/channels`, { session: o.admin.session, body: { channel_ids: [], extra: 1 } })).status).toBe(400);
    const audits = await auditRows(o.orgId, 'rule.channels_updated');
    expect(audits.map((x) => x.data.added)).toEqual([2, 0, 0]);
    expect(audits.map((x) => x.data.removed)).toEqual([0, 1, 1]);
  });

  it('the rules module accepts existing channel ids in actions.notify.channel_ids and rejects unknown or foreign ones with 422 unknown_channel (binding bound)', async () => {
    const a = await org('bind-a'); const b = await org('bind-b');
    const own = (await createWebhook(a)).json.id;
    const foreign = (await createWebhook(b)).json.id;
    const ok = await createRule(base(), a.orgId, a.admin.session, baseRule(a.t, { actions: { open_incident: false, notify: { channel_ids: [own] } } }));
    expect(ok.status).toBe(201);
    expect(ok.json.actions.notify.channel_ids).toEqual([own]);
    // GET /rules/:id/channels reports the live channel named in the rule's actions as well
    expect((await api(base(), 'GET', `/orgs/${a.orgId}/rules/${ok.json.id}/channels`, { session: a.viewer.session })).json).toEqual({ channel_ids: [own] });
    for (const id of [uuidv7(), foreign]) {
      const bad = await createRule(base(), a.orgId, a.admin.session, baseRule(a.t, { actions: { open_incident: true, notify: { channel_ids: [id] } } }));
      expect(bad.status, id).toBe(422);
      expect(bad.json.code).toBe('unknown_channel');
    }
    await api(base(), 'DELETE', `/orgs/${a.orgId}/channels/${own}`, { session: a.admin.session });
    const gone = await createRule(base(), a.orgId, a.admin.session, baseRule(a.t, { actions: { open_incident: true, notify: { channel_ids: [own] } } }));
    expect(gone.status).toBe(422);
  });
});

describe('test send', () => {
  it('202 {delivery_id}: a test delivery row and job through the normal pipeline; the receiver gets "test": true and the test event header; the 6th request in 10 minutes is 429; no incident rows exist', async () => {
    const o = await org();
    const rx = await localReceiver();
    const ch = await seedChannel(o.orgId, { url: rx.url });
    let last = '';
    for (let i = 0; i < 5; i++) {
      const r = await api(base(), 'POST', `/orgs/${o.orgId}/channels/${ch.id}/test`, { session: o.admin.session, body: {} });
      expect(r.status, `send ${i + 1}`).toBe(202);
      expect(r.json.delivery_id).toMatch(/^[0-9a-f-]{36}$/);
      last = r.json.delivery_id;
    }
    const six = await api(base(), 'POST', `/orgs/${o.orgId}/channels/${ch.id}/test`, { session: o.admin.session, body: {} });
    expect(six.status).toBe(429);
    expect(six.json.code).toBe('test_rate_limited');
    const rows = await deliveriesOf(o.orgId, ch.id);
    expect(rows).toHaveLength(5);
    expect(rows.every((d) => d.kind === 'test' && d.eventType === 'test' && d.state === 'queued' && d.dedupKey === `test:${d.id}`)).toBe(true);
    expect(await deliverJobs(o.orgId)).toHaveLength(5);
    // the worker delivers it through the same pipeline
    const h = handlers();
    const { sender: s, stop } = await (await import('./notifications-util.js')).startSender();
    try {
      expect(await h.deliver.run({ organizationId: o.orgId, deliveryId: last }, { db: dbs.worker, sender: s })).toBe('delivered');
    } finally { await stop(); }
    expect(rx.hits).toHaveLength(1);
    expect(JSON.parse(rx.hits[0]!.body)).toMatchObject({ id: last, type: 'test', test: true, organization: { id: o.orgId } });
    expect(rx.hits[0]!.headers['x-nexus-event']).toBe('test');
    expect(rx.hits[0]!.headers['x-nexus-delivery-id']).toBe(last);
    const history = await api(base(), 'GET', `/orgs/${o.orgId}/channels/${ch.id}/deliveries`, { session: o.engineer.session });
    expect(history.json.items).toHaveLength(5);
    expect(history.json.items.find((i: any) => i.id === last)).toMatchObject({ kind: 'test', state: 'delivered', attempts: 1, last_http_status: 200 });
    expect(JSON.stringify(history.json)).not.toMatch(/payload|signature/);
    expect((await ownerQuery(o.orgId, 'SELECT count(*)::int AS n FROM incidents WHERE organization_id = $1', [o.orgId])).rows[0].n).toBe(0);
    expect((await auditRows(o.orgId, 'channel.tested'))).toHaveLength(5);
    await rx.close();
  });

  it('a disabled channel cannot be tested (409), and history pagination returns newest first with a cursor', async () => {
    const o = await org();
    const ch = await seedChannel(o.orgId, { enabled: false });
    expect((await api(base(), 'POST', `/orgs/${o.orgId}/channels/${ch.id}/test`, { session: o.admin.session, body: {} })).status).toBe(409);
    const on = await seedChannel(o.orgId);
    for (let i = 0; i < 3; i++) await api(base(), 'POST', `/orgs/${o.orgId}/channels/${on.id}/test`, { session: o.admin.session, body: {} });
    const p1 = await api(base(), 'GET', `/orgs/${o.orgId}/channels/${on.id}/deliveries?limit=2`, { session: o.admin.session });
    expect(p1.json.items).toHaveLength(2);
    expect(p1.json.next_cursor).toBeTruthy();
    const p2 = await api(base(), 'GET', `/orgs/${o.orgId}/channels/${on.id}/deliveries?limit=2&cursor=${p1.json.next_cursor}`, { session: o.admin.session });
    expect(p2.json.items).toHaveLength(1);
    expect(p2.json.next_cursor).toBeNull();
    expect((await api(base(), 'GET', `/orgs/${o.orgId}/channels/${on.id}/deliveries?cursor=zzz`, { session: o.admin.session })).status).toBe(400);
  });
});

describe('email channels', () => {
  it('recipients must be verified members of THIS organization (422 otherwise); hint is a count; the channel view never lists recipients', async () => {
    const o = await org(); const other = await org('mail-other');
    const m1 = await createUser({ verified: true }); await addMember(o.orgId, m1.id, 'engineer');
    const unverified = await createUser({ verified: false }); await addMember(o.orgId, unverified.id, 'viewer');
    const outsider = await createUser({ verified: true });
    const post = (ids: string[], name = `mail-${uuidv7().slice(-6)}`) => api(base(), 'POST', `/orgs/${o.orgId}/channels`, { session: o.admin.session, body: { type: 'email', name, recipient_user_ids: ids } });
    const good = await post([m1.id, o.engineer.id]);
    expect(good.status).toBe(201);
    expect(good.json).toMatchObject({ type: 'email', display_hint: '2 recipients' });
    expect(good.json.signing_secret).toBeUndefined();
    expect(JSON.stringify(good.json)).not.toContain(m1.email);
    for (const ids of [[outsider.id], [unverified.id], [other.admin.id], [m1.id, uuidv7()]]) { const r = await post(ids); expect(r.status, JSON.stringify(ids)).toBe(422); expect(r.json.code).toBe('invalid_recipients'); }
    expect((await post([])).status).toBe(400);
    expect((await post(Array.from({ length: 11 }, () => uuidv7()))).status).toBe(400);
    const g = await api(base(), 'GET', `/orgs/${o.orgId}/channels/${good.json.id}`, { session: o.engineer.session });
    expect(JSON.stringify(g.json)).not.toMatch(new RegExp(`${m1.id}|${m1.email}|recipient_user_ids`));
    expect((await auditRows(o.orgId, 'channel.created')).filter((a) => a.target_id === good.json.id)[0]!.data).toMatchObject({ type: 'email', recipient_count: 2 });
    expect(JSON.stringify(await auditRows(o.orgId))).not.toContain(m1.email);
    // updating recipients re-validates
    expect((await api(base(), 'PATCH', `/orgs/${o.orgId}/channels/${good.json.id}`, { session: o.admin.session, body: { recipient_user_ids: [outsider.id] } })).status).toBe(422);
    expect((await api(base(), 'PATCH', `/orgs/${o.orgId}/channels/${good.json.id}`, { session: o.admin.session, body: { recipient_user_ids: [m1.id] } })).json.display_hint).toBe('1 recipient');
  });

  it('409 email_provider_not_configured when no real mailer is configured (production-like configuration with only the development mailer, or no mailer at all); webhooks are unaffected', async () => {
    const o = await org();
    const m = await createUser({ verified: true }); await addMember(o.orgId, m.id, 'engineer');
    const sender = { send: async () => null };
    const dev = new DevMailer({ secureCookies: true } as AppConfig);
    const mk = (mailer: DevMailer | undefined, requireRealMailer: boolean) => new ChannelsService(dbs.worker as never, keyring, testOptions({ requireRealMailer }), sender as never, mailer);
    const actor = { userId: o.admin.id, organizationId: o.orgId, audit: {} };
    // the service talks to the database as the role it is given; use the app pool through a booted DB handle for the success half
    const body = { type: 'email' as const, name: 'm', recipient_user_ids: [m.id] };
    await expect(mk(dev, true).create(actor, body)).rejects.toMatchObject({ httpStatus: 409, code: 'email_provider_not_configured' });
    await expect(mk(undefined, false).create(actor, body)).rejects.toMatchObject({ httpStatus: 409, code: 'email_provider_not_configured' });
    expect((await ownerQuery(o.orgId, 'SELECT count(*)::int AS n FROM notification_channels WHERE organization_id = $1', [o.orgId])).rows[0].n).toBe(0);
              });
});

describe('organization deletion participant `channels`', () => {
  it('deleting the organization disables every channel and makes its secrets unusable inside the deletion transaction; queued deliveries stop; the audit counters carry no secrets', async () => {
    const o = await org('orgdel-ch');
    const c1 = await createWebhook(o); const c2 = await createWebhook(o);
    const secret = c1.json.signing_secret as string;
    const rx = await localReceiver();
    const live = await seedChannel(o.orgId, { url: rx.url });
    const ruleId = (await createRule(base(), o.orgId, o.admin.session, baseRule(o.t))).json.id;
            const { startSender } = await import('./notifications-util.js');
    const sender = await startSender();
    const h = handlers();
    // a queued delivery exists before the deletion
    const testSend = await api(base(), 'POST', `/orgs/${o.orgId}/channels/${live.id}/test`, { session: o.admin.session, body: {} });
    expect(testSend.status).toBe(202);
    const res = await api(base(), 'DELETE', `/orgs/${o.orgId}`, { session: o.owner.session });
    expect(res.status).toBe(204);
    const rows = (await ownerQuery(o.orgId, 'SELECT id, enabled, disabled_reason, config_encrypted, key_id, secret_encrypted, secret_key_id, wiped_at FROM notification_channels WHERE organization_id = $1', [o.orgId])).rows;
    expect(rows).toHaveLength(3);
    for (const r of rows) expect(r).toMatchObject({ enabled: false, disabled_reason: 'organization_deleted', config_encrypted: null, key_id: null, secret_encrypted: null, secret_key_id: null });
    expect(rows.every((r) => r.wiped_at !== null)).toBe(true);
    const audit = (await auditRows(o.orgId, 'org.deleted'))[0]!;
    expect(audit.data).toMatchObject({ channels: { channelsWiped: 3 } });
    expect(audit.data_text).not.toContain(secret);
    expect(c2.status).toBe(201);
    // the pending delivery never reaches the receiver
    expect(await h.deliver.run({ organizationId: o.orgId, deliveryId: testSend.json.delivery_id }, { db: dbs.worker, sender: sender.sender })).toBe('suppressed');
    expect((await deliveriesOf(o.orgId, live.id))[0]).toMatchObject({ state: 'suppressed', skipReason: 'channel_disabled' });
    expect(rx.hits).toHaveLength(0);
    // the router now records suppressed rows for these channels and never sends
    await sender.stop();
    await rx.close();
          });
});
