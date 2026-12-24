import { Inject, Injectable } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { sql } from 'drizzle-orm';
import { schema, withTenant, type Db } from '@nexus/database';
import { CLOCK, DB_APP, type Clock } from '../platform/index.js';
import { ProblemException } from '../platform/index.js';
import { hashSecret, parseApiKey, secretMatches, type EnvironmentName } from './api-key.js';

/** What an authenticated ingestion credential resolves to. Identity comes from here, never from the payload. */
export interface Credential {
  keyId: string;
  organizationId: string;
  projectId: string;
  environmentId: string;
  environment: EnvironmentName;
}

interface CacheEntry { value: (Credential & { secretHash: Buffer; status: string; revokeAt: Date | null; projectArchived: boolean }) | null; expiresAt: number }

/**
 * Revocation, expiry-by-revoke_at and project archival take effect within this window on OTHER API instances (30 s); on the
 * instance that performed the change they are immediate (explicit invalidate()). See docs/API-KEY-REVOCATION-REVIEW.md.
 */
export const KEY_CACHE_TTL_MS = 30_000;
/** Unknown prefixes are cached only briefly so a key-guessing flood neither hammers the database nor grows memory for long. */
export const KEY_NEGATIVE_TTL_MS = 5_000;
/** Hard cap on cached prefixes (LRU eviction), so random-prefix floods cannot grow the heap without bound. */
export const KEY_CACHE_MAX_ENTRIES = 10_000;
const TOUCH_INTERVAL_MS = 60_000;

@Injectable()
export class ApiKeyService {
  private readonly cache = new Map<string, CacheEntry>();
  private readonly touched = new Map<string, number>();
  /** organization id -> clock time of its invalidation (organization deletion). Prevents a lookup that was already in flight from re-caching a stale 'live' entry. */
  private readonly tombstones = new Map<string, number>();
  /** Max cached prefixes (LRU). A field so tests can shrink it; production keeps KEY_CACHE_MAX_ENTRIES. */
  cacheLimit = KEY_CACHE_MAX_ENTRIES;

  constructor(@Inject(DB_APP) private readonly db: Db, @Inject(CLOCK) private readonly clock: Clock) {}

  /**
   * Authenticates `Authorization: Bearer nxs_<env>_<prefix>_<secret>` BEFORE any body is read.
   * Pre-tenant lookup goes through the SECURITY DEFINER function (ADR-003 3.4), then everything else is tenant-scoped.
   */
  async authenticate(header: string | undefined): Promise<Credential> {
    const m = /^Bearer\s+(\S+)$/i.exec(header ?? '');
    const parsed = m ? parseApiKey(m[1]!) : null;
    if (!parsed) { hashSecret('dummy'); throw unauthorized('missing or malformed project key'); }
    const entry = await this.lookup(parsed.prefix);
    if (!entry) { hashSecret(parsed.secret); throw unauthorized('invalid project key'); }
    if (!secretMatches(parsed.secret, entry.secretHash)) throw unauthorized('invalid project key');
    const now = this.clock.now();
    if (entry.status === 'revoked') throw unauthorized('project key revoked');
    if (entry.projectArchived) throw unauthorized('project key revoked'); // archived project == revoked keys (same message: no oracle)
    if (entry.revokeAt && entry.revokeAt.getTime() <= now) throw unauthorized('project key expired');
    if (entry.environment !== parsed.environment) throw unauthorized('invalid project key');
    this.touch(entry.keyId, entry.organizationId, now);
    return { keyId: entry.keyId, organizationId: entry.organizationId, projectId: entry.projectId, environmentId: entry.environmentId, environment: entry.environment };
  }

  /** Drops cached state for these key prefixes: the next request re-reads the database. Same-process revocation hook. */
  invalidate(...prefixes: string[]): void {
    for (const p of prefixes) this.cache.delete(p);
  }

