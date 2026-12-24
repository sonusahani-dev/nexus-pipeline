// Shared fixtures for the tenancy test files (not a test file itself).
import { and, desc, eq } from 'drizzle-orm';
import { schema, withTenant } from '@nexus/database';
import { uuidv7, type Role } from '@nexus/shared';
import { createSession, createUser, dbs, pools, tenant, type TestSession, type TestUser } from './helpers.js';

export type Actor = TestUser & { session: TestSession };

export async function newOrg(): Promise<string> { return (await tenant('tenancy')).organizationId; }

/** Org with a fixed cast: `boss` (a second owner so owner actions never hit last-owner protection), `victim` (viewer), and the `actor`. */
export async function world(role: Role) {
  const orgId = await newOrg();
  const boss = await actorIn(orgId, 'owner');
  const victim = await actorIn(orgId, 'viewer');
  const actor = await actorIn(orgId, role);
  return { orgId, boss, victim, actor };
}

export async function auditRows(orgId: string) {
  return withTenant(dbs.owner, orgId, (tx) => tx.select().from(schema.auditLogs).where(eq(schema.auditLogs.organizationId, orgId)).orderBy(desc(schema.auditLogs.occurredAt), desc(schema.auditLogs.id)));
}
export const auditActions = async (orgId: string) => (await auditRows(orgId)).map((r) => r.action);

export async function roleOf(orgId: string, userId: string): Promise<string | null> {
  const rows = await withTenant(dbs.owner, orgId, (tx) => tx.select({ role: schema.organizationMembers.role }).from(schema.organizationMembers).where(and(eq(schema.organizationMembers.organizationId, orgId), eq(schema.organizationMembers.userId, userId))));
  return rows[0]?.role ?? null;
}
export async function owners(orgId: string): Promise<string[]> {
  const rows = await withTenant(dbs.owner, orgId, (tx) => tx.select({ u: schema.organizationMembers.userId }).from(schema.organizationMembers).where(and(eq(schema.organizationMembers.organizationId, orgId), eq(schema.organizationMembers.role, 'owner'))));
  return rows.map((r) => r.u);
}
export async function lastOrg(sessionId: string): Promise<string | null> {
  const r = await pools.owner.query('SELECT last_org_id FROM user_sessions WHERE id = $1', [sessionId]);
  return r.rows[0]?.last_org_id ?? null;
}
export async function insertInvitation(orgId: string, invitedBy: string, email: string, role: string, o: { tokenHash?: Buffer; expiresAt?: Date } = {}): Promise<string> {
  const id = uuidv7();
  await withTenant(dbs.owner, orgId, (tx) => tx.insert(schema.invitations).values({ id, organizationId: orgId, email, role, tokenHash: o.tokenHash ?? Buffer.from(uuidv7().replace(/-/g, ''), 'hex'), invitedBy, expiresAt: o.expiresAt ?? new Date(Date.now() + 86400_000) }));
  return id;
}

/** helpers.addMember inserts through the owner pool WITHOUT tenant context, which FORCE RLS rejects; this variant sets it. */
export async function addMember(orgId: string, userId: string, role: Role): Promise<void> {
  await withTenant(dbs.owner, orgId, (tx) => tx.insert(schema.organizationMembers).values({ id: uuidv7(), organizationId: orgId, userId, role }));
}
export async function actorIn(orgId: string, role: Role): Promise<Actor> {
  const u = await createUser();
  await addMember(orgId, u.id, role);
  return { ...u, session: await createSession(u.id) };
}
export { createSession, createUser };
