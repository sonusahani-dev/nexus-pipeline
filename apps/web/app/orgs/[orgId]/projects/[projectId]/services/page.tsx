import Link from 'next/link';
import { notFound } from 'next/navigation';
import { ApiError, listOrgs } from '../../../../../../lib/api';
import { getServiceDependencies, getServiceGraph, type ServiceDeps } from '../../../../../../lib/dependencies-api';
import { ORG_NAV } from '../../../../../../lib/nav';
import { DependencyEditor, EdgeTable, ServiceList } from '../../../../../../components/service-graph-panel';
import { ServiceGraphView } from '../../../../../../components/service-graph';
import { declareDependencyAction, dismissDependencyAction, removeDeclarationAction, restoreDependencyAction } from '../../../../../actions/dependencies';

export const dynamic = 'force-dynamic';

export default async function ServicesPage({ params, searchParams }: { params: Promise<{ orgId: string; projectId: string }>; searchParams: Promise<{ service?: string; dismissed?: string }> }) {
  const { orgId, projectId } = await params;
  const { service, dismissed } = await searchParams;
  const showDismissed = dismissed === '1';
  let graph, role;
  try {
    const [orgs, g] = await Promise.all([listOrgs(), getServiceGraph(orgId, projectId)]); // a 401 redirects to login inside the client
    role = orgs.items.find((o) => o.id === orgId)?.role;
    graph = g;
  } catch (e) {
    if (e instanceof ApiError && e.notFound) notFound();
    return (
      <>
        <h1>Services</h1>
        <div className="error" role="alert">{e instanceof ApiError && e.forbidden ? 'You do not have permission to view this project.' : `Could not load the service graph${e instanceof ApiError ? ` (${e.status})` : ''}. Is the API running?`}</div>
      </>
    );
  }
  let detail: ServiceDeps | null = null;
  if (service) {
    try { detail = await getServiceDependencies(orgId, projectId, service); } catch (e) { if (!(e instanceof ApiError && e.notFound)) throw e; }
  }
  const incidentsLive = ORG_NAV.some((n) => n.href === 'incidents' && n.enabled);
  const actions = { declare: declareDependencyAction, dismiss: dismissDependencyAction, restore: restoreDependencyAction, remove: removeDeclarationAction };
  const back = `/orgs/${encodeURIComponent(orgId)}/projects`;
  return (
    <>
      <p><Link href={back}>Projects</Link></p>
      <h1>Services</h1>
      <ServiceList nodes={graph.nodes} />
      <h2>Dependencies</h2>
      <ServiceGraphView orgId={orgId} projectId={projectId} nodes={graph.nodes} edges={graph.edges} showDismissed={showDismissed} {...(service ? { selected: service } : {})} />
      {detail && (
        <section aria-label={`Dependencies of ${detail.service.name}`}>
          <h2>{detail.service.name}</h2>
          {([['Depends on', detail.depends_on], ['Depended on by', detail.depended_on_by], ['Seen together in traces (direction unknown)', detail.co_occurs_with]] as const).map(([label, list]) => (
            <div key={label}>
              <h3>{label}</h3>
              {list.length === 0 ? <p className="muted">none</p> : <ul>{list.map((e) => <li key={e.id}>{e.service.name} <span className="muted">({e.status === 'dismissed' ? 'dismissed' : e.effective ? 'effective' : 'not yet effective'})</span></li>)}</ul>}
            </div>
          ))}
          {incidentsLive && <p><Link href={`/orgs/${encodeURIComponent(orgId)}/incidents?service_id=${encodeURIComponent(detail.service.id)}`}>Open incidents of {detail.service.name}</Link></p>}
        </section>
      )}
      <h2>All dependencies</h2>
      <EdgeTable orgId={orgId} projectId={projectId} nodes={graph.nodes} edges={graph.edges} role={role} actions={actions} showDismissed={showDismissed} />
      <DependencyEditor orgId={orgId} projectId={projectId} nodes={graph.nodes} role={role} action={declareDependencyAction} />
    </>
  );
}
