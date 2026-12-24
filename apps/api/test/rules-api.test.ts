// Rules management API (task 3.8): CRUD, validation matrix, environment targeting (FD-1), optimistic concurrency, soft delete, RBAC, isolation.
// Real HTTP (sessions, CSRF, RBAC), real PostgreSQL under RLS; the API runs as nexus_app.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool, loadEnv, makeDb, requireEnv, schema, withTenant } from '@nexus/database';
import { uuidv7 } from '@nexus/shared';
import { and, eq } from 'drizzle-orm';
import { api, bootApp, pools, type Booted } from './helpers.js';
import { actorIn, addEnvironment, addGroup, addProject, addService, auditRows, baseRule, count, createRule, ownerQuery, tenant } from './rules-util.js';

loadEnv();
let app: Booted;
const appPool = createPool(requireEnv('DATABASE_URL_APP'), { max: 2 });
beforeAll(async () => { app = await bootApp(); });
afterAll(async () => { await app.close(); await appPool.end(); await Promise.all(Object.values(pools).map((p) => p.end())); });

const P = (orgId: string) => `/orgs/${orgId}/rules`;

describe('create / get / list', () => {
  it('creates a rule (201) with environment_ids and state ok, writes one rule.created audit row naming the actor, and GET shows states per matching environment', async () => {
    const t = await tenant('rc1');
    const staging = await addEnvironment(t, t.projectId, 'staging');
    const admin = await actorIn(t.organizationId, 'admin');
    const r = await createRule(app.url, t.organizationId, admin.session, baseRule(t, { environment_ids: [staging], description: 'd' }));
    expect(r.status).toBe(201);
    expect(r.json).toMatchObject({ project_id: t.projectId, service_id: null, enabled: true, condition_type: 'error_count_threshold', params: { threshold: 5 }, params_version: 1, window_seconds: 300, eval_interval_seconds: 60, severity: 'high', correlation_scope: 'service', cooldown_seconds: 300, version: 1, environment_ids: [staging], state: 'ok', created_by: admin.id, actions: { open_incident: true } });
    const a = await auditRows(t.organizationId, 'rule.created');
    expect(a).toHaveLength(1);
    expect(a[0]).toMatchObject({ actor_id: admin.id, target_id: r.json.id, target_type: 'rule' });
    const g = await api(app.url, 'GET', `${P(t.organizationId)}/${r.json.id}`, { session: admin.session });
    expect(g.status).toBe(200);
    expect(g.json.environment_ids).toEqual([staging]);
    expect(g.json.states).toEqual([{ environment_id: staging, state: 'ok', last_evaluated_at: null, last_value: null, cooldown_until: null }]);
  });

  it('untargeted rule (absent or empty environment_ids) has an empty target set and states for every environment of the project', async () => {
    const t = await tenant('rc2');
    const staging = await addEnvironment(t, t.projectId, 'staging');
    const admin = await actorIn(t.organizationId, 'owner');
    const a = await createRule(app.url, t.organizationId, admin.session, baseRule(t));
    const b = await createRule(app.url, t.organizationId, admin.session, baseRule(t, { environment_ids: [] }));
    for (const r of [a, b]) {
      expect(r.status).toBe(201);
      expect(r.json.environment_ids).toEqual([]);
      const g = await api(app.url, 'GET', `${P(t.organizationId)}/${r.json.id}`, { session: admin.session });
      expect(g.json.states.map((s: any) => s.environment_id).sort()).toEqual([t.environmentId, staging].sort());
    }
  });

  it('GET states[] reflects rule_state rows written by the evaluator (seeded as owner)', async () => {
    const t = await tenant('rc3');
    const admin = await actorIn(t.organizationId, 'viewer');
    const owner = await actorIn(t.organizationId, 'admin');
    const r = await createRule(app.url, t.organizationId, owner.session, baseRule(t));
    const when = new Date('2026-11-18T10:00:00Z');
    await ownerQuery(t.organizationId, `INSERT INTO rule_state (organization_id, rule_id, environment_id, state, last_evaluated_at, last_value, cooldown_until) VALUES ($1,$2,$3,'firing',$4,7,$5)`, [t.organizationId, r.json.id, t.environmentId, when, new Date(when.getTime() + 300_000)]);
    const g = await api(app.url, 'GET', `${P(t.organizationId)}/${r.json.id}`, { session: admin.session });
    expect(g.json.states[0]).toMatchObject({ environment_id: t.environmentId, state: 'firing', last_value: 7, last_evaluated_at: when.toISOString() });
    const l = await api(app.url, 'GET', P(t.organizationId), { session: admin.session });
    expect(l.json.items[0]).toMatchObject({ state: 'firing' });
  });

  it('list: keyset pagination walks every rule once newest first; filters project_id, environment_id (applies-to), service_id, condition_type, enabled', async () => {
    const t = await tenant('rl1');
    const staging = await addEnvironment(t, t.projectId, 'staging');
    const other = await addProject(t, 'other');
    const svc = await addService(t, t.projectId);
    const admin = await actorIn(t.organizationId, 'admin');
    const ids: string[] = [];
    const mk = async (over: Record<string, unknown>, project = t.projectId) => { const r = await createRule(app.url, t.organizationId, admin.session, baseRule({ projectId: project }, over)); expect(r.status, JSON.stringify(r.json)).toBe(201); ids.unshift(r.json.id); return r.json.id as string; };
    const idUntargeted = await mk({});
    const idStaging = await mk({ environment_ids: [staging] });
    const idProd = await mk({ environment_ids: [t.environmentId] });
    const idSvc = await mk({ service_id: svc });
    const idNew = await mk({ condition_type: 'new_error_group', params: {}, window_seconds: undefined, eval_interval_seconds: undefined });
    const idOtherProject = await mk({}, other.projectId);
    const idDisabled = await mk({ enabled: false });
    const walked: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 10; i++) {
      const p: any = await api(app.url, 'GET', `${P(t.organizationId)}?limit=3${cursor ? `&cursor=${cursor}` : ''}`, { session: admin.session });
      expect(p.status).toBe(200);
      walked.push(...p.json.items.map((x: any) => x.id));
      cursor = p.json.next_cursor;
      if (!cursor) break;
    }
    expect(walked).toEqual(ids);
    const q = async (qs: string) => (await api(app.url, 'GET', `${P(t.organizationId)}?${qs}`, { session: admin.session })).json.items.map((x: any) => x.id).sort();
    expect(await q(`project_id=${other.projectId}`)).toEqual([idOtherProject]);
    expect(await q(`environment_id=${staging}`)).toEqual([idUntargeted, idStaging, idSvc, idNew, idDisabled].sort());
    expect(await q(`environment_id=${t.environmentId}`)).toEqual([idUntargeted, idProd, idSvc, idNew, idDisabled].sort());
    expect(await q(`environment_id=${other.environmentId}`)).toEqual([idOtherProject]);
    expect(await q(`service_id=${svc}`)).toEqual([idSvc]);
    expect(await q('condition_type=new_error_group')).toEqual([idNew]);
    expect(await q('enabled=false')).toEqual([idDisabled]);
    expect((await q('enabled=true')).length).toBe(6);
    for (const bad of ['limit=0', 'limit=101', 'limit=abc', 'cursor=garbage', 'enabled=maybe', 'project_id=nope', 'environment_id=x', 'condition_type=bogus', 'service_id=1']) {
      expect((await api(app.url, 'GET', `${P(t.organizationId)}?${bad}`, { session: admin.session })).status, bad).toBe(400);
    }
  });
});

