import Link from 'next/link';
import { notFound } from 'next/navigation';
import { ApiError, listOrgs } from '../../../../../lib/api';
import { can } from '../../../../../lib/rbac';
import { RuleForm } from '../../../../../components/rule-form';
import { createRuleAction } from '../../../../actions/rules';
import type { RuleFormValues } from '../form-logic';
import { emptyForm } from '../form-logic';
import { listProjects } from '../api';
import { listChannelOptions } from '../../channels/api';

export const dynamic = 'force-dynamic';

export default async function NewRulePage({ params }: { params: Promise<{ orgId: string }> }) {
  const { orgId } = await params;
  let projects, role;
  try {
    [projects, role] = await Promise.all([listProjects(orgId), listOrgs().then((o) => o.items.find((x) => x.id === orgId)?.role)]);
  } catch (e) {
    if (e instanceof ApiError && e.notFound) notFound();
    return <div className="error" role="alert">Could not load projects.</div>;
  }
  if (!role || !can(role, 'rule.manage')) {
    return (
      <>
        <h1>New rule</h1>
        <div className="empty">Only admins and owners can create rules. <Link href={`/orgs/${encodeURIComponent(orgId)}/rules`}>Back to rules</Link></div>
      </>
    );
  }
  const channels = can(role, 'channel.read') ? await listChannelOptions(orgId) : [];
  async function create(values: RuleFormValues) {
    'use server';
    return createRuleAction(orgId, values);
  }
  return (
    <>
      <h1>New rule</h1>
      <RuleForm orgId={orgId} role={role} projects={projects} initial={emptyForm(projects.length === 1 ? projects[0]!.id : '')} actions={{ create }} channels={channels} />
    </>
  );
}
