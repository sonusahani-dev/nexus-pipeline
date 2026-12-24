import { notFound } from 'next/navigation';
import { ApiError, listMembers, listOrgs } from '../../../../lib/api';
import { can } from '../../../../lib/rbac';
import { ChannelForm } from '../../../../components/channel-form';
import { ChannelList } from '../../../../components/channel-list';
import { createChannelAction } from '../../../actions/channels';
import { listProjects } from '../rules/api';
import { listChannels } from './api';
import { emptyChannelForm, type ChannelFormValues } from './form-logic';

export const dynamic = 'force-dynamic';

export default async function ChannelsPage({ params }: { params: Promise<{ orgId: string }> }) {
  const { orgId } = await params;
  let page, projects, role;
  try {
    [page, projects, role] = await Promise.all([listChannels(orgId), listProjects(orgId), listOrgs().then((o) => o.items.find((x) => x.id === orgId)?.role)]);
  } catch (e) {
    if (e instanceof ApiError && e.notFound) notFound();
    return (
      <>
        <h1>Notification channels</h1>
        <div className="error" role="alert">{e instanceof ApiError && e.forbidden ? 'You do not have permission to view channels.' : `Could not load channels${e instanceof ApiError ? ` (${e.status})` : ''}. Is the API running?`}</div>
      </>
    );
  }
  const manage = !!role && can(role, 'channel.manage');
  const members = manage ? await listMembers(orgId).catch(() => []) : [];
  const projectNames = Object.fromEntries(projects.map((p) => [p.id, p.name]));
  async function create(values: ChannelFormValues) { 'use server'; return createChannelAction(orgId, values); }
  return (
    <>
      <h1>Notification channels</h1>
      <p className="muted">Where alerts go. Delivery is at-least-once: webhook receivers should verify the signature and de-duplicate on the delivery id. Secrets and destinations are never shown after creation.</p>
      <ChannelList orgId={orgId} items={page.items} role={role} projectNames={projectNames} />
      {manage && (
        <>
          <h2>New channel</h2>
          <ChannelForm orgId={orgId} initial={emptyChannelForm()} members={members.map((m) => ({ userId: m.userId, name: m.name, email: m.email }))} projects={projects.map((p) => ({ id: p.id, name: p.name }))} actions={{ create }} />
        </>
      )}
    </>
  );
}
