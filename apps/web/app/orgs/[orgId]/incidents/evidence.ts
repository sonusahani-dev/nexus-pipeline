// Pure helpers of the incident evidence UI: human text for link reasons and evidence (plan A3.3 shapes), and the mapping of a deployment link to the
// DeploymentCard model. Every returned string is rendered as a React text node; values from evidence are interpolated as plain strings only.
import type { IncidentLink } from './api';

const s = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : '');
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const rec = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

export const REASON_LABELS: Record<string, string> = {
  rule_fired: 'fired by a rule', same_trace: 'shares a trace', dependency: 'related service dependency', deployment_window: 'deployed shortly before the incident opened', manual: 'attached by a person',
};
export const reasonLabel = (reason: string | null): string => (reason ? (REASON_LABELS[reason] ?? reason.replace(/_/g, ' ')) : 'no reason recorded');

function seconds(n: number | null): string {
  if (n === null) return 'an unknown time';
  const a = Math.abs(Math.round(n));
  return a < 120 ? `${a} s` : `${Math.round(a / 60)} min`;
}

/** One sentence explaining WHY the evidence is linked, from the stored evidence object. Unknown shapes fall back to the reason label. */
export function evidenceText(l: Pick<IncidentLink, 'reason' | 'evidence'>): string {
  const e = rec(l.evidence);
  switch (l.reason) {
    case 'same_trace': return `Shares trace ${s(e.trace_id) || 'unknown'} with an error group of this incident; the closest events were ${seconds(num(e.max_gap_seconds))} apart.`;
    case 'dependency': {
      const rel = e.direction === 'depends_on' ? 'the anchor service depends on this service' : e.direction === 'dependency_of' ? 'this service depends on the anchor service' : 'the two services are related';
      return `One-hop service dependency (${s(e.edge_source) || 'unknown source'}): ${rel}; first seen ${seconds(num(e.gap_seconds))} from the anchor group's last event.`;
    }
    case 'deployment_window': return `Deployed ${seconds(num(e.delta_seconds))} before this incident opened. Association by time, not a proven cause.`;
    case 'manual': return s(e.note) ? `Attached by a person: ${s(e.note)}` : 'Attached by a person.';
    case 'rule_fired': return 'This signal fired the rule that opened or updated the incident.';
    default: return reasonLabel(l.reason);
  }
}

export interface DeploymentLinkView { deploymentId: string; release: string; status: string; serviceName: string | null; occurredAt: string; minutesBefore: number; reasons: string[] }

/** Maps a `deployment` link (evidence of the link-deployment consumer) to the DeploymentCard suspect model. Null when the link has no usable deployment id. */
export function deploymentLinkView(l: IncidentLink): DeploymentLinkView | null {
  const e = rec(l.evidence);
  const id = l.ref_id ?? (s(e.deployment_id) || null);
  if (!id) return null;
  const status = s(e.status) || 'unknown';
  const reasons = ['deployed_before_signal', ...(status === 'failed' ? ['deployment_failed'] : []), ...(status === 'rolled_back' ? ['rolled_back'] : []), ...(e.service_id ? ['same_service'] : ['project_wide'])];
  return {
    deploymentId: id, release: s(e.release) || l.ref_text || 'deployment', status, serviceName: e.service_id ? 'a service of this incident' : null,
    occurredAt: s(e.deployed_at), minutesBefore: Math.max(0, Math.round((num(e.delta_seconds) ?? 0) / 60)), reasons,
  };
}
