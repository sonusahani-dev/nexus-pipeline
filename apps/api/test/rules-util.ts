// Test helpers of the rules workstream (task 3.8). Seeding goes through the OWNER role under tenant context (FORCE RLS applies to it too);
// the product API under test always runs as nexus_app.
import { uuidv7 } from '@nexus/shared';
import { api, tenant, type SeededTenant, type TestSession } from './helpers.js';
import { ownerQuery } from './catalog-util.js';

export { actorIn, auditRows, ownerQuery } from './catalog-util.js';

export async function addEnvironment(t: { organizationId: string }, projectId: string, name: string): Promise<string> {
  const id = uuidv7();
  await ownerQuery(t.organizationId, 'INSERT INTO environments (id, organization_id, project_id, name) VALUES ($1,$2,$3,$4)', [id, t.organizationId, projectId, name]);
  return id;
}

export async function addProject(t: { organizationId: string }, slug: string): Promise<{ projectId: string; environmentId: string }> {
  const projectId = uuidv7();
  const environmentId = uuidv7();
  await ownerQuery(t.organizationId, 'INSERT INTO projects (id, organization_id, name, slug) VALUES ($1,$2,$3,$4)', [projectId, t.organizationId, slug, slug]);
  await ownerQuery(t.organizationId, 'INSERT INTO environments (id, organization_id, project_id, name) VALUES ($1,$2,$3,$4)', [environmentId, t.organizationId, projectId, 'production']);
  return { projectId, environmentId };
}

export async function addService(t: { organizationId: string }, projectId: string, name = 'svc'): Promise<string> {
  const id = uuidv7();
  await ownerQuery(t.organizationId, 'INSERT INTO services (id, organization_id, project_id, name) VALUES ($1,$2,$3,$4)', [id, t.organizationId, projectId, `${name}-${id.slice(-6)}`]);
  return id;
}

export async function addGroup(t: { organizationId: string }, o: { projectId: string; environmentId: string; serviceId: string; firstSeenAt?: Date; regressedAt?: Date | null; title?: string }): Promise<string> {
  const id = uuidv7();
  const first = o.firstSeenAt ?? new Date();
  await ownerQuery(
    t.organizationId,
    `INSERT INTO error_groups (id, organization_id, project_id, environment_id, service_id, fingerprint, fp_version, type, title, first_seen_at, last_seen_at, occurrence_count, regressed, regressed_at)
     VALUES ($1,$2,$3,$4,$5,$6,'v1','TestError',$7,$8,$8,1,$9,$10)`,
    [id, t.organizationId, o.projectId, o.environmentId, o.serviceId, `fp-${id}`, o.title ?? 'boom', first, !!o.regressedAt, o.regressedAt ?? null],
  );
  return id;
}

/** Inserts one error event per entry (owner role, tenant context) with explicit occurrence times, so windows can be tested exactly. */
export async function addEvents(t: { organizationId: string }, o: { projectId: string; environmentId: string; serviceId: string; groupId: string }, events: Array<{ at: Date; severity?: string; handled?: boolean }>): Promise<void> {
  for (const e of events) {
    const id = uuidv7();
    await ownerQuery(
      t.organizationId,
      `INSERT INTO error_events (id, organization_id, project_id, environment_id, service_id, group_id, event_id, ingest_request_id, occurred_at, received_at, severity, type, handled)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$9,$10,'TestError',$11)`,
      [id, t.organizationId, o.projectId, o.environmentId, o.serviceId, o.groupId, uuidv7(), uuidv7(), e.at, e.severity ?? 'error', e.handled ?? false],
    );
  }
}

export async function count(orgId: string, table: string): Promise<number> {
  return Number((await ownerQuery(orgId, `SELECT count(*)::int AS n FROM ${table} WHERE organization_id = $1`, [orgId])).rows[0].n);
}

export const baseRule = (t: Pick<SeededTenant, 'projectId'>, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  project_id: t.projectId,
  name: `rule-${uuidv7().slice(-10)}`,
  condition_type: 'error_count_threshold',
  params: { threshold: 5 },
  window_seconds: 300,
  eval_interval_seconds: 60,
  severity: 'high',
  actions: { open_incident: true },
  ...over,
});

export async function createRule(base: string, orgId: string, session: TestSession, body: Record<string, unknown>) {
  return api(base, 'POST', `/orgs/${orgId}/rules`, { session, body });
}

export { tenant };
