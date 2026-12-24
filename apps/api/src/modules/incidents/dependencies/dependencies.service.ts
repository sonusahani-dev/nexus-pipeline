import { Inject, Injectable, Logger } from '@nestjs/common';
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { isUuid, schema, serviceDependencies, withTenant, type Db, type TenantTx } from '@nexus/database';
import { uuidv7 } from '@nexus/shared';
import { DB_APP, ProblemException, recordAudit, type AuditEntry } from '../../platform/index.js';
import { effectiveSql } from './effective.js';

const d = serviceDependencies;
const note = z.string().trim().max(500);
const id = z.string().refine(isUuid, 'must be a UUID');
/** Strict bodies: unknown fields (notably organization ids or observation counters) are rejected. */
export const declareSchema = z.object({ source_service_id: id, target_service_id: id, note: note.optional() }).strict();
export const patchSchema = z.object({ status: z.enum(['active', 'dismissed']), note: note.nullable().optional() }).strict();

/** Who performs a mutation: always the validated session + membership (see the controller), never the URL or body. */
export interface DependencyActor { userId: string; organizationId: string; audit: Pick<AuditEntry, 'requestId' | 'ip' | 'userAgent'> }

export interface EdgeView {
  id: string; source_service_id: string; target_service_id: string; directed: boolean; declared: boolean; declared_note: string | null; declared_at: string | null;
  observed_count: number; observed_first_at: string | null; observed_last_at: string | null; observed_via: string | null;
  status: string; dismissed_at: string | null; effective: boolean; evidence: unknown[];
}
export interface GraphNode { service_id: string; name: string; first_seen_at: string; open_incidents: { count: number; max_severity: string | null }; last_error_at: string | null }
export interface ServiceGraph { nodes: GraphNode[]; edges: EdgeView[] }

const notFound = () => new ProblemException(404, 'not_found', 'resource not found');
const MAX_NODES = 200;
const MAX_EDGES = 2000;
const SEVERITY_BY_RANK: Record<number, string> = { 4: 'critical', 3: 'high', 2: 'medium', 1: 'low' };
const isUniqueViolation = (e: unknown): boolean => {
  const code = (x: unknown) => (x && typeof x === 'object' ? (x as { code?: unknown }).code : undefined);
  return code(e) === '23505' || code((e as { cause?: unknown } | null)?.cause) === '23505';
};

const edgeColumns = () => ({
  id: d.id, source: d.sourceServiceId, target: d.targetServiceId, directed: d.directed, declared: d.declared, declaredNote: d.declaredNote, declaredAt: d.declaredAt,
  observedCount: d.observedCount, observedFirstAt: d.observedFirstAt, observedLastAt: d.observedLastAt, observedVia: d.observedVia, status: d.status,
  dismissedAt: d.dismissedAt, evidence: d.evidence, effective: sql<boolean>`${effectiveSql()}`,
});
type EdgeRow = { id: string; source: string; target: string; directed: boolean; declared: boolean; declaredNote: string | null; declaredAt: Date | null; observedCount: number; observedFirstAt: Date | null; observedLastAt: Date | null; observedVia: string | null; status: string; dismissedAt: Date | null; evidence: unknown[]; effective: boolean };
const iso = (v: Date | null) => (v ? v.toISOString() : null);
export const toEdgeView = (r: EdgeRow): EdgeView => ({
  id: r.id, source_service_id: r.source, target_service_id: r.target, directed: r.directed, declared: r.declared, declared_note: r.declaredNote, declared_at: iso(r.declaredAt),
  observed_count: r.observedCount, observed_first_at: iso(r.observedFirstAt), observed_last_at: iso(r.observedLastAt), observed_via: r.observedVia, status: r.status,
  dismissed_at: iso(r.dismissedAt), effective: r.effective === true, evidence: r.evidence,
});

@Injectable()
export class DependenciesService {
  private readonly log = new Logger('Dependencies');
  constructor(@Inject(DB_APP) private readonly db: Db) {}

