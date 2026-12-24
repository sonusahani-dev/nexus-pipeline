import { notFound } from 'next/navigation';
import { ApiError, itemsOf } from '../../../../lib/api-core';
import { sessionGet } from '../../../../lib/server';
import { LogExplorer, type ProjectOpt } from '../../../../components/log-explorer';

export const dynamic = 'force-dynamic';

type SP = { project?: string; environment?: string; q?: string; range?: string };
const first = (v: unknown): string => (typeof v === 'string' ? v : '');

export default async function LogsPage({ params, searchParams }: { params: Promise<{ orgId: string }>; searchParams: Promise<SP> }) {
  const { orgId } = await params;
  const sp = await searchParams;
  let projects: ProjectOpt[];
  try {
    projects = itemsOf<ProjectOpt>(await sessionGet<unknown>(`/orgs/${encodeURIComponent(orgId)}/projects?limit=100`)); // a 401 redirects to login inside the helper
  } catch (e) {
    if (e instanceof ApiError && e.notFound) notFound();
    return (
      <>
        <h1>Logs</h1>
        <div className="error" role="alert">{e instanceof ApiError && e.forbidden ? 'You do not have permission to view logs.' : `Could not load projects${e instanceof ApiError ? ` (${e.status})` : ''}. Is the API running?`}</div>
      </>
    );
  }
  const project = projects.find((p) => p.id === first(sp.project)) ?? projects[0];
  if (!project) return (<><h1>Logs</h1><div className="empty">Create a project first, then send logs with the SDK.</div></>);
  const env = project.environments.find((e) => e.id === first(sp.environment)) ?? project.environments.find((e) => e.name === 'production') ?? project.environments[0];
  const range = ['15m', '1h', '6h', '24h'].includes(first(sp.range)) ? first(sp.range) : '1h';
  return (
    <>
      <h1>Logs</h1>
      <LogExplorer orgId={orgId} projects={projects} init={{ project: project.id, environment: env?.id ?? '', q: first(sp.q).slice(0, 512), range }} />
    </>
  );
}
