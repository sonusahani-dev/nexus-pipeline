import { Inject, Injectable } from '@nestjs/common';
import { and, eq, isNull } from 'drizzle-orm';
import { isUuid, schema, withUser, type Db } from '@nexus/database';
import { isRole } from '@nexus/shared';
import { DB_APP, type Membership, type MembershipResolver } from '../platform/index.js';

/**
 * Base implementation of the platform MembershipResolver port. Runs in USER context (app.user_id only): RLS exposes just the
 * caller's own membership rows, so a foreign organization id can never resolve (ADR-003). The result, never the URL, decides the tenant.
 */
@Injectable()
export class DbMembershipResolver implements MembershipResolver {
  constructor(@Inject(DB_APP) private readonly db: Db) {}

  async find(userId: string, organizationId: string): Promise<Membership | null> {
    if (!isUuid(userId) || !isUuid(organizationId)) return null;
    const rows = await withUser(this.db, userId, (tx) => tx.select({ role: schema.organizationMembers.role })
      .from(schema.organizationMembers)
      .innerJoin(schema.organizations, eq(schema.organizations.id, schema.organizationMembers.organizationId))
      .where(and(eq(schema.organizationMembers.organizationId, organizationId), eq(schema.organizationMembers.userId, userId), isNull(schema.organizations.deletedAt))));
    const role = rows[0]?.role;
    return isRole(role) ? { organizationId, userId, role } : null;
  }
}
