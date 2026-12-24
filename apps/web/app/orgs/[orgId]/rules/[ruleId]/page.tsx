import Link from 'next/link';
import { notFound } from 'next/navigation';
import { ApiError, listOrgs } from '../../../../../lib/api';
import { RuleControls } from '../../../../../components/rule-controls';
import { RuleFirings } from '../../../../../components/rule-firings';
import { RuleForm } from '../../../../../components/rule-form';
import { deleteRuleAction, testRuleAction, toggleRuleAction, updateRuleAction } from '../../../../actions/rules';
import { formFromRule, type RuleFormValues } from '../form-logic';
import { getRule, listFirings, listProjects } from '../api';
import { listChannelOptions } from '../../channels/api';
import { can } from '../../../../../lib/rbac';

export const dynamic = 'force-dynamic';

export default async function RuleDetailPage({ params }: { params: Promise<{ orgId: string; ruleId: string }> }) {
  const { orgId, ruleId } = await params;
  let rule, firings, projects, role;
  try {
    [rule, firings, projects, role] = await Promise.all([getRule(orgId, ruleId), listFirings(orgId, ruleId), listProjects(orgId), listOrgs().then((o) => o.items.find((x) => x.id === orgId)?.role)]);
  } catch (e) {
    if (e instanceof ApiError && e.notFound) notFound();
    return <div className="error" role="alert">{e instanceof ApiError && e.forbidden ? 'You do not have permission to view rules.' : 'Could not load the rule.'}</div>;
  }
  if (!role) notFound();
  const channels = can(role, 'channel.read') ? await listChannelOptions(orgId) : [];
  const envNames = Object.fromEntries(projects.flatMap((p) => p.environments.map((e) => [e.id, e.name])));
  async function update(expectedVersion: number, values: RuleFormValues) { 'use server'; return updateRuleAction(orgId, ruleId, expectedVersion, values); }
  async function test(environmentId?: string) { 'use server'; return testRuleAction(orgId, ruleId, environmentId); }
  async function toggle(expectedVersion: number, enabled: boolean) { 'use server'; return toggleRuleAction(orgId, ruleId, expectedVersion, enabled); }
  async function remove() { 'use server'; return deleteRuleAction(orgId, ruleId); }
  return (
    <>
      <p><Link href={`/orgs/${encodeURIComponent(orgId)}/rules`}>All rules</Link></p>
      <h1>{rule.name}</h1>
      <RuleControls role={role} enabled={rule.enabled} version={rule.version} toggle={toggle} remove={remove} />
      <h2>Definition</h2>
      <RuleForm orgId={orgId} role={role} projects={projects} initial={formFromRule(rule)} ruleId={rule.id} version={rule.version} actions={{ update, test }} channels={channels} />
      <h2>State</h2>
      <table aria-label="State per environment">
        <thead><tr><th>Environment</th><th>State</th><th>Last value</th><th>Last evaluated</th></tr></thead>
        <tbody>
          {rule.states.map((s) => (
            <tr key={s.environment_id}><td>{envNames[s.environment_id] ?? s.environment_id.slice(0, 8)}</td><td>{s.state}</td><td className="num">{s.last_value ?? '-'}</td><td className="muted">{s.last_evaluated_at ?? 'never'}</td></tr>
          ))}
        </tbody>
      </table>
      <h2>Firings</h2>
      <RuleFirings orgId={orgId} items={firings.items} envNames={envNames} />
    </>
  );
}