describe('validation matrix', () => {
  it('invalid params per condition type are 422 invalid_params with errors[] naming each field', async () => {
    const t = await tenant('rv1');
    const admin = await actorIn(t.organizationId, 'admin');
    const before = await count(t.organizationId, 'rules');
    const cases: Array<[string, Record<string, unknown>, string[]]> = [
      ['threshold 0', { params: { threshold: 0 } }, ['params.threshold']],
      ['threshold too big', { params: { threshold: 100001 } }, ['params.threshold']],
      ['threshold float', { params: { threshold: 1.5 } }, ['params.threshold']],
      ['threshold missing', { params: {} }, ['params.threshold']],
      ['params not an object', { params: 5 }, ['params']],
      ['unknown param', { params: { threshold: 1, extra: 1 } }, ['params.extra']],
      ['bad min_severity', { params: { threshold: 1, min_severity: 'loud' } }, ['params.min_severity']],
      ['bad handled', { params: { threshold: 1, handled: 'yes' } }, ['params.handled']],
      ['bad group_id', { params: { threshold: 1, group_id: 'x' } }, ['params.group_id']],
      ['foreign group_id', { params: { threshold: 1, group_id: uuidv7() } }, ['params.group_id']],
      ['window missing', { window_seconds: undefined }, ['window_seconds']],
      ['interval missing', { eval_interval_seconds: undefined }, ['eval_interval_seconds']],
      ['interval below 30', { eval_interval_seconds: 10 }, ['eval_interval_seconds']],
      ['window below 30', { window_seconds: 29 }, ['window_seconds']],
      ['window above a day', { window_seconds: 86401 }, ['window_seconds']],
      ['window not a number', { window_seconds: '300' }, ['window_seconds']],
      ['both bad', { params: { threshold: 0 }, window_seconds: 1 }, ['params.threshold', 'window_seconds']],
    ];
    for (const [label, over, paths] of cases) {
      const r = await createRule(app.url, t.organizationId, admin.session, baseRule(t, over));
      expect(r.status, label).toBe(422);
      expect(r.json.code, label).toBe('invalid_params');
      expect(r.json.errors.map((e: any) => e.path).sort(), label).toEqual([...paths].sort());
    }
    // fast-path types: window and interval must be absent, params must be empty or valid
    for (const type of ['new_error_group', 'error_regression', 'deployment_failed']) {
      const withWindow = await createRule(app.url, t.organizationId, admin.session, baseRule(t, { condition_type: type, params: {}, window_seconds: 300 }));
      expect(withWindow.status, type).toBe(422);
      expect(withWindow.json.errors.map((e: any) => e.path)).toEqual(['window_seconds', 'eval_interval_seconds']);
      const extra = await createRule(app.url, t.organizationId, admin.session, baseRule(t, { condition_type: type, params: { x: 1 }, window_seconds: undefined, eval_interval_seconds: undefined }));
      expect(extra.status, type).toBe(422);
      expect(extra.json.errors[0].path).toBe('params.x');
    }
    const badNew = await createRule(app.url, t.organizationId, admin.session, baseRule(t, { condition_type: 'new_error_group', params: { min_severity: 'x' }, window_seconds: undefined, eval_interval_seconds: undefined }));
    expect(badNew.status).toBe(422);
    // metric_threshold
    for (const [label, params, path] of [
      ['no series', { aggregation: 'avg', operator: 'gt', threshold: 1, min_points: 1 }, 'params.series_name'],
      ['bad aggregation', { series_name: 's', aggregation: 'p99', operator: 'gt', threshold: 1, min_points: 1 }, 'params.aggregation'],
      ['bad operator', { series_name: 's', aggregation: 'avg', operator: 'eq', threshold: 1, min_points: 1 }, 'params.operator'],
      ['non finite threshold', { series_name: 's', aggregation: 'avg', operator: 'gt', threshold: '1', min_points: 1 }, 'params.threshold'],
      ['min_points 0', { series_name: 's', aggregation: 'avg', operator: 'gt', threshold: 1, min_points: 0 }, 'params.min_points'],
    ] as const) {
      const r = await createRule(app.url, t.organizationId, admin.session, baseRule(t, { condition_type: 'metric_threshold', params }));
      expect(r.status, label).toBe(422);
      expect(r.json.errors.map((e: any) => e.path)).toEqual([path]);
    }
    expect(await count(t.organizationId, 'rules')).toBe(before);
    expect(await auditRows(t.organizationId, 'rule.created')).toHaveLength(0);
  });

  it('body shape: unknown fields (organization_id and other tenant or server-owned fields), bad enums, bad actions and non-JSON are rejected before anything is written', async () => {
    const t = await tenant('rv2');
    const admin = await actorIn(t.organizationId, 'admin');
    const foreign = uuidv7();
    const bodies: Array<[string, Record<string, unknown>]> = [
      ['organization_id', baseRule(t, { organization_id: foreign })],
      ['organizationId', baseRule(t, { organizationId: foreign })],
      ['created_by', baseRule(t, { created_by: foreign })],
      ['version', baseRule(t, { version: 9 })],
      ['id', baseRule(t, { id: foreign })],
      ['state', baseRule(t, { state: 'firing' })],
      ['missing project_id', (() => { const b = baseRule(t); delete b.project_id; return b; })()],
      ['project_id not uuid', baseRule(t, { project_id: 'abc' })],
      ['empty name', baseRule(t, { name: '   ' })],
      ['name too long', baseRule(t, { name: 'x'.repeat(121) })],
      ['description too long', baseRule(t, { description: 'x'.repeat(1001) })],
      ['bad condition_type', baseRule(t, { condition_type: 'nope' })],
      ['bad severity', baseRule(t, { severity: 'urgent' })],
      ['bad scope', baseRule(t, { correlation_scope: 'org' })],
      ['cooldown below 30', baseRule(t, { cooldown_seconds: 29 })],
      ['cooldown above 86400', baseRule(t, { cooldown_seconds: 86401 })],
      ['environment_ids not uuids', baseRule(t, { environment_ids: ['x'] })],
      ['too many environment_ids', baseRule(t, { environment_ids: Array.from({ length: 51 }, () => uuidv7()) })],
      ['actions unknown key', baseRule(t, { actions: { open_incident: true, page: true } })],
      ['actions missing', (() => { const b = baseRule(t); delete b.actions; return b; })()],
      ['notify more than 20 channels', baseRule(t, { actions: { open_incident: true, notify: { channel_ids: Array.from({ length: 21 }, () => uuidv7()) } } })],
      ['empty body', {}],
    ];
    for (const [label, body] of bodies) {
      const r = await createRule(app.url, t.organizationId, admin.session, body);
      expect(r.status, label).toBe(400);
      expect(r.json.code, label).toBe('validation_failed');
    }
    const raw = await fetch(`${app.url}/api/v1${P(t.organizationId)}`, { method: 'POST', headers: { cookie: admin.session.cookie, 'x-nexus-csrf': admin.session.csrf, 'content-type': 'application/json' }, body: '{nope' });
    expect(raw.status).toBe(400);
    const text = await fetch(`${app.url}/api/v1${P(t.organizationId)}`, { method: 'POST', headers: { cookie: admin.session.cookie, 'x-nexus-csrf': admin.session.csrf, 'content-type': 'text/plain' }, body: 'x' });
    expect(text.status).toBe(415);
    expect(await count(t.organizationId, 'rules')).toBe(0);
  });

  it('actions: at least one effective action; any channel id is 422 unknown_channel while no channel port is bound (task 3.13 binds it)', async () => {
    const t = await tenant('rv3');
    const admin = await actorIn(t.organizationId, 'admin');
    for (const actions of [{}, { open_incident: false }, { notify: { channel_ids: [] } }, { open_incident: false, notify: { channel_ids: [] } }]) {
      const r = await createRule(app.url, t.organizationId, admin.session, baseRule(t, { actions }));
      expect(r.status, JSON.stringify(actions)).toBe(422);
      expect(r.json.errors[0].path).toBe('actions');
    }
    const ch = await createRule(app.url, t.organizationId, admin.session, baseRule(t, { actions: { open_incident: true, notify: { channel_ids: [uuidv7()] } } }));
    expect(ch.status).toBe(422);
    expect(ch.json.code).toBe('unknown_channel');
    expect(await count(t.organizationId, 'rules')).toBe(0);
  });

  it('group_id must be an error group of the rule project (and of a targeted environment)', async () => {
    const t = await tenant('rv4');
    const staging = await addEnvironment(t, t.projectId, 'staging');
    const other = await addProject(t, 'other');
    const admin = await actorIn(t.organizationId, 'admin');
    const svc = await addService(t, t.projectId);
    const gProd = await addGroup(t, { projectId: t.projectId, environmentId: t.environmentId, serviceId: svc });
    const otherSvc = await addService(t, other.projectId);
    const gOther = await addGroup(t, { projectId: other.projectId, environmentId: other.environmentId, serviceId: otherSvc });
    const ok = await createRule(app.url, t.organizationId, admin.session, baseRule(t, { params: { threshold: 3, group_id: gProd } }));
    expect(ok.status).toBe(201);
    for (const [label, over] of [['group of another project', { params: { threshold: 3, group_id: gOther } }], ['group outside the targeted environment', { params: { threshold: 3, group_id: gProd }, environment_ids: [staging] }]] as const) {
      const r = await createRule(app.url, t.organizationId, admin.session, baseRule(t, over));
      expect(r.status, label).toBe(422);
      expect(r.json.code).toBe('invalid_params');
      expect(r.json.errors[0].path).toBe('params.group_id');
    }
  });

  it('metric_threshold schema is accepted and stored (evaluator enabled since 3.16: no series means no data)', async () => {
    const t = await tenant('rv5');
    const admin = await actorIn(t.organizationId, 'admin');
    const params = { series_name: 'http.latency', aggregation: 'avg', operator: 'gt', threshold: 250.5, min_points: 3 };
    const r = await createRule(app.url, t.organizationId, admin.session, baseRule(t, { condition_type: 'metric_threshold', params }));
    expect(r.status).toBe(201);
    expect(r.json.params).toEqual(params);
    const test = await api(app.url, 'POST', `${P(t.organizationId)}/${r.json.id}/test`, { session: admin.session, body: {} });
    expect(test.status).toBe(200);
    expect(test.json.results).toHaveLength(1);
    expect(test.json.results[0]).toMatchObject({ would_fire: false, observed_value: null, reason: 'metric_no_data' });
  });
});

