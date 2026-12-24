'use server';
import { redirect } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import type { FormState } from '../../lib/form-state';
import { run, sessionMutate } from '../../lib/server';

const str = (d: FormData, k: string): string => String(d.get(k) ?? '');
const enc = encodeURIComponent;

export async function createOrgAction(_p: FormState, d: FormData): Promise<FormState> {
  let id: string | undefined;
  const r = await run(async () => {
    const { data } = await sessionMutate<{ id?: string; org?: { id: string } }>('/orgs', 'POST', { name: str(d, 'name') });
    id = data?.id ?? data?.org?.id;
  });
  if (r.error) return r;
  redirect(id ? `/orgs/${enc(id)}/errors` : '/');
}

/** Called by the switcher after navigation so the API remembers the last organization. Best effort. */
export async function activateOrgAction(orgId: string): Promise<void> {
  await run(async () => { await sessionMutate(`/orgs/${enc(orgId)}/activate`, 'POST'); });
}

export async function acceptInvitationAction(_p: FormState, d: FormData): Promise<FormState> {
  let orgId: string | undefined;
  const r = await run(async () => {
    const { data } = await sessionMutate<{ orgId?: string; organizationId?: string } | undefined>('/invitations/accept', 'POST', { token: str(d, 'token') });
    orgId = data?.orgId ?? data?.organizationId;
  });
  if (r.error) return r;
  redirect(orgId ? `/orgs/${enc(orgId)}/errors` : '/');
}

export async function inviteAction(_p: FormState, d: FormData): Promise<FormState> {
  return run(async () => {
    await sessionMutate(`/orgs/${enc(str(d, 'orgId'))}/invitations`, 'POST', { email: str(d, 'email'), role: str(d, 'role') });
    revalidatePath(`/orgs/${str(d, 'orgId')}/members`);
    return { ok: 'Invitation sent.' };
  });
}

export async function revokeInvitationAction(_p: FormState, d: FormData): Promise<FormState> {
  return run(async () => {
    await sessionMutate(`/orgs/${enc(str(d, 'orgId'))}/invitations/${enc(str(d, 'id'))}`, 'DELETE');
    revalidatePath(`/orgs/${str(d, 'orgId')}/members`);
    return { ok: 'Invitation revoked.' };
  });
}

export async function changeRoleAction(_p: FormState, d: FormData): Promise<FormState> {
  return run(async () => {
    await sessionMutate(`/orgs/${enc(str(d, 'orgId'))}/members/${enc(str(d, 'userId'))}`, 'PATCH', { role: str(d, 'role') });
    revalidatePath(`/orgs/${str(d, 'orgId')}/members`);
    return { ok: 'Role updated.' };
  });
}

export async function removeMemberAction(_p: FormState, d: FormData): Promise<FormState> {
  return run(async () => {
    await sessionMutate(`/orgs/${enc(str(d, 'orgId'))}/members/${enc(str(d, 'userId'))}`, 'DELETE');
    revalidatePath(`/orgs/${str(d, 'orgId')}/members`);
    return { ok: 'Member removed.' };
  });
}

export async function leaveOrgAction(_p: FormState, d: FormData): Promise<FormState> {
  const r = await run(async () => { await sessionMutate(`/orgs/${enc(str(d, 'orgId'))}/leave`, 'POST'); });
  if (r.error) return r;
  redirect('/');
}

export async function transferOwnershipAction(_p: FormState, d: FormData): Promise<FormState> {
  return run(async () => {
    await sessionMutate(`/orgs/${enc(str(d, 'orgId'))}/ownership-transfer`, 'POST', { userId: str(d, 'userId') });
    revalidatePath(`/orgs/${str(d, 'orgId')}/members`);
    return { ok: 'Ownership transferred.' };
  });
}
