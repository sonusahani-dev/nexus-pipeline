// Pure incident UI logic (no next/* imports): list query building, which controls to offer, validation of the transition form, comment rules,
// and error mapping. Permissions here only hide controls; the API enforces everything.
import { can, type Role } from '../../../../lib/rbac';
import { TRANSITIONS, type IncidentStatus, type ResolutionType, isIncidentStatus, isSeverity } from '../../../../lib/incidents';

export interface ListFilters { status?: string[]; severity?: string[]; project_id?: string; environment_id?: string; service_id?: string; assignee?: string; q?: string; sort?: string }

const one = (v: string | string[] | undefined): string | undefined => { const x = Array.isArray(v) ? v[0] : v; return x && x.trim() !== '' ? x.trim() : undefined; };
const many = (v: string | string[] | undefined): string[] => (v === undefined ? [] : (Array.isArray(v) ? v : [v]).flatMap((x) => x.split(',')).map((x) => x.trim()).filter(Boolean));

/** Reads the page's search params into filters; unknown statuses/severities are dropped so a hostile URL never reaches the API as a 400. */
export function parseFilters(sp: Record<string, string | string[] | undefined>): ListFilters {
  const f: ListFilters = {};
  const status = many(sp.status).filter(isIncidentStatus);
  const severity = many(sp.severity).filter(isSeverity);
  if (status.length) f.status = status;
  if (severity.length) f.severity = severity;
  for (const k of ['project_id', 'environment_id', 'service_id', 'assignee', 'q'] as const) { const v = one(sp[k]); if (v) f[k] = v; }
  if (one(sp.sort) === 'severity') f.sort = 'severity';
  return f;
}

/** Query string for GET /incidents (and for the page URL). Stable key order. */
export function buildListQuery(f: ListFilters, opts: { limit?: number; cursor?: string | null } = {}): string {
  const p = new URLSearchParams();
  if (f.status?.length) p.set('status', f.status.join(','));
  if (f.severity?.length) p.set('severity', f.severity.join(','));
  for (const k of ['project_id', 'environment_id', 'service_id', 'assignee', 'q', 'sort'] as const) if (f[k]) p.set(k, f[k]!);
  if (opts.limit) p.set('limit', String(opts.limit));
  if (opts.cursor) p.set('cursor', opts.cursor);
  return p.toString();
}

/** Transition targets to OFFER: from the shared table, only for roles that hold incident.manage. */
export function offeredTransitions(status: IncidentStatus, role: Role | undefined): IncidentStatus[] {
  if (!role || !can(role, 'incident.manage')) return [];
  return [...TRANSITIONS[status]];
}

export const transitionLabel = (from: IncidentStatus, to: IncidentStatus): string =>
  from === 'resolved' && to === 'investigating' ? 'Reopen' : to === 'resolved' ? 'Resolve' : to === 'postmortem' ? 'Write postmortem' : `Mark ${to}`;

export interface TransitionForm { to: IncidentStatus; resolutionType?: string; resolutionNote?: string; postmortem?: string }
/** Local validation mirroring the API's 422s (the API stays the authority). Returns an error message or null. */
export function validateTransition(f: TransitionForm): string | null {
  if (f.to === 'resolved') {
    if (!f.resolutionType) return 'Choose a resolution type.';
    if (!f.resolutionNote || f.resolutionNote.trim() === '') return 'Add a resolution note.';
  }
  if (f.to === 'postmortem' && (!f.postmortem || f.postmortem.trim() === '')) return 'Write the postmortem text.';
  return null;
}
export function buildTransitionBody(f: TransitionForm, expectedVersion: number): Record<string, unknown> {
  return {
    to: f.to, expected_version: expectedVersion,
    ...(f.to === 'resolved' ? { resolution_type: f.resolutionType as ResolutionType, resolution_note: (f.resolutionNote ?? '').trim() } : {}),
    ...(f.to === 'postmortem' ? { postmortem: (f.postmortem ?? '').trim() } : {}),
  };
}
export const needsDialog = (to: IncidentStatus): boolean => to === 'resolved' || to === 'postmortem';

export interface CommentLike { author_id: string | null; deleted: boolean }
/** Edit: author only (the API rejects everyone else, moderators included). Delete: own, or anyone's with incident.moderate. Both need incident.manage. */
export function canEditComment(c: CommentLike, userId: string | undefined, role: Role | undefined): boolean {
  return !!role && !!userId && !c.deleted && can(role, 'incident.manage') && c.author_id === userId;
}
export function canDeleteComment(c: CommentLike, userId: string | undefined, role: Role | undefined): boolean {
  if (!role || c.deleted || !can(role, 'incident.manage')) return false;
  return (!!userId && c.author_id === userId) || can(role, 'incident.moderate');
}
/** Deleted comments carry an empty body from the API: show the tombstone, never content. */
export const commentText = (c: { body: string; deleted: boolean }): string => (c.deleted ? '[deleted]' : c.body);

export interface CallFailure { status: number; code?: string; message: string }
export interface ActionError { error: string; conflict?: boolean; code?: string }
/** 409 version_conflict becomes a reload prompt; everything else shows the API's problem+json detail. */
export function describeIncidentError(r: CallFailure): ActionError {
  if (r.status === 409 && r.code === 'version_conflict') return { error: 'Someone changed this incident. Reload to see the latest version, then try again.', conflict: true, code: r.code };
  if (r.status === 403) return { error: 'You do not have permission to do that.', ...(r.code ? { code: r.code } : {}) };
  if (r.status === 404) return { error: 'This incident or comment no longer exists.', ...(r.code ? { code: r.code } : {}) };
  return { error: r.message, ...(r.code ? { code: r.code } : {}) };
}

/** Assignable = org members whose role holds incident.manage. */
export const assignableMembers = <M extends { role: Role }>(members: M[]): M[] => members.filter((m) => can(m.role, 'incident.manage'));

export const suppressUntil = (hours: number, now: number = Date.now()): string => new Date(now + hours * 3_600_000).toISOString();

export const errorGroupHref = (orgId: string, id: string): string => `/orgs/${encodeURIComponent(orgId)}/errors/${encodeURIComponent(id)}`;
export const deploymentsHref = (orgId: string): string => `/orgs/${encodeURIComponent(orgId)}/deployments`;
export const absoluteTime = (iso: string | null): string => (iso ? iso.replace('T', ' ').replace(/\.\d+Z$/, 'Z') : '');
