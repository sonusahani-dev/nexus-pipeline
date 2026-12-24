// Server-side API client for the dashboard. Pure data fetching: all rules (tenancy, authorization) live in the API.
// Every call forwards the browser's session cookie; 401/403/404 surface as typed ApiError (401 additionally redirects to login).
import { ApiError, itemsOf } from './api-core';
import { sessionGet } from './server';
import type { Role } from './rbac';

export { ApiError };

export interface ErrorGroup {
  id: string; title: string | null; type: string; culprit: string | null; status: string; service: string; environment: string;
  firstSeenAt: string; lastSeenAt: string; occurrenceCount: number; fingerprint: string; fpVersion: string;
  /** Release of the first event / of the newest event with a release; absent on older payloads. */
  firstSeenRelease?: string | null; lastSeenRelease?: string | null;
}
export interface ErrorFrame { function?: string; filename?: string; lineno?: number; colno?: number; in_app?: boolean }
export interface ErrorEvent {
  id: string; eventId: string; occurredAt: string; severity: string; type: string; message: string | null; handled: boolean; release: string | null;
  frames: ErrorFrame[] | null; attributes: Record<string, unknown>; flags: string[];
}
export interface ErrorListPage { items: ErrorGroup[]; nextCursor: string | null }
export interface ErrorDetail { group: ErrorGroup; events: ErrorEvent[] }

export interface User { id: string; email: string; name: string }
export interface OrgSummary { id: string; name: string; slug: string; role: Role }
export interface OrgList { items: OrgSummary[]; lastOrgId: string | null }
export interface Member { userId: string; email: string; name: string; role: Role }
export interface Invitation { id: string; email: string; role: Role; expiresAt?: string }
export interface SessionInfo { id: string; createdAt?: string; lastSeenAt?: string; userAgent?: string | null; ip?: string | null; current?: boolean }

const enc = encodeURIComponent;

export const listErrors = (orgId: string, cursor?: string): Promise<ErrorListPage> =>
  sessionGet(`/orgs/${enc(orgId)}/errors?limit=25${cursor ? `&cursor=${enc(cursor)}` : ''}`);
export const getError = (orgId: string, id: string): Promise<ErrorDetail> => sessionGet(`/orgs/${enc(orgId)}/errors/${enc(id)}`);

export const getMe = async (): Promise<User> => (await sessionGet<{ user: User }>('/auth/me')).user;
export const listOrgs = async (): Promise<OrgList> => {
  const v = await sessionGet<unknown>('/orgs');
  return { items: itemsOf<OrgSummary>(v), lastOrgId: (v as { lastOrgId?: string | null }).lastOrgId ?? null };
};
export const listMembers = async (orgId: string): Promise<Member[]> => itemsOf<Member>(await sessionGet(`/orgs/${enc(orgId)}/members`));
export const listInvitations = async (orgId: string): Promise<Invitation[]> => itemsOf<Invitation>(await sessionGet(`/orgs/${enc(orgId)}/invitations`));
export const listSessions = async (): Promise<SessionInfo[]> => itemsOf<SessionInfo>(await sessionGet('/auth/sessions'));