describe('uniqueness and limits', () => {
  it('name is unique per project case-insensitively (409 name_taken, also under a race), free in another project, freed by soft delete', async () => {
    const t = await tenant('ru1');
    const other = await addProject(t, 'other');
    const admin = await actorIn(t.organizationId, 'admin');
    const r1 = await createRule(app.url, t.organizationId, admin.session, baseRule(t, { name: 'High Errors' }));
    expect(r1.status).toBe(201);
    const dup = await createRule(app.url, t.organizationId, admin.session, baseRule(t, { name: 'high ERRORS' }));
    expect(dup.status).toBe(409);
    expect(dup.json.code).toBe('name_taken');
    expect((await createRule(app.url, t.organizationId, admin.session, baseRule({ projectId: other.projectId }, { name: 'High Errors' }))).status).toBe(201);
    const race = await Promise.all([1, 2, 3, 4].map(() => createRule(app.url, t.organizationId, admin.session, baseRule(t, { name: 'Racer' }))));
    expect(race.map((x) => x.status).sort()).toEqual([201, 409, 409, 409]);
    // failed creations left no audit rows and no rules behind
    expect(await auditRows(t.organizationId, 'rule.created')).toHaveLength(3);
    expect(await count(t.organizationId, 'rules')).toBe(3);
    // PATCH to a taken name
    const r3 = await createRule(app.url, t.organizationId, admin.session, baseRule(t, { name: 'Other' }));
    const clash = await api(app.url, 'PATCH', `${P(t.organizationId)}/${r3.json.id}`, { session: admin.session, body: { expected_version: 1, name: 'HIGH errors' } });
    expect(clash.status).toBe(409);
    expect(clash.json.code).toBe('name_taken');
    // soft delete frees the name
    expect((await api(app.url, 'DELETE', `${P(t.organizationId)}/${r1.json.id}`, { session: admin.session })).status).toBe(204);
    expect((await createRule(app.url, t.organizationId, admin.session, baseRule(t, { name: 'high errors' }))).status).toBe(201);
  });

  it('a project holds at most 100 live rules (409 rule_limit_reached); deleted rules do not count; another project is unaffected', async () => {
    const t = await tenant('ru2');
    const other = await addProject(t, 'other');
    const admin = await actorIn(t.organizationId, 'admin');
    await ownerQuery(
      t.organizationId,
      `INSERT INTO rules (id, organization_id, project_id, name, condition_type, params, severity, actions, created_by)
       SELECT gen_random_uuid(), $1, $2, 'bulk-' || g, 'new_error_group', '{}'::jsonb, 'low', '{"open_incident":true}'::jsonb, $3 FROM generate_series(1, 99) g`,
      [t.organizationId, t.projectId, admin.id],
    );
    const hundredth = await createRule(app.url, t.organizationId, admin.session, baseRule(t));
    expect(hundredth.status).toBe(201);
    const over = await createRule(app.url, t.organizationId, admin.session, baseRule(t));
    expect(over.status).toBe(409);
    expect(over.json.code).toBe('rule_limit_reached');
    expect((await createRule(app.url, t.organizationId, admin.session, baseRule({ projectId: other.projectId }))).status).toBe(201);
    expect((await api(app.url, 'DELETE', `${P(t.organizationId)}/${hundredth.json.id}`, { session: admin.session })).status).toBe(204);
    expect((await createRule(app.url, t.organizationId, admin.session, baseRule(t))).status).toBe(201);
    // concurrent creations cannot exceed the cap
    const race = await Promise.all([1, 2, 3, 4, 5].map(() => createRule(app.url, t.organizationId, admin.session, baseRule(t))));
    expect(race.every((x) => x.status === 409)).toBe(true);
    const live = await ownerQuery(t.organizationId, 'SELECT count(*)::int AS n FROM rules WHERE project_id = $1 AND deleted_at IS NULL', [t.projectId]);
    expect(live.rows[0].n).toBe(100);
  }, 120_000);
});

