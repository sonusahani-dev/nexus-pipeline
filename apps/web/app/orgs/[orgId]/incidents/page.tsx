import { notFound } from 'next/navigation';
import { ApiError, listOrgs } from '../../../../lib/api';
import { loadMoreIncidentsAction } from '../../../actions/incidents';
import { IncidentFilters } from '../../../../components/incident-filters';
import { IncidentSummaryBar } from '../../../../components/incident-summary';
import { IncidentTable } from '../../../../components/incident-table';
import { getIncidentSummary, listAssignable, listIncidents } from './api';
import { buildListQuery, parseFilters } from './logic';
import { listProjects } from '../rules/api';

export const dynamic = 'force-dynamic';

export default async function IncidentsPage({ params, searchParams }: { params: Promise<{ orgId: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { orgId } = await params;
  const filters = parseFilters(await searchParams);
  let page, summary, projects, role;
  try {
    [page, summary, projects, role] = await Promise.all([
      listIncidents(orgId, buildListQuery(filters, { limit: 25 })), getIncidentSummary(orgId), listProjects(orgId),
      listOrgs().then((o) => o.items.find((x) => x.id === orgId)?.role),
    ]);
  } catch (e) {
    if (e instanceof ApiError && e.notFound) notFound();
    return (
      <>
        <h1>Incidents</h1>
        <div className="error" role="alert">{e instanceof ApiError && e.forbidden ? 'You do not have permission to view incidents.' : `Could not load incidents${e instanceof ApiError ? ` (${e.status})` : ''}. Is the API running?`}</div>
      </>
    );
  }
  const members = await listAssignable(orgId, role);
  const projectNames = Object.fromEntries(projects.map((p) => [p.id, p.name]));
  const envNames = Object.fromEntries(projects.flatMap((p) => p.environments.map((e) => [e.id, e.name])));
  const memberNames = Object.fromEntries(members.map((m) => [m.userId, m.name || m.email]));
  return (
    <>
      <h1>Incidents</h1>
      <IncidentSummaryBar summary={summary} />
      <IncidentFilters orgId={orgId} filters={filters} environments={projects.flatMap((p) => p.environments)} />
      <IncidentTable orgId={orgId} initial={page} filters={filters} projectNames={projectNames} envNames={envNames} memberNames={memberNames} loadMore={loadMoreIncidentsAction} />
    </>
  );
}
