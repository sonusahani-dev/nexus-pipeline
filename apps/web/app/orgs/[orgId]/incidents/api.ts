// Server-side API access of the incidents pages. Reads use sessionGet; mutations reuse ruleRequest (same-origin check, per-request CSRF token fetched
// server-side, cookie forwarded, problem+json kept), so no token ever reaches the browser.
import { can, type Role } from '../../../../lib/rbac';
import { listMembers, type Member } from '../../../../lib/api';
import { sessionGet } from '../../../../lib/server';
import { ruleRequest, type RuleCallResult } from '../rules/api';
import { assignableMembers } from './logic';

const enc = encodeURIComponent;

export interface IncidentListItem {
  id: string; number: number; title: string; status: string; severity: string; project_id: string; environment_id: string; service_id: string | null;
  assignee_user_id: string | null; opened_at: string; last_signal_at: string | null; resolved_at: string | null; reopened_count: number; suppressed: boolean; links_count: number;
}
export interface IncidentPage { items: IncidentListItem[]; next_cursor: string | null }
export interface IncidentSummary { open_by_severity: Record<string, number>; open_by_status: Record<string, number>; open_by_service: Array<{ service_id: string | null; count: number; max_severity: string }> }
export interface IncidentDetail {
  id: string; number: number; title: string; summary: string | null; status: string; severity: string; project_id: string; environment_id: string; service_id: string | null;
  assignee_user_id: string | null; assignee: { id: string; name: string } | null; opened_at: string; last_signal_at: string | null; resolved_at: string | null;
  resolution_type: string | null; resolution_note: string | null; postmortem: string | null; reopened_count: number; suppressed_until: string | null; suppress_reason: string | null;
  suppressed: boolean; version: number; allowed_transitions: string[]; links_count: number; comments_count: number;
}
export interface TimelineEvent { id: string; occurred_at: string; actor_type: string; actor_id: string | null; actor_name?: string; kind: string; data: Record<string, unknown> | null }
export interface IncidentLink { id: string; kind: string; ref_id: string | null; ref_text: string | null; reason: string | null; correlator: string | null; correlator_version?: number | null; evidence?: Record<string, unknown> | null; added_by_type: string; added_at: string; removed_at: string | null }
export interface RelatedCandidate {
  group: { id: string; type: string; title: string | null; status: string; service_id: string; service_name: string | null; first_seen_at: string; last_seen_at: string; occurrence_count: number };
  onset_delta_seconds: number; reason: 'same_onset';
}
export interface IncidentComment { id: string; author_id: string | null; author_name?: string; body: string; deleted: boolean; created_at: string; edited_at: string | null }

export const listIncidents = (orgId: string, query: string): Promise<IncidentPage> => sessionGet(`/orgs/${enc(orgId)}/incidents?${query}`);
export const getIncidentSummary = (orgId: string): Promise<IncidentSummary> => sessionGet(`/orgs/${enc(orgId)}/incidents/summary`);
export const getIncident = (orgId: string, id: string): Promise<IncidentDetail> => sessionGet(`/orgs/${enc(orgId)}/incidents/${enc(id)}`);
export const getTimeline = (orgId: string, id: string): Promise<{ items: TimelineEvent[]; next_cursor: string | null }> => sessionGet(`/orgs/${enc(orgId)}/incidents/${enc(id)}/timeline?limit=200`);
export const getLinks = (orgId: string, id: string): Promise<{ items: IncidentLink[] }> => sessionGet(`/orgs/${enc(orgId)}/incidents/${enc(id)}/links`);
export const getRelatedCandidates = (orgId: string, id: string): Promise<{ items: RelatedCandidate[] }> => sessionGet(`/orgs/${enc(orgId)}/incidents/${enc(id)}/related-candidates?limit=20`);
export const getComments = (orgId: string, id: string): Promise<{ items: IncidentComment[]; next_cursor: string | null }> => sessionGet(`/orgs/${enc(orgId)}/incidents/${enc(id)}/comments?limit=200`);

/** Members that may be assigned (incident.manage). Empty when the viewer cannot list members. */
export async function listAssignable(orgId: string, role: Role | undefined): Promise<Member[]> {
  if (!role || !can(role, 'member.read')) return [];
  try { return assignableMembers(await listMembers(orgId)); } catch { return []; }
}

export const incidentRequest = <T = unknown>(path: string, method: string, body?: unknown): Promise<RuleCallResult<T>> => ruleRequest<T>(path, method, body);

export async function getLatestInvestigation(orgId: string, incidentId: string) {
  const list = await sessionGet<{ items: Array<{ id: string }> }>(`/orgs/${enc(orgId)}/incidents/${enc(incidentId)}/investigations`);
  const first = list.items[0];
  if (!first) return null;
  return sessionGet<import('../../../../components/incident-ai-investigation').AiInvestigationDetail>(
    `/orgs/${enc(orgId)}/investigations/${enc(first.id)}`,
  );
}
