import Link from 'next/link';
import { notFound } from 'next/navigation';
import { ApiError, listMembers, listOrgs } from '../../../../../lib/api';
import { can } from '../../../../../lib/rbac';
import { ChannelControls } from '../../../../../components/channel-controls';
import { ChannelDeliveries } from '../../../../../components/channel-deliveries';
import { ChannelForm } from '../../../../../components/channel-form';
import { deleteChannelAction, deliveryStatusAction, rotateSecretAction, testChannelAction, toggleChannelAction, updateChannelAction } from '../../../../actions/channels';
import { listProjects } from '../../rules/api';
import { getChannel, listDeliveries } from '../api';
import { DISABLED_REASON_LABEL, HEALTH_LABEL, VERIFY_CURL_SNIPPET, VERIFY_NODE_SNIPPET, routingSummary, type ChannelFormValues } from '../form-logic';

export const dynamic = 'force-dynamic';

export default async function ChannelDetailPage({ params }: { params: Promise<{ orgId: string; channelId: string }> }) {
  const { orgId, channelId } = await params;
  let channel, deliveries, projects, role;
  try {
    [channel, deliveries, projects, role] = await Promise.all([getChannel(orgId, channelId), listDeliveries(orgId, channelId), listProjects(orgId), listOrgs().then((o) => o.items.find((x) => x.id === orgId)?.role)]);
  } catch (e) {
    if (e instanceof ApiError && e.notFound) notFound();
    return <div className="error" role="alert">{e instanceof ApiError && e.forbidden ? 'You do not have permission to view channels.' : 'Could not load the channel.'}</div>;
  }
  if (!role) notFound();
  const manage = can(role, 'channel.manage');
  const members = manage && channel.type === 'email' ? await listMembers(orgId).catch(() => []) : [];
  const initial: ChannelFormValues = { type: channel.type, name: channel.name, url: '', recipientUserIds: [], projectId: channel.project_id ?? '', minSeverity: channel.min_severity, eventKinds: channel.event_kinds };
  async function update(values: ChannelFormValues) { 'use server'; return updateChannelAction(orgId, channelId, values); }
  async function toggle(enabled: boolean) { 'use server'; return toggleChannelAction(orgId, channelId, enabled); }
  async function remove() { 'use server'; return deleteChannelAction(orgId, channelId); }
  async function test() { 'use server'; return testChannelAction(orgId, channelId); }
  async function rotate() { 'use server'; return rotateSecretAction(orgId, channelId); }
  async function status(deliveryId: string) { 'use server'; return deliveryStatusAction(orgId, channelId, deliveryId); }
  const projectNames = Object.fromEntries(projects.map((p) => [p.id, p.name]));
  return (
    <>
      <p><Link href={`/orgs/${encodeURIComponent(orgId)}/channels`}>All channels</Link></p>
      <h1>{channel.name}</h1>
      <p className="muted">
        {channel.type} to {channel.display_hint} , <span className="pill" data-health={channel.health}>{HEALTH_LABEL[channel.health]}</span>
        {!channel.enabled && channel.disabled_reason ? ` (${DISABLED_REASON_LABEL[channel.disabled_reason] ?? channel.disabled_reason})` : ''} , {routingSummary(channel, projectNames)}
      </p>
      {!manage && <p className="muted" role="note">You can see this channel&apos;s status and deliveries. Destinations and secrets are never shown, and only admins can change channels.</p>}
      <ChannelControls role={role} enabled={channel.enabled} type={channel.type} actions={{ toggle, remove, test, rotate, status }} />
      <h2>Settings</h2>
      <ChannelForm
        orgId={orgId} initial={initial} readOnly={!manage} editing={{ type: channel.type, displayHint: channel.display_hint }}
        members={members.map((m) => ({ userId: m.userId, name: m.name, email: m.email }))} projects={projects.map((p) => ({ id: p.id, name: p.name }))} actions={{ update }}
      />
      <h2>Recent deliveries</h2>
      <ChannelDeliveries items={deliveries.items} />
      {channel.type === 'webhook' && (
        <>
          <h2>Verifying deliveries</h2>
          <p className="muted">Each request carries <code>X-Nexus-Signature: t=&lt;unix&gt;,v1=&lt;hex&gt;</code> (HMAC-SHA256 of <code>t.body</code> with your signing secret) and <code>X-Nexus-Delivery-Id</code>. Delivery is at-least-once: de-duplicate on the delivery id and reject timestamps older than 5 minutes.</p>
          <pre className="code" aria-label="Node verification snippet">{VERIFY_NODE_SNIPPET}</pre>
          <pre className="code" aria-label="curl verification snippet">{VERIFY_CURL_SNIPPET}</pre>
        </>
      )}
    </>
  );
}
