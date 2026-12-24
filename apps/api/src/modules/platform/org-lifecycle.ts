import { Injectable, Logger } from '@nestjs/common';
import type { TenantTx } from '@nexus/database';

export interface OrgDeletionContext {
  organizationId: string;
  /** The owner who requested the deletion (from the validated session, never from a request body). */
  actorUserId: string;
  now: Date;
}

/**
 * A module that holds organization-scoped credentials or live automation takes part in organization deletion (FD-6, task 3.0b).
 *
 * The tenancy module owns the delete request but may not import catalog, rules or notifications (ADR-001 matrix), so those modules
 * register a participant here (a platform port, like SESSION_RESOLVER). Contract:
 *  - `revoke` runs INSIDE the deletion transaction under the tenant context: it must make the organization's credentials
 *    unusable (API keys revoked, later rules disabled, channels' secrets made unusable) and return audit-safe counters (no secrets).
 *    A thrown error rolls the WHOLE deletion back (the organization is not half-deleted).
 *  - `afterCommit` runs after the transaction committed (cache invalidation). It must not throw to the caller; failures are
 *    logged and the documented cache TTL bounds the exposure.
 */
export interface OrgDeletionParticipant {
  readonly name: string;
  revoke(tx: TenantTx, ctx: OrgDeletionContext): Promise<Record<string, number>>;
  afterCommit?(ctx: OrgDeletionContext): void | Promise<void>;
}

@Injectable()
export class OrgDeletionRegistry {
  private readonly log = new Logger('OrgDeletion');
  private readonly participants = new Map<string, OrgDeletionParticipant>();

  /** A second registration under the same name is a wiring bug (it would silently drop a participant): it throws. Re-registering the very same object is a no-op. */
  register(p: OrgDeletionParticipant): void {
    const existing = this.participants.get(p.name);
    if (existing && existing !== p) throw new Error(`organization-deletion participant '${p.name}' is already registered`);
    this.participants.set(p.name, p);
  }

  /** Fail-closed composition check: organization deletion refuses to run when a module that must take part is not in the application graph. */
  assertRegistered(...names: string[]): void {
    const missing = names.filter((n) => !this.participants.has(n));
    if (missing.length > 0) throw new Error(`organization deletion cannot run: required participant(s) not registered: ${missing.join(', ')}`);
  }

  unregister(name: string): void {
    this.participants.delete(name);
  }

  names(): string[] {
    return [...this.participants.keys()];
  }

  /** Runs every participant in registration order inside the caller's transaction. Counters are namespaced by participant name. */
  async revokeAll(tx: TenantTx, ctx: OrgDeletionContext): Promise<Record<string, Record<string, number>>> {
    const out: Record<string, Record<string, number>> = {};
    for (const p of this.participants.values()) out[p.name] = await p.revoke(tx, ctx);
    return out;
  }

  /** After COMMIT. Never throws. */
  async afterCommit(ctx: OrgDeletionContext): Promise<void> {
    for (const p of this.participants.values()) {
      try { await p.afterCommit?.(ctx); } catch (e) { this.log.error(`post-commit step of '${p.name}' failed: ${(e as Error).message}`); }
    }
  }
}
