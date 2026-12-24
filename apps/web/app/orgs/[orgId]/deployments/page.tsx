import Link from 'next/link';
import { notFound } from 'next/navigation';
import { ApiError } from '../../../../lib/api-core';
import { DeploymentFilters } from '../../../../components/deployment-filters';
import { DeploymentTable } from '../../../../components/deployment-table';
import { STATUSES, listDeployments, listProjects, type ProjectOption } from './api';

export const dynamic = 'force-dynamic';

type SP = { project?: string; environment?: string; status?: string; release?: string; cursor?: string };
const first = (v: unknown): string => (typeof v === 'string' ? v : '');

export default async function DeploymentsPage({ params, searchParams }: { params: Promise<{ orgId: string }>; searchParams: Promise<SP> }) {
  const { orgId } = await params;
  const sp = await searchParams;
  const values = { project: first(sp.project), environment: first(sp.environment), status: (STATUSES as readonly string[]).includes(first(sp.status)) ? first(sp.status) : '', release: first(sp.release).slice(0, 128) };
  let projects: ProjectOption[] = [];
  let page;
  try {
    projects = await listProjects(orgId).catch(() => []);
    page = await listDeployments(orgId, { ...values, cursor: first(sp.cursor) }); // a 401 redirects to login inside the helper
  } catch (e) {
    if (e instanceof ApiError && e.notFound) notFound();
    return (
      <>
        <h1>Deployments</h1>
        <div className="error" role="alert">{e instanceof ApiError && e.forbidden ? 'You do not have permission to view deployments.' : `Could not load deployments${e instanceof ApiError ? ` (${e.status})` : ''}. Is the API running?`}</div>
      </>
    );
  }
  const qs = new URLSearchParams(Object.entries(values).filter(([, v]) => v));
  return (
    <>
      <h1>Deployments</h1>
      <DeploymentFilters orgId={orgId} projects={projects} values={values} />
      <DeploymentTable orgId={orgId} items={page.items} />
      {page.nextCursor && <p><Link href={`/orgs/${orgId}/deployments?${qs.toString()}${qs.size ? '&' : ''}cursor=${encodeURIComponent(page.nextCursor)}`}>Older deployments</Link></p>}
    </>
  );
}
