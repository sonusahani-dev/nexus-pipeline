import { and, eq, inArray, or } from 'drizzle-orm';
import { schema, type TenantTx } from '@nexus/database';
import { isRole, type Role } from '@nexus/shared';

export interface LockedMember { id: string; userId: string; role: Role }
export interface LockedSet { owners: LockedMember[]; byUser: Map<string, LockedMember> }

/**
 * LAST-OWNER PROTECTION primitive. Locks (SELECT ... FOR UPDATE, ordered by id so concurrent callers cannot deadlock) every owner
 * row of the organization plus the rows of the given users, and returns the state AS COMMITTED AFTER the lock was acquired
 * (READ COMMITTED re-evaluates rows changed by a concurrent transaction). Callers must base every decision on this result, not on
 * the role the guard read earlier. A second concurrent demotion of the other owner therefore sees the first one's outcome.
 */
export async function lockMembers(tx: TenantTx, organizationId: string, userIds: string[]): Promise<LockedSet> {
  const m = schema.organizationMembers;
  const rows = await tx.select({ id: m.id, userId: m.userId, role: m.role }).from(m)
    .where(and(eq(m.organizationId, organizationId), or(eq(m.role, 'owner'), inArray(m.userId, userIds))))
    .orderBy(m.id).for('update');
  const all = rows.filter((r): r is typeof r & { role: Role } => isRole(r.role));
  return { owners: all.filter((r) => r.role === 'owner'), byUser: new Map(all.map((r) => [r.userId, r])) };
}

/** Sessions' "last organization" is convenience only; clear it when the user loses access to that organization. */
export async function clearActivation(tx: TenantTx, organizationId: string, userId?: string): Promise<void> {
  const s = schema.userSessions;
  await tx.update(s).set({ lastOrgId: null }).where(userId ? and(eq(s.lastOrgId, organizationId), eq(s.userId, userId)) : eq(s.lastOrgId, organizationId));
}