describe('environment and service targeting (FD-1)', () => {
  it('cross-project and cross-tenant environment ids and service ids are 404 on create and update, and NOTHING is written', async () => {
    const a = await tenant('rt-a');
    const b = await tenant('rt-b');
    const otherA = await addProject(a, 'other');
    const stagingA = await addEnvironment(a, a.projectId, 'staging');
    const svcA = await addService(a, a.projectId);
    const svcOtherProject = await addService(a, otherA.projectId);
    const svcB = await addService(b, b.projectId);
    const admin = await actorIn(a.organizationId, 'admin');
    const base = baseRule(a);
    const bads: Array<[string, Record<string, unknown>]> = [
      ['environment of another project', { environment_ids: [otherA.environmentId] }],
      ['environment of another tenant', { environment_ids: [b.environmentId] }],
      ['one good one foreign environment', { environment_ids: [stagingA, b.environmentId] }],
      ['unknown environment', { environment_ids: [uuidv7()] }],
      ['service of another project', { service_id: svcOtherProject }],
      ['service of another tenant', { service_id: svcB }],
      ['unknown service', { service_id: uuidv7() }],
      ['project of another tenant', { project_id: b.projectId }],
      ['unknown project', { project_id: uuidv7() }],
    ];
    for (const [label, over] of bads) {
      const r = await createRule(app.url, a.organizationId, admin.session, { ...base, name: `n-${label}`, ...over });
      expect(r.status, label).toBe(404);
      expect(r.json.code).toBe('not_found');
    }
    expect(await count(a.organizationId, 'rules')).toBe(0);
    expect(await count(a.organizationId, 'rule_environments')).toBe(0);
    expect(await auditRows(a.organizationId, 'rule.created')).toHaveLength(0);
    expect(await count(b.organizationId, 'rules')).toBe(0);
    // update path
    const good = await createRule(app.url, a.organizationId, admin.session, { ...base, environment_ids: [stagingA], service_id: svcA });
    expect(good.status).toBe(201);
    for (const [label, over] of bads.filter(([l]) => l.startsWith('environment') || l.startsWith('one good') || l.startsWith('service') || l.startsWith('unknown e') || l.startsWith('unknown s'))) {
      const r = await api(app.url, 'PATCH', `${P(a.organizationId)}/${good.json.id}`, { session: admin.session, body: { expected_version: 1, ...over } });
      expect(r.status, label).toBe(404);
    }
    const after = await api(app.url, 'GET', `${P(a.organizationId)}/${good.json.id}`, { session: admin.session });
    expect(after.json).toMatchObject({ version: 1, environment_ids: [stagingA], service_id: svcA });
    expect(await auditRows(a.organizationId, 'rule.updated')).toHaveLength(0);
  });

  it('PATCH environment_ids replaces the target set atomically (a failing replacement keeps the old set; empty list means all environments) and keeps firing history', async () => {
    const t = await tenant('rt2');
    const staging = await addEnvironment(t, t.projectId, 'staging');
    const dev = await addEnvironment(t, t.projectId, 'development');
    const admin = await actorIn(t.organizationId, 'admin');
    const r = await createRule(app.url, t.organizationId, admin.session, baseRule(t, { environment_ids: [staging] }));
    await ownerQuery(t.organizationId, `INSERT INTO rule_firings (id, organization_id, rule_id, environment_id, kind, dedup_key) VALUES ($1,$2,$3,$4,'fired','k1')`, [uuidv7(), t.organizationId, r.json.id, staging]);
    const bad = await api(app.url, 'PATCH', `${P(t.organizationId)}/${r.json.id}`, { session: admin.session, body: { expected_version: 1, environment_ids: [dev, uuidv7()] } });
    expect(bad.status).toBe(404);
    expect((await api(app.url, 'GET', `${P(t.organizationId)}/${r.json.id}`, { session: admin.session })).json).toMatchObject({ version: 1, environment_ids: [staging] });
    const swap = await api(app.url, 'PATCH', `${P(t.organizationId)}/${r.json.id}`, { session: admin.session, body: { expected_version: 1, environment_ids: [dev, t.environmentId] } });
    expect(swap.status).toBe(200);
    expect(swap.json.environment_ids).toEqual([dev, t.environmentId].sort());
    expect(swap.json.version).toBe(2);
    const all = await api(app.url, 'PATCH', `${P(t.organizationId)}/${r.json.id}`, { session: admin.session, body: { expected_version: 2, environment_ids: [] } });
    expect(all.json.environment_ids).toEqual([]);
    expect((await ownerQuery(t.organizationId, 'SELECT count(*)::int AS n FROM rule_environments WHERE rule_id = $1', [r.json.id])).rows[0].n).toBe(0);
    const f = await api(app.url, 'GET', `${P(t.organizationId)}/${r.json.id}/firings`, { session: admin.session });
    expect(f.json.items).toHaveLength(1);
  });
});

