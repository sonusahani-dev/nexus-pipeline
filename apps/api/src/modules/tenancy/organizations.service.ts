import { randomBytes } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import { schema, withTenant, withUser, type Db, type TenantTx } from '@nexus/database';
import { uuidv7, type Role } from '@nexus/shared';
import { DB_APP, OrgDeletionRegistry, ProblemException, auditRequestInfo, notFound, recordAudit, type AuthedRequest } from '../platform/index.js';
import { clearActivation, lockMembers } from './locks.js';

const { organizations: orgs, organizationMembers: members, userSessions: sessions, auditLogs, invitations } = schema;

export const slugify = (name: string): string => {
  const base = name.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/g, '');
  return `${base || 'org'}-${randomBytes(3).toString('hex')}`;
};

/** Modules whose credentials must be revoked on deletion (extended by tasks 3.8 rules and 3.13 channels when they land). */
const REQUIRED_DELETION_PARTICIPANTS = ['api_keys', 'rules', 'channels'];

const orgView = (o: { id: string; name: string; slug: string; createdAt: Date }, role: Role) => ({ id: o.id, name: o.name, slug: o.slug, role, createdAt: o.createdAt.toISOString() });

const CURSOR_TS = /^[0-9]{4}-[0-9]{2}-[0-9]{2}[ T][0-9:.]+(?:[+-][0-9]{2}(?::?[0-9]{2})?|Z)$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

@Injectable()
export class OrganizationsService {
  constructor(@Inject(DB_APP) private readonly db: Db, @Inject(OrgDeletionRegistry) private readonly deletion: OrgDeletionRegistry) {}

  async listMine(userId: string, sessionId: string) {
    return withUser(this.db, userId, async (tx) => {
      const rows = await tx.select({ id: orgs.id, name: orgs.name, slug: orgs.slug, createdAt: orgs.createdAt, role: members.role })
        .from(members).innerJoin(orgs, eq(orgs.id, members.organizationId))
        .where(and(eq(members.userId, userId), isNull(orgs.deletedAt))).orderBy(orgs.createdAt, orgs.id);
      const items = rows.map((r) => orgView(r, r.role as Role));
      const [s] = await tx.select({ lastOrgId: sessions.lastOrgId }).from(sessions).where(and(eq(sessions.id, sessionId), eq(sessions.userId, userId)));
      const last = s?.lastOrgId && items.some((o) => o.id === s.lastOrgId) ? s.lastOrgId : null;
      return { organizations: items, lastOrgId: last };
    });
  }

  async create(req: AuthedRequest, name: string) {
    const auth = req.auth!;
    if (!auth.emailVerified) throw new ProblemException(403, 'email_not_verified', 'verify your email address before creating an organization');
    const id = uuidv7();
    const slug = slugify(name);
    return withTenant(this.db, id, async (tx) => {
      const [o] = await tx.insert(orgs).values({ id, name, slug }).returning();
      await tx.insert(members).values({ id: uuidv7(), organizationId: id, userId: auth.userId, role: 'owner' });
      await recordAudit(tx, { organizationId: id, actorType: 'user', actorId: auth.userId, action: 'org.created', targetType: 'organization', targetId: id, data: { name, slug }, ...auditRequestInfo(req) });
      return orgView(o!, 'owner');
    }, { userId: auth.userId });
  }

  async get(req: AuthedRequest) {
    const { organizationId, userId, role } = req.org!;
    return withTenant(this.db, organizationId, async (tx) => {
      const [o] = await tx.select().from(orgs).where(and(eq(orgs.id, organizationId), isNull(orgs.deletedAt)));
      if (!o) throw notFound();
      return orgView(o, role);
    }, { userId });
  }

  async rename(req: AuthedRequest, name: string) {
    const { organizationId, userId, role } = req.org!;
    return withTenant(this.db, organizationId, async (tx) => {
      const [before] = await tx.select().from(orgs).where(and(eq(orgs.id, organizationId), isNull(orgs.deletedAt))).for('update');
      if (!before) throw notFound();
      const [o] = await tx.update(orgs).set({ name }).where(eq(orgs.id, organizationId)).returning();
      await recordAudit(tx, { organizationId, actorType: 'user', actorId: userId, action: 'org.updated', targetType: 'organization', targetId: organizationId, data: { from: before.name, to: name }, ...auditRequestInfo(req) });
      return orgView(o!, role);
    }, { userId });
  }

