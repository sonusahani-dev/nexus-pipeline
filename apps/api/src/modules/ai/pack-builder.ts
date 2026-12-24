// Deterministic, tenant-scoped SQL collectors and Evidence Pack builder (AI-GOVERNANCE sections 3 & 4).
// Queries only under the caller's TenantTx (withTenant). Redacts BEFORE hashing or persistence.
import crypto from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { TenantTx } from '@nexus/database';
import { AI_BUDGET_DEFAULTS, type LlmProvider } from './provider.js';
import { redactAttributes, redactText } from './redactor.js';
import { SYSTEM_PROMPT_V1 } from './validator.js';

export type EvidenceKind =
  | 'error_group'
  | 'log_cluster'
  | 'metric_series'
  | 'deployment'
  | 'timeline_event'
  | 'trace_correlation';

export interface EvidenceItem {
  evidence_id: string;
  kind: EvidenceKind;
  source: { table: string; ref: Record<string, string> };
  time_range: { start: string; end: string };
  stats: Record<string, number | string>;
  samples: Array<{ text: string; occurred_at: string }>;
  priority: number;
}

export interface EvidencePack {
  pack_version: 1;
  investigation_id: string;
  incident: {
    id: string;
    number: number;
    title: string;
    severity: string;
    first_signal_at: string;
    status: string;
  };
  window: { start: string; end: string };
  items: EvidenceItem[];
  budgets: { max_items: number; max_input_tokens: number };
  omitted: Array<{ kind: string; reason: string; count: number }>;
  pack_hash: string;
}

export function makeEvidenceId(kind: EvidenceKind, table: string, key: string, range: string): string {
  const digest = crypto
    .createHash('sha256')
    .update(`${table}|${key}|${range}`)
    .digest('hex')
    .slice(0, 12);
  return `ev_${kind}_${digest}`;
}

function canonicalJson(v: unknown): string {
  return JSON.stringify(v, (_k, x) =>
    x && typeof x === 'object' && !Array.isArray(x)
      ? Object.fromEntries(Object.entries(x as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)))
      : x,
  );
}

export function formatPackUserMessage(pack: Omit<EvidencePack, 'pack_hash'> | EvidencePack): string {
  return [
    'Analyze the following incident evidence pack and return structured JSON matching the output schema.',
    '<DATA>',
    JSON.stringify(pack),
    '</DATA>',
  ].join('\n');
}

/**
 * Collects deterministic, tenant-scoped evidence items for an incident and redacts all samples/attributes.
 */