describe('update, concurrency, soft delete', () => {
  it('PATCH requires expected_version: missing is 400, stale is 409 version_conflict, success bumps the version; condition_type change is 422; project_id is not patchable', async () => {
    const t = await tenant('rp1');
    const admin = await actorIn(t.organizationId, 'admin');
    const r = await createRule(app.url, t.organizationId, admin.session, baseRule(t));
    const url = `${P(t.organizationId)}/${r.json.id}`;
    expect((await api(app.url, 'PATCH', url, { session: admin.session, body: { name: 'x' } })).status).toBe(400);
    expect((await api(app.url, 'PATCH', url, { session: admin.session, body: { expected_version: 1 } })).status).toBe(400);
    expect((await api(app.url, 'PATCH', url, { session: admin.session, body: { expected_version: 1, project_id: uuidv7() } })).status).toBe(400);
    expect((await api(app.url, 'PATCH', url, { session: admin.session, body: { expected_version: 1, organization_id: uuidv7() } })).status).toBe(400);
    const ok = await api(app.url, 'PATCH', url, { session: admin.session, body: { expected_version: 1, severity: 'low', cooldown_seconds: 600, params: { threshold: 9 }, window_seconds: 120 } });
    expect(ok.status).toBe(200);
    expect(ok.json).toMatchObject({ version: 2, severity: 'low', cooldown_seconds: 600, params: { threshold: 9 }, window_seconds: 120, eval_interval_seconds: 60, updated_by: admin.id });
    const stale = await api(app.url, 'PATCH', url, { session: admin.session, body: { expected_version: 1, severity: 'high' } });
    expect(stale.status).toBe(409);
    expect(stale.json.code).toBe('version_conflict');
    const type = await api(app.url, 'PATCH', url, { session: admin.session, body: { expected_version: 2, condition_type: 'new_error_group' } });
    expect(type.status).toBe(422);
    expect((await api(app.url, 'PATCH', url, { session: admin.session, body: { expected_version: 2, condition_type: 'error_count_threshold', name: 'same type ok' } })).status).toBe(200);
    // invalid merged params are 422 and change nothing
    const inv = await api(app.url, 'PATCH', url, { session: admin.session, body: { expected_version: 3, params: { threshold: 0 } } });
    expect(inv.status).toBe(422);
    expect(inv.json.code).toBe('invalid_params');
    expect((await api(app.url, 'GET', url, { session: admin.session })).json.version).toBe(3);
    const upd = await auditRows(t.organizationId, 'rule.updated');
    expect(upd).toHaveLength(2);
    expect(upd[0]!.data.changed.sort()).toEqual(['cooldown_seconds', 'params', 'severity', 'window_seconds']);
  });

  it('two concurrent PATCH requests with the same expected_version: exactly one wins, the other is 409 version_conflict (also for the environment set)', async () => {
    const t = await tenant('rp2');
    const staging = await addEnvironment(t, t.projectId, 'staging');
    const admin = await actorIn(t.organizationId, 'admin');
    for (let round = 0; round < 5; round++) {
      const r = await createRule(app.url, t.organizationId, admin.session, baseRule(t));
      const url = `${P(t.organizationId)}/${r.json.id}`;
      const res = await Promise.all([
        api(app.url, 'PATCH', url, { session: admin.session, body: { expected_version: 1, severity: 'low', environment_ids: [staging] } }),
        api(app.url, 'PATCH', url, { session: admin.session, body: { expected_version: 1, severity: 'critical', environment_ids: [t.environmentId] } }),
      ]);
      expect(res.map((x) => x.status).sort(), `round ${round}`).toEqual([200, 409]);
      const winner = res.find((x) => x.status === 200)!;
      const final = await api(app.url, 'GET', url, { session: admin.session });
      expect(final.json.version).toBe(2);
      expect(final.json.severity).toBe(winner.json.severity);
      expect(final.json.environment_ids).toEqual(winner.json.environment_ids);
      expect(res.find((x) => x.status === 409)!.json.code).toBe('version_conflict');
    }
  });

  it('enable/disable through PATCH is a distinct audit action (rule.enabled / rule.disabled); other fields write rule.updated; a no-op toggle writes nothing', async () => {
    const t = await tenant('rp3');
    const admin = await actorIn(t.organizationId, 'admin');
    const r = await createRule(app.url, t.organizationId, admin.session, baseRule(t));
    const url = `${P(t.organizationId)}/${r.json.id}`;
    expect((await api(app.url, 'PATCH', url, { session: admin.session, body: { expected_version: 1, enabled: false } })).json.enabled).toBe(false);
    expect((await api(app.url, 'PATCH', url, { session: admin.session, body: { expected_version: 2, enabled: false } })).status).toBe(200);
    expect((await api(app.url, 'PATCH', url, { session: admin.session, body: { expected_version: 3, enabled: true } })).json.enabled).toBe(true);
    expect((await api(app.url, 'PATCH', url, { session: admin.session, body: { expected_version: 4, name: 'renamed' } })).status).toBe(200);
    expect(await auditRows(t.organizationId, 'rule.disabled')).toHaveLength(1);
    expect(await auditRows(t.organizationId, 'rule.enabled')).toHaveLength(1);
    expect(await auditRows(t.organizationId, 'rule.updated')).toHaveLength(1);
  });

  it('PATCH with changed params while rule_state rows exist succeeds (rule_state is read-only for the API role; the evaluator owns it)', async () => {
    const t = await tenant('rp4');
    const admin = await actorIn(t.organizationId, 'admin');
    const r = await createRule(app.url, t.organizationId, admin.session, baseRule(t));
    await ownerQuery(t.organizationId, `INSERT INTO rule_state (organization_id, rule_id, environment_id, state) VALUES ($1,$2,$3,'firing')`, [t.organizationId, r.json.id, t.environmentId]);
    const p = await api(app.url, 'PATCH', `${P(t.organizationId)}/${r.json.id}`, { session: admin.session, body: { expected_version: 1, params: { threshold: 2 } } });
    expect(p.status).toBe(200);
  });

  it('DELETE is a soft delete (204): deleted_at set, enabled false, firings kept, GET/PATCH/DELETE/test/firings are 404 afterwards, list excludes it, one audit row', async () => {
    const t = await tenant('rd1');
    const admin = await actorIn(t.organizationId, 'admin');
    const r = await createRule(app.url, t.organizationId, admin.session, baseRule(t));
    await ownerQuery(t.organizationId, `INSERT INTO rule_firings (id, organization_id, rule_id, environment_id, kind, dedup_key) VALUES ($1,$2,$3,$4,'fired','k')`, [uuidv7(), t.organizationId, r.json.id, t.environmentId]);
    const url = `${P(t.organizationId)}/${r.json.id}`;
    const del = await api(app.url, 'DELETE', url, { session: admin.session });
    expect(del.status).toBe(204);
    const row = (await ownerQuery(t.organizationId, 'SELECT enabled, deleted_at, version FROM rules WHERE id = $1', [r.json.id])).rows[0];
    expect(row.enabled).toBe(false);
    expect(row.deleted_at).not.toBeNull();
    expect((await ownerQuery(t.organizationId, 'SELECT count(*)::int AS n FROM rule_firings WHERE rule_id = $1', [r.json.id])).rows[0].n).toBe(1);
    expect((await api(app.url, 'GET', url, { session: admin.session })).status).toBe(404);
    expect((await api(app.url, 'PATCH', url, { session: admin.session, body: { expected_version: row.version, name: 'x' } })).status).toBe(404);
    expect((await api(app.url, 'DELETE', url, { session: admin.session })).status).toBe(404);
    expect((await api(app.url, 'POST', `${url}/test`, { session: admin.session, body: {} })).status).toBe(404);
    expect((await api(app.url, 'GET', `${url}/firings`, { session: admin.session })).status).toBe(404);
    expect((await api(app.url, 'GET', P(t.organizationId), { session: admin.session })).json.items).toEqual([]);
    expect(await auditRows(t.organizationId, 'rule.deleted')).toHaveLength(1);
  });
});

