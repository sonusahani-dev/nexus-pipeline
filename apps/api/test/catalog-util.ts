// Test utilities local to the catalog/errors workstream. Tenant tables use FORCE ROW LEVEL SECURITY even for the owner role,
// so direct owner-pool statements must run inside a transaction that sets app.org_id (exactly like production code does).
import type { Role } from '@nexus/shared';
import { uuidv7 } from '@nexus/shared';
import { createSession, createUser, pools, type TestSession, type TestUser } from './helpers.js';

/** Runs one statement as the owner role under tenant context `orgId` (RLS still applies, scoped to that org). */
export async function ownerQuery(orgId: string, text: string, params: unknown[] = []): Promise<{ rows: any[]; rowCount: number | null }> {
  const c = await pools.owner.connect();
  try {
    await c.query('BEGIN');
    await c.query("select set_config('app.org_id', $1, true)", [orgId]);
    const r = await c.query(text, params);
    await c.query('COMMIT');
    return { rows: r.rows, rowCount: r.rowCount };
  } catch (e) {
    await c.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    c.release();
  }
}

export async function addMember(orgId: string, userId: string, role: Role): Promise<void> {
  await ownerQuery(orgId, 'INSERT INTO organization_members (id, organization_id, user_id, role) VALUES ($1,$2,$3,$4)', [uuidv7(), orgId, userId, role]);
}

/** A verified user with a live session, member of `orgId` with `role`. */
export async function actorIn(orgId: string, role: Role): Promise<TestUser & { session: TestSession }> {
  const u = await createUser();
  await addMember(orgId, u.id, role);
  return { ...u, session: await createSession(u.id) };
}

export const auditRows = async (orgId: string, action?: string) =>
  (await ownerQuery(orgId, `SELECT action, actor_id, target_type, target_id, data::text AS data_text, data FROM audit_logs WHERE organization_id = $1 ${action ? 'AND action = $2' : ''} ORDER BY occurred_at, id`, action ? [orgId, action] : [orgId])).rows as Array<{ action: string; actor_id: string; target_type: string; target_id: string; data_text: string; data: any }>;