export async function collectIncidentEvidence(
  tx: TenantTx,
  organizationId: string,
  incidentId: string,
): Promise<{
  incident: EvidencePack['incident'];
  window: { start: string; end: string };
  items: EvidenceItem[];
}> {
  const incRes = await tx.execute(sql`
    SELECT id, project_id, environment_id, service_id, number::int AS number, title, severity, status,
           first_signal_at, opened_at, resolved_at
    FROM incidents
    WHERE organization_id = ${organizationId} AND id = ${incidentId}
    LIMIT 1
  `);
  const inc = incRes.rows[0] as
    | {
        id: string;
        project_id: string;
        environment_id: string;
        service_id: string | null;
        number: number;
        title: string;
        severity: string;
        status: string;
        first_signal_at: Date | string;
        resolved_at: Date | string | null;
      }
    | undefined;

  if (!inc) {
    throw new Error(`Incident ${incidentId} not found in organization ${organizationId}`);
  }

  const onsetMs = new Date(inc.first_signal_at).getTime();
  const winStartMs = onsetMs - 30 * 60_000;
  const maxEndMs = inc.resolved_at ? Math.min(Date.now(), new Date(inc.resolved_at).getTime()) : Math.min(Date.now(), onsetMs + 2 * 3_600_000);
  const winEndMs = Math.max(maxEndMs, onsetMs + 60_000);
  const winStartIso = new Date(winStartMs).toISOString();
  const winEndIso = new Date(winEndMs).toISOString();
  const deployStartIso = new Date(winStartMs - 60 * 60_000).toISOString();
  const baselineStartIso = new Date(winStartMs - 30 * 60_000).toISOString();
  const rangeKey = `${winStartIso}..${winEndIso}`;

  const items: EvidenceItem[] = [];

  // 1. Error groups (top 15 by occurrence_count and recency)
  const egRes = await tx.execute(sql`
    SELECT eg.id, eg.type, eg.title, eg.occurrence_count::int AS occurrence_count,
           eg.first_seen_at, eg.last_seen_at, s.name AS service_name
    FROM error_groups eg
    LEFT JOIN services s ON s.id = eg.service_id AND s.organization_id = eg.organization_id
    WHERE eg.organization_id = ${organizationId}
      AND eg.project_id = ${inc.project_id}
      AND eg.environment_id = ${inc.environment_id}
      AND eg.last_seen_at >= ${winStartIso}::timestamptz
      AND eg.first_seen_at <= ${winEndIso}::timestamptz
    ORDER BY eg.occurrence_count DESC, eg.last_seen_at DESC
    LIMIT 15
  `);

  for (const row of egRes.rows as Array<Record<string, unknown>>) {
    const groupId = String(row.id);
    const sampRes = await tx.execute(sql`
      SELECT message, occurred_at
      FROM error_events
      WHERE organization_id = ${organizationId} AND group_id = ${groupId}
        AND occurred_at >= ${winStartIso}::timestamptz AND occurred_at <= ${winEndIso}::timestamptz
      ORDER BY occurred_at DESC
      LIMIT 3
    `);
    const samples = (sampRes.rows as Array<{ message: string; occurred_at: Date | string }>).map((s) => ({
      text: redactText(s.message, 500),
      occurred_at: new Date(s.occurred_at).toISOString(),
    }));
    const count = Number(row.occurrence_count ?? 0);
    items.push({
      evidence_id: makeEvidenceId('error_group', 'error_groups', groupId, rangeKey),
      kind: 'error_group',
      source: { table: 'error_groups', ref: { id: groupId, service: String(row.service_name ?? 'unknown') } },
      time_range: {
        start: new Date(row.first_seen_at as string).toISOString(),
        end: new Date(row.last_seen_at as string).toISOString(),
      },
      stats: {
        type: redactText(String(row.type ?? 'Error'), 120),
        title: redactText(String(row.title ?? ''), 200),
        service: String(row.service_name ?? 'unknown'),
        occurrence_count: count,
      },
      samples,
      priority: 100 + Math.min(50, Math.log10(Math.max(1, count)) * 15),
    });
  }

  // 2. Log clusters (top 15, errors/warn prioritized)
  const logRes = await tx.execute(sql`
    SELECT severity, left(message, 120) AS msg_prefix, count(*)::int AS cnt,
           min(occurred_at) AS first_at, max(occurred_at) AS last_at
    FROM log_records
    WHERE organization_id = ${organizationId}
      AND project_id = ${inc.project_id}
      AND environment_id = ${inc.environment_id}
      AND occurred_at >= ${winStartIso}::timestamptz AND occurred_at <= ${winEndIso}::timestamptz
    GROUP BY severity, left(message, 120)
    ORDER BY (CASE severity WHEN 'error' THEN 3 WHEN 'fatal' THEN 4 WHEN 'warn' THEN 2 ELSE 1 END) DESC, cnt DESC
    LIMIT 15
  `);

  for (const row of logRes.rows as Array<Record<string, unknown>>) {
    const prefix = redactText(String(row.msg_prefix ?? ''), 120);
    const sev = String(row.severity ?? 'info');
    const cnt = Number(row.cnt ?? 0);
    items.push({
      evidence_id: makeEvidenceId('log_cluster', 'log_records', `${sev}:${prefix}`, rangeKey),
      kind: 'log_cluster',
      source: { table: 'log_records', ref: { severity: sev } },
      time_range: {
        start: new Date(row.first_at as string).toISOString(),
        end: new Date(row.last_at as string).toISOString(),
      },
      stats: { severity: sev, count: cnt, template: prefix },
      samples: [{ text: prefix, occurred_at: new Date(row.last_at as string).toISOString() }],
      priority: (sev === 'error' || sev === 'fatal' ? 75 : sev === 'warn' ? 55 : 25) + Math.min(20, cnt),
    });
  }

  // 3. Metric series (top 10 by delta vs baseline)
  const metRes = await tx.execute(sql`
    SELECT ms.name,
           avg(CASE WHEN mp.occurred_at >= ${winStartIso}::timestamptz THEN mp.value END) AS win_avg,
           max(CASE WHEN mp.occurred_at >= ${winStartIso}::timestamptz THEN mp.value END) AS win_max,
           avg(CASE WHEN mp.occurred_at < ${winStartIso}::timestamptz THEN mp.value END) AS base_avg,
           count(CASE WHEN mp.occurred_at >= ${winStartIso}::timestamptz THEN 1 END)::int AS points
    FROM metric_series ms
    JOIN metric_points mp ON mp.organization_id = ms.organization_id AND mp.series_id = ms.id
    WHERE ms.organization_id = ${organizationId}
      AND ms.project_id = ${inc.project_id}
      AND ms.environment_id = ${inc.environment_id}
      AND mp.occurred_at >= ${baselineStartIso}::timestamptz AND mp.occurred_at <= ${winEndIso}::timestamptz
    GROUP BY ms.name
    HAVING count(CASE WHEN mp.occurred_at >= ${winStartIso}::timestamptz THEN 1 END) > 0
    ORDER BY abs(coalesce(avg(CASE WHEN mp.occurred_at >= ${winStartIso}::timestamptz THEN mp.value END), 0)
               - coalesce(avg(CASE WHEN mp.occurred_at < ${winStartIso}::timestamptz THEN mp.value END), 0)) DESC
    LIMIT 10
  `);

  for (const row of metRes.rows as Array<Record<string, unknown>>) {
    const name = String(row.name);
    const winAvg = Number(Number(row.win_avg ?? 0).toFixed(4));
    const winMax = Number(Number(row.win_max ?? 0).toFixed(4));
    const baseAvg = row.base_avg !== null && row.base_avg !== undefined ? Number(Number(row.base_avg).toFixed(4)) : 0;
    const delta = Number((winAvg - baseAvg).toFixed(4));
    items.push({
      evidence_id: makeEvidenceId('metric_series', 'metrics', name, rangeKey),
      kind: 'metric_series',
      source: { table: 'metrics', ref: { name } },
      time_range: { start: winStartIso, end: winEndIso },
      stats: { name, window_avg: winAvg, window_max: winMax, baseline_avg: baseAvg, delta, points: Number(row.points ?? 0) },
      samples: [],
      priority: 80 + Math.min(30, Math.abs(delta) * 10),
    });
  }

  // 4. Deployments (up to 5 in window + preceding 60m)
  const depRes = await tx.execute(sql`
    SELECT id, release, status, commit_sha, occurred_at
    FROM deployments
    WHERE organization_id = ${organizationId}
      AND project_id = ${inc.project_id}
      AND environment_id = ${inc.environment_id}
      AND occurred_at >= ${deployStartIso}::timestamptz AND occurred_at <= ${winEndIso}::timestamptz
    ORDER BY occurred_at DESC
    LIMIT 5
  `);

  for (const row of depRes.rows as Array<Record<string, unknown>>) {
    const depId = String(row.id);
    const occIso = new Date(row.occurred_at as string).toISOString();
    items.push({
      evidence_id: makeEvidenceId('deployment', 'deployments', depId, rangeKey),
      kind: 'deployment',
      source: { table: 'deployments', ref: { id: depId } },
      time_range: { start: occIso, end: occIso },
      stats: {
        release: redactText(String(row.release ?? ''), 80),
        status: String(row.status ?? ''),
        ...(row.commit_sha ? { commit_sha: String(row.commit_sha).slice(0, 40) } : {}),
      },
      samples: [],
      priority: String(row.status) === 'failed' ? 95 : 65,
    });
  }

  // 5. Incident timeline events (up to 10)
  const tlRes = await tx.execute(sql`
    SELECT id, kind, actor_type, data, occurred_at
    FROM incident_events
    WHERE organization_id = ${organizationId} AND incident_id = ${incidentId}
    ORDER BY occurred_at ASC
    LIMIT 10
  `);

  for (const row of tlRes.rows as Array<Record<string, unknown>>) {
    const evId = String(row.id);
    const occIso = new Date(row.occurred_at as string).toISOString();
    const redactedData = JSON.stringify(redactAttributes(row.data ?? {}));
    items.push({
      evidence_id: makeEvidenceId('timeline_event', 'incident_events', evId, rangeKey),
      kind: 'timeline_event',
      source: { table: 'incident_events', ref: { id: evId } },
      time_range: { start: occIso, end: occIso },
      stats: { kind: String(row.kind ?? ''), actor_type: String(row.actor_type ?? '') },
      samples: [{ text: redactText(redactedData, 500), occurred_at: occIso }],
      priority: 60,
    });
  }

  // 6. Trace-id correlations (top 5 distinct trace_ids from error_events)
  const trRes = await tx.execute(sql`
    SELECT trace_id, count(*)::int AS cnt, min(occurred_at) AS first_at, max(occurred_at) AS last_at
    FROM error_events
    WHERE organization_id = ${organizationId}
      AND project_id = ${inc.project_id}
      AND environment_id = ${inc.environment_id}
      AND trace_id IS NOT NULL
      AND occurred_at >= ${winStartIso}::timestamptz AND occurred_at <= ${winEndIso}::timestamptz
    GROUP BY trace_id
    ORDER BY cnt DESC
    LIMIT 5
  `);

  for (const row of trRes.rows as Array<Record<string, unknown>>) {
    const traceId = redactText(String(row.trace_id), 64);
    items.push({
      evidence_id: makeEvidenceId('trace_correlation', 'error_events', traceId, rangeKey),
      kind: 'trace_correlation',
      source: { table: 'error_events', ref: { trace_id: traceId } },
      time_range: {
        start: new Date(row.first_at as string).toISOString(),
        end: new Date(row.last_at as string).toISOString(),
      },
      stats: { trace_id: traceId, error_count: Number(row.cnt ?? 0) },
      samples: [],
      priority: 50,
    });
  }

  return {
    incident: {
      id: inc.id,
      number: inc.number,
      title: redactText(inc.title, 200),
      severity: inc.severity,
      first_signal_at: new Date(inc.first_signal_at).toISOString(),
      status: inc.status,
    },
    window: { start: winStartIso, end: winEndIso },
    items,
  };
}