describe('firings', () => {
  it('lists firings newest first with keyset pagination and the environment filter', async () => {
    const t = await tenant('rf1');
    const staging = await addEnvironment(t, t.projectId, 'staging');
    const viewer = await actorIn(t.organizationId, 'viewer');
    const admin = await actorIn(t.organizationId, 'admin');
    const r = await createRule(app.url, t.organizationId, admin.session, baseRule(t));
    const base = Date.parse('2026-11-18T09:00:00Z');
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const id = uuidv7();
      ids.unshift(id);
      await ownerQuery(
        t.organizationId,
        `INSERT INTO rule_firings (id, organization_id, rule_id, environment_id, kind, fired_at, window_start, window_end, observed_value, subject_type, dedup_key, details) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'error_group',$10,'{"a":1}')`,
        [id, t.organizationId, r.json.id, i % 2 ? staging : t.environmentId, i === 4 ? 'signal' : 'fired', new Date(base + i * 60_000), new Date(base + i * 60_000 - 300_000), new Date(base + i * 60_000), i + 0.5, `k${i}`],
      );
    }
    const walked: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 10; i++) {
      const p: any = await api(app.url, 'GET', `${P(t.organizationId)}/${r.json.id}/firings?limit=2${cursor ? `&cursor=${cursor}` : ''}`, { session: viewer.session });
      expect(p.status).toBe(200);
      walked.push(...p.json.items.map((x: any) => x.id));
      cursor = p.json.next_cursor;
      if (!cursor) break;
    }
    expect(walked).toEqual(ids);
    const one = await api(app.url, 'GET', `${P(t.organizationId)}/${r.json.id}/firings?limit=1`, { session: viewer.session });
    expect(one.json.items[0]).toMatchObject({ kind: 'signal', observed_value: 4.5, subject_type: 'error_group', incident_id: null, details: { a: 1 } });
    const onlyStaging = await api(app.url, 'GET', `${P(t.organizationId)}/${r.json.id}/firings?environment_id=${staging}`, { session: viewer.session });
    expect(onlyStaging.json.items).toHaveLength(2);
    expect(onlyStaging.json.items.every((x: any) => x.environment_id === staging)).toBe(true);
    expect((await api(app.url, 'GET', `${P(t.organizationId)}/${r.json.id}/firings?environment_id=bad`, { session: viewer.session })).status).toBe(400);
    expect((await api(app.url, 'GET', `${P(t.organizationId)}/${r.json.id}/firings?cursor=zzz`, { session: viewer.session })).status).toBe(400);
  });
});

