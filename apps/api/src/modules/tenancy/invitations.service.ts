import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import { schema, withTenant, type Db } from '@nexus/database';
import { ROLE_RANK, isRole, uuidv7, type Role } from '@nexus/shared';
import { CONFIG, DB_APP, ProblemException, auditRequestInfo, hashToken, newOpaqueToken, notFound, recordAudit, type AppConfig, type AuthedRequest } from '../platform/index.js';
import { INVITATION_NOTIFIER, type InvitationNotifier } from './notifier.js';
import { lockMembers } from './locks.js';
import { pgCode } from './http.js';

const { invitations: inv, organizationMembers: m, organizations: orgs, users } = schema;
const INVITE_TTL_MS = 7 * 24 * 3600_000;

/** Single uniform response for every unusable token (unknown, expired, revoked, already accepted): no oracle. */
const invalidInvitation = () => new ProblemException(410, 'invitation_invalid', 'this invitation is invalid or no longer available');

@Injectable()
export class InvitationsService {
  private readonly log = new Logger('InvitationsService');
  constructor(
    @Inject(DB_APP) private readonly db: Db,
    @Inject(CONFIG) private readonly config: AppConfig,
    @Inject(INVITATION_NOTIFIER) private readonly notifier: InvitationNotifier,
  ) {}

  async create(req: AuthedRequest, email: string, role: Role) {
    const { organizationId, userId } = req.org!;
    const token = newOpaqueToken();
    const id = uuidv7();
    const expiresAt = new Date(Date.now() + INVITE_TTL_MS);
    let orgName = '';
    try {
      await withTenant(this.db, organizationId, async (tx) => {
        const locked = await lockMembers(tx, organizationId, [userId]);
        const actor = locked.byUser.get(userId);
        if (!actor) throw notFound();
        if (ROLE_RANK[role] > ROLE_RANK[actor.role]) throw new ProblemException(403, 'forbidden', 'you cannot invite someone to a role above your own');
        const [org] = await tx.select({ name: orgs.name }).from(orgs).where(and(eq(orgs.id, organizationId), isNull(orgs.deletedAt))).for('share');
        if (!org) throw notFound();
        orgName = org.name;
        const existing = await tx.select({ id: m.id }).from(m).innerJoin(users, eq(users.id, m.userId)).where(and(eq(m.organizationId, organizationId), eq(users.email, email)));
        if (existing.length > 0) throw new ProblemException(409, 'already_member', 'this person is already a member of the organization');
        const revoked = await tx.update(inv).set({ revokedAt: new Date() })
          .where(and(eq(inv.organizationId, organizationId), eq(inv.email, email), isNull(inv.acceptedAt), isNull(inv.revokedAt))).returning({ id: inv.id });
        await tx.insert(inv).values({ id, organizationId, email, role, tokenHash: hashToken(token), invitedBy: userId, expiresAt });
        for (const r of revoked) await recordAudit(tx, { organizationId, actorType: 'user', actorId: userId, action: 'invitation.revoked', targetType: 'invitation', targetId: r.id, data: { email, reason: 'superseded' }, ...auditRequestInfo(req) });
        await recordAudit(tx, { organizationId, actorType: 'user', actorId: userId, action: 'invitation.created', targetType: 'invitation', targetId: id, data: { email, role, expiresAt: expiresAt.toISOString() }, ...auditRequestInfo(req) });
      }, { userId });
    } catch (e) {
      if (pgCode(e) === '23505') throw new ProblemException(409, 'invitation_conflict', 'another invitation for this email was created concurrently; retry');
      throw e;
    }
    try {
      await this.notifier.send({ email, token, acceptUrl: `${this.config.webOrigin}/invitations/accept?token=${encodeURIComponent(token)}`, organizationName: orgName, role, invitedByName: req.auth!.name, expiresAt });
    } catch (e) {
      this.log.error(`invitation delivery failed for invitation ${id}: ${(e as Error).message}`); // the invitation stays valid; re-inviting resends
    }
    return { id, email, role, expiresAt: expiresAt.toISOString(), status: 'pending' as const };
  }

