import { randomUUID } from 'node:crypto';
import { schema, withTenant, type Db } from '@nexus/database';
import { uuidv7 } from '@nexus/shared';
import { generateApiKey, type EnvironmentName } from './api-key.js';

export interface SeededTenant {
  organizationId: string;
  projectId: string;
  environmentId: string;
  apiKeyId: string;
  /** The full key: shown ONCE at creation (only its hash is stored). */
  apiKey: string;
  prefix: string;
}

/**
 * Development/test seeding through the OWNER role under tenant context. Creates an organization WITHOUT members: add a user with
 * the owner role to use the product API. The product manages projects and key lifecycle (create, rotate, revoke) afterwards.
 */
export async function seedTenant(ownerDb: Db, opts: { name?: string; environment?: EnvironmentName } = {}): Promise<SeededTenant> {
  const name = opts.name ?? 'demo';
  const environment = opts.environment ?? 'production';
  const t = { organizationId: uuidv7(), projectId: uuidv7(), environmentId: uuidv7(), apiKeyId: uuidv7() };
  const key = generateApiKey(environment);
  await withTenant(ownerDb, t.organizationId, async (tx) => {
    await tx.insert(schema.organizations).values({ id: t.organizationId, name, slug: `${name}-${randomUUID().slice(0, 8)}` });
    await tx.insert(schema.projects).values({ id: t.projectId, organizationId: t.organizationId, name: `${name} project`, slug: 'default' });
    await tx.insert(schema.environments).values({ id: t.environmentId, organizationId: t.organizationId, projectId: t.projectId, name: environment });
    await tx.insert(schema.apiKeys).values({ id: t.apiKeyId, organizationId: t.organizationId, projectId: t.projectId, environmentId: t.environmentId, name: `${name} ${environment} key`, prefix: key.prefix, secretHash: key.secretHash });
  });
  return { ...t, apiKey: key.key, prefix: key.prefix };
}