describe('authorization, CSRF and tenant isolation', () => {
  it('viewer reads (200) but cannot manage (403); engineer reads but POST/PATCH/DELETE/test are 403; admin and owner manage; nothing is written by denied calls', async () => {
    const t = await tenant('ra1');
    const admin = await actorIn(t.organizationId, 'admin');
    const r = await createRule(app.url, t.organizationId, admin.session, baseRule(t));
    const url = `${P(t.organizationId)}/${r.json.id}`;
    for (const role of ['viewer', 'engineer'] as const) {
      const u = await actorIn(t.organizationId, role);
      expect((await api(app.url, 'GET', P(t.organizationId), { session: u.session })).status, role).toBe(200);
      expect((await api(app.url, 'GET', url, { session: u.session })).status, role).toBe(200);
      expect((await api(app.url, 'GET', `${url}/firings`, { session: u.session })).status, role).toBe(200);
      expect((await createRule(app.url, t.organizationId, u.session, baseRule(t))).status, role).toBe(403);
      expect((await api(app.url, 'PATCH', url, { session: u.session, body: { expected_version: 1, name: 'x' } })).status, role).toBe(403);
      expect((await api(app.url, 'DELETE', url, { session: u.session })).status, role).toBe(403);
      expect((await api(app.url, 'POST', `${url}/test`, { session: u.session, body: {} })).status, role).toBe(403);
    }
    const owner = await actorIn(t.organizationId, 'owner');
    expect((await createRule(app.url, t.organizationId, owner.session, baseRule(t))).status).toBe(201);
    expect(await count(t.organizationId, 'rules')).toBe(2);
    expect(await auditRows(t.organizationId, 'rule.updated')).toHaveLength(0);
    expect(await auditRows(t.organizationId, 'rule.deleted')).toHaveLength(0);
  });

  it('state-changing calls need the CSRF header (403 csrf_failed)', async () => {
    const t = await tenant('ra2');
    const admin = await actorIn(t.organizationId, 'admin');
    const r = await api(app.url, 'POST', P(t.organizationId), { session: admin.session, body: baseRule(t), csrf: false });
    expect(r.status).toBe(403);
    expect(r.json.code).toBe('csrf_failed');
    const bad = await api(app.url, 'POST', P(t.organizationId), { session: admin.session, body: baseRule(t), csrf: 'wrong' });
    expect(bad.status).toBe(403);
    expect(await count(t.organizationId, 'rules')).toBe(0);
  });

  it('tenant isolation: another organization never sees a rule; a rule id of org A under org B (own membership) is 404 on every route and nothing changes', async () => {
    const a = await tenant('ri-a');
    const b = await tenant('ri-b');
    const ua = await actorIn(a.organizationId, 'admin');
    const ub = await actorIn(b.organizationId, 'owner');
    const ra = await createRule(app.url, a.organizationId, ua.session, baseRule(a, { name: 'secret-rule-a' }));
    await createRule(app.url, b.organizationId, ub.session, baseRule(b, { name: 'rule-b' }));
    const crossUrl = `${P(b.organizationId)}/${ra.json.id}`;
    expect((await api(app.url, 'GET', crossUrl, { session: ub.session })).status).toBe(404);
    expect((await api(app.url, 'PATCH', crossUrl, { session: ub.session, body: { expected_version: 1, name: 'pwned' } })).status).toBe(404);
    expect((await api(app.url, 'DELETE', crossUrl, { session: ub.session })).status).toBe(404);
    expect((await api(app.url, 'POST', `${crossUrl}/test`, { session: ub.session, body: {} })).status).toBe(404);
    expect((await api(app.url, 'GET', `${crossUrl}/firings`, { session: ub.session })).status).toBe(404);
    const lb = await api(app.url, 'GET', P(b.organizationId), { session: ub.session });
    expect(JSON.stringify(lb.json)).not.toContain('secret-rule-a');
    expect(lb.json.items).toHaveLength(1);
    // B's admin pointing at A's organization is a non-member: 404 (not 403)
    expect((await api(app.url, 'GET', P(a.organizationId), { session: ub.session })).status).toBe(404);
    expect((await createRule(app.url, a.organizationId, ub.session, baseRule(a))).status).toBe(404);
    const still = await ownerQuery(a.organizationId, 'SELECT name, version, deleted_at FROM rules WHERE id = $1', [ra.json.id]);
    expect(still.rows[0]).toMatchObject({ name: 'secret-rule-a', version: 1, deleted_at: null });
  });

  it('as nexus_app: tenant A context sees only A rules, cannot insert for B (RLS WITH CHECK), and cannot DELETE or write rule_state/rule_firings', async () => {
    const a = await tenant('rr-a');
    const b = await tenant('rr-b');
    const ua = await actorIn(a.organizationId, 'admin');
    const ub = await actorIn(b.organizationId, 'admin');
    const ra = await createRule(app.url, a.organizationId, ua.session, baseRule(a));
    const rb = await createRule(app.url, b.organizationId, ub.session, baseRule(b));
    const db = makeDb(appPool);
    const seen = await withTenant(db, a.organizationId, (tx) => tx.select({ id: schema.rules.id }).from(schema.rules));
    expect(seen.map((x) => x.id)).toEqual([ra.json.id]);
    expect(await withTenant(db, a.organizationId, (tx) => tx.select().from(schema.rules).where(eq(schema.rules.id, rb.json.id)))).toEqual([]);
    await expect(withTenant(db, a.organizationId, (tx) => tx.insert(schema.rules).values({ id: uuidv7(), organizationId: b.organizationId, projectId: b.projectId, name: 'x', conditionType: 'new_error_group', params: {}, severity: 'low', actions: { open_incident: true }, createdBy: ua.id }))).rejects.toThrow();
    const upd = await withTenant(db, a.organizationId, (tx) => tx.update(schema.rules).set({ name: 'hijack' }).where(and(eq(schema.rules.id, rb.json.id))).returning());
    expect(upd).toEqual([]);
    await expect(appPool.query('DELETE FROM rules')).rejects.toThrow();
    const c = await appPool.connect();
    try {
      await c.query('BEGIN');
      await c.query("select set_config('app.org_id', $1, true)", [a.organizationId]);
      await expect(c.query('INSERT INTO rule_state (organization_id, rule_id, environment_id) VALUES ($1,$2,$3)', [a.organizationId, ra.json.id, a.environmentId])).rejects.toThrow(/permission denied/);
      await c.query('ROLLBACK');
    } finally { c.release(); }
  });
});
