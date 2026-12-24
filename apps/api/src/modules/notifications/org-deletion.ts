import { Inject, Injectable, Optional, type OnModuleInit } from '@nestjs/common';
import { and, eq, isNull } from 'drizzle-orm';
import { schema } from '@nexus/database';
import { OrgDeletionRegistry, type OrgDeletionContext, type OrgDeletionParticipant } from '../platform/index.js';

/**
 * Notifications' part of organization deletion (FD-6, task 3.13; participant name `channels`; the lead adds it to REQUIRED_DELETION_PARTICIPANTS).
 * Inside the deletion transaction EVERY channel that is not wiped yet is disabled (`disabled_reason = organization_deleted`) and its ciphertext
 * and key references are NULLed through the column-level UPDATE grant nexus_app holds: the signing secret and the destination can no longer be
 * decrypted by anybody, whatever happens to the keys. The 0012 CHECK constraints make a wiped channel unusable by construction.
 * Deliveries that are still queued or retrying stop at their next job run (the deliver handler sees a disabled channel and marks them
 * `suppressed`). Rows stay for the purge job (task 3.17). Counters carry no names, URLs or secrets.
 */
@Injectable()
export class ChannelsOrgDeletion implements OrgDeletionParticipant, OnModuleInit {
  readonly name = 'channels';

  constructor(@Optional() @Inject(OrgDeletionRegistry) private readonly registry?: OrgDeletionRegistry) {}

  onModuleInit(): void { this.registry?.register(this); }

  async revoke(tx: Parameters<OrgDeletionParticipant['revoke']>[0], ctx: OrgDeletionContext): Promise<Record<string, number>> {
    const c = schema.notificationChannels;
    const rows = await tx.update(c).set({
      enabled: false, disabledReason: 'organization_deleted', configEncrypted: null, keyId: null, secretEncrypted: null, secretKeyId: null, wipedAt: ctx.now, updatedAt: ctx.now,
    }).where(and(eq(c.organizationId, ctx.organizationId), isNull(c.wipedAt))).returning({ id: c.id });
    return { channelsWiped: rows.length };
  }
}