  async list(req: AuthedRequest) {
    const { organizationId, userId } = req.org!;
    return withTenant(this.db, organizationId, async (tx) => {
      const rows = await tx.select({ id: inv.id, email: inv.email, role: inv.role, invitedBy: inv.invitedBy, createdAt: inv.createdAt, expiresAt: inv.expiresAt, acceptedAt: inv.acceptedAt, revokedAt: inv.revokedAt })
        .from(inv).where(eq(inv.organizationId, organizationId)).orderBy(desc(inv.createdAt), desc(inv.id)).limit(200);
      const now = Date.now();
      return {
        invitations: rows.map((r) => ({
          id: r.id, email: r.email, role: r.role, invitedBy: r.invitedBy, createdAt: r.createdAt.toISOString(), expiresAt: r.expiresAt.toISOString(),
          status: r.acceptedAt ? 'accepted' : r.revokedAt ? 'revoked' : r.expiresAt.getTime() <= now ? 'expired' : 'pending',
        })),
      };
    }, { userId });
  }

  async revoke(req: AuthedRequest, invitationId: string): Promise<void> {
    const { organizationId, userId } = req.org!;
    await withTenant(this.db, organizationId, async (tx) => {
      const rows = await tx.update(inv).set({ revokedAt: new Date() })
        .where(and(eq(inv.id, invitationId), eq(inv.organizationId, organizationId), isNull(inv.acceptedAt), isNull(inv.revokedAt))).returning({ email: inv.email });
      if (rows.length === 0) {
        const [exists] = await tx.select({ id: inv.id }).from(inv).where(and(eq(inv.id, invitationId), eq(inv.organizationId, organizationId)));
        if (!exists) throw notFound();
        throw new ProblemException(409, 'invitation_not_pending', 'the invitation was already accepted or revoked');
      }
      await recordAudit(tx, { organizationId, actorType: 'user', actorId: userId, action: 'invitation.revoked', targetType: 'invitation', targetId: invitationId, data: { email: rows[0]!.email, reason: 'revoked' }, ...auditRequestInfo(req) });
    }, { userId });
  }

  async accept(req: AuthedRequest, token: string): Promise<{ organizationId: string; role: Role }> {
    const auth = req.auth!;
    // Pre-tenant lookup through the SECURITY DEFINER function (the invitee is not a member yet).
    const res = await this.db.execute(sql`select * from auth_lookup_invitation(${hashToken(token)})`);
    const row = res.rows[0] as { invitation_id: string; organization_id: string; email: string; role: string; expires_at: Date; accepted_at: Date | null; revoked_at: Date | null } | undefined;
    if (!row || row.accepted_at || row.revoked_at || new Date(row.expires_at).getTime() <= Date.now() || !isRole(row.role) || row.role === 'owner') throw invalidInvitation();
    // The invitation is bound to an exact, VERIFIED email. A mismatch never reveals which address was invited.
    if (!auth.emailVerified || auth.email.toLowerCase() !== row.email) throw new ProblemException(403, 'forbidden', 'this invitation cannot be accepted by the current account');
    const role = row.role;
    const organizationId = row.organization_id;
    try {
      await withTenant(this.db, organizationId, async (tx) => {
        // FOR SHARE: a concurrent organization deletion (which updates this row) and this accept serialize; the loser sees the winner.
        const [org] = await tx.select({ id: orgs.id }).from(orgs).where(and(eq(orgs.id, organizationId), isNull(orgs.deletedAt))).for('share');
        if (!org) throw invalidInvitation();
        // Single use: only one concurrent accept can flip the row; the loser re-evaluates the predicate after the winner commits and gets 0 rows.
        const claimed = await tx.update(inv).set({ acceptedAt: new Date(), acceptedBy: auth.userId })
          .where(and(eq(inv.id, row.invitation_id), eq(inv.organizationId, organizationId), isNull(inv.acceptedAt), isNull(inv.revokedAt), sql`${inv.expiresAt} > now()`)).returning({ id: inv.id });
        if (claimed.length === 0) throw invalidInvitation();
        const [already] = await tx.select({ id: m.id }).from(m).where(and(eq(m.organizationId, organizationId), eq(m.userId, auth.userId)));
        if (already) throw new ProblemException(409, 'already_member', 'you are already a member of this organization');
        await tx.insert(m).values({ id: uuidv7(), organizationId, userId: auth.userId, role });
        await recordAudit(tx, { organizationId, actorType: 'user', actorId: auth.userId, action: 'invitation.accepted', targetType: 'invitation', targetId: row.invitation_id, data: { role }, ...auditRequestInfo(req) });
      }, { userId: auth.userId });
    } catch (e) {
      if (pgCode(e) === '23505') throw new ProblemException(409, 'already_member', 'you are already a member of this organization');
      throw e;
    }
    return { organizationId, role };
  }
}
