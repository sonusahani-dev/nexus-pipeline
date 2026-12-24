// Server-side read access of the deployments pages (no mutations exist: deployments are recorded through ingestion only, FD-12).
import { sessionGet } from '../../../../lib/server';

const enc = encodeURIComponent;

export interface DeploymentItem {
  id: string; projectId: string; environmentId: string; environment: string; serviceId: string | null; service: string | null;
  release: string; status: string; commitSha: string | null; repository: string | null; previousRelease: string | null; url: string | null;
  occurredAt: string; receivedAt: string; flags: string[];
}
export interface DeploymentPage { items: DeploymentItem[]; nextCursor: string | null }
export interface LinkedIncident { id: string; number: number; title: string; status: string; severity: string; reason: string; linkedAt: string }
export interface DeploymentDetail { deployment: DeploymentItem; linkedIncidents: LinkedIncident[] }
export interface ImpactGroup { id: string; title: string | null; type: string; service: string; status: string; firstSeenAt: string; occurrenceCount: number; regressedAt: string | null }
export interface DeploymentImpact {
  deploymentId: string; windowMinutes: number;
  windows: { before: { from: string; to: string }; after: { from: string; to: string }; afterComplete: boolean };
  eventsExpired: boolean; errorBefore: number | null; errorAfter: number | null; errorAfterOnRelease: number | null; errorAfterOnPreviousRelease: number | null;
  byService: Array<{ serviceId: string; service: string; before: number; after: number }> | null;
  newGroups: ImpactGroup[]; regressedGroups: ImpactGroup[]; note: string;
}
export interface ProjectOption { id: string; name: string; archivedAt?: string | null; environments: Array<{ id: string; name: string }> }

export const STATUSES = ['started', 'succeeded', 'failed', 'rolled_back'] as const;
export const WINDOWS = [5, 15, 30, 60, 120] as const;

export interface ListFilters { project?: string; environment?: string; status?: string; release?: string; cursor?: string }
export const listDeployments = (orgId: string, f: ListFilters): Promise<DeploymentPage> => {
  const q = new URLSearchParams({ limit: '50' });
  for (const k of ['project', 'environment', 'status', 'release', 'cursor'] as const) if (f[k]) q.set(k, f[k]!);
  return sessionGet(`/orgs/${enc(orgId)}/deployments?${q.toString()}`);
};
export const getDeployment = (orgId: string, id: string): Promise<DeploymentDetail> => sessionGet(`/orgs/${enc(orgId)}/deployments/${enc(id)}`);
export const getImpact = (orgId: string, id: string, windowMinutes: number): Promise<DeploymentImpact> => sessionGet(`/orgs/${enc(orgId)}/deployments/${enc(id)}/impact?window_minutes=${windowMinutes}`);
export async function listProjects(orgId: string): Promise<ProjectOption[]> {
  const v = await sessionGet<{ items?: ProjectOption[] } | ProjectOption[]>(`/orgs/${enc(orgId)}/projects?limit=200`);
  return (Array.isArray(v) ? v : v.items ?? []).filter((p) => !p.archivedAt);
}
