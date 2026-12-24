'use server';
import { revalidatePath } from 'next/cache';
import type { FormState } from '../../lib/form-state';
import { run, sessionMutate } from '../../lib/server';

const str = (d: FormData, k: string): string => String(d.get(k) ?? '');
const enc = encodeURIComponent;
const base = (d: FormData) => `/orgs/${enc(str(d, 'orgId'))}/projects/${enc(str(d, 'projectId'))}`;
const refresh = (d: FormData) => revalidatePath(`/orgs/${str(d, 'orgId')}/projects/${str(d, 'projectId')}/services`);

/** Every action only forwards ids from the form; authorization (project.manage), tenancy and validation are enforced by the API. */
export async function declareDependencyAction(_p: FormState, d: FormData): Promise<FormState> {
  return run(async () => {
    const note = str(d, 'note').trim();
    await sessionMutate(`${base(d)}/service-dependencies`, 'POST', { source_service_id: str(d, 'source'), target_service_id: str(d, 'target'), ...(note ? { note } : {}) });
    refresh(d);
    return { ok: 'Dependency declared.' };
  });
}

export async function dismissDependencyAction(_p: FormState, d: FormData): Promise<FormState> {
  return run(async () => { await sessionMutate(`${base(d)}/service-dependencies/${enc(str(d, 'depId'))}`, 'PATCH', { status: 'dismissed' }); refresh(d); return { ok: 'Dismissed.' }; });
}

export async function restoreDependencyAction(_p: FormState, d: FormData): Promise<FormState> {
  return run(async () => { await sessionMutate(`${base(d)}/service-dependencies/${enc(str(d, 'depId'))}`, 'PATCH', { status: 'active' }); refresh(d); return { ok: 'Restored.' }; });
}

export async function removeDeclarationAction(_p: FormState, d: FormData): Promise<FormState> {
  return run(async () => { await sessionMutate(`${base(d)}/service-dependencies/${enc(str(d, 'depId'))}`, 'DELETE'); refresh(d); return { ok: 'Declaration removed.' }; });
}