/**
 * Builds a deterministic, budgeted EvidencePack using the provider's own `countTokens()` mechanism
 * (never enforcing budgets with a `chars/3.5` constant).
 */
export async function buildEvidencePack(opts: {
  investigationId: string;
  incident: EvidencePack['incident'];
  window: { start: string; end: string };
  items: EvidenceItem[];
  provider: Pick<LlmProvider, 'countTokens'>;
  maxItems?: number;
  maxInputTokens?: number;
}): Promise<{ pack: EvidencePack; providerInputTokens: number }> {
  const maxItems = opts.maxItems ?? AI_BUDGET_DEFAULTS.maxItems;
  const maxInputTokens = opts.maxInputTokens ?? AI_BUDGET_DEFAULTS.maxInputTokens;

  const sorted = [...opts.items].sort((a, b) => b.priority - a.priority || a.evidence_id.localeCompare(b.evidence_id));
  const kept = sorted.slice(0, maxItems);
  const omittedCounts: Record<string, number> = {};
  for (const dropped of sorted.slice(maxItems)) {
    omittedCounts[dropped.kind] = (omittedCounts[dropped.kind] ?? 0) + 1;
  }

  const makeDraft = (currentItems: EvidenceItem[]): Omit<EvidencePack, 'pack_hash'> => ({
    pack_version: 1,
    investigation_id: opts.investigationId,
    incident: opts.incident,
    window: opts.window,
    items: currentItems,
    budgets: { max_items: maxItems, max_input_tokens: maxInputTokens },
    omitted: Object.entries(omittedCounts).map(([kind, count]) => ({ kind, reason: 'budget', count })),
  });

  // Trim whole lowest-priority items until provider.countTokens fits maxInputTokens.
  let providerInputTokens = await opts.provider.countTokens({
    system: SYSTEM_PROMPT_V1,
    input: formatPackUserMessage(makeDraft(kept)),
  });

  while (providerInputTokens > maxInputTokens && kept.length > 0) {
    const removed = kept.pop()!;
    omittedCounts[removed.kind] = (omittedCounts[removed.kind] ?? 0) + 1;
    providerInputTokens = await opts.provider.countTokens({
      system: SYSTEM_PROMPT_V1,
      input: formatPackUserMessage(makeDraft(kept)),
    });
  }

  const draft = makeDraft(kept);
  const pack_hash = crypto.createHash('sha256').update(canonicalJson(draft)).digest('hex');
  return {
    pack: { ...draft, pack_hash },
    providerInputTokens,
  };
}
