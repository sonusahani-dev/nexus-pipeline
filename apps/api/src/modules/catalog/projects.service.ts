import { Inject, Injectable } from '@nestjs/common';
import { and, desc, eq, inArray, lt, ne } from 'drizzle-orm';
import { isUuid, schema, withTenant, type Db, type TenantTx } from '@nexus/database';
import { uuidv7 } from '@nexus/shared';
import { z } from 'zod';
import { CLOCK, DB_APP, ProblemException, recordAudit, type AuditEntry, type Clock } from '../platform/index.js';
import { ApiKeyService } from './api-key.service.js';
import { decodeIdCursor, encodeIdCursor, isUniqueViolation, type Page } from './http.js';

export const ENVIRONMENTS = ['production', 'staging', 'development'] as const;
const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
const name = z.string().trim().min(1).max(100);
const slug = z.string().min(1).max(40).regex(SLUG, 'slug must be lowercase letters, digits and hyphens');
export const createProjectSchema = z.object({ name, slug: slug.optional() }).strict();
export const updateProjectSchema = z.object({ name: name.optional(), slug: slug.optional() }).strict().refine((v) => v.name !== undefined || v.slug !== undefined, 'nothing to update');

export interface ProjectView { id: string; name: string; slug: string; createdAt: string; archivedAt: string | null; environments: Array<{ id: string; name: string }> }
/** Who performs a mutation (always a validated session + membership; see controllers). */
export interface Actor { userId: string; organizationId: string; audit: Pick<AuditEntry, 'requestId' | 'ip' | 'userAgent'> }

export const projectNotFound = () => new ProblemException(404, 'not_found', 'resource not found');
const slugTaken = () => new ProblemException(409, 'slug_taken', 'a project with this slug already exists in the organization');
const slugify = (s: string): string => s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/g, '');

type ProjectRow = typeof schema.projects.$inferSelect;
const view = (p: ProjectRow, envs: Array<{ id: string; name: string }>): ProjectView => ({
  id: p.id, name: p.name, slug: p.slug, createdAt: p.createdAt.toISOString(), archivedAt: p.archivedAt ? p.archivedAt.toISOString() : null,
  environments: ENVIRONMENTS.map((n) => envs.find((e) => e.name === n)).filter((e): e is { id: string; name: string } => !!e).map((e) => ({ id: e.id, name: e.name })),
});

export async function loadProject(tx: TenantTx, orgId: string, projectId: string): Promise<ProjectRow> {
  const [p] = await tx.select().from(schema.projects).where(and(eq(schema.projects.organizationId, orgId), eq(schema.projects.id, projectId)));
  if (!p) throw projectNotFound();
  return p;
}
const loadEnvs = (tx: TenantTx, orgId: string, projectId: string) => tx.select().from(schema.environments).where(and(eq(schema.environments.organizationId, orgId), eq(schema.environments.projectId, projectId)));

@Injectable()
export class ProjectsService {
  constructor(@Inject(DB_APP) private readonly db: Db, @Inject(CLOCK) private readonly clock: Clock, @Inject(ApiKeyService) private readonly keys: ApiKeyService) {}

  async list(orgId: string, limit: number, cursor: string | undefined): Promise<Page<ProjectView>> {
    const after = decodeIdCursor(cursor);
    return withTenant(this.db, orgId, async (tx) => {
      const rows = await tx.select().from(schema.projects)
        .where(and(eq(schema.projects.organizationId, orgId), after ? lt(schema.projects.id, after) : undefined))
        .orderBy(desc(schema.projects.id)).limit(limit + 1);
      const page = rows.slice(0, limit);
      const envs = page.length ? await tx.select().from(schema.environments).where(and(eq(schema.environments.organizationId, orgId), inArray(schema.environments.projectId, page.map((p) => p.id)))) : [];
      return { items: page.map((p) => view(p, envs.filter((e) => e.projectId === p.id))), nextCursor: rows.length > limit ? encodeIdCursor(page[page.length - 1]!.id) : null };
    });
  }

  async get(orgId: string, projectId: string): Promise<ProjectView> {
    if (!isUuid(projectId)) throw projectNotFound();
    return withTenant(this.db, orgId, async (tx) => {
      const p = await loadProject(tx, orgId, projectId);
      return view(p, await loadEnvs(tx, orgId, projectId));
    });
  }