  /** The project must be visible under the caller's tenant context (a foreign or unknown id is 404, never 403). */
  private async requireProject(tx: TenantTx, orgId: string, projectId: string): Promise<void> {
    if (!isUuid(projectId)) throw notFound();
    const [p] = await tx.select({ id: schema.projects.id }).from(schema.projects).where(and(eq(schema.projects.organizationId, orgId), eq(schema.projects.id, projectId)));
    if (!p) throw notFound();
  }

  private async edgeById(tx: TenantTx, projectId: string, depId: string): Promise<EdgeView> {
    const [r] = await tx.select(edgeColumns()).from(d).where(and(eq(d.projectId, projectId), eq(d.id, depId)));
    if (!r) throw notFound();
    return toEdgeView(r);
  }

  async graph(orgId: string, projectId: string, environmentId: string | undefined): Promise<ServiceGraph> {
    if (!isUuid(projectId)) throw notFound();
    if (environmentId !== undefined && !isUuid(environmentId)) throw new ProblemException(400, 'invalid_environment', 'environment_id must be a UUID');
    return withTenant(this.db, orgId, async (tx) => {
      await this.requireProject(tx, orgId, projectId);
      if (environmentId) {
        const [e] = await tx.select({ id: schema.environments.id }).from(schema.environments).where(and(eq(schema.environments.organizationId, orgId), eq(schema.environments.projectId, projectId), eq(schema.environments.id, environmentId)));
        if (!e) throw notFound();
      }
      const services = await tx.select({ id: schema.services.id, name: schema.services.name, firstSeenAt: schema.services.firstSeenAt }).from(schema.services)
        .where(and(eq(schema.services.organizationId, orgId), eq(schema.services.projectId, projectId))).orderBy(schema.services.name, schema.services.id).limit(MAX_NODES);
      const edges = await tx.select(edgeColumns()).from(d).where(eq(d.projectId, projectId)).orderBy(d.id).limit(MAX_EDGES);
      const g = schema.errorGroups;
      const lastErr = await tx.select({ serviceId: g.serviceId, at: sql<Date | null>`max(${g.lastSeenAt})` }).from(g)
        .where(and(eq(g.organizationId, orgId), eq(g.projectId, projectId), environmentId ? eq(g.environmentId, environmentId) : undefined)).groupBy(g.serviceId);
      const lastErrMap = new Map(lastErr.map((r) => [r.serviceId, r.at ? new Date(r.at) : null]));
      const open = await this.openIncidents(tx, orgId, projectId, environmentId);
      return {
        nodes: services.map((s) => ({ service_id: s.id, name: s.name, first_seen_at: s.firstSeenAt.toISOString(), open_incidents: open.get(s.id) ?? { count: 0, max_severity: null }, last_error_at: iso(lastErrMap.get(s.id) ?? null) })),
        edges: edges.map(toEdgeView),
      };
    });
  }

  /**
   * Node health is derived at query time from OPEN incidents only (no stored label). The incidents table belongs to the incidents backend (migration 0007):
   * until it exists, or when the runtime role cannot read it, every node simply has no open incidents. A failing query never fails the graph (savepoint).
   */
  private async openIncidents(tx: TenantTx, orgId: string, projectId: string, environmentId: string | undefined): Promise<Map<string, { count: number; max_severity: string | null }>> {
    const out = new Map<string, { count: number; max_severity: string | null }>();
    try {
      await tx.transaction(async (sp) => {
        const probe = await sp.execute(sql`select case when to_regclass('public.incidents') is null then false else has_table_privilege(current_user, 'public.incidents', 'SELECT') end as ok`);
        if ((probe.rows[0] as { ok: boolean }).ok !== true) return;
        const r = await sp.execute(sql`
          select service_id, count(*)::int as c, max(case severity when 'critical' then 4 when 'high' then 3 when 'medium' then 2 else 1 end)::int as r
          from public.incidents
          where organization_id = ${orgId} and project_id = ${projectId} and service_id is not null and status not in ('resolved', 'postmortem')
            ${environmentId ? sql`and environment_id = ${environmentId}` : sql``}
          group by service_id`);
        for (const row of r.rows as Array<{ service_id: string; c: number; r: number }>) out.set(row.service_id, { count: row.c, max_severity: SEVERITY_BY_RANK[row.r] ?? null });
      });
    } catch (e) {
      out.clear();
      this.log.warn(`open-incident lookup skipped: ${(e as Error).message}`);
    }
    return out;
  }

