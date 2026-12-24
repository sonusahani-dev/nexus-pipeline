import { Inject, Injectable } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { schema, withTenant, type Db } from '@nexus/database';
import { canManageMember, type Role } from '@nexus/shared';
import { DB_APP, ProblemException, auditRequestInfo, notFound, recordAudit, type AuthedRequest } from '../platform/index.js';
import { clearActivation, lockMembers } from './locks.js';

const { organizationMembers: m, users } = schema;

const lastOwner = () => new ProblemException(409, 'last_owner', 'an organization must always keep at least one owner');
const forbidden = (why: string) => new ProblemException(403, 'forbidden', why);

@Injectable()
export class MembersService {
  constructor(@Inject(DB_APP) private readonly db: Db) {}

  async list(req: AuthedRequest) {
    const { organizationId, userId } = req.org!;
    return withTenant(this.db, organizationId, async (tx) => {
      const rows = await tx.select({ userId: users.id, email: users.email, name: users.name, role: m.role, joinedAt: m.createdAt })
        .from(m).innerJoin(users, eq(users.id, m.userId)).where(eq(m.organizationId, organizationId)).orderBy(m.createdAt, m.id);
      return { members: rows.map((r) => ({ ...r, joinedAt: r.joinedAt.toISOString() })) };
    }, { userId });
  }

  async changeRole(req: AuthedRequest, targetId: string, newRole: Role) {
    const { organizationId, userId } = req.org!;
    return withTenant(this.db, organizationId, async (tx) => {
      const locked = await lockMembers(tx, organizationId, [userId, targetId]);
      const actor = locked.byUser.get(userId);
      const target = locked.byUser.get(targetId);
      if (!actor) throw notFound(); // membership vanished since the guard ran
      if (!target) throw notFound();
      if (!canManageMember(actor.role, target.role, newRole)) throw forbidden('your role does not allow changing this member to that role');
      if (target.role === newRole) return { userId: targetId, role: newRole };
      if (target.role === 'owner' && locked.owners.length <= 1) throw lastOwner();
      await tx.update(m).set({ role: newRole }).where(and(eq(m.organizationId, organizationId), eq(m.userId, targetId)));
      await clearActivation(tx, organizationId, targetId);
      await recordAudit(tx, { organizationId, actorType: 'user', actorId: userId, action: 'member.role_changed', targetType: 'user', targetId, data: { from: target.role, to: newRole }, ...auditRequestInfo(req) });
      return { userId: targetId, role: newRole };
    }, { userId });
  }

  async remove(req: AuthedRequest, targetId: string): Promise<void> {
    const { organizationId, userId } = req.org!;
    await withTenant(this.db, organizationId, async (tx) => {
      const locked = await lockMembers(tx, organizationId, [userId, targetId]);
      const actor = locked.byUser.get(userId);
      const target = locked.byUser.get(targetId);
      if (!actor || !target) throw notFound();
      if (!canManageMember(actor.role, target.role)) throw forbidden('your role does not allow removing this member');
      if (target.role === 'owner' && locked.owners.length <= 1) throw lastOwner();
      await tx.delete(m).where(and(eq(m.organizationId, organizationId), eq(m.userId, targetId)));
      await clearActivation(tx, organizationId, targetId);
      await recordAudit(tx, { organizationId, actorType: 'user', actorId: userId, action: 'member.removed', targetType: 'user', targetId, data: { role: target.role }, ...auditRequestInfo(req) });
    }, { userId });
  }

  async leave(req: AuthedRequest): Promise<void> {
    const { organizationId, userId } = req.org!;
    await withTenant(this.db, organizationId, async (tx) => {
      const locked = await lockMembers(tx, organizationId, [userId]);
      const me = locked.byUser.get(userId);
      if (!me) throw notFound();
      if (me.role === 'owner' && locked.owners.length <= 1) throw lastOwner();
      await tx.delete(m).where(and(eq(m.organizationId, organizationId), eq(m.userId, userId)));
      await clearActivation(tx, organizationId, userId);
      await recordAudit(tx, { organizationId, actorType: 'user', actorId: userId, action: 'member.left', targetType: 'user', targetId: userId, data: { role: me.role }, ...auditRequestInfo(req) });
    }, { userId });
  }

  /** Target becomes owner and the caller becomes admin, atomically, under the owner-row lock. */
  async transferOwnership(req: AuthedRequest, targetId: string) {
    const { organizationId, userId } = req.org!;
    if (targetId === userId) throw new ProblemException(400, 'invalid_target', 'ownership cannot be transferred to yourself');
    return withTenant(this.db, organizationId, async (tx) => {
      const locked = await lockMembers(tx, organizationId, [userId, targetId]);
      const actor = locked.byUser.get(userId);
      const target = locked.byUser.get(targetId);
      if (!actor) throw notFound();
      if (actor.role !== 'owner') throw forbidden('only an owner can transfer ownership');
      if (!target) throw notFound();
      if (target.role === 'owner') throw new ProblemException(409, 'already_owner', 'the target is already an owner');
      await tx.update(m).set({ role: 'owner' }).where(and(eq(m.organizationId, organizationId), eq(m.userId, targetId)));
      await tx.update(m).set({ role: 'admin' }).where(and(eq(m.organizationId, organizationId), eq(m.userId, userId)));
      await recordAudit(tx, { organizationId, actorType: 'user', actorId: userId, action: 'org.ownership_transferred', targetType: 'user', targetId, data: { from: userId, to: targetId, previousTargetRole: target.role }, ...auditRequestInfo(req) });
      return { owner: targetId, previousOwner: userId, previousOwnerRole: 'admin' as const };
    }, { userId });
  }
}
