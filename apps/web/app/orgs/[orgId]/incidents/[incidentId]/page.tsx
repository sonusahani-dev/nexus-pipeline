import { notFound } from 'next/navigation';
import { ApiError, getMe, listOrgs } from '../../../../../lib/api';
import type { IncidentStatus } from '../../../../../lib/incidents';
import {
  addCommentAction, assignIncidentAction, attachLinkAction, cancelInvestigationAction, decideRecommendationAction, removeLinkAction, deleteCommentAction, editCommentAction, setSeverityAction, startInvestigationAction, suppressIncidentAction, transitionIncidentAction, unsuppressIncidentAction,
} from '../../../../actions/incidents';
import { IncidentAiInvestigation } from '../../../../../components/incident-ai-investigation';
import { IncidentComments } from '../../../../../components/incident-comments';
import { IncidentControls } from '../../../../../components/incident-controls';
import { IncidentEvidence } from '../../../../../components/incident-evidence';
import { IncidentTimeline } from '../../../../../components/incident-timeline';
import { IncidentTags, SeverityBadge, StatusBadge } from '../../../../../components/incident-badges';
import { absoluteTime } from '../logic';
import { getComments, getIncident, getLatestInvestigation, getLinks, getRelatedCandidates, getTimeline, listAssignable } from '../api';
import type { TransitionForm } from '../logic';

export const dynamic = 'force-dynamic';

export default async function IncidentPage({ params }: { params: Promise<{ orgId: string; incidentId: string }> }) {
  const { orgId, incidentId } = await params;
  let incident, timeline, links, comments, role, me;
  try {
    [incident, timeline, links, comments, role, me] = await Promise.all([
      getIncident(orgId, incidentId), getTimeline(orgId, incidentId), getLinks(orgId, incidentId), getComments(orgId, incidentId),
      listOrgs().then((o) => o.items.find((x) => x.id === orgId)?.role), getMe(),
    ]);
  } catch (e) {
    if (e instanceof ApiError && e.notFound) notFound();
    return (
      <>
        <h1>Incident</h1>
        <div className="error" role="alert">{e instanceof ApiError && e.forbidden ? 'You do not have permission to view this incident.' : `Could not load the incident${e instanceof ApiError ? ` (${e.status})` : ''}.`}</div>
      </>
    );
  }
  if (!role) notFound();
  const members = await listAssignable(orgId, role);
  // Suggestions & AI investigation are optional: a failure here never hides the incident.
  const [candidates, latestInvestigation] = await Promise.all([
    getRelatedCandidates(orgId, incidentId).then((r) => r.items).catch(() => []),
    getLatestInvestigation(orgId, incidentId).catch(() => null),
  ]);
  const v = incident.version;
  async function startAi() { 'use server'; return startInvestigationAction(orgId, incidentId); }
  async function cancelAi(invId: string) { 'use server'; return cancelInvestigationAction(orgId, incidentId, invId); }
  async function decideAi(recId: string, decision: 'approved' | 'rejected', note?: string) { 'use server'; return decideRecommendationAction(orgId, incidentId, recId, decision, note); }
  async function transition(expectedVersion: number, form: TransitionForm) { 'use server'; return transitionIncidentAction(orgId, incidentId, expectedVersion, form); }
  async function assign(expectedVersion: number, userId: string | null) { 'use server'; return assignIncidentAction(orgId, incidentId, expectedVersion, userId); }
  async function setSeverity(expectedVersion: number, severity: string) { 'use server'; return setSeverityAction(orgId, incidentId, expectedVersion, severity); }
  async function suppress(expectedVersion: number, until: string, reason: string) { 'use server'; return suppressIncidentAction(orgId, incidentId, expectedVersion, until, reason); }
  async function unsuppress(expectedVersion: number) { 'use server'; return unsuppressIncidentAction(orgId, incidentId, expectedVersion); }
  async function attach(expectedVersion: number, groupId: string) { 'use server'; return attachLinkAction(orgId, incidentId, expectedVersion, groupId); }
  async function removeLink(linkId: string) { 'use server'; return removeLinkAction(orgId, incidentId, linkId); }
  async function add(body: string) { 'use server'; return addCommentAction(orgId, incidentId, body); }
  async function edit(commentId: string, body: string) { 'use server'; return editCommentAction(orgId, incidentId, commentId, body); }
  async function remove(commentId: string) { 'use server'; return deleteCommentAction(orgId, incidentId, commentId); }
  return (
    <>
      <h1>#{incident.number} {incident.title}</h1>
      <p>
        <StatusBadge status={incident.status} /> <SeverityBadge severity={incident.severity} /> <IncidentTags reopened={incident.reopened_count} suppressed={incident.suppressed} />{' '}
        <span className="muted">opened {absoluteTime(incident.opened_at)} | assignee {incident.assignee ? (incident.assignee.name || 'unknown') : 'none'} | version {v}</span>
      </p>
      {incident.summary && <p style={{ whiteSpace: 'pre-wrap' }}>{incident.summary}</p>}
      {incident.resolution_type && <p className="muted">Resolved as {incident.resolution_type}{incident.resolution_note ? `: ${incident.resolution_note}` : ''}</p>}
      {incident.suppressed && incident.suppress_reason && <p className="muted">Suppressed until {absoluteTime(incident.suppressed_until)}: {incident.suppress_reason}</p>}
      <IncidentControls
        role={role} status={incident.status as IncidentStatus} severity={incident.severity} version={v} assigneeId={incident.assignee_user_id} suppressed={incident.suppressed}
        suppressedUntil={incident.suppressed_until} members={members.map((m) => ({ userId: m.userId, name: m.name, email: m.email }))}
        actions={{ transition, assign, setSeverity, suppress, unsuppress }}
      />
      <h2>Evidence</h2>
      <IncidentEvidence orgId={orgId} role={role} version={v} links={links.items} candidates={candidates} actions={{ attach, remove: removeLink }} />
      <IncidentAiInvestigation role={role} latest={latestInvestigation} actions={{ start: startAi, cancel: cancelAi, decide: decideAi }} />
      <h2>Comments</h2>
      <IncidentComments comments={comments.items} role={role} userId={me.id} actions={{ add, edit, remove }} />
      <h2>Timeline</h2>
      <IncidentTimeline events={timeline.items} />
    </>
  );
}