  async forService(orgId: string, projectId: string, serviceId: string): Promise<{ service: { id: string; name: string }; depends_on: Array<EdgeView & { service: { id: string; name: string } }>; depended_on_by: Array<EdgeView & { service: { id: string; name: string } }>; co_occurs_with: Array<EdgeView & { service: { id: string; name: string } }> }> {
    if (!isUuid(projectId) || !isUuid(serviceId)) throw notFound();
    return withTenant(this.db, orgId, async (tx) => {
      await this.requireProject(tx, orgId, projectId);
      const s = schema.services;
      const names = await tx.select({ id: s.id, name: s.name }).from(s).where(and(eq(s.organizationId, orgId), eq(s.projectId, projectId))).limit(MAX_NODES);
      const byId = new Map(names.map((n) => [n.id, n]));
      const self = byId.get(serviceId);
      if (!self) throw notFound();
      const rows = await tx.select(edgeColumns()).from(d)
        .where(and(eq(d.projectId, projectId), sql`(${d.sourceServiceId} = ${serviceId} or ${d.targetServiceId} = ${serviceId})`)).orderBy(d.id).limit(MAX_EDGES);
      const out = { service: self, depends_on: [] as never[], depended_on_by: [] as never[], co_occurs_with: [] as never[] } as { service: { id: string; name: string }; depends_on: Array<EdgeView & { service: { id: string; name: string } }>; depended_on_by: Array<EdgeView & { service: { id: string; name: string } }>; co_occurs_with: Array<EdgeView & { service: { id: string; name: string } }> };
      for (const r of rows) {
        const other = byId.get(r.source === serviceId ? r.target : r.source);
        if (!other) continue;
        const e = { ...toEdgeView(r), service: other };
        if (!r.directed) out.co_occurs_with.push(e); // no direction is known: never shown as depends-on or depended-on-by
        else if (r.source === serviceId) out.depends_on.push(e);
        else out.depended_on_by.push(e);
      }
      return out;
    });
  }

  /** Creates a declared edge, or flips `declared` on an existing observed row (restoring it when dismissed). */
  async declare(a: DependencyActor, projectId: string, body: z.infer<typeof declareSchema>): Promise<EdgeView> {
    if (!isUuid(projectId)) throw notFound();
    const src = body.source_service_id.toLowerCase();
    const tgt = body.target_service_id.toLowerCase();
    if (src === tgt) throw new ProblemException(422, 'self_dependency', 'a service cannot depend on itself');
    return withTenant(this.db, a.organizationId, async (tx) => {
      await this.requireProject(tx, a.organizationId, projectId);
      // Both services must belong to THIS project of THIS organization (the composite foreign keys enforce the same at the database).
      const s = schema.services;
      const found = await tx.select({ id: s.id }).from(s).where(and(eq(s.organizationId, a.organizationId), eq(s.projectId, projectId), sql`${s.id} in (${src}, ${tgt})`));
      if (found.length !== 2) throw notFound();
      const [existing] = await tx.select({ id: d.id, declared: d.declared, status: d.status }).from(d)
        .where(and(eq(d.projectId, projectId), eq(d.sourceServiceId, src), eq(d.targetServiceId, tgt), eq(d.directed, true))).for('update');
      const dependencyExists = () => new ProblemException(409, 'dependency_exists', 'this dependency is already declared');
      const now = new Date();
      let depId: string;
      let restored = false;
      if (existing) {
        if (existing.declared) throw dependencyExists();
        depId = existing.id;
        restored = existing.status === 'dismissed';
        await tx.update(d).set({ declared: true, declaredBy: a.userId, declaredAt: now, declaredNote: body.note ?? null, status: 'active', dismissedBy: null, dismissedAt: null, updatedAt: now }).where(eq(d.id, depId));
      } else {
        depId = uuidv7();
        try {
          // Raw SQL: nexus_app holds a COLUMN-level INSERT grant (it can never write observation columns).
          await tx.transaction((sp) => sp.execute(sql`insert into service_dependencies (id, organization_id, project_id, source_service_id, target_service_id, directed, declared, declared_by, declared_at, declared_note, updated_at)
            values (${depId}, ${a.organizationId}, ${projectId}, ${src}, ${tgt}, true, true, ${a.userId}, ${now.toISOString()}::timestamptz, ${body.note ?? null}, ${now.toISOString()}::timestamptz)`));
        } catch (e) {
          if (isUniqueViolation(e)) throw dependencyExists();
          throw e;
        }
      }
      await recordAudit(tx, { organizationId: a.organizationId, actorType: 'user', actorId: a.userId, action: 'service_dependency.declared', targetType: 'service_dependency', targetId: depId, ...a.audit, data: { project_id: projectId, source_service_id: src, target_service_id: tgt, restored_existing: !!existing, restored_from_dismissed: restored } });
      return this.edgeById(tx, projectId, depId);
    });
  }

