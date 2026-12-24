// Task 3.17: organization purge against real PostgreSQL as the runtime role nexus_worker (never the owner; the owner pool only seeds and counts, under
// tenant context, with FORCE RLS on). Covers: other tenants untouched, idempotent and resumable, a failing step never stamps the organization,
// refusals (live organization, retention not elapsed, unknown, malformed), the database-side guards, and queued jobs of deleted/purged tenants
// (R-3.0b-2, R-3.0b-4). Disabled-by-default and configuration validation live in org-purge-config.test.ts, table coverage in org-purge-coverage.test.ts.
import { afterAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { withTenant } from '@nexus/database';
import { uuidv7 } from '@nexus/shared';
import { purgeOrganization } from '../src/modules/tenancy/purge/purge.js';
import { PURGE_STEPS } from '../src/modules/tenancy/purge/steps.js';
import { OrgPurgeSweeper, PurgeOrganizationHandler } from '../src/modules/tenancy/purge/jobs.js';
import { JobHandlerRegistry, PoisonError, type JobContext, type JobHandler, type JobSender } from '../src/modules/platform/index.js';
import { JOB_QUEUES } from '../src/modules/platform/job-queues.js';
import { WorkerService } from '../src/worker.service.js';
import { runCorrelateErrorGroup } from '../src/modules/incidents/correlation/jobs.js';
import { ProcessRuleFiringHandler } from '../src/modules/incidents/process-rule-firing.handler.js';
import { processIngestRequest } from '../src/modules/telemetry/process-request.js';
import { ownerQuery } from './catalog-util.js';
import { dbs, pools } from './helpers.js';
import { handlers } from './notifications-util.js';
import { harness } from './rules-scheduler-util.js';
import { ZERO_EXCEPT_AUDIT, orgCounts, seedFullOrg, softDelete } from './org-purge-support.js';

afterAll(async () => { await Promise.all(Object.values(pools).map((p) => p.end())); });

const RETENTION = 7;
const orgRow = async (orgId: string) => (await ownerQuery(orgId, 'select deleted_at, data_purged_at, name, slug from organizations where id = $1', [orgId])).rows[0];
const spySender = () => { const sent: unknown[] = []; const sender: JobSender = { send: async (_tx, q, d) => { sent.push({ q: q.name, d }); return 'x'; } }; return { sent, sender }; };
const wctx = (sender: JobSender): JobContext => ({ db: dbs.worker, log: { warn() {}, log() {}, error() {} } as never, sender });
const isPoison = (e: unknown) => e instanceof PoisonError || (e as Error)?.name === 'PoisonError';
const chain = (e: unknown): string => { const out: string[] = []; for (let x = e as { message?: string; cause?: unknown } | undefined; x; x = x.cause as typeof x) out.push(String(x.message)); return out.join(' | '); };
const rejectsWith = async (p: Promise<unknown>, re: RegExp) => { let err: unknown; try { await p; } catch (e) { err = e; } expect(err, 'expected a rejection').toBeDefined(); expect(chain(err)).toMatch(re); };
const rejectsPoison = async (p: Promise<unknown>) => { let err: unknown; try { await p; } catch (e) { err = e; } expect(isPoison(err), String((err as Error)?.message)).toBe(true); };

describe('purge of one organization', () => {
  it('runs as nexus_worker, empties every tenant table of org A, leaves org B byte-for-byte untouched, keeps audit rows and a tombstone', async () => {
    const who = await withTenant(dbs.worker, uuidv7(), async (tx) => (await tx.execute(sql`select current_user as u, (select rolbypassrls from pg_roles where rolname = current_user) as bypass`)).rows[0] as { u: string; bypass: boolean });
    expect(who).toEqual({ u: 'nexus_worker', bypass: false });

    const a = await seedFullOrg('purge-a');
    const b = await seedFullOrg('purge-b');
    const beforeA = await orgCounts(a.orgId);
    const beforeB = await orgCounts(b.orgId);
    for (const s of PURGE_STEPS) expect(beforeA[s.table], `seed: ${s.table}`).toBeGreaterThan(0); // every step table has data to prove deletion
    await softDelete(a.orgId, RETENTION + 1);

    const r = await purgeOrganization(dbs.worker, a.orgId, { retentionDays: RETENTION });
    expect(r.outcome).toBe('purged');
    const afterA = await orgCounts(a.orgId);
    expect(ZERO_EXCEPT_AUDIT(afterA)).toEqual([]);
    expect(afterA.audit_logs).toBe(beforeA.audit_logs! + 1); // seed audit row preserved, plus org.data_purged
    expect(await orgCounts(b.orgId)).toEqual(beforeB);
    const row = await orgRow(a.orgId);
    expect(row.data_purged_at).not.toBeNull();
    expect(row.deleted_at).not.toBeNull();
    const audit = (await ownerQuery(a.orgId, `select actor_type, data from audit_logs where organization_id = $1 and action = 'org.data_purged'`, [a.orgId])).rows;
    expect(audit).toHaveLength(1);
    expect(audit[0].actor_type).toBe('system');
    expect(JSON.stringify(audit[0].data)).not.toMatch(/secret|token|password/i);
    expect((await orgRow(b.orgId)).data_purged_at).toBeNull();
  });

  it('is idempotent: a second and third run purge nothing and change nothing', async () => {
    const a = await seedFullOrg('purge-idem');
    await softDelete(a.orgId, RETENTION + 1);
    expect((await purgeOrganization(dbs.worker, a.orgId, { retentionDays: RETENTION })).outcome).toBe('purged');
    const counts = await orgCounts(a.orgId);
    const stamp = (await orgRow(a.orgId)).data_purged_at;
    for (let i = 0; i < 2; i++) expect(await purgeOrganization(dbs.worker, a.orgId, { retentionDays: RETENTION })).toEqual({ outcome: 'already_purged' });
    expect(await orgCounts(a.orgId)).toEqual(counts);
    expect((await orgRow(a.orgId)).data_purged_at).toEqual(stamp);
  });

  it('is resumable: a crash between batches leaves the organization unstamped, and the next run finishes (batch size 1, several rows per table)', async () => {
    const a = await seedFullOrg('purge-resume');
    await withTenant(dbs.owner, a.orgId, async (tx) => { // more than one row in a few tables so batches repeat
      for (let i = 0; i < 3; i++) await tx.execute(sql`insert into incident_comments (id, organization_id, incident_id, author_id, body) values (${uuidv7()}, ${a.orgId}, ${a.incidentId}, ${a.userId}, 'more')`);
    });
    await softDelete(a.orgId, RETENTION + 1);
    let batches = 0;
    await expect(purgeOrganization(dbs.worker, a.orgId, { retentionDays: RETENTION, batchSize: 1, onBatch: () => { if (++batches === 6) throw new Error('simulated kill'); } })).rejects.toThrow('simulated kill');
    const mid = await orgCounts(a.orgId);
    expect(Object.entries(mid).filter(([t, n]) => t !== 'audit_logs' && n > 0).length).toBeGreaterThan(0); // partially purged
    expect(Object.entries(mid).some(([t, n]) => t !== 'audit_logs' && n === 0)).toBe(true);
    const row = await orgRow(a.orgId);
    expect(row.data_purged_at).toBeNull(); // never stamped early
    expect(row.deleted_at).not.toBeNull();
    const done = await purgeOrganization(dbs.worker, a.orgId, { retentionDays: RETENTION, batchSize: 1 });
    expect(done.outcome).toBe('purged');
    expect(ZERO_EXCEPT_AUDIT(await orgCounts(a.orgId))).toEqual([]);
    expect((await orgRow(a.orgId)).data_purged_at).not.toBeNull();
  });

  it('a failing step retries (non-poison error through the handler), never stamps the organization early, and a later run succeeds', async () => {
    const a = await seedFullOrg('purge-fail');
    await softDelete(a.orgId, RETENTION + 1);
    const handler = new PurgeOrganizationHandler(new JobHandlerRegistry(), { enabled: true, retentionDays: RETENTION });
    const failAt = 'rules'; // a late step: everything before it is already gone
    let err: unknown;
    try { await handler.run(dbs.worker, a.orgId, { retentionDays: RETENTION, onBatch: (t) => { if (t === failAt) throw new Error('transient storage failure'); } }); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(Error);
    expect(isPoison(err)).toBe(false); // the queue retries it with backoff
    expect((await orgRow(a.orgId)).data_purged_at).toBeNull();
    expect((await orgCounts(a.orgId)).projects).toBeGreaterThan(0); // parents are deleted last: the catalog is still there
    const { sent, sender } = spySender();
    await handler.handle({ organizationId: a.orgId }, wctx(sender)); // the retry
    expect(ZERO_EXCEPT_AUDIT(await orgCounts(a.orgId))).toEqual([]);
    expect((await orgRow(a.orgId)).data_purged_at).not.toBeNull();
    expect(sent).toEqual([]);
  });

  it('a time budget stops the job early with a partial outcome; the next run continues', async () => {
    const a = await seedFullOrg('purge-budget');
    await softDelete(a.orgId, RETENTION + 1);
    let t = 0;
    const r = await purgeOrganization(dbs.worker, a.orgId, { retentionDays: RETENTION, budgetMs: 2, now: () => (t += 1) });
    expect(r.outcome).toBe('partial');
    expect((await orgRow(a.orgId)).data_purged_at).toBeNull();
    expect((await purgeOrganization(dbs.worker, a.orgId, { retentionDays: RETENTION })).outcome).toBe('purged');
  });
});

describe('refusals: a live or too-young organization is never purged', () => {
  it('live organization: PoisonError, data intact, and the DATABASE refuses the DELETEs for the worker anyway', async () => {
    const a = await seedFullOrg('purge-live');
    const before = await orgCounts(a.orgId);
    await rejectsPoison(purgeOrganization(dbs.worker, a.orgId, { retentionDays: RETENTION }));
    expect(await orgCounts(a.orgId)).toEqual(before);
    // Bypass the application check: raw DELETEs as the worker under the tenant's own context delete NOTHING while the organization is live.
    for (const s of PURGE_STEPS) {
      // service_dependencies keeps its pre-existing prune right for UNDECLARED edges (0008); the declared edge must survive
      const where = s.table === 'service_dependencies' ? sql`organization_id = ${a.orgId}::uuid and declared` : sql`organization_id = ${a.orgId}::uuid`;
      const n = await withTenant(dbs.worker, a.orgId, async (tx) => (await tx.execute(sql`delete from ${sql.raw(`public.${s.table}`)} where ${where}`)).rowCount ?? 0);
      expect(n, `live org delete on ${s.table}`).toBe(0);
    }
    const stamped = await withTenant(dbs.worker, a.orgId, async (tx) => (await tx.execute(sql`select public.stamp_org_purged(${a.orgId}::uuid) as ok`)).rows[0] as { ok: boolean });
    expect(stamped.ok).toBe(false);
    await rejectsWith(withTenant(dbs.worker, a.orgId, (tx) => tx.execute(sql`update organizations set data_purged_at = now() where id = ${a.orgId}::uuid`)), /permission denied/); // no direct stamp path
    expect(await orgCounts(a.orgId)).toEqual(before);
    expect((await orgRow(a.orgId)).data_purged_at).toBeNull();
  });

  it('retention not elapsed, unknown organization, malformed payloads: PoisonError and nothing deleted', async () => {
    const a = await seedFullOrg('purge-young');
    await softDelete(a.orgId, 2);
    const before = await orgCounts(a.orgId);
    await rejectsPoison(purgeOrganization(dbs.worker, a.orgId, { retentionDays: RETENTION }));
    await rejectsPoison(purgeOrganization(dbs.worker, uuidv7(), { retentionDays: RETENTION }));
    await rejectsPoison(purgeOrganization(dbs.worker, 'not-a-uuid', { retentionDays: RETENTION }));
    await rejectsPoison(purgeOrganization(dbs.worker, a.orgId, { retentionDays: 0 }));
    await rejectsPoison(purgeOrganization(dbs.worker, a.orgId, { retentionDays: -3 }));
    const handler = new PurgeOrganizationHandler(new JobHandlerRegistry(), { enabled: true, retentionDays: RETENTION });
    const ctx = wctx(spySender().sender);
    for (const bad of [null, {}, { organizationId: 5 }, { organizationId: 'x' }, { organizationId: a.orgId, extra: 1 }]) await rejectsPoison(handler.handle(bad, ctx));
    expect(await orgCounts(a.orgId)).toEqual(before);
  });

  it('database guards: the worker cannot delete audit rows, other tenants rows, or rename an organization; incident_events stay append-only for a live organization', async () => {
    const a = await seedFullOrg('purge-guard-a');
    const b = await seedFullOrg('purge-guard-b');
    await softDelete(a.orgId, RETENTION + 1);
    const bBefore = await orgCounts(b.orgId);
    // audit_logs: no DELETE privilege at all, even for a deleted organization
    await rejectsWith(withTenant(dbs.worker, a.orgId, (tx) => tx.execute(sql`delete from audit_logs where organization_id = ${a.orgId}::uuid`)), /permission denied/);
    // the tenant context of A cannot delete B's rows (B is live anyway, and RLS hides them)
    const cross = await withTenant(dbs.worker, a.orgId, async (tx) => (await tx.execute(sql`delete from rules where organization_id = ${b.orgId}::uuid`)).rowCount);
    expect(cross).toBe(0);
    await rejectsWith(withTenant(dbs.worker, a.orgId, (tx) => tx.execute(sql`update organizations set name = 'x' where id = ${a.orgId}::uuid`)), /permission denied/);
    // the tenant-bound definer functions answer ONLY for the current context: asking about another organization is false / empty
    const probe = await withTenant(dbs.worker, a.orgId, async (tx) => ({
      other: (await tx.execute(sql`select public.org_deleted_in_context(${b.orgId}::uuid) as v`)).rows[0],
      mine: (await tx.execute(sql`select public.org_deleted_in_context(${a.orgId}::uuid) as v`)).rows[0],
      state: (await tx.execute(sql`select * from public.org_purge_state(${b.orgId}::uuid, 7::int)`)).rows,
      stampOther: (await tx.execute(sql`select public.stamp_org_purged(${b.orgId}::uuid) as v`)).rows[0],
    }));
    expect(probe).toEqual({ other: { v: false }, mine: { v: true }, state: [], stampOther: { v: false } });
    await rejectsWith(withTenant(dbs.worker, a.orgId, (tx) => tx.execute(sql`select * from public.org_purge_state(${a.orgId}::uuid, 0::int)`)), /p_retention_days must be 1\.\.3650/);
    // no tenant context at all: nothing visible, nothing deleted
    const none = await dbs.worker.execute(sql`delete from rules`);
    expect(none.rowCount).toBe(0);
    // incident_events of a LIVE organization cannot be deleted even by the owner role (trigger); UPDATE is forbidden always
    await rejectsWith(ownerQuery(b.orgId, 'delete from incident_events where organization_id = $1', [b.orgId]), /append-only/);
    await rejectsWith(ownerQuery(a.orgId, 'update incident_events set kind = $2 where organization_id = $1', [a.orgId, 'x']), /append-only/);
    expect(await orgCounts(b.orgId)).toEqual(bBefore);
  });
});

describe('periodic finder', () => {
  it('lists only soft-deleted, unpurged organizations past the retention (ids only); rejects a floor violation', async () => {
    const old = await seedFullOrg('sweep-old'); const young = await seedFullOrg('sweep-young'); const live = await seedFullOrg('sweep-live'); const done = await seedFullOrg('sweep-done');
    await softDelete(old.orgId, 40); await softDelete(young.orgId, 5); await softDelete(done.orgId, 40);
    await purgeOrganization(dbs.worker, done.orgId, { retentionDays: 30 });
    const ids = async (days: number) => ((await dbs.worker.execute(sql`select organization_id from public.list_purgeable_organizations(${days}::int, 1000::int)`)).rows as Array<{ organization_id: string }>).map((r) => r.organization_id);
    const at30 = await ids(30);
    expect(at30).toContain(old.orgId);
    for (const x of [young, live, done]) expect(at30).not.toContain(x.orgId);
    expect(await ids(3)).toContain(young.orgId);
    for (const bad of [0, -1, 3651]) await rejectsWith(dbs.worker.execute(sql`select * from public.list_purgeable_organizations(${bad}::int, 10::int)`), /p_retention_days must be 1\.\.3650/);
    const sweeper = new OrgPurgeSweeper(new JobHandlerRegistry(), { enabled: true, retentionDays: 30 });
    const { sent, sender } = spySender();
    await sweeper.sweep({ db: dbs.worker, sender });
    const queued = sent.map((s) => (s as { d: { organizationId: string } }).d.organizationId);
    expect(queued).toContain(old.orgId);
    for (const x of [young, live, done]) expect(queued).not.toContain(x.orgId);
    expect(sent.every((s) => (s as { q: string }).q === JOB_QUEUES.purgeOrganization.name)).toBe(true);
  });
});

describe('queued jobs of deleted and purged tenants (R-3.0b-2, R-3.0b-4)', () => {
  const notRun = (name: string): JobHandler & { calls: number } => ({ queue: { ...JOB_QUEUES.evaluateRules, name }, calls: 0, async handle() { this.calls++; } });

  it('worker runner: a soft-deleted organization awaiting purge has its jobs DRAINED (handler not run, job completed); live tenants and the purge job itself still run', async () => {
    const del = await seedFullOrg('gate-del'); const live = await seedFullOrg('gate-live');
    await softDelete(del.orgId, 1);
    const ws = new WorkerService({} as never, new JobHandlerRegistry());
    const h = notRun('gate-test-queue');
    const ctx = wctx(spySender().sender);
    const run = (handler: JobHandler, orgId: string) => ws.runHandler(handler, ctx, [{ id: 'j1', data: { organizationId: orgId } } as never]);
    expect(await run(h, del.orgId)).toEqual([{ id: 'j1', status: 'completed' }]);
    expect(h.calls).toBe(0);
    expect(await run(h, live.orgId)).toEqual([{ id: 'j1', status: 'completed' }]);
    expect(h.calls).toBe(1);
    const purgeJob = { ...notRun(JOB_QUEUES.purgeOrganization.name), queue: JOB_QUEUES.purgeOrganization };
    await run(purgeJob, del.orgId);
    expect(purgeJob.calls).toBe(1);
    // the ingest consumer drains the same way (no telemetry service is even touched)
    const ingest = await ws.handle(dbs.worker, [{ id: 'i1', data: { requestId: uuidv7(), organizationId: del.orgId, receivedAt: new Date().toISOString() } } as never]);
    expect(ingest).toEqual([{ id: 'i1', status: 'completed' }]);
    // a payload without an organization (global job) or an unknown organization is not gated
    expect(await run(h, uuidv7())).toEqual([{ id: 'j1', status: 'completed' }]);
    expect(h.calls).toBe(2);
  });

  it('after the purge every real handler is a no-op or PoisonError for the purged tenant: nothing is resurrected, nothing is sent, no other tenant is touched', async () => {
    const a = await seedFullOrg('post-a');
    const other = await seedFullOrg('post-other');
    const otherBefore = await orgCounts(other.orgId);
    const ids = { delivery: uuidv7(), firing: uuidv7(), group: uuidv7(), request: uuidv7(), event: uuidv7() };
    await softDelete(a.orgId, RETENTION + 1);
    expect((await purgeOrganization(dbs.worker, a.orgId, { retentionDays: RETENTION })).outcome).toBe('purged');
    const afterPurge = await orgCounts(a.orgId);
    const { sent, sender } = spySender();
    const ctx = wctx(sender);
    const h = handlers();
    const o = a.orgId;
    const results = await Promise.allSettled([
      h.deliver.run({ organizationId: o, deliveryId: ids.delivery }, ctx),
      h.notify.run({ organizationId: o, firingId: ids.firing, ruleId: a.ruleId, incidentId: null, suppressed: false }, ctx),
      h.domain.run({ organizationId: o, incidentId: a.incidentId, incidentEventId: ids.event, kind: 'created', suppressed: false }, ctx),
      new ProcessRuleFiringHandler(new JobHandlerRegistry()).run({ organizationId: o, firingId: ids.firing }, ctx),
      runCorrelateErrorGroup(dbs.worker, { organizationId: o, groupId: ids.group }),
      processIngestRequest(dbs.worker, {} as never, { requestId: ids.request, organizationId: o, receivedAt: new Date().toISOString() }),
      harness().run(o, Date.now(), sender),
    ]);
    for (const r of results) {
      if (r.status === 'rejected') expect(isPoison(r.reason), String(r.reason)).toBe(true); // deterministic: dead-letter, never retried forever
    }
    expect(sent).toEqual([]); // no follow-up job, no delivery
    expect(await orgCounts(a.orgId)).toEqual(afterPurge); // nothing resurrected (incident_counters included)
    expect(await orgCounts(other.orgId)).toEqual(otherBefore);
  });
});
