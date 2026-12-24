import { isUuid, withTenant, type Db } from '@nexus/database';
import { sql } from 'drizzle-orm';

/**
 * R-3.0b-2 / R-3.0b-4 (task 3.17): a job for a SOFT-DELETED organization must not process or create tenant data while the organization awaits
 * its purge. The worker runner asks this gate before invoking any handler (except purge-organization itself) and DRAINS the job (completes it
 * without running the handler) when the payload organization is soft-deleted. The read is the tenant-bound definer function org_deleted_in_context (0016: the worker
 * cannot read `organizations` directly, its member_read policy needs organization_members), so it can only ever answer for the payload organization; an
 * organization that does not exist (unknown id, tests with fabricated ids) is NOT skipped: the handlers' own tenant-row validation (PoisonError) stays the authority for that case.
 *
 * Deletion is permanent (there is no restore), so a "deleted" verdict is cached for the life of the process; a "live" verdict is cached for
 * `liveTtlMs` only, which bounds how long a freshly deleted organization's already queued jobs keep running.
 */
export class DeletedOrgGate {
  private readonly deleted = new Set<string>();
  private readonly live = new Map<string, number>();
  constructor(private readonly db: Db, private readonly liveTtlMs = 5_000, private readonly now: () => number = Date.now) {}

  async isSoftDeleted(organizationId: unknown): Promise<boolean> {
    if (!isUuid(organizationId)) return false;
    const id = organizationId.toLowerCase();
    if (this.deleted.has(id)) return true;
    const seen = this.live.get(id);
    if (seen !== undefined && this.now() - seen < this.liveTtlMs) return false;
    const isDeleted = await withTenant(this.db, id, async (tx) => {
      const r = await tx.execute(sql`select public.org_deleted_in_context(${id}::uuid) as deleted`);
      return (r.rows[0] as { deleted: boolean }).deleted === true;
    });
    if (isDeleted) { if (this.deleted.size >= 10_000) this.deleted.clear(); this.deleted.add(id); this.live.delete(id); return true; }
    if (this.live.size >= 10_000) this.live.clear();
    this.live.set(id, this.now());
    return false;
  }
}

export const jobOrganizationId = (data: unknown): unknown =>
  data && typeof data === 'object' ? (data as { organizationId?: unknown }).organizationId : undefined;