  async create(a: Actor, input: z.infer<typeof createProjectSchema>): Promise<ProjectView> {
    const projectSlug = input.slug ?? slugify(input.name);
    if (!SLUG.test(projectSlug)) throw new ProblemException(400, 'validation_failed', 'slug could not be derived from the name; provide one', {}, { errors: [{ path: 'slug', message: 'slug is required' }] });
    const id = uuidv7();
    try {
      return await withTenant(this.db, a.organizationId, async (tx) => {
        const [row] = await tx.insert(schema.projects).values({ id, organizationId: a.organizationId, name: input.name, slug: projectSlug }).returning();
        const envs = await tx.insert(schema.environments).values(ENVIRONMENTS.map((n) => ({ id: uuidv7(), organizationId: a.organizationId, projectId: id, name: n }))).returning();
        await recordAudit(tx, { organizationId: a.organizationId, actorType: 'user', actorId: a.userId, action: 'project.created', targetType: 'project', targetId: id, data: { name: input.name, slug: projectSlug }, ...a.audit });
        return view(row!, envs);
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw slugTaken();
      throw e;
    }
  }

  async update(a: Actor, projectId: string, input: z.infer<typeof updateProjectSchema>): Promise<ProjectView> {
    if (!isUuid(projectId)) throw projectNotFound();
    try {
      return await withTenant(this.db, a.organizationId, async (tx) => {
        const p = await loadProject(tx, a.organizationId, projectId);
        if (p.archivedAt) throw new ProblemException(409, 'project_archived', 'archived projects cannot be modified');
        if (input.slug !== undefined && input.slug !== p.slug) {
          const clash = await tx.select({ id: schema.projects.id }).from(schema.projects).where(and(eq(schema.projects.organizationId, a.organizationId), eq(schema.projects.slug, input.slug), ne(schema.projects.id, projectId)));
          if (clash.length) throw slugTaken();
        }
        const patch = { ...(input.name !== undefined ? { name: input.name } : {}), ...(input.slug !== undefined ? { slug: input.slug } : {}) };
        const [row] = await tx.update(schema.projects).set(patch).where(and(eq(schema.projects.organizationId, a.organizationId), eq(schema.projects.id, projectId))).returning();
        await recordAudit(tx, { organizationId: a.organizationId, actorType: 'user', actorId: a.userId, action: 'project.updated', targetType: 'project', targetId: projectId, data: { before: { name: p.name, slug: p.slug }, after: { name: row!.name, slug: row!.slug } }, ...a.audit });
        return view(row!, await loadEnvs(tx, a.organizationId, projectId));
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw slugTaken();
      throw e;
    }
  }

  /** Archives the project (idempotent). Its keys stop authenticating: invalidated here at once, within KEY_CACHE_TTL_MS elsewhere. */
  async archive(a: Actor, projectId: string): Promise<ProjectView> {
    if (!isUuid(projectId)) throw projectNotFound();
    const { result, prefixes } = await withTenant(this.db, a.organizationId, async (tx) => {
      const p = await loadProject(tx, a.organizationId, projectId);
      const keyRows = await tx.select({ prefix: schema.apiKeys.prefix }).from(schema.apiKeys).where(and(eq(schema.apiKeys.organizationId, a.organizationId), eq(schema.apiKeys.projectId, projectId)));
      const prefixes = keyRows.map((k) => k.prefix);
      if (p.archivedAt) return { result: view(p, await loadEnvs(tx, a.organizationId, projectId)), prefixes };
      const [row] = await tx.update(schema.projects).set({ archivedAt: new Date(this.clock.now()) }).where(and(eq(schema.projects.organizationId, a.organizationId), eq(schema.projects.id, projectId))).returning();
      await recordAudit(tx, { organizationId: a.organizationId, actorType: 'user', actorId: a.userId, action: 'project.archived', targetType: 'project', targetId: projectId, data: { slug: p.slug, keyCount: prefixes.length }, ...a.audit });
      return { result: view(row!, await loadEnvs(tx, a.organizationId, projectId)), prefixes };
    });
    this.keys.invalidate(...prefixes);
    return result;
  }
}