  /**
   * Organization deletion, part 1 of FD-6 (task 3.0b): IMMEDIATE access revocation and credential invalidation in ONE transaction.
   * Sets deleted_at, revokes every pending invitation, clears every session's active-organization pointer, lets each registered
   * module revoke its credentials (catalog: API keys; later rules and notification channels) and audits with secret-free counters.
   * Any failure rolls everything back, so an organization is never half-deleted. After COMMIT the participants drop their caches
   * (same instance: immediate; other instances: the documented API-key cache TTL). Data deletion is asynchronous and NOT part of this
   * request (purge-organization, task 3.17, retention duration pending owner decision FD-6).
   */
  async remove(req: AuthedRequest): Promise<void> {
    const { organizationId, userId } = req.org!;
    const ctx = { organizationId, actorUserId: userId, now: new Date() };
    this.deletion.assertRegistered(...REQUIRED_DELETION_PARTICIPANTS); // fail closed: never delete without revoking the API keys
    await withTenant(this.db, organizationId, async (tx) => {
      // The guard read the role earlier; re-check it under lock so a concurrently demoted owner cannot still delete.
      const locked = await lockMembers(tx, organizationId, [userId]);
      if (locked.byUser.get(userId)?.role !== 'owner') throw new ProblemException(403, 'forbidden', 'only an owner can delete the organization');
      const rows = await tx.update(orgs).set({ deletedAt: ctx.now }).where(and(eq(orgs.id, organizationId), isNull(orgs.deletedAt))).returning({ id: orgs.id });
      if (rows.length === 0) throw notFound();
      const revokedInvitations = await tx.update(invitations).set({ revokedAt: ctx.now })
        .where(and(eq(invitations.organizationId, organizationId), isNull(invitations.acceptedAt), isNull(invitations.revokedAt))).returning({ id: invitations.id });
      await clearActivation(tx, organizationId);
      const revoked = await this.deletion.revokeAll(tx, ctx);
      await recordAudit(tx, {
        organizationId, actorType: 'user', actorId: userId, action: 'org.deleted', targetType: 'organization', targetId: organizationId,
        data: { invitationsRevoked: revokedInvitations.length, ...revoked }, ...auditRequestInfo(req),
      });
    }, { userId });
    await this.deletion.afterCommit(ctx);
  }

  /** Stores the session's "last organization" (redirect convenience only, NEVER authorization). Membership was validated by OrgGuard. */
  async activate(userId: string, sessionId: string, organizationId: string): Promise<{ lastOrgId: string }> {
    await setLastOrg(this.db, userId, sessionId, organizationId);
    return { lastOrgId: organizationId };
  }

  async auditLogs(organizationId: string, userId: string, limit: number, cursor?: string) {
    let after: { ts: string; id: string } | undefined;
    if (cursor) {
      let decoded = '';
      try { decoded = Buffer.from(cursor, 'base64url').toString('utf8'); } catch { /* handled below */ }
      const [ts, id] = decoded.split('|');
      if (!ts || !id || !CURSOR_TS.test(ts) || !UUID.test(id)) throw new ProblemException(400, 'invalid_cursor', 'cursor is not valid');
      after = { ts, id };
    }
    return withTenant(this.db, organizationId, async (tx: TenantTx) => {
      const a = auditLogs;
      const rows = await tx.select({ id: a.id, occurredAt: a.occurredAt, occurredAtText: sql<string>`${a.occurredAt}::text`, actorType: a.actorType, actorId: a.actorId, action: a.action, targetType: a.targetType, targetId: a.targetId, requestId: a.requestId, data: a.data })
        .from(a)
        .where(and(eq(a.organizationId, organizationId), after ? sql`(${a.occurredAt}, ${a.id}) < (${after.ts}::timestamptz, ${after.id}::uuid)` : undefined))
        .orderBy(desc(a.occurredAt), desc(a.id)).limit(limit + 1);
      const page = rows.slice(0, limit);
      const last = page[page.length - 1];
      const nextCursor = rows.length > limit && last ? Buffer.from(`${last.occurredAtText}|${last.id}`).toString('base64url') : null;
      return { items: page.map(({ occurredAtText: _t, occurredAt, ...r }) => ({ ...r, occurredAt: occurredAt.toISOString() })), nextCursor };
    }, { userId });
  }
}

/** The single narrowly scoped write to user_sessions.last_org_id (grant: nexus_app UPDATE on user_sessions). */
async function setLastOrg(db: Db, userId: string, sessionId: string, organizationId: string): Promise<void> {
  await db.update(sessions).set({ lastOrgId: organizationId }).where(and(eq(sessions.id, sessionId), eq(sessions.userId, userId)));
}
