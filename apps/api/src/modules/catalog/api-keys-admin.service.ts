import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, isNull, lt, ne } from 'drizzle-orm';
import { isUuid, schema, withTenant, type Db, type TenantTx } from '@nexus/database';
import { uuidv7 } from '@nexus/shared';
import { z } from 'zod';
import { CLOCK, DB_APP, ProblemException, recordAudit, type Clock } from '../platform/index.js';
import { ApiKeyService } from './api-key.service.js';
import { generateApiKey, type EnvironmentName } from './api-key.js';
import { decodeIdCursor, encodeIdCursor, type Page } from './http.js';
import { ENVIRONMENTS, loadProject, projectNotFound, type Actor } from './projects.service.js';

/** Overlap during which a rotated key keeps working so deployments can switch without downtime. */
export const ROTATION_OVERLAP_MS = 24 * 3600_000;
export const MAX_KEYS_PER_PROJECT = 50; // non-revoked keys

const name = z.string().trim().min(1).max(100);
export const createKeySchema = z.object({ name, environment: z.enum(ENVIRONMENTS) }).strict();
export const rotateKeySchema = z.object({ name: name.optional() }).strict();

export interface ApiKeyView { id: string; name: string; prefix: string; environment: string; status: string; createdAt: string; lastUsedAt: string | null; revokeAt: string | null; revokedAt: string | null }
/** `key` is the full secret key. Returned exactly once; only its hash is stored. */
export interface CreatedApiKey extends ApiKeyView { key: string }

const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);
const view = (k: typeof schema.apiKeys.$inferSelect, environment: string): ApiKeyView => ({ id: k.id, name: k.name, prefix: k.prefix, environment, status: k.status, createdAt: k.createdAt.toISOString(), lastUsedAt: iso(k.lastUsedAt), revokeAt: iso(k.revokeAt), revokedAt: iso(k.revokedAt) });

@Injectable()
export class ApiKeysAdminService {
  constructor(@Inject(DB_APP) private readonly db: Db, @Inject(CLOCK) private readonly clock: Clock, @Inject(ApiKeyService) private readonly keys: ApiKeyService) {}

  async list(orgId: string, projectId: string, limit: number, cursor: string | undefined): Promise<Page<ApiKeyView>> {
    if (!isUuid(projectId)) throw projectNotFound();
    const after = decodeIdCursor(cursor);
    return withTenant(this.db, orgId, async (tx) => {
      await loadProject(tx, orgId, projectId);
      const rows = await tx.select({ k: schema.apiKeys, env: schema.environments.name }).from(schema.apiKeys)
        .innerJoin(schema.environments, and(eq(schema.environments.organizationId, schema.apiKeys.organizationId), eq(schema.environments.id, schema.apiKeys.environmentId)))
        .where(and(eq(schema.apiKeys.organizationId, orgId), eq(schema.apiKeys.projectId, projectId), after ? lt(schema.apiKeys.id, after) : undefined))
        .orderBy(desc(schema.apiKeys.id)).limit(limit + 1);
      const page = rows.slice(0, limit);
      return { items: page.map((r) => view(r.k, r.env)), nextCursor: rows.length > limit ? encodeIdCursor(page[page.length - 1]!.k.id) : null };
    });
  }

  async create(a: Actor, projectId: string, input: z.infer<typeof createKeySchema>): Promise<CreatedApiKey> {
    if (!isUuid(projectId)) throw projectNotFound();
    const gen = generateApiKey(input.environment);
    const id = uuidv7();
    const row = await withTenant(this.db, a.organizationId, async (tx) => {
      await lockLiveOrganization(tx, a.organizationId); // FOR SHARE: serializes with a concurrent organization deletion
      const p = await loadProject(tx, a.organizationId, projectId);
      if (p.archivedAt) throw new ProblemException(409, 'project_archived', 'archived projects cannot get new API keys');
      // Projects created before project management (seed/CLI) may lack some environments: create the missing one on demand.
      await tx.insert(schema.environments).values({ id: uuidv7(), organizationId: a.organizationId, projectId, name: input.environment }).onConflictDoNothing();
      const [env] = await tx.select({ id: schema.environments.id }).from(schema.environments).where(and(eq(schema.environments.organizationId, a.organizationId), eq(schema.environments.projectId, projectId), eq(schema.environments.name, input.environment)));
      if (!env) throw projectNotFound();
      await assertCapacity(tx, a.organizationId, projectId);
      const [k] = await tx.insert(schema.apiKeys).values({ id, organizationId: a.organizationId, projectId, environmentId: env.id, name: input.name, prefix: gen.prefix, secretHash: gen.secretHash }).returning();
      await recordAudit(tx, { organizationId: a.organizationId, actorType: 'user', actorId: a.userId, action: 'api_key.created', targetType: 'api_key', targetId: id, data: { projectId, environment: input.environment, name: input.name, prefix: gen.prefix }, ...a.audit });
      return k!;
    });
    this.keys.invalidate(gen.prefix);
    return { ...view(row, input.environment), key: gen.key };
  }

