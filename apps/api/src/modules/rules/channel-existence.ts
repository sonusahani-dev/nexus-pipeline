import type { TenantTx } from '@nexus/database';

/**
 * Port for validating `actions.notify.channel_ids` on rule writes (plan A2.2). The `rules` module may not import `notifications`
 * (ADR-001 matrix), so the notifications module (task 3.13) binds an implementation to this token. It runs INSIDE the caller's
 * tenant transaction (RLS applies) and returns the ids that do NOT exist in the caller's organization.
 *
 * Until an implementation is bound, rules cannot reference any channel: a non-empty `channel_ids` is rejected with 422
 * `unknown_channel` (documented behaviour of task 3.8; there are no channels to reference before 3.13).
 */
export interface ChannelExistence {
  /** Returns the subset of `ids` that is not a channel of the caller's organization (empty array = all exist). */
  exist(tx: TenantTx, ids: string[]): Promise<string[]>;
}
export const CHANNEL_EXISTENCE = Symbol('CHANNEL_EXISTENCE');
