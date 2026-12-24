import Link from 'next/link';
import { notFound } from 'next/navigation';
import { ApiError } from '../../../../lib/api';
import { listProjects } from '../../../../lib/dependencies-api';

export const dynamic = 'force-dynamic';

/** Minimal project area: the entry point to the per-project service graph (A4.4). */
export default async function ProjectsPage({ params }: { params: Promise<{ orgId: string }> }) {
  const { orgId } = await params;
  let projects;
  try {
    projects = await listProjects(orgId);
  } catch (e) {
    if (e instanceof ApiError && e.notFound) notFound();
    return <><h1>Projects</h1><div className="error" role="alert">{e instanceof ApiError && e.forbidden ? 'You do not have permission to view projects.' : 'Could not load projects.'}</div></>;
  }
  return (
    <>
      <h1>Projects</h1>
      {projects.length === 0 ? <div className="empty">No projects yet.</div> : (
        <table>
          <thead><tr><th>Project</th><th>Service graph</th></tr></thead>
          <tbody>
            {projects.filter((p) => !p.archivedAt).map((p) => (
              <tr key={p.id}>
                <td><span className="title">{p.name}</span> <span className="muted">{p.slug}</span></td>
                <td><Link href={`/orgs/${encodeURIComponent(orgId)}/projects/${encodeURIComponent(p.id)}/services`}>Services and dependencies</Link></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}
