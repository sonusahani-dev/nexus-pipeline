import { sql } from 'drizzle-orm';
import { isUuid, withTenant, type Db } from '@nexus/database';
import { PoisonError, recordAudit } from '../../platform/index.js';
import { PURGE_STEPS, type PurgeStep } from './steps.js';

export const PURGE_BATCH_SIZE = 1000;
/** Wall-clock budget of one job. The queue expireInSeconds is 300; an unfinished purge simply continues in the next job (resumable by construction). */
export const PURGE_JOB_BUDGET_MS = 200_000;

export interface PurgeOptions {
  retentionDays: number;
  batchSize?: number;
  budgetMs?: number;
  /** Test seam: called after each committed batch (a throw simulates a crash between batches). */
  onBatch?: (table: string, deleted: number) => void | Promise<void>;
  now?: () => number;
}

export type PurgeOutcome =
  | { outcome: 'purged'; deleted: Record<string, number> }
  | { outcome: 'already_purged' }
  | { outcome: 'busy' }
  | { outcome: 'partial'; deleted: Record<string, number> };

const lockSql = (orgId: string) => sql`select pg_try_advisory_xact_lock(hashtext('nexus.purge-organization'), hashtext(${orgId})) as ok`;

/**
 * Purges ONE soft-deleted organization's data as the worker role under the tenant's RLS context. Re-validates the organization on every run:
 * it must exist, be soft-deleted, and be past the retention period, otherwise PoisonError (a live organization is never purged; the database
 * ALSO refuses the DELETEs through the restrictive policies of migration 0015). Every batch is its own short transaction (an advisory lock
 * keeps two workers off the same organization), so a crash loses at most one batch and the next run resumes where the data still is. The
 * organization row is stamped (`data_purged_at`) only after EVERY step reported an empty table, in the same transaction as the audit record.
 */
export async function purgeOrganization(db: Db, organizationId: string, opts: PurgeOptions): Promise<PurgeOutcome> {
  if (!isUuid(organizationId)) throw new PoisonError('purge-organization payload organizationId is not a UUID');
  if (!Number.isInteger(opts.retentionDays) || opts.retentionDays < 1) throw new PoisonError('purge-organization: invalid retention');
  const batch = opts.batchSize ?? PURGE_BATCH_SIZE;
  const now = opts.now ?? Date.now;
  const deadline = now() + (opts.budgetMs ?? PURGE_JOB_BUDGET_MS);

  // Tenant-bound definer function (0016): answers only for the organization that is the current tenant context.
  const state = await withTenant(db, organizationId, async (tx) => {
    const r = await tx.execute(sql`select deleted, purged, past_retention as past from public.org_purge_state(${organizationId}::uuid, ${opts.retentionDays}::int)`);
    return r.rows[0] as { deleted: boolean; purged: boolean; past: boolean } | undefined;
  });
  if (!state) throw new PoisonError('purge-organization: organization not found');
  if (!state.deleted) throw new PoisonError('purge-organization: organization is not deleted (a live organization is never purged)');
  if (state.purged) return { outcome: 'already_purged' };
  if (!state.past) throw new PoisonError('purge-organization: retention period has not elapsed');

  const deleted: Record<string, number> = {};
  for (const step of PURGE_STEPS) {
    deleted[step.table] = 0;
    for (;;) {
      if (now() >= deadline) return { outcome: 'partial', deleted };
      const n = await deleteBatch(db, organizationId, step, batch);
      if (n === null) return { outcome: 'busy' };
      deleted[step.table]! += n;
      if (n > 0) await opts.onBatch?.(step.table, n);
      if (n < batch) break;
    }
  }

  // Everything is gone: stamp the tombstone and audit it atomically. The restrictive UPDATE policy only passes for a soft-deleted organization.
  return withTenant(db, organizationId, async (tx): Promise<PurgeOutcome> => {
    const locked = await tx.execute(lockSql(organizationId));
    if (!(locked.rows[0] as { ok: boolean }).ok) return { outcome: 'busy' };
    const stamped = await tx.execute(sql`select public.stamp_org_purged(${organizationId}::uuid) as ok`);
    if (!(stamped.rows[0] as { ok: boolean }).ok) throw new PoisonError('purge-organization: organization could not be stamped (not deleted or already purged)');
    await recordAudit(tx, { organizationId, actorType: 'system', action: 'org.data_purged', targetType: 'organization', targetId: organizationId, data: { retentionDays: opts.retentionDays, deleted } });
    return { outcome: 'purged', deleted };
  });
}

/** One batch in one transaction. null = another worker holds the organization. Table and column names are constants of steps.ts. */
async function deleteBatch(db: Db, organizationId: string, step: PurgeStep, batch: number): Promise<number | null> {
  const t = sql.raw(`public.${step.table}`);
  const pk = sql.raw(step.pk.join(', '));
  return withTenant(db, organizationId, async (tx) => {
    const locked = await tx.execute(lockSql(organizationId));
    if (!(locked.rows[0] as { ok: boolean }).ok) return null;
    const still = await tx.execute(sql`select public.org_deleted_in_context(${organizationId}::uuid) as deleted`);
    if (!(still.rows[0] as { deleted: boolean }).deleted) throw new PoisonError('purge-organization: organization is no longer deleted');
    const r = await tx.execute(sql`delete from ${t} where (${pk}) in (select ${pk} from ${t} where organization_id = ${organizationId}::uuid limit ${batch}::int)`);
    return r.rowCount ?? 0;
  });
}
