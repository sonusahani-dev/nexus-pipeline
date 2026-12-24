// Test utilities for the service dependency tests (task 3.10). Tenant tables are FORCE RLS even for the owner: seeding goes through tenant-scoped transactions.
import { randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { schema, withTenant } from '@nexus/database';
import { uuidv7 } from '@nexus/shared';
import { dbs, tenant } from './helpers.js';
import { ownerQuery } from './catalog-util.js';

export interface DepRig { orgId: string; projectId: string; environmentId: string; svc: Record<string, string>; groups: Record<string, string> }

/** A fresh tenant whose project has the named services (each with one error group so events can be inserted). */
export async function depRig(label: string, names: string[] = ['api', 'payments', 'db']): Promise<DepRig> {
  const t = await tenant(label);
  const rig: DepRig = { orgId: t.organizationId, projectId: t.projectId, environmentId: t.environmentId, svc: {}, groups: {} };
  for (const n of names) {
    const id = uuidv7();
    await ownerQuery(rig.orgId, 'INSERT INTO services (id, organization_id, project_id, name) VALUES ($1,$2,$3,$4)', [id, rig.orgId, rig.projectId, n]);
    rig.svc[n] = id;
    const gid = uuidv7();
    await withTenant(dbs.worker, rig.orgId, (tx) => tx.insert(schema.errorGroups).values({
      id: gid, organizationId: rig.orgId, projectId: rig.projectId, environmentId: rig.environmentId, serviceId: id, fingerprint: randomBytes(8).toString('hex'), fpVersion: 'v1',
      type: 'Error', title: 'boom', firstSeenAt: new Date(), lastSeenAt: new Date(), occurrenceCount: 1,
    }));
    rig.groups[n] = gid;
  }
  return rig;
}

export interface Ev { at: Date; trace?: string; peer?: string; attributes?: Record<string, unknown> }
export const hex = (n = 16) => randomBytes(n).toString('hex');
export const minutesAgo = (m: number, plusSeconds = 0) => new Date(Date.now() - m * 60_000 + plusSeconds * 1000);

/** Inserts error events for one service as the WORKER role under the tenant context. */
export async function addEvents(rig: DepRig, service: string, events: Ev[]): Promise<void> {
  if (events.length === 0) return;
  await withTenant(dbs.worker, rig.orgId, async (tx) => {
    for (let i = 0; i < events.length; i += 500) {
      const chunk = events.slice(i, i + 500);
      await tx.insert(schema.errorEvents).values(chunk.map((e) => ({
        id: uuidv7(), organizationId: rig.orgId, projectId: rig.projectId, environmentId: rig.environmentId, serviceId: rig.svc[service]!, groupId: rig.groups[service]!,
        eventId: uuidv7(), ingestRequestId: uuidv7(), occurredAt: e.at, receivedAt: new Date(), severity: 'error', type: 'Error', message: 'boom',
        traceId: e.trace ?? null, attributes: { ...(e.peer ? { 'peer.service': e.peer } : {}), ...(e.attributes ?? {}) },
      })));
    }
  });
}

export const edges = async (rig: { orgId: string; projectId: string }) =>
  (await ownerQuery(rig.orgId, 'SELECT * FROM service_dependencies WHERE project_id = $1 ORDER BY source_service_id, target_service_id, directed', [rig.projectId])).rows as Array<{
    id: string; source_service_id: string; target_service_id: string; directed: boolean; declared: boolean; observed_count: number; observed_last_at: Date | null; observed_first_at: Date | null;
    observed_via: string | null; evidence: Array<{ via: string; trace_id?: string; event_id?: string; at: string }>; status: string; dismissed_at: Date | null;
  }>;

export const setRow = (orgId: string, id: string, set: string, params: unknown[] = []) => ownerQuery(orgId, `UPDATE service_dependencies SET ${set} WHERE id = $1`, [id, ...params]);
export { sql };
