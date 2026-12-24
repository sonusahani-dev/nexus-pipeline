'use server';
import { revalidatePath } from 'next/cache';
import type { FormState } from '../../lib/form-state';
import { run, sessionMutate } from '../../lib/server';

const str = (d: FormData, k: string): string => String(d.get(k) ?? '').trim();
const enc = encodeURIComponent;
const STATUSES = ['resolved', 'unresolved', 'ignored'] as const;
const DONE: Record<string, string> = { resolved: 'Marked as resolved.', unresolved: 'Reopened.', ignored: 'Ignored.' };

/**
 * Resolve / reopen / ignore an error group (PATCH /errors/:id, permission incident.manage; the API enforces it, the buttons are only hidden
 * for roles without it). The call goes through sessionMutate: same-origin check, session cookie and X-Nexus-CSRF forwarded; no token in the client.
 */
export async function setErrorStatusAction(_p: FormState, d: FormData): Promise<FormState> {
  const status = str(d, 'status');
  if (!(STATUSES as readonly string[]).includes(status)) return { error: 'Unknown status.' };
  const release = str(d, 'resolvedInRelease');
  return run(async () => {
    await sessionMutate(`/orgs/${enc(str(d, 'orgId'))}/errors/${enc(str(d, 'id'))}`, 'PATCH', { status, ...(status === 'resolved' && release ? { resolved_in_release: release } : {}) });
    revalidatePath(`/orgs/${str(d, 'orgId')}/errors/${str(d, 'id')}`);
    revalidatePath(`/orgs/${str(d, 'orgId')}/errors`);
    return { ok: DONE[status]! };
  });
}
