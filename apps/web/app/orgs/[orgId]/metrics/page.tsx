import { notFound } from 'next/navigation';
import { ApiError, itemsOf } from '../../../../lib/api-core';
import { sessionGet } from '../../../../lib/server';
import { MetricExplorer, type ProjectOpt } from '../../../../components/metric-explorer';

export const dynamic = 'force-dynamic';

type SP = { project?: string; environment?: string; range?: string };
const first = (v: unknown): string => (typeof v === 'string' ? v : '');

export default async function MetricsPage({ params, searchParams }: { params: Promise<{ orgId: string }>; searchParams: Promise<SP> }) {
  const { orgId } = await params;
  const sp = await searchParams;
  let projects: ProjectOpt[];
  try {
    projects = itemsOf<ProjectOpt>(await sessionGet<unknown>(`/orgs/${encodeURIComponent(orgId)}/projects?limit=100`)); // a 401 redirects to login inside the helper
  } catch (e) {
    if (e instanceof ApiError && e.notFound) notFound();
    return (
      <>
        <h1>Metrics</h1>
        <div className="error" role="alert">{e instanceof ApiError && e.forbidden ? 'You do not have permission to view metrics.' : `Could not load projects${e instanceof ApiError ? ` (${e.status})` : ''}. Is the API running?`}</div>
      </>
    );
  }
  const project = projects.find((p) => p.id === first(sp.project)) ?? projects[0];
  if (!project) return (<><h1>Metrics</h1><div className="empty">Create a project first, then send metrics with the SDK or an OpenTelemetry exporter.</div></>);
  const env = project.environments.find((e) => e.id === first(sp.environment)) ?? project.environments.find((e) => e.name === 'production') ?? project.environments[0];
  const range = ['15m', '1h', '6h', '24h'].includes(first(sp.range)) ? first(sp.range) : '1h';
  return (
    <>
      <h1>Metrics</h1>
      <p className="muted">Gauges and delta counters, kept for 30 days. Pick a series to see it over time.</p>
      <MetricExplorer orgId={orgId} projects={projects} init={{ project: project.id, environment: env?.id ?? '', range }} />
    </>
  );
}
