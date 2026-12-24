import Link from 'next/link';
import { notFound } from 'next/navigation';
import { ApiError, listOrgs } from '../../../../lib/api';
import { can } from '../../../../lib/rbac';
import { RuleList } from '../../../../components/rule-list';
import { listProjects, listRules } from './api';

export const dynamic = 'force-dynamic';

export default async function RulesPage({ params, searchParams }: { params: Promise<{ orgId: string }>; searchParams: Promise<{ cursor?: string }> }) {
  const { orgId } = await params;
  const { cursor } = await searchParams;
  let page, projects, role;
  try {
    [page, projects, role] = await Promise.all([listRules(orgId, cursor), listProjects(orgId), listOrgs().then((o) => o.items.find((x) => x.id === orgId)?.role)]);
  } catch (e) {
    if (e instanceof ApiError && e.notFound) notFound();
    return (
      <>
        <h1>Rules</h1>
        <div className="error" role="alert">{e instanceof ApiError && e.forbidden ? 'You do not have permission to view rules.' : `Could not load rules${e instanceof ApiError ? ` (${e.status})` : ''}. Is the API running?`}</div>
      </>
    );
  }
  const projectNames = Object.fromEntries(projects.map((p) => [p.id, p.name]));
  const envNames = Object.fromEntries(projects.flatMap((p) => p.environments.map((e) => [e.id, e.name])));
  return (
    <>
      <h1>Rules</h1>
      {role && can(role, 'rule.manage') && <p><Link href={`/orgs/${encodeURIComponent(orgId)}/rules/new`}>New rule</Link></p>}
      <RuleList orgId={orgId} items={page.items} role={role} projectNames={projectNames} envNames={envNames} />
      {page.next_cursor && <p><Link href={`/orgs/${encodeURIComponent(orgId)}/rules?cursor=${encodeURIComponent(page.next_cursor)}`}>More rules</Link></p>}
    </>
  );
}
