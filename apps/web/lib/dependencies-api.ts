// Server-side client for the service dependency API (plan A4.3). Pure data fetching; every rule lives in the API.
import { itemsOf } from './api-core';
import { sessionGet } from './server';

export interface EvidenceSample { via: string; trace_id?: string; event_id?: string; at: string }
export interface DepEdge {
  id: string; source_service_id: string; target_service_id: string; directed: boolean; declared: boolean; declared_note: string | null; declared_at: string | null;
  observed_count: number; observed_first_at: string | null; observed_last_at: string | null; observed_via: string | null;
  status: 'active' | 'dismissed'; dismissed_at: string | null; effective: boolean; evidence: EvidenceSample[];
}
export interface GraphNode { service_id: string; name: string; first_seen_at: string; open_incidents: { count: number; max_severity: string | null }; last_error_at: string | null }
export interface ServiceGraph { nodes: GraphNode[]; edges: DepEdge[] }
export interface ServiceDeps {
  service: { id: string; name: string };
  depends_on: Array<DepEdge & { service: { id: string; name: string } }>;
  depended_on_by: Array<DepEdge & { service: { id: string; name: string } }>;
  co_occurs_with: Array<DepEdge & { service: { id: string; name: string } }>;
}
export interface ProjectSummary { id: string; name: string; slug: string; archivedAt: string | null }

const enc = encodeURIComponent;
export const getServiceGraph = (orgId: string, projectId: string): Promise<ServiceGraph> => sessionGet(`/orgs/${enc(orgId)}/projects/${enc(projectId)}/service-graph`);
export const getServiceDependencies = (orgId: string, projectId: string, serviceId: string): Promise<ServiceDeps> =>
  sessionGet(`/orgs/${enc(orgId)}/projects/${enc(projectId)}/services/${enc(serviceId)}/dependencies`);
export const listProjects = async (orgId: string): Promise<ProjectSummary[]> => itemsOf<ProjectSummary>(await sessionGet(`/orgs/${enc(orgId)}/projects`));