  /** Drops every cached entry of an organization (organization deletion, FD-6): bounded by the cache size. Only positive entries carry an organization; negative entries (unknown keys) expire after KEY_NEGATIVE_TTL_MS. */
  invalidateOrganization(organizationId: string): number {
    const now = this.clock.now();
    this.tombstones.set(organizationId, now);
    for (const [org, at] of this.tombstones) if (at + 2 * KEY_CACHE_TTL_MS < now) this.tombstones.delete(org);
    let dropped = 0;
    for (const [prefix, e] of this.cache) {
      if (e.value?.organizationId === organizationId) { this.cache.delete(prefix); dropped++; }
    }
    return dropped;
  }

  /** Number of cached prefixes (tests/metrics). */
  get cacheSize(): number { return this.cache.size; }

  private remember(prefix: string, value: CacheEntry['value'], now: number): void {
    this.cache.delete(prefix); // re-insert = most recently used
    this.cache.set(prefix, { value, expiresAt: now + (value ? KEY_CACHE_TTL_MS : KEY_NEGATIVE_TTL_MS) });
    while (this.cache.size > this.cacheLimit) {
      const oldest = this.cache.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
  }

  private async lookup(prefix: string): Promise<NonNullable<CacheEntry['value']> | null> {
    const now = this.clock.now();
    const hit = this.cache.get(prefix);
    if (hit && hit.expiresAt > now) { this.cache.delete(prefix); this.cache.set(prefix, hit); return hit.value; } // includes negative results
    if (hit) this.cache.delete(prefix);
    const startedAt = now;
    let value: CacheEntry['value'] = null;
    try {
      const r = await this.db.execute(sql`SELECT key_id, organization_id, project_id, environment_id, secret_hash, status, revoke_at FROM auth_lookup_api_key(${prefix})`);
      // NOTE: Drizzle's raw execute() returns timestamptz as STRINGS (its driver overrides pg's date parsers): convert explicitly.
      const row = r.rows[0] as { key_id: string; organization_id: string; project_id: string; environment_id: string; secret_hash: Buffer; status: string; revoke_at: string | Date | null } | undefined;
      if (row) {
        const [env, project, org] = await withTenant(this.db, row.organization_id, async (tx) => [
          await tx.select({ name: schema.environments.name }).from(schema.environments).where(eq(schema.environments.id, row.environment_id)),
          await tx.select({ archivedAt: schema.projects.archivedAt }).from(schema.projects).where(eq(schema.projects.id, row.project_id)),
          await tx.select({ deletedAt: schema.organizations.deletedAt }).from(schema.organizations).where(eq(schema.organizations.id, row.organization_id)),
        ] as const);
        const name = env[0]?.name as EnvironmentName | undefined;
        // A missing project, an archived project or a soft-deleted organization all fail closed (same 401 as revoked).
        const projectArchived = !project[0] || project[0].archivedAt !== null || !org[0] || org[0].deletedAt !== null;
        if (name) value = { projectArchived, keyId: row.key_id, organizationId: row.organization_id, projectId: row.project_id, environmentId: row.environment_id, environment: name, secretHash: row.secret_hash, status: row.status, revokeAt: row.revoke_at ? new Date(row.revoke_at) : null };
      }
    } catch {
      throw new ProblemException(503, 'service_unavailable', 'credential store unavailable', { 'retry-after': '5' });
    }
    // A deletion that was invalidated while this lookup was in flight may not be visible in what it read: fail closed.
    if (value && (this.tombstones.get(value.organizationId) ?? -1) >= startedAt) value.projectArchived = true;
    this.remember(prefix, value, now);
    return value;
  }

  /** last_used_at is stamped at most once a minute per key, off the request path. */
  private touch(keyId: string, organizationId: string, now: number): void {
    if ((this.touched.get(keyId) ?? 0) + TOUCH_INTERVAL_MS > now) return;
    this.touched.set(keyId, now);
    void withTenant(this.db, organizationId, (tx) => tx.update(schema.apiKeys).set({ lastUsedAt: new Date(now) }).where(and(eq(schema.apiKeys.id, keyId)))).catch(() => this.touched.delete(keyId));
  }
}

const unauthorized = (detail: string) => new ProblemException(401, 'unauthorized', detail, { 'www-authenticate': 'Bearer' });
