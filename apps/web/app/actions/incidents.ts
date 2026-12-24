'use server';
import { revalidatePath } from 'next/cache';
import { incidentRequest, listIncidents, type IncidentPage } from '../orgs/[orgId]/incidents/api';
import { buildListQuery, buildTransitionBody, describeIncidentError, validateTransition, type ListFilters, type TransitionForm } from '../orgs/[orgId]/incidents/logic';

const enc = encodeURIComponent;

export interface IncidentActionState { error?: string; ok?: string; conflict?: boolean }
export interface LoadMoreState { error?: string; page?: IncidentPage }

const base = (orgId: string, id: string) => `/orgs/${enc(orgId)}/incidents/${enc(id)}`;
const refresh = (orgId: string, id: string) => { revalidatePath(`/orgs/${orgId}/incidents/${id}`); revalidatePath(`/orgs/${orgId}/incidents`); };

async function send(orgId: string, id: string, path: string, method: string, body: unknown, ok: string): Promise<IncidentActionState> {
  const r = await incidentRequest(path, method, body);
  if (!r.ok) return describeIncidentError(r);
  refresh(orgId, id);
  return { ok };
}

/** Keyset "load more" of the list: a server-side read with the session cookie (no browser-side API access). */
export async function loadMoreIncidentsAction(orgId: string, filters: ListFilters, cursor: string): Promise<LoadMoreState> {
  try {
    return { page: await listIncidents(orgId, buildListQuery(filters, { limit: 25, cursor })) };
  } catch {
    return { error: 'Could not load more incidents.' };
  }
}

export async function transitionIncidentAction(orgId: string, id: string, expectedVersion: number, form: TransitionForm): Promise<IncidentActionState> {
  const local = validateTransition(form);
  if (local) return { error: local };
  return send(orgId, id, `${base(orgId, id)}/transitions`, 'POST', buildTransitionBody(form, expectedVersion), 'Status updated.');
}

export async function assignIncidentAction(orgId: string, id: string, expectedVersion: number, userId: string | null): Promise<IncidentActionState> {
  return send(orgId, id, `${base(orgId, id)}/assignee`, 'PUT', { user_id: userId, expected_version: expectedVersion }, userId ? 'Assigned.' : 'Unassigned.');
}

export async function setSeverityAction(orgId: string, id: string, expectedVersion: number, severity: string): Promise<IncidentActionState> {
  return send(orgId, id, base(orgId, id), 'PATCH', { severity, expected_version: expectedVersion }, 'Severity updated.');
}

export async function editIncidentAction(orgId: string, id: string, expectedVersion: number, title: string): Promise<IncidentActionState> {
  if (title.trim() === '') return { error: 'The title cannot be empty.' };
  return send(orgId, id, base(orgId, id), 'PATCH', { title: title.trim(), expected_version: expectedVersion }, 'Title updated.');
}

export async function suppressIncidentAction(orgId: string, id: string, expectedVersion: number, untilIso: string, reason: string): Promise<IncidentActionState> {
  if (reason.trim() === '') return { error: 'Give a reason for the suppression.' };
  return send(orgId, id, `${base(orgId, id)}/suppression`, 'POST', { until: untilIso, reason: reason.trim(), expected_version: expectedVersion }, 'Notifications suppressed.');
}

export async function unsuppressIncidentAction(orgId: string, id: string, expectedVersion: number): Promise<IncidentActionState> {
  return send(orgId, id, `${base(orgId, id)}/suppression`, 'DELETE', { expected_version: expectedVersion }, 'Suppression removed.');
}

export async function addCommentAction(orgId: string, id: string, body: string): Promise<IncidentActionState> {
  if (body.trim() === '') return { error: 'Write a comment first.' };
  return send(orgId, id, `${base(orgId, id)}/comments`, 'POST', { body: body.trim() }, 'Comment posted.');
}

export async function editCommentAction(orgId: string, id: string, commentId: string, body: string): Promise<IncidentActionState> {
  if (body.trim() === '') return { error: 'The comment cannot be empty.' };
  return send(orgId, id, `${base(orgId, id)}/comments/${enc(commentId)}`, 'PATCH', { body: body.trim() }, 'Comment updated.');
}

export async function deleteCommentAction(orgId: string, id: string, commentId: string): Promise<IncidentActionState> {
  return send(orgId, id, `${base(orgId, id)}/comments/${enc(commentId)}`, 'DELETE', undefined, 'Comment deleted.');
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Manual attach of an error group (POST /incidents/:id/links, incident.manage, optimistic version). 409 version_conflict becomes the reload prompt. */
export async function attachLinkAction(orgId: string, id: string, expectedVersion: number, groupId: string): Promise<IncidentActionState> {
  if (!UUID.test(groupId)) return { error: 'This error group cannot be attached.' };
  return send(orgId, id, `${base(orgId, id)}/links`, 'POST', { kind: 'error_group', ref_id: groupId, expected_version: expectedVersion }, 'Error group attached.');
}

/** Removes a link (DELETE /incidents/:id/links/:linkId, incident.manage). The removal is permanent: automatic correlation never re-adds it. */
export async function removeLinkAction(orgId: string, id: string, linkId: string): Promise<IncidentActionState> {
  if (!UUID.test(linkId)) return { error: 'This link cannot be removed.' };
  return send(orgId, id, `${base(orgId, id)}/links/${enc(linkId)}`, 'DELETE', undefined, 'Link removed.');
}

export async function startInvestigationAction(orgId: string, incidentId: string): Promise<IncidentActionState> {
  return send(orgId, incidentId, `${base(orgId, incidentId)}/investigate`, 'POST', undefined, 'AI investigation queued.');
}

export async function cancelInvestigationAction(orgId: string, incidentId: string, investigationId: string): Promise<IncidentActionState> {
  if (!UUID.test(investigationId)) return { error: 'Invalid investigation id.' };
  return send(orgId, incidentId, `/orgs/${enc(orgId)}/investigations/${enc(investigationId)}/cancel`, 'POST', undefined, 'Investigation cancelled.');
}

export async function decideRecommendationAction(
  orgId: string,
  incidentId: string,
  recommendationId: string,
  decision: 'approved' | 'rejected',
  note?: string,
): Promise<IncidentActionState> {
  if (!UUID.test(recommendationId)) return { error: 'Invalid recommendation id.' };
  const verb = decision === 'approved' ? 'approve' : 'reject';
  return send(
    orgId,
    incidentId,
    `/orgs/${enc(orgId)}/recommendations/${enc(recommendationId)}/${verb}`,
    'POST',
    note ? { note } : {},
    `Recommendation ${decision}.`,
  );
}
