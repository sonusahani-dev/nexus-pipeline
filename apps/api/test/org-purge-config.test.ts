// Task 3.17: the purge is DISABLED unless explicitly configured (retention duration is a pending OWNER DECISION, 3.17a: there is no default),
// and nonsense configuration is rejected, never clamped.
import { afterAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { ORG_PURGE_ENV, ORG_PURGE_MAX_DAYS, ORG_PURGE_MIN_DAYS, resolveOrgPurgeConfig } from '../src/modules/tenancy/purge/config.js';
import { OrgPurgeSweeper, PurgeOrganizationHandler } from '../src/modules/tenancy/purge/jobs.js';
import { JobHandlerRegistry, type JobContext, type JobSender } from '../src/modules/platform/index.js';
import { dbs, pools } from './helpers.js';
import { orgCounts, seedFullOrg, softDelete } from './org-purge-support.js';
import { ownerQuery } from './catalog-util.js';

afterAll(async () => { await Promise.all(Object.values(pools).map((p) => p.end())); });
const env = (v?: string) => (v === undefined ? {} : { [ORG_PURGE_ENV]: v }) as NodeJS.ProcessEnv;

describe('configuration', () => {
  it('unset or blank = disabled (no default retention exists)', () => {
    for (const v of [undefined, '', '   ']) expect(resolveOrgPurgeConfig(env(v))).toEqual({ enabled: false });
  });
  it('accepts whole days within the floor and ceiling', () => {
    expect(resolveOrgPurgeConfig(env('7'))).toEqual({ enabled: true, retentionDays: 7 });
    expect(resolveOrgPurgeConfig(env(' 30 '))).toEqual({ enabled: true, retentionDays: 30 });
    expect(resolveOrgPurgeConfig(env(String(ORG_PURGE_MIN_DAYS)))).toEqual({ enabled: true, retentionDays: ORG_PURGE_MIN_DAYS });
    expect(resolveOrgPurgeConfig(env(String(ORG_PURGE_MAX_DAYS)))).toEqual({ enabled: true, retentionDays: ORG_PURGE_MAX_DAYS });
  });
  it.each(['0', '-1', '-30', '00', '0.5', '1.5', '7d', 'abc', '1e3', '0x10', 'NaN', 'Infinity', String(ORG_PURGE_MAX_DAYS + 1), '99999999999999999999'])('rejects nonsense %j (startup error, never clamped to a purge)', (v) => {
    expect(() => resolveOrgPurgeConfig(env(v))).toThrow(ORG_PURGE_ENV);
  });
});

describe('disabled by default: with no configuration nothing is ever purged', () => {
  const ctxOf = (sender: JobSender, db = dbs.worker): JobContext => ({ db, log: { warn() {}, log() {}, error() {} } as never, sender });

  it('the sweeper does not even query the database and enqueues nothing', async () => {
    const sent: unknown[] = [];
    const sender: JobSender = { send: async (...a) => { sent.push(a); return 'x'; } };
    const trap = new Proxy({}, { get() { throw new Error('the disabled sweeper must not touch the database'); } }) as never;
    const sweeper = new OrgPurgeSweeper(new JobHandlerRegistry(), resolveOrgPurgeConfig(env()));
    expect(await sweeper.sweep({ db: trap, sender })).toBe(0);
    await sweeper.run({ db: trap, sender });
    expect(sent).toEqual([]);
  });

  it('a purge-organization job that reaches the handler is ignored: a deleted organization, 400 days old, keeps every row', async () => {
    const a = await seedFullOrg('disabled');
    await softDelete(a.orgId, 400);
    const before = await orgCounts(a.orgId);
    const handler = new PurgeOrganizationHandler(new JobHandlerRegistry(), resolveOrgPurgeConfig(env()));
    await handler.handle({ organizationId: a.orgId }, ctxOf({ send: async () => 'x' }));
    expect(await orgCounts(a.orgId)).toEqual(before);
    expect((await ownerQuery(a.orgId, 'select data_purged_at from organizations where id = $1', [a.orgId])).rows[0].data_purged_at).toBeNull();
    // and the finder, were it asked with a valid value, would list it: only the missing configuration protects it
    const listed = ((await dbs.worker.execute(sql`select organization_id from public.list_purgeable_organizations(30::int, 1000::int)`)).rows as Array<{ organization_id: string }>).map((r) => r.organization_id);
    expect(listed).toContain(a.orgId);
  });

  it('the worker composition resolves the configuration from the environment (disabled when unset)', () => {
    const prev = process.env[ORG_PURGE_ENV];
    delete process.env[ORG_PURGE_ENV];
    try { expect(resolveOrgPurgeConfig()).toEqual({ enabled: false }); } finally { if (prev !== undefined) process.env[ORG_PURGE_ENV] = prev; }
  });
});
