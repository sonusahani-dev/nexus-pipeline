import { randomBytes, randomUUID } from 'node:crypto';
import type { SQL } from 'drizzle-orm';
import { createPool, loadEnv, makeDb, requireEnv, schema, withTenant, type Db } from '../src/index.js';

loadEnv();

export const pools = {
  owner: createPool(requireEnv('DATABASE_URL_OWNER'), { max: 3 }),
  app: createPool(requireEnv('DATABASE_URL_APP'), { max: 5 }),
  worker: createPool(requireEnv('DATABASE_URL_WORKER'), { max: 5 }),
  maint: createPool(requireEnv('DATABASE_URL_MAINT'), { max: 3 }),
};
export const dbs = { owner: makeDb(pools.owner), app: makeDb(pools.app), worker: makeDb(pools.worker) };

export interface Tenant {
  orgId: string;
  projectId: string;
  environmentId: string;
  serviceId: string;
  apiKeyId: string;
  prefix: string;
}

/** Creates an isolated tenant (organization, project, environment, service, API key row) through the owner role under tenant context. */
export async function seedTenant(label = 't'): Promise<Tenant> {
  const t: Tenant = { orgId: randomUUID(), projectId: randomUUID(), environmentId: randomUUID(), serviceId: randomUUID(), apiKeyId: randomUUID(), prefix: `nxs_test_${randomBytes(6).toString('hex')}` };
  await withTenant(dbs.owner, t.orgId, async (tx) => {
    await tx.insert(schema.organizations).values({ id: t.orgId, name: label, slug: `${label}-${t.orgId}` });
    await tx.insert(schema.projects).values({ id: t.projectId, organizationId: t.orgId, name: 'p', slug: 'p' });
    await tx.insert(schema.environments).values({ id: t.environmentId, organizationId: t.orgId, projectId: t.projectId, name: 'production' });
    await tx.insert(schema.services).values({ id: t.serviceId, organizationId: t.orgId, projectId: t.projectId, name: 'svc' });
    await tx.insert(schema.apiKeys).values({ id: t.apiKeyId, organizationId: t.orgId, projectId: t.projectId, environmentId: t.environmentId, name: 'k', prefix: t.prefix, secretHash: Buffer.from('hash') });
  });
  return t;
}

/** Inserts one error group + one error event as the WORKER role under the tenant's context. */
export async function seedErrorEvent(t: Tenant, occurredAt: Date = new Date()): Promise<{ groupId: string; eventId: string }> {
  const groupId = randomUUID();
  const eventId = randomUUID();
  await withTenant(dbs.worker, t.orgId, async (tx) => {
    await tx.insert(schema.errorGroups).values({ id: groupId, organizationId: t.orgId, projectId: t.projectId, environmentId: t.environmentId, serviceId: t.serviceId, fingerprint: randomBytes(8).toString('hex'), fpVersion: 'v1', type: 'Error', title: 'boom', firstSeenAt: occurredAt, lastSeenAt: occurredAt, occurrenceCount: 1 });
    await tx.insert(schema.errorEvents).values({ id: randomUUID(), organizationId: t.orgId, projectId: t.projectId, environmentId: t.environmentId, serviceId: t.serviceId, groupId, eventId, ingestRequestId: randomUUID(), occurredAt, receivedAt: new Date(), severity: 'error', type: 'Error', message: 'boom' });
  });
  return { groupId, eventId };
}

export const pgCode = (e: unknown): string | undefined => {
  const err = e as { code?: string; cause?: { code?: string } };
  return err?.code ?? err?.cause?.code;
};

export async function expectPgError(fn: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await fn();
  } catch (e) {
    return pgCode(e) ?? 'no-code';
  }
  throw new Error('expected a PostgreSQL error but the statement succeeded');
}

/**
 * Task 3.17 (migration 0015/0016): nexus_worker now holds DELETE on tenant tables, but ONLY through a restrictive policy that passes for a soft-deleted
 * organization. For a LIVE organization the statement is allowed to run and deletes ZERO rows. Returns the affected row count.
 */
export async function deleteCount(db: Db, orgId: string, statement: SQL): Promise<number> {
  return (await withTenant(db, orgId, (tx) => tx.execute(statement))).rowCount ?? 0;
}
