// Fixtures for the A3 correlation tests (task 3.11; not a test file). Unique tenant per rig; seeding goes through tenant-scoped transactions
// (FORCE RLS applies to the owner too); everything is read back as the runtime roles.
import { randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { schema, withTenant } from '@nexus/database';
import { uuidv7 } from '@nexus/shared';
import { dbs } from './helpers.js';
import { rig, seedIncident, type Rig, type SeedIncident } from './incidents-support.js';

export const hex32 = (): string => randomBytes(16).toString('hex');
export const ago = (ms: number, from: Date): Date => new Date(from.getTime() - ms);
export const MIN = 60_000;

export interface CRig extends Rig { svc: { payments: string; checkout: string; db: string; cache: string } }
/** A rig with the services payments (serviceId), checkout (serviceId2) plus db and cache. */
export async function crig(label = 'corr'): Promise<CRig> {
  const r = await rig(label);
  const db = uuidv7(); const cache = uuidv7();
  await withTenant(dbs.owner, r.orgId, (tx) => tx.insert(schema.services).values([
    { id: db, organizationId: r.orgId, projectId: r.projectId, name: 'db' }, { id: cache, organizationId: r.orgId, projectId: r.projectId, name: 'cache' },
  ]));
  return { ...r, svc: { payments: r.serviceId, checkout: r.serviceId2, db, cache } };
}

/** Another project with a production environment and one service in the same organization. */
export async function otherProject(r: Rig): Promise<{ projectId: string; envId: string; serviceId: string }> {
  const projectId = uuidv7(); const envId = uuidv7(); const serviceId = uuidv7();
  await withTenant(dbs.owner, r.orgId, async (tx) => {
    await tx.insert(schema.projects).values({ id: projectId, organizationId: r.orgId, name: 'p2', slug: `p2-${projectId.slice(-6)}` });
    await tx.insert(schema.environments).values({ id: envId, organizationId: r.orgId, projectId, name: 'production' });
    await tx.insert(schema.services).values({ id: serviceId, organizationId: r.orgId, projectId, name: 'other' });
  });
  return { projectId, envId, serviceId };
}

export interface GroupOpts { serviceId?: string; environmentId?: string; projectId?: string; lastSeenAt?: Date; firstSeenAt?: Date; type?: string }
export async function group(r: Rig, o: GroupOpts = {}): Promise<string> {
  const id = uuidv7();
  const first = o.firstSeenAt ?? new Date();
  await withTenant(dbs.worker, r.orgId, (tx) => tx.insert(schema.errorGroups).values({
    id, organizationId: r.orgId, projectId: o.projectId ?? r.projectId, environmentId: o.environmentId ?? r.envId, serviceId: o.serviceId ?? r.serviceId, fingerprint: id.replace(/-/g, ''), fpVersion: 'v1',
    type: o.type ?? 'TimeoutError', title: 'boom', firstSeenAt: first, lastSeenAt: o.lastSeenAt ?? first, occurrenceCount: 1,
  }));
  return id;
}

export interface EvOpts { at: Date; trace?: string | null; serviceId?: string; environmentId?: string; projectId?: string }
/** Inserts error events of one group (worker role, tenant context); returns the event ids in input order. */
export async function events(r: Rig, groupId: string, list: EvOpts[]): Promise<string[]> {
  const ids = list.map(() => uuidv7());
  await withTenant(dbs.worker, r.orgId, (tx) => tx.insert(schema.errorEvents).values(list.map((e, i) => ({
    id: uuidv7(), organizationId: r.orgId, projectId: e.projectId ?? r.projectId, environmentId: e.environmentId ?? r.envId, serviceId: e.serviceId ?? r.serviceId, groupId, eventId: ids[i]!,
    ingestRequestId: uuidv7(), occurredAt: e.at, receivedAt: new Date(), severity: 'error', type: 'TimeoutError', message: 'boom', traceId: e.trace ?? null,
  }))));
  return ids;
}

export interface EdgeOpts { declared?: boolean; directed?: boolean; observed?: number; observedLastAt?: Date; status?: 'active' | 'dismissed' }
/** Inserts a service dependency row. Declared edges are directed; undirected rows keep the smaller uuid first (CHECKs). */
export async function edge(r: Rig, source: string, target: string, o: EdgeOpts = {}): Promise<string> {
  const id = uuidv7();
  const declared = o.declared ?? true;
  const directed = declared ? true : (o.directed ?? true);
  const [s, t] = directed || source < target ? [source, target] : [target, source];
  const observed = o.observed ?? 0;
  const last = o.observedLastAt ?? new Date();
  const dismissed = o.status === 'dismissed';
  await withTenant(dbs.owner, r.orgId, (tx) => tx.execute(sql`
    INSERT INTO service_dependencies (id, organization_id, project_id, source_service_id, target_service_id, directed, declared, declared_by, declared_at, observed_count,
      observed_first_at, observed_last_at, observed_via, status, dismissed_by, dismissed_at)
    VALUES (${id}, ${r.orgId}, ${r.projectId}, ${s}, ${t}, ${directed}, ${declared}, ${declared ? uuidv7() : null}, ${declared ? new Date() : null}, ${observed},
      ${observed > 0 ? last : null}, ${observed > 0 ? last : null}, ${observed > 0 ? (directed ? 'peer_service_attr' : 'trace_cooccurrence') : null}, ${o.status ?? 'active'},
      ${dismissed ? uuidv7() : null}, ${dismissed ? new Date() : null})`));
  return id;
}

/** An open incident (owner fixture). `at` sets opened_at and last_signal_at. */
export const openIncident = (r: Rig, o: SeedIncident & { at?: Date } = {}): Promise<string> => seedIncident(r, { ...o, ...(o.at ? { openedAt: o.at } : {}) });

/** An ACTIVE rule_fired link of a group to an incident (owner fixture; what the engine writes for the firing's subject). */
export async function linkGroup(r: Rig, incidentId: string, groupId: string, removed = false): Promise<string> {
  const id = uuidv7();
  await withTenant(dbs.owner, r.orgId, (tx) => tx.insert(schema.incidentLinks).values({
    id, organizationId: r.orgId, incidentId, kind: 'error_group', refId: groupId, reason: 'rule_fired', correlator: 'rule', correlatorVersion: 1, evidence: { seeded: true }, addedByType: 'rule', addedById: uuidv7(),
    ...(removed ? { removedAt: new Date(), removedBy: uuidv7() } : {}),
  }));
  return id;
}

export const allLinks = (r: Rig, incidentId?: string) => withTenant(dbs.worker, r.orgId, (tx) => tx.select().from(schema.incidentLinks)
  .where(incidentId ? sql`${schema.incidentLinks.incidentId} = ${incidentId}` : sql`true`).orderBy(schema.incidentLinks.addedAt, schema.incidentLinks.id));
export const activeGroupLinks = async (r: Rig, groupId: string) => (await allLinks(r)).filter((l) => l.kind === 'error_group' && l.refId === groupId && l.removedAt === null);
