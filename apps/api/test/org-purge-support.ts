// (The seeded delivery is terminal, `suppressed`, so it never shows up in notification_stale_deliveries(): runtime roles cannot delete test leftovers and that listing is capped at 200 rows.)
// Fixtures for the organization purge tests (task 3.17; not a test file). seedFullOrg() puts at least one row in EVERY purge-step table of a
// unique tenant (owner pool under tenant context: FORCE RLS applies to it too), orgCounts() reads the same tables back. Never disables RLS.
import { sql } from 'drizzle-orm';
import { schema, withTenant } from '@nexus/database';
import { uuidv7 } from '@nexus/shared';
import { PURGE_STEPS } from '../src/modules/tenancy/purge/steps.js';
import { dbs, createUser } from './helpers.js';
import { addFiring, addGroup, addRule, rig, seedIncident, type Rig } from './incidents-support.js';
import { linkRule, seedChannel } from './notifications-util.js';
import { ownerQuery } from './catalog-util.js';

export interface FullOrg extends Rig { userId: string; channelId: string; ruleId: string; incidentId: string }

export async function seedFullOrg(label = 'purge'): Promise<FullOrg> {
  const r = await rig(label);
  const o = r.orgId;
  const user = await createUser({ verified: true });
  const ruleId = await addRule(r);
  const channel = await seedChannel(o);
  await linkRule(o, ruleId, channel.id);
  const groupId = await addGroup(r);
  const incidentId = await seedIncident(r);
  const firingId = await addFiring(r, ruleId, { subject: { type: 'error_group', id: groupId } });
  const now = new Date();
  const requestId = uuidv7();
  const seriesId = uuidv7();
  await withTenant(dbs.owner, o, async (tx) => {
    await tx.execute(sql`insert into rule_environments (organization_id, rule_id, project_id, environment_id) values (${o}, ${ruleId}, ${r.projectId}, ${r.envId})`);
    await tx.execute(sql`insert into rule_state (organization_id, rule_id, environment_id) values (${o}, ${ruleId}, ${r.envId})`);
    await tx.execute(sql`insert into notification_deliveries (id, organization_id, channel_id, kind, event_type, dedup_key, payload, state, skip_reason) values (${uuidv7()}, ${o}, ${channel.id}, 'incident', 'incident.created', ${`purge:${firingId}`}, '{}'::jsonb, 'suppressed', 'suppressed')`);
    await tx.execute(sql`insert into incident_comments (id, organization_id, incident_id, author_id, body) values (${uuidv7()}, ${o}, ${incidentId}, ${user.id}, 'c')`);
    await tx.execute(sql`insert into incident_links (id, organization_id, incident_id, kind, ref_id, reason, correlator, evidence, added_by_type) values (${uuidv7()}, ${o}, ${incidentId}, 'error_group', ${groupId}, 'rule_fired', 'seed', '{}'::jsonb, 'rule')`);
    await tx.execute(sql`insert into incident_events (id, organization_id, incident_id, actor_type, kind) values (${uuidv7()}, ${o}, ${incidentId}, 'system', 'created')`);
    await tx.execute(sql`insert into service_dependencies (id, organization_id, project_id, source_service_id, target_service_id, declared, declared_at, declared_by) values (${uuidv7()}, ${o}, ${r.projectId}, ${r.serviceId}, ${r.serviceId2}, true, now(), ${user.id})`);
    await tx.execute(sql`insert into service_dependencies (id, organization_id, project_id, source_service_id, target_service_id, observed_count, observed_via, observed_first_at, observed_last_at) values (${uuidv7()}, ${o}, ${r.projectId}, ${r.serviceId2}, ${r.serviceId}, 2, 'peer_service_attr', now(), now())`);
    await tx.execute(sql`insert into deployments (id, organization_id, project_id, environment_id, event_id, release, status, occurred_at, received_at) values (${uuidv7()}, ${o}, ${r.projectId}, ${r.envId}, ${uuidv7()}, 'v1', 'succeeded', ${now}, ${now})`);
    await tx.execute(sql`insert into error_events (id, organization_id, project_id, environment_id, service_id, group_id, event_id, ingest_request_id, occurred_at, received_at, severity, type) values (${uuidv7()}, ${o}, ${r.projectId}, ${r.envId}, ${r.serviceId}, ${groupId}, ${uuidv7()}, ${requestId}, ${now}, ${now}, 'error', 'Boom')`);
    await tx.execute(sql`insert into log_records (id, organization_id, project_id, environment_id, service_id, ingest_request_id, event_id, occurred_at, received_at, severity, message) values (${uuidv7()}, ${o}, ${r.projectId}, ${r.envId}, ${r.serviceId}, ${requestId}, ${uuidv7()}, ${now}, ${now}, 'info', 'hello')`);
    await tx.execute(sql`insert into metric_series (id, organization_id, project_id, environment_id, service_id, name, kind, attribute_hash) values (${seriesId}, ${o}, ${r.projectId}, ${r.envId}, ${r.serviceId}, 'cpu', 'gauge', repeat('a', 64))`);
    await tx.execute(sql`insert into metric_points (organization_id, project_id, series_id, occurred_at, event_id, received_at, ingest_request_id, value) values (${o}, ${r.projectId}, ${seriesId}, ${now}, ${uuidv7()}, ${now}, ${requestId}, 1.5)`);
    await tx.execute(sql`insert into ingest_requests (id, organization_id, project_id, environment_id, api_key_id, source, received_at, payload, payload_bytes, event_count) values (${requestId}, ${o}, ${r.projectId}, ${r.envId}, ${uuidv7()}, 'sdk', ${now}, '{}'::jsonb, 2, 1)`);
    await tx.execute(sql`insert into ingest_idempotency (organization_id, project_id, idempotency_key, request_id, request_received_at) values (${o}, ${r.projectId}, ${`k-${requestId}`}, ${requestId}, ${now})`);
    await tx.execute(sql`insert into quotas (id, organization_id) values (${uuidv7()}, ${o})`);
    await tx.execute(sql`insert into usage_counters (organization_id, project_id, period) values (${o}, ${r.projectId}, current_date)`);
    await tx.execute(sql`insert into organization_members (id, organization_id, user_id, role) values (${uuidv7()}, ${o}, ${user.id}, 'owner')`);
    await tx.execute(sql`insert into invitations (id, organization_id, email, role, token_hash, invited_by, expires_at) values (${uuidv7()}, ${o}, ${`inv-${requestId}@example.test`}, 'viewer', ${Buffer.from(requestId)}, ${user.id}, now() + interval '1 day')`);
    await tx.insert(schema.auditLogs).values({ id: uuidv7(), organizationId: o, actorType: 'system', action: 'seed.audit', data: {} });
  });
  return { ...r, userId: user.id, channelId: channel.id, ruleId, incidentId };
}

/** Row counts per table (every purge-step table plus audit_logs) for one organization, read as the OWNER under that tenant's context. */
export async function orgCounts(orgId: string): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const t of [...PURGE_STEPS.map((s) => s.table), 'audit_logs']) {
    const r = await ownerQuery(orgId, `select count(*)::int as n from ${t} where organization_id = $1`, [orgId]);
    out[t] = r.rows[0].n as number;
  }
  return out;
}

export const ZERO_EXCEPT_AUDIT = (c: Record<string, number>) => Object.entries(c).filter(([t, n]) => t !== 'audit_logs' && n > 0);

/** Soft-deletes the organization `daysAgo` days in the past (fixture: the deletion service itself stamps now(); tests need an old deletion). */
export async function softDelete(orgId: string, daysAgo: number): Promise<void> {
  await ownerQuery(orgId, `update organizations set deleted_at = now() - make_interval(days => $2::int) where id = $1`, [orgId, daysAgo]);
}
