import { Injectable } from '@nestjs/common';
import { and, inArray, isNull } from 'drizzle-orm';
import { schema, type TenantTx } from '@nexus/database';

/**
 * Implementation of the rules module's CHANNEL_EXISTENCE port (rules/channel-existence.ts). Structural: the `rules` module may not be imported
 * from here (ADR-001 matrix), so the binding of the token to this class lives in `apps/api/src/notifications-api.module.ts`.
 * Runs INSIDE the caller's tenant transaction: RLS confines the lookup to the caller's organization, so a channel of another tenant is "missing".
 * Returns the ids that are NOT live channels of the caller's organization.
 */
@Injectable()
export class ChannelExistenceImpl {
  async exist(tx: TenantTx, ids: string[]): Promise<string[]> {
    if (ids.length === 0) return [];
    const C = schema.notificationChannels;
    const found = await tx.select({ id: C.id }).from(C).where(and(inArray(C.id, ids), isNull(C.deletedAt)));
    const have = new Set(found.map((r) => r.id));
    return ids.filter((i) => !have.has(i));
  }
}
