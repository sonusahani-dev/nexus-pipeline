import { Inject, Injectable, Optional, type OnModuleInit } from '@nestjs/common';
import { and, eq, isNull } from 'drizzle-orm';
import { schema } from '@nexus/database';
import { OrgDeletionRegistry, type OrgDeletionContext, type OrgDeletionParticipant } from '../platform/index.js';

/**
 * Rules' part of organization deletion (FD-6, tasks 3.0b/3.8): every live rule of the organization is DISABLED in the deletion
 * transaction, so no rule can fire while the organization awaits purge (rows stay for the purge job, task 3.17). Rules are not deleted:
 * disabling is reversible bookkeeping, deletion is the purge's job. Counters carry no names or secrets.
 *
 * The registry is optional so the worker composition (which has no HTTP stack) still resolves.
 */
@Injectable()
export class RulesOrgDeletion implements OrgDeletionParticipant, OnModuleInit {
  readonly name = 'rules';

  constructor(@Optional() @Inject(OrgDeletionRegistry) private readonly registry?: OrgDeletionRegistry) {}

  onModuleInit(): void {
    this.registry?.register(this);
  }

  async revoke(tx: Parameters<OrgDeletionParticipant['revoke']>[0], ctx: OrgDeletionContext): Promise<Record<string, number>> {
    const r = schema.rules;
    const rows = await tx.update(r).set({ enabled: false, updatedAt: ctx.now }).where(and(eq(r.organizationId, ctx.organizationId), eq(r.enabled, true), isNull(r.deletedAt))).returning({ id: r.id });
    return { rulesDisabled: rows.length };
  }
}