  async patch(a: DependencyActor, projectId: string, depId: string, body: z.infer<typeof patchSchema>): Promise<EdgeView> {
    if (!isUuid(projectId) || !isUuid(depId)) throw notFound();
    return withTenant(this.db, a.organizationId, async (tx) => {
      await this.requireProject(tx, a.organizationId, projectId);
      const [row] = await tx.select({ id: d.id, status: d.status, declared: d.declared, source: d.sourceServiceId, target: d.targetServiceId }).from(d).where(and(eq(d.projectId, projectId), eq(d.id, depId))).for('update');
      if (!row) throw notFound();
      if (body.note !== undefined && !row.declared) throw new ProblemException(422, 'not_declared', 'a note can only be set on a declared dependency');
      const now = new Date();
      const patch: Partial<typeof d.$inferInsert> = { updatedAt: now };
      let action: string | null = null;
      if (body.status === 'dismissed' && row.status !== 'dismissed') { Object.assign(patch, { status: 'dismissed', dismissedBy: a.userId, dismissedAt: now }); action = 'service_dependency.dismissed'; }
      if (body.status === 'active' && row.status !== 'active') { Object.assign(patch, { status: 'active', dismissedBy: null, dismissedAt: null }); action = 'service_dependency.restored'; }
      if (body.note !== undefined) { patch.declaredNote = body.note; action ??= 'service_dependency.note_updated'; }
      if (action) {
        await tx.update(d).set(patch).where(eq(d.id, depId));
        await recordAudit(tx, { organizationId: a.organizationId, actorType: 'user', actorId: a.userId, action, targetType: 'service_dependency', targetId: depId, ...a.audit, data: { project_id: projectId, source_service_id: row.source, target_service_id: row.target } });
      } // an unchanged state is an idempotent no-op: no write, no audit row
      return this.edgeById(tx, projectId, depId);
    });
  }

  /** Withdraws the DECLARATION. Observed evidence stays; a row with no observed basis is deleted (it would violate the provenance CHECK). */
  async removeDeclaration(a: DependencyActor, projectId: string, depId: string): Promise<void> {
    if (!isUuid(projectId) || !isUuid(depId)) throw notFound();
    await withTenant(this.db, a.organizationId, async (tx) => {
      await this.requireProject(tx, a.organizationId, projectId);
      const [row] = await tx.select({ id: d.id, declared: d.declared, observedCount: d.observedCount, source: d.sourceServiceId, target: d.targetServiceId }).from(d).where(and(eq(d.projectId, projectId), eq(d.id, depId))).for('update');
      if (!row) throw notFound();
      if (!row.declared) throw new ProblemException(409, 'not_declared', 'this dependency is not declared');
      const rowDeleted = row.observedCount === 0;
      if (rowDeleted) await tx.delete(d).where(eq(d.id, depId));
      else await tx.update(d).set({ declared: false, declaredBy: null, declaredAt: null, declaredNote: null, updatedAt: new Date() }).where(eq(d.id, depId));
      await recordAudit(tx, { organizationId: a.organizationId, actorType: 'user', actorId: a.userId, action: 'service_dependency.declaration_removed', targetType: 'service_dependency', targetId: depId, ...a.audit, data: { project_id: projectId, source_service_id: row.source, target_service_id: row.target, row_deleted: rowDeleted } });
    });
  }
}