  /** Revokes immediately (idempotent). Same-process: effective at once; other instances: within KEY_CACHE_TTL_MS. */
  async revoke(a: Actor, projectId: string, keyId: string): Promise<ApiKeyView> {
    if (!isUuid(projectId) || !isUuid(keyId)) throw projectNotFound();
    const { out, prefix } = await withTenant(this.db, a.organizationId, async (tx) => {
      const { k, env } = await loadKey(tx, a.organizationId, projectId, keyId);
      if (k.status === 'revoked') return { out: view(k, env), prefix: k.prefix };
      const [upd] = await tx.update(schema.apiKeys).set({ status: 'revoked', revokedAt: new Date(this.clock.now()) }).where(and(eq(schema.apiKeys.organizationId, a.organizationId), eq(schema.apiKeys.id, keyId))).returning();
      await recordAudit(tx, { organizationId: a.organizationId, actorType: 'user', actorId: a.userId, action: 'api_key.revoked', targetType: 'api_key', targetId: keyId, data: { projectId, environment: env, prefix: k.prefix, previousStatus: k.status }, ...a.audit });
      return { out: view(upd!, env), prefix: k.prefix };
    });
    this.keys.invalidate(prefix);
    return out;
  }

  /** Rotation = a new key for the same environment now, and the old key stops working after ROTATION_OVERLAP_MS. */
  async rotate(a: Actor, projectId: string, keyId: string, input: z.infer<typeof rotateKeySchema>): Promise<{ key: CreatedApiKey; previous: ApiKeyView }> {
    if (!isUuid(projectId) || !isUuid(keyId)) throw projectNotFound();
    const now = this.clock.now();
    const newId = uuidv7();
    const result = await withTenant(this.db, a.organizationId, async (tx) => {
      await lockLiveOrganization(tx, a.organizationId); // FOR SHARE: serializes with a concurrent organization deletion
      const p = await loadProject(tx, a.organizationId, projectId);
      const { k, env } = await loadKey(tx, a.organizationId, projectId, keyId);
      if (p.archivedAt) throw new ProblemException(409, 'project_archived', 'archived projects cannot get new API keys');
      if (k.status !== 'active') throw new ProblemException(409, 'key_not_active', `only an active key can be rotated (status: ${k.status})`);
      await assertCapacity(tx, a.organizationId, projectId);
      const gen = generateApiKey(env as EnvironmentName);
      const [created] = await tx.insert(schema.apiKeys).values({ id: newId, organizationId: a.organizationId, projectId, environmentId: k.environmentId, name: input.name ?? k.name, prefix: gen.prefix, secretHash: gen.secretHash }).returning();
      const revokeAt = new Date(now + ROTATION_OVERLAP_MS);
      const [old] = await tx.update(schema.apiKeys).set({ status: 'rotating', revokeAt }).where(and(eq(schema.apiKeys.organizationId, a.organizationId), eq(schema.apiKeys.id, keyId))).returning();
      await recordAudit(tx, { organizationId: a.organizationId, actorType: 'user', actorId: a.userId, action: 'api_key.rotated', targetType: 'api_key', targetId: keyId, data: { projectId, environment: env, oldKeyId: keyId, oldPrefix: k.prefix, newKeyId: newId, newPrefix: gen.prefix, oldKeyRevokeAt: revokeAt.toISOString() }, ...a.audit });
      return { key: { ...view(created!, env), key: gen.key }, previous: view(old!, env), oldPrefix: k.prefix };
    });
    this.keys.invalidate(result.oldPrefix, result.key.prefix);
    return { key: result.key, previous: result.previous };
  }
}

async function loadKey(tx: TenantTx, orgId: string, projectId: string, keyId: string) {
  const [r] = await tx.select({ k: schema.apiKeys, env: schema.environments.name }).from(schema.apiKeys)
    .innerJoin(schema.environments, and(eq(schema.environments.organizationId, schema.apiKeys.organizationId), eq(schema.environments.id, schema.apiKeys.environmentId)))
    .where(and(eq(schema.apiKeys.organizationId, orgId), eq(schema.apiKeys.projectId, projectId), eq(schema.apiKeys.id, keyId)));
  if (!r) throw projectNotFound();
  return { k: r.k, env: r.env };
}

async function assertCapacity(tx: TenantTx, orgId: string, projectId: string): Promise<void> {
  const live = await tx.select({ id: schema.apiKeys.id }).from(schema.apiKeys).where(and(eq(schema.apiKeys.organizationId, orgId), eq(schema.apiKeys.projectId, projectId), ne(schema.apiKeys.status, 'revoked')));
  if (live.length >= MAX_KEYS_PER_PROJECT) throw new ProblemException(409, 'key_limit_reached', `a project can have at most ${MAX_KEYS_PER_PROJECT} non-revoked API keys`);
}

/**
 * Creating or rotating a key takes a shared lock on the (live) organization row. Organization deletion updates that row first, so a
 * key creation that began before the deletion either finishes before it (and is then revoked by it) or fails here: no ACTIVE key can
 * be created in a deleted organization.
 */
async function lockLiveOrganization(tx: TenantTx, organizationId: string): Promise<void> {
  const rows = await tx.select({ id: schema.organizations.id }).from(schema.organizations)
    .where(and(eq(schema.organizations.id, organizationId), isNull(schema.organizations.deletedAt))).for('share');
  if (rows.length === 0) throw projectNotFound();
}
