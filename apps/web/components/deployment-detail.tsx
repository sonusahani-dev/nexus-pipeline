import Link from 'next/link';
import type { DeploymentDetail } from '../app/orgs/[orgId]/deployments/api';
import { DeploymentStatusBadge, commitLinkTarget, safeHttpUrl } from './deployment-table';

/** Read-only detail: no "record deployment" or edit control exists (recording is through ingestion only). All values are text nodes. */
export function DeploymentDetailView({ orgId, detail }: { orgId: string; detail: DeploymentDetail }) {
  const d = detail.deployment;
  const commit = commitLinkTarget(d.repository, d.commitSha);
  const ci = safeHttpUrl(d.url);
  return (
    <>
      <h1>{d.release} <DeploymentStatusBadge status={d.status} /></h1>
      <dl>
        <dt>Occurred</dt><dd>{d.occurredAt}</dd>
        <dt>Environment</dt><dd>{d.environment}</dd>
        <dt>Service</dt><dd>{d.service ?? 'whole project'}</dd>
        {d.previousRelease && (<><dt>Previous release</dt><dd>{d.previousRelease}</dd></>)}
        {d.commitSha && (<><dt>Commit</dt><dd>{commit ? <a href={commit} rel="noopener noreferrer nofollow" target="_blank">{d.commitSha}</a> : d.commitSha}</dd></>)}
        {d.repository && (<><dt>Repository</dt><dd>{d.repository}</dd></>)}
        {d.url && (<><dt>CI run</dt><dd>{ci ? <a href={ci} rel="noopener noreferrer nofollow" target="_blank">{ci}</a> : d.url.slice(0, 200)}</dd></>)}
        {d.flags.length > 0 && (<><dt>Flags</dt><dd>{d.flags.join(', ')}</dd></>)}
      </dl>
      <h2>Linked incidents</h2>
      {detail.linkedIncidents.length === 0 ? <div className="empty">No incident is linked to this deployment.</div> : (
        <ul>{detail.linkedIncidents.map((i) => <li key={i.id}><Link href={`/orgs/${orgId}/incidents/${i.id}`}>#{i.number} {i.title}</Link> <span className="pill">{i.status}</span> <span className="pill">{i.severity}</span></li>)}</ul>
      )}
    </>
  );
}
